// Moves legacy TP projects (backend "tern", no schemaVersion) to schemaVersion 2 per data root.
// preview only reads files: it starts no process and writes nothing. apply snapshots the
// registration, adds the declarations that grant exactly what the legacy rules granted, moves
// the Tern endpoint into .state/tern.json and finally drops backend "tern", which older TP
// binaries require, so they stop writing the project. Launch histories stay where they are.
// rollback restores the snapshot while nothing has been written in the new format.
// From the snapshot on, the ledger holds each file's planned content: apply and rollback only
// ever replace a file that holds its snapshot or that planned content.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as frontends from "./frontends.mjs";
import { now, parseToml, readJson, readText, scanToml, sha256, splitFront, tomlLine, writeAtomic, writeJson } from "./lib.mjs";
import { released, withLifecycleLock } from "./lifecycle-lock.mjs";
import { LEGACY_WRITERS, PROJECT_OWNER, Project, SCHEMA_VERSION, legacyWriters, registrationStatus } from "./project.mjs";
import { bootstrapFile, stateOf } from "./prompt-queue.mjs";
import { fault } from "./runs.mjs";
import * as records from "./thread-records.mjs";
import * as ticker from "./ticker.mjs";
import { legacyDeclarations, resolveWorkerGrant } from "./worker-permissions.mjs";

// Registration files a migration writes, so the snapshot and rollback cover exactly these.
const FILES = { "PROJECT.md": ["PROJECT.md"], "project.json": [".state", "project.json"], "tern.json": [".state", "tern.json"] };
const LEGACY_FIELDS = ["backend", "socket", "tern_config"];
const ledger = (project, ...parts) => project.path(".state", "migration", ...parts);
const hashOf = (path) => existsSync(path) ? sha256(readFileSync(path)) : null;
const hashes = (project) => Object.fromEntries(Object.entries(FILES).map(([name, parts]) => [name, hashOf(project.path(...parts))]));
const dirs = (path) => existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort() : [];
const runIds = (project) => dirs(project.path(".state", "runs"));
// Receipts keep their name from queue to sent; interactions are new-format records only.
const recordNames = (location) => ["queue", "claimed", "sent", "interactions"].flatMap((folder) =>
  existsSync(join(location, folder)) ? readdirSync(join(location, folder)).map((name) => `${folder}/${name}`) : []);
const launchDirs = (project) => ["runs", "panes"].flatMap((folder) => dirs(project.path(".state", folder)).map((id) => `${folder}/${id}`));
const launchRecords = (project) => Object.fromEntries(launchDirs(project).map((key) => [key, recordNames(project.path(".state", key))]));

function tickerRecord(root) {
  const record = readJson(join(root, ".ticker.json"));
  return { pid: record?.pid ?? null, schemaVersion: record?.schemaVersion ?? null, upgraded: !record || record.schemaVersion === SCHEMA_VERSION };
}

// Receipts of one launch by delivery stage, read without settling claims.
function launchHistory(location) {
  const receipts = { queued: 0, delivering: 0, uncertain: 0, failed: 0, accepted: 0, completed: 0 };
  const unknown = [];
  let bootstrap = null;
  for (const folder of ["queue", "claimed", "sent"]) {
    for (const file of existsSync(join(location, folder)) ? readdirSync(join(location, folder)).sort() : []) {
      let record;
      try { record = /^[a-f0-9]{64}\.json$/.test(file) ? readJson(join(location, folder, file)) : undefined; } catch {}
      if (typeof record?.text !== "string") { unknown.push(`${folder}/${file}`); continue; }
      const state = stateOf(folder, record);
      receipts[state] = (receipts[state] ?? 0) + 1;
      if (folder === "sent" && record.completed) receipts.completed++;
      if (file === bootstrapFile) bootstrap = state;
    }
  }
  let runtime = {};
  try { runtime = readJson(join(location, "runtime.json")) ?? {}; } catch { unknown.push("runtime.json"); }
  return { ended: runtime.ended === true, state: runtime.state ?? "unknown", session: runtime.session, closeIfIdle: runtime.close_if_idle === true, receipts, bootstrap, unknown };
}

// Registered repositories with and without --docker, and each open thread's own request.
function probes(settings, threads) {
  const all = [
    ...(settings.repos ?? []).flatMap(({ path }) => [{ repo: path }, { repo: path, docker: true }]),
    ...threads.filter(records.isOpen).map(({ repo, docker, lark, browser, agent_settings }) => ({ repo, docker, lark, browser, agent_settings })),
  ];
  return [...new Map(all.map((thread) => [JSON.stringify(thread), thread])).values()];
}

// Grants the legacy rules give and grants the declarations give must be identical: nothing
// widens, nothing is lost, and unchanged idle launches are not rebuilt.
function grantMismatch(before, after, threads, bind) {
  const grant = (settings, thread, legacy) => {
    try { return resolveWorkerGrant(settings, thread, { legacy, bind }).fingerprint; } catch (error) { return `error: ${error.message}`; }
  };
  for (const thread of probes(before, threads)) {
    const old = grant(before, thread, true), next = grant(after, thread, false);
    if (old !== next) return `grants differ for ${thread.repo || "a thread without repository"}${thread.docker ? " with --docker" : ""}: ${old.startsWith("error") ? old : "legacy"} vs ${next.startsWith("error") ? next : "declared"}`;
  }
}

// PROJECT.md text with the planned repository IDs and tables added; every other line is kept.
function declare(text, plan) {
  const split = splitFront(text);
  const { lines, items } = scanToml(split.front);
  const blocks = items.filter((item) => item.type === "table" && item.name === "repos");
  const edits = plan.repoIds.filter(({ write }) => write).map(({ index, id }) => ({ at: blocks[index].start + 1, lines: [tomlLine("id", id)] }));
  const table = (name, fields) => ["", `[[${name}]]`, ...Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => tomlLine(key, value))];
  const end = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  edits.push({ at: end, lines: [...plan.resources.flatMap((item) => table("resources", item)), ...plan.workflows.flatMap((item) => table("workflows", item))] });
  for (const edit of edits.sort((first, second) => second.at - first.at)) lines.splice(edit.at, 0, ...edit.lines);
  const front = lines.join("\n");
  return { text: `+++\n${front}+++\n${split.body}`, front: parseToml(front) };
}

function endpoints(project, state) {
  const legacy = { socket: state.socket ?? "", tern_config: state.tern_config ?? "" };
  const own = readJson(project.path(...FILES["tern.json"]));
  const frontend = frontends.active(project.root, "tern")?.settings ?? null;
  const values = (key) => new Set([legacy[key], own?.[key], key === "socket" ? frontend?.socket : frontend?.config_dir].filter(Boolean));
  // The effective endpoint stays the same: the project's own record first, then legacy fields.
  const merged = { socket: own?.socket || legacy.socket, tern_config: own?.tern_config || legacy.tern_config };
  const changed = (merged.socket || merged.tern_config) && (merged.socket !== (own?.socket ?? "") || merged.tern_config !== (own?.tern_config ?? ""));
  return { legacy, own, frontend, differs: values("socket").size > 1 || values("tern_config").size > 1, write: changed ? merged : null };
}

// Where the thread's Library is: its archive by category, an archive not yet sorted into one
// (library/<id>, moved on the thread's next archive), else an open thread's own directory.
function library(project, thread) {
  const archived = [["Work"], ["Review"], ["Research"], []].map((category) => project.path("library", ...category, thread.id)).find((path) => existsSync(path));
  return archived ?? (records.isOpen(thread) && thread.thread_dir ? join(thread.thread_dir, "library") : null);
}

function inspectProject(project) {
  const state = project.state();
  const threads = records.list(project);
  const owners = new Map([[project.coordinator()?.launch?.id, "coordinator"], ...threads.map((thread) => [thread.launch?.id, thread.id])]);
  const launches = [["tern", "panes"], ["run", "runs"]].flatMap(([executor, folder]) => dirs(project.path(".state", folder))
    .map((id) => ({ id, executor, owner: owners.get(id) ?? null, ...launchHistory(project.path(".state", folder, id)) })));
  // Legacy panes still running a turn or waiting stay on the original bridge until the active handoff.
  const handoff = [["coordinator", project.coordinator()?.launch], ...threads.filter((thread) => records.isOpen(thread) && !records.isDeferred(thread)).map((thread) => [thread.id, thread.launch])]
    .filter(([, launch]) => launch?.id && launch.ui !== "run")
    .map(([target, launch]) => ({ target, launchId: launch.id, ...launchHistory(project.path(".state", "panes", launch.id)) }))
    .filter(({ ended }) => !ended).map(({ target, launchId, state: current, closeIfIdle }) => ({
      target, launchId, state: current, approval: current === "blocked",
      // An older executor (c4df246) is handed over only after it exited: TP cannot end it only when idle.
      executor: closeIfIdle ? "compatible" : "older",
    }));
  return {
    slug: project.slug, endpoints: endpoints(project, state), launches, handoff,
    threads: threads.map((thread) => ({
      id: thread.id, title: thread.title, status: thread.status, repo: thread.repo, worktree: thread.cwd, branch: thread.branch, pr: thread.pr,
      report: records.homeReportPath(project, thread.id), threadDir: thread.thread_dir, library: library(project, thread), launch: thread.launch?.id ?? null,
    })),
  };
}

// The plan for one legacy project; blockers keep it legacy. Without bind (preview) it only reads
// files; apply binds every resource, which checks each repository with Git.
function planFor(project, bind) {
  const { settings } = project.read();
  const plan = legacyDeclarations(settings);
  const declared = declare(readText(project.path("PROJECT.md")), plan);
  const after = { ...settings, ...declared.front, repos: declared.front.repos ?? [] };
  const mismatch = grantMismatch(settings, after, records.list(project), bind);
  if (mismatch) plan.blockers.push(mismatch);
  return { plan, text: declared.text };
}

function describe(root, slug) {
  const project = new Project(root, slug);
  const state = project.state();
  const base = inspectProject(project);
  if (state.owner === PROJECT_OWNER) {
    const newer = state.schemaVersion > SCHEMA_VERSION;
    return { ...base, status: newer ? "newer" : "current", action: "none", migrated: readJson(ledger(project, "record.json"))?.completed ?? null };
  }
  try {
    const { plan } = planFor(project, false);
    const { write } = base.endpoints;
    return { ...base, status: "legacy", action: plan.blockers.length ? "blocked" : "migrate", blockers: plan.blockers, notes: plan.notes,
      plan: { repos: plan.repoIds.map(({ path, id, write: add }) => ({ path, id, add })), resources: plan.resources, workflows: plan.workflows, endpoint: write } };
  } catch (error) {
    return { ...base, status: "legacy", action: "blocked", blockers: [error.message] };
  }
}

// Every directory in the root: TP projects with what migrating them involves, and the rest.
export function preview(root, slugs = []) {
  const foreign = [], projects = [];
  for (const entry of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || (slugs.length && !slugs.includes(entry.name))) continue;
    const dir = join(root, entry.name);
    const status = /^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.name) && lstatSync(join(dir, "PROJECT.md"), { throwIfNoEntry: false })?.isFile()
      ? registrationStatus(dir) : "no TP project file";
    if (status === "registered") projects.push(describe(root, entry.name));
    else foreign.push({ slug: entry.name, reason: status });
  }
  const preferred = readJson(join(root, "config.json"), {}).defaults?.frontend ?? null;
  const legacy = projects.some(({ status }) => status === "legacy");
  return {
    root, schemaVersion: SCHEMA_VERSION, ticker: tickerRecord(root), legacyWriters: legacyWriters(root),
    frontend: { default: preferred, planned: !preferred && legacy ? "tern" : null },
    foreign: foreign.sort((first, second) => first.slug.localeCompare(second.slug)),
    projects: projects.sort((first, second) => first.slug.localeCompare(second.slug)),
  };
}

// The result is what the migration wrote (expected), not what a newer writer may have added since.
function finish(project, record) {
  writeJson(ledger(project, "record.json"), { ...record, steps: [...new Set([...record.steps, "registration"])], result: record.expected ?? hashes(project), completed: now() }, true);
}

function verifySnapshot(project, record) {
  for (const [name, hash] of Object.entries(record.snapshot)) {
    if (hash && hashOf(ledger(project, "snapshot", name)) !== hash) throw new Error(`${project.slug}: migration snapshot ${name} does not match its record; nothing was changed`);
  }
}

// Each registration file holds its snapshot or what the migration planned (wrote) for it;
// anything else was written by someone else since and is never overwritten.
function verifyCurrent(project, record, action) {
  const wrote = record.result ?? record.expected;
  if (!wrote) throw new Error(`${project.slug}: the migration record has no planned result, so changes since cannot be told apart; nothing was ${action}`);
  const current = hashes(project);
  const changed = Object.keys(FILES).find((name) => current[name] !== wrote[name] && current[name] !== record.snapshot[name]);
  if (changed) {
    throw new Error(`${project.slug}: ${changed} changed after the migration started, so it holds data neither the snapshot nor the migration has; nothing was ${action}`);
  }
}

function migrateProject(project) {
  const state = project.state();
  let record = readJson(ledger(project, "record.json"));
  if (state.owner === PROJECT_OWNER) {
    if (state.schemaVersion > SCHEMA_VERSION) return { outcome: "newer" };
    if (record && !record.completed) {
      finish(project, record);
      return { outcome: "migrated" };
    }
    return { outcome: record ? "already-migrated" : "current" };
  }
  const step = (name) => {
    record = { ...record, steps: [...new Set([...record.steps, name])] };
    writeJson(ledger(project, "record.json"), record, true);
  };
  if (record) verifySnapshot(project, record);
  else {
    // Checked with Git and every binding before anything is written.
    const { plan, text } = planFor(project, true);
    if (plan.blockers.length) return { outcome: "blocked", blockers: plan.blockers };
    const { write } = endpoints(project, state);
    const rest = Object.fromEntries(Object.entries(state).filter(([key]) => !LEGACY_FIELDS.includes(key)));
    // Every file's content is planned before the first write; null leaves the file as it is.
    const planned = {
      "PROJECT.md": text,
      "project.json": `${JSON.stringify({ owner: PROJECT_OWNER, schemaVersion: SCHEMA_VERSION, ...rest, migrated: now() }, null, 2)}\n`,
      "tern.json": write ? `${JSON.stringify(write, null, 2)}\n` : null,
    };
    mkdirSync(ledger(project, "snapshot"), { recursive: true, mode: 0o700 });
    for (const [name, parts] of Object.entries(FILES)) if (existsSync(project.path(...parts))) writeAtomic(ledger(project, "snapshot", name), readFileSync(project.path(...parts)), true);
    const snapshot = hashes(project);
    const expected = Object.fromEntries(Object.entries(planned).map(([name, content]) => [name, content === null ? snapshot[name] : sha256(content)]));
    record = {
      version: 1, from: "legacy", to: SCHEMA_VERSION, started: now(), snapshot, planned, expected,
      runs: runIds(project), records: launchRecords(project), launches: inspectProject(project).launches, steps: [],
    };
    step("snapshot");
  }
  verifyCurrent(project, record, "changed");
  const put = (name) => {
    if (record.planned[name] !== null && hashOf(project.path(...FILES[name])) !== record.expected[name]) writeAtomic(project.path(...FILES[name]), record.planned[name], true);
  };
  fault("migrate-after-snapshot");
  put("PROJECT.md");
  step("declarations");
  fault("migrate-after-declarations");
  put("tern.json");
  step("endpoint");
  // Last: older TP versions stop writing the project once the registration changes.
  put("project.json");
  fault("migrate-after-registration");
  finish(project, record);
  return { outcome: "migrated" };
}

function assertNoLegacyWriters(root) {
  if (legacyWriters(root)) {
    throw new Error(`older TP versions still write this root (${LEGACY_WRITERS}); upgrade them, run tp legacy-writers off, then migrate`);
  }
}

// Migrates the named projects, or every registered one, under the root lock.
export function apply(root, slugs = []) {
  assertNoLegacyWriters(root);
  const running = ticker.status(root);
  if (running && running.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`the running ticker (pid ${running.pid}) writes an older project format; run tp ticker stop, then start the ticker with this TP before migrating`);
  }
  return withLifecycleLock({ root }, () => {
    // tp legacy-writers on may have landed while this waited for the root lock.
    assertNoLegacyWriters(root);
    const { projects, frontend } = preview(root, slugs);
    const missing = slugs.find((slug) => !projects.some((project) => project.slug === slug));
    if (missing) throw new Error(`${missing} is not a registered TP project`);
    // Without legacy projects the root would no longer infer Tern as its preferred frontend.
    if (frontend.planned) {
      const config = readJson(join(root, "config.json"), {});
      writeJson(join(root, "config.json"), { ...config, defaults: { ...config.defaults, frontend: frontend.planned } }, true);
    }
    return { projects: projects.map(({ slug }) => {
      const project = new Project(root, slug);
      // Repositories change, so other projects' worktree cleanup must not read them midway.
      try { return { slug, ...project.lock(() => migrateProject(project), { root: true }) }; }
      catch (error) { return { slug, outcome: "error", error: error.message }; }
    }) };
  }, undefined, { wait: 15_000 });
}

// Restores the registration snapshot once it is verified and no new-format data exists.
export function rollback(project) {
  return project.lock(() => {
    const record = readJson(ledger(project, "record.json"));
    if (!record) throw new Error(`${project.slug} has no migration record to restore`);
    verifySnapshot(project, record);
    // Each file holds what the migration wrote or, after an interrupted rollback, its snapshot.
    verifyCurrent(project, record, "restored");
    const started = runIds(project).filter((id) => !record.runs.includes(id));
    if (started.length) throw new Error(`${project.slug}: launches ${started.join(", ")} started after the migration; finish them before restoring. Nothing was restored`);
    // Prompts, receipts and requests recorded since, and turns still running, belong to the new
    // format: the release before it would neither see nor reconcile them.
    const pending = launchDirs(project).flatMap((key) => {
      const location = project.path(".state", key);
      const known = new Set(record.records?.[key] ?? []);
      const added = recordNames(location).filter((name) => !known.has(name)).map((name) => `${key}/${name}`);
      const { state } = launchHistory(location);
      return [...added, ...(!released(location) && ["starting", "working", "blocked"].includes(state) ? [`${key} (${state})`] : [])];
    });
    if (pending.length) {
      throw new Error(`${project.slug}: records written after the migration are not reconciled: ${pending.join(", ")}; `
        + "answer, deliver or finish them, then end the launches before restoring. Nothing was restored");
    }
    // project.json first: the project is legacy again before its declarations go.
    for (const name of ["project.json", "PROJECT.md", "tern.json"]) {
      const target = project.path(...FILES[name]);
      if (record.snapshot[name]) writeAtomic(target, readFileSync(ledger(project, "snapshot", name)), true);
      else rmSync(target, { force: true });
      if (name === "project.json") fault("rollback-after-registration");
    }
    const restored = hashes(project);
    const wrong = Object.keys(FILES).find((name) => restored[name] !== record.snapshot[name]);
    if (wrong) throw new Error(`${project.slug}: ${wrong} does not match the snapshot after restoring; the migration record is kept`);
    renameSync(ledger(project), project.path(".state", `migration.rolled-back-${Date.now()}`));
    return { slug: project.slug, outcome: "restored", files: Object.keys(FILES).filter((name) => record.snapshot[name]) };
  }, { root: true });
}
