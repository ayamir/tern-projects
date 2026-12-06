import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentAdapter, agentNames, agentProfile, executable } from "./config.mjs";
import { REPO, TP_LAUNCHER, now, readJson, sha256, sh, writeJson } from "./lib.mjs";
import { LifecycleBusy, withLifecycleLock } from "./lifecycle-lock.mjs";
import { dirIdentity } from "./working-copy.mjs";
import * as frontends from "./frontends.mjs";

const runner = join(REPO, "bin", "acp-agent.mjs");
const promptFiles = (dir) => readdirSync(dir).filter((file) => /^[a-f0-9]{64}\.json$/.test(file));
const bootstrapFile = `${sha256("launch")}.json`;

export const panePath = (project, id, ...parts) => project.path(".state", "panes", id, ...parts);
// Directory identity and launch checks belong to the working-copy module; re-exported for older importers.
export { dirIdentity, verifyLaunch } from "./working-copy.mjs";

const connectionFile = (project) => project.path(".state", "tern.json");

// Tern endpoint, per field in this fixed order: the project's own Tern record (.state/tern.json),
// legacy project.json fields, then the active Tern frontend's registered connection. Without
// any of them Tern uses its default endpoint.
export function connection(project) {
  const own = readJson(connectionFile(project)) ?? {}, legacy = project.state();
  const frontend = frontends.active(project.root, "tern")?.settings ?? {};
  return {
    socket: own.socket || legacy.socket || frontend.socket || "",
    configDir: own.tern_config || legacy.tern_config || frontend.config_dir || "",
  };
}

// Pins the Tern endpoint a project was created from, as legacy project.json records did.
export function rememberConnection(project) {
  const { TERN_DAEMON_SOCKET: socket, TERN_CONFIG_DIR: config } = process.env;
  if (!socket && !config) return;
  writeJson(connectionFile(project), { socket: socket ? resolve(socket) : "", tern_config: config ? resolve(config) : "" }, true);
}

// Frontend probe: why Tern cannot be used now, or undefined when it can.
export function unavailable({ socket, config_dir: configDir } = {}) {
  const program = process.env.TP_TERN || "tern";
  try { executable(program); } catch { return `Tern executable not found (${program})`; }
  const result = sh([program, "inspect", "--json"], undefined, undefined, {
    timeout: 8000, env: { TERN_DAEMON_SOCKET: socket || undefined, TERN_CONFIG_DIR: configDir || undefined },
  });
  if (!result.ok) return `Tern daemon is not reachable: ${result.out || `exit ${result.code}`}`;
}

// Live states from one Tern pane inventory; the error is kept for the legacy board field.
export function observer(project) {
  try {
    const view = inspect(project);
    return { view, live: (launch) => live(project, launch, view) };
  } catch (error) {
    return { error: error.message, live: (launch) => live(project, launch, undefined) };
  }
}

function tern(project, args) {
  const { socket, configDir: config } = connection(project);
  const result = sh([process.env.TP_TERN || "tern", ...args], undefined, undefined, {
    timeout: 8000,
    env: { TERN_DAEMON_SOCKET: socket || undefined, TERN_CONFIG_DIR: config || undefined, TERN_PANE: undefined, TERN_WINDOW_KEY: undefined },
  });
  if (!result.ok) throw new Error(`tern ${args[0]}: ${result.out}`);
  return result.stdout;
}

export function inspect(project) {
  const view = JSON.parse(tern(project, ["inspect", "--json"]));
  if (!Array.isArray(view.panes) || !Array.isArray(view.sessions)) throw new Error("Tern did not return pane inventory");
  return view;
}

const launchMarker = (id) => `tp-launch-${id}`;
const paneWords = (pane) => pane.args?.flatMap((arg) => arg.split(/[\s'"]+/)) ?? [];
const tabContains = (tab, block) => tab.blocks?.some(({ id }) => id === block);
const managedPane = (pane) => paneWords(pane).some((word) => /^(?:TP_LAUNCH=)?tp-launch-/.test(word));
const tabsIn = (view) => view.sessions.flatMap(({ tabs }) => tabs ?? []);

function tabFor(view, block) {
  return tabsIn(view).find((tab) => tabContains(tab, block));
}

function matching(view, id) {
  const marker = launchMarker(id);
  const panes = view.panes.filter((pane) => paneWords(pane).some((part) =>
    part === marker || part === `TP_LAUNCH=${marker}` || part.startsWith(`${marker}:`)));
  if (panes.length > 1 || panes.some((pane) => !Number.isSafeInteger(pane.pane) || pane.pane <= 0)) {
    throw new Error(`ambiguous Tern pane for ${marker}`);
  }
  return panes[0];
}

function stopped(location) {
  // No lock file means no agent ever held it; do not create one just to look.
  if (!lstatSync(join(location, ".agent.lock"), { throwIfNoEntry: false })) return true;
  try { return withLifecycleLock({ root: location }, () => true, ".agent.lock"); }
  catch (error) { if (error instanceof LifecycleBusy) return false; throw error; }
}

export function live(project, launch, view) {
  if (!launch) return { state: "unstarted" };
  if (!view) return { state: "unknown" };
  const pane = matching(view, launch.id);
  const location = panePath(project, launch.id);
  const state = readJson(join(location, "runtime.json"), {});
  if (!pane && !state.ended && !launch.confirmed) return { ...state, state: "uncertain" };
  if (!pane || pane.exited != null) {
    const ended = Boolean(state.ended || stopped(location));
    return { ...state, ended, state: state.state === "error" ? "error" : ended ? "exited" : "gone", block: pane?.pane };
  }
  const queued = promptFiles(join(location, "queue")).length;
  return {
    ...state, queued, block: pane.pane,
    state: state.ended ? (state.state === "error" ? "error" : "exited") : state.state === "idle" && queued ? "working" : state.state ?? "starting",
  };
}

export function sessionNames(project) {
  const suffix = `${project.slug}-${sha256(project.dir).slice(0, 10)}`;
  return [`tp-${suffix}`, `pp-${suffix}`];
}

export function dispatch(project, existing, record, options) {
  let view = inspect(project);
  if (existing) {
    const pane = matching(view, existing.id);
    if (pane) {
      const tab = existing.tab ?? (existing.confirmed ? undefined : tabFor(view, pane.pane)?.id);
      const found = { ...existing, confirmed: true, block: pane.pane, tab };
      record(found);
      return found;
    }
    throw new Error(`no pane for launch ${existing.id}; use restart after checking its status. The original launch was retained.`);
  }
  const [session, legacySession] = sessionNames(project);
  const existingSession = view.sessions.find((item) => item.name === session)
    ?? view.sessions.find((item) => item.name === legacySession);
  const profile = agentProfile(options.profile ?? "codex");
  const adapter = agentAdapter(profile, options.program, options.mode);
  const command = executable(process.env.TP_TERN || "tern");
  const { socket, configDir } = connection(project);
  const id = randomUUID();
  const location = panePath(project, id);
  const nativeConfig = join(location, "tern");
  const agent = launchMarker(id);
  mkdirSync(join(location, "queue"), { recursive: true, mode: 0o700 });
  mkdirSync(join(location, "sent"), { mode: 0o700 });
  mkdirSync(nativeConfig, { mode: 0o700 });
  const { previous, ...launchConfig } = options;
  if (previous) {
    for (const folder of ["queue", "sent"]) {
      const prior = panePath(project, previous.id, folder);
      for (const file of promptFiles(prior)) {
        if (file !== bootstrapFile) writeJson(join(location, folder, file), readJson(join(prior, file)), true);
      }
    }
  }
  const file = join(location, "launch.json");
  writeJson(file, { ...launchConfig, identity: dirIdentity(options.cwd), id, adapter, tern: { command, socket, configDir } }, true);
  writeJson(join(nativeConfig, "settings.json"), {
    agents: {
      custom: [{ id: agent, name: agentNames[profile], command: TP_LAUNCHER, args: ["--node", runner, file, launchMarker(id)] }],
      own_tools: [agent],
    },
  }, true);
  if (options.prompt) queuePrompt(location, options.prompt, "launch");
  const launch = { id, at: now(), confirmed: false, ui: "acp" };
  record(launch);
  const confirm = (block, tab) => {
    const confirmed = { ...launch, confirmed: true, block, ...(Number.isSafeInteger(tab) && tab > 0 && { tab }) };
    record(confirmed);
    const label = options.title.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100);
    try { tern(project, ["rename", String(block), label]); } catch {}
    return confirmed;
  };
  try {
    const result = JSON.parse(tern(project, [
      "new", existingSession ? "tab" : "session", existingSession?.name ?? session, "--json", "--keep-open", "--cwd", options.cwd,
      "--", "/usr/bin/env", `TERN_CONFIG_DIR=${nativeConfig}`,
      command, "acp", agent, ...(options.resume ? ["--resume", options.resume] : []),
    ]));
    if (!Number.isSafeInteger(result.block) || result.block <= 0) throw new Error("Tern did not return a block ID");
    return confirm(result.block, result.tab);
  } catch (error) {
    view = inspect(project);
    const pane = matching(view, id);
    if (!pane) throw new Error(`launch ${id} could not be confirmed: ${error.message}`, { cause: error });
    return confirm(pane.pane, tabFor(view, pane.pane)?.id);
  }
}

export function queue(project, launch, text, key = randomUUID(), view = inspect(project), { steer = false } = {}) {
  const status = live(project, launch, view);
  if (!["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`pane is ${status.state}; restart it before prompting`);
  queuePrompt(panePath(project, launch.id), text, key, { steer });
}

export function promptReceipt(location, key, { sentOnly = false } = {}) {
  const file = `${sha256(key)}.json`;
  if (!sentOnly) {
    const queued = readJson(join(location, "queue", file));
    if (queued) return queued;
  }
  return readJson(join(location, "sent", file));
}

export function queuePrompt(location, text, key, { steer = false } = {}) {
  const clean = text.trim();
  if (!clean || Buffer.byteLength(clean) > 128 * 1024 || clean.includes("\0")) throw new Error("prompt must be nonempty text under 128 KiB");
  const prior = promptReceipt(location, key);
  if (prior) {
    if (prior.text !== clean) throw new Error("prompt request ID already has different text");
    return;
  }
  writeJson(join(location, "queue", `${sha256(key)}.json`), { text: clean, at: Date.now(), ...(steer && { steer }) }, true);
}

export function claimPrompt(location, file) {
  renameSync(join(location, "queue", file), join(location, "sent", file));
}

export function nextPrompt(location, { steerOnly = false } = {}) {
  const queue = join(location, "queue");
  return promptFiles(queue)
    .map((file) => ({ file, ...readJson(join(queue, file), {}) }))
    .filter((item) => item.text && (!steerOnly || item.steer))
    .sort((first, second) => Number(second.file === bootstrapFile) - Number(first.file === bootstrapFile)
      || first.at - second.at || first.file.localeCompare(second.file))[0];
}

export function focus(project, launch) {
  const state = live(project, launch, inspect(project));
  if (!state.block) throw new Error(`pane is ${state.state}`);
  tern(project, ["focus", String(state.block)]);
  return state.block;
}

export function interrupt(project, launch) {
  const state = live(project, launch, inspect(project));
  if (!state.turn || !["working", "blocked"].includes(state.state)) throw new Error(`there is no active turn (${state.state})`);
  interruptTurn(panePath(project, launch.id), state.turn);
}

export function interruptTurn(location, turn) {
  writeJson(join(location, "interrupt.json"), { turn, at: now() });
}

function closeBlock(project, block) {
  let failure;
  try { tern(project, ["close", String(block)]); }
  catch (error) { failure = error; }
  const view = inspect(project);
  if (tabFor(view, block) || view.panes.some((pane) => pane.pane === block)) {
    throw failure ?? new Error(`Tern block ${block} is still open`);
  }
  return view;
}

function closeAttachments(project, launch, owner, layout, view) {
  const title = readJson(panePath(project, launch.id, "launch.json"))?.title;
  let tab = tabFor(layout, owner);
  if (!owner && launch.tab && title) {
    const names = sessionNames(project);
    tab = view.sessions.filter((session) => names.includes(session.name)).flatMap(({ tabs }) => tabs ?? [])
      .find((candidate) => candidate.id === launch.tab && candidate.name === title);
  }
  if (!tab) return view;
  const peers = tab.blocks.filter(({ id }) => id !== owner);
  const ownsTab = !peers.some(managedPane)
    && (launch.tab === undefined ? title && tab.name === title : tab.id === launch.tab);
  const attached = (pane) => pane.id !== owner && !managedPane(pane) && (ownsTab || (owner && pane.pip?.owner === owner));
  const targets = peers.filter(attached)
    .sort((first, second) => Number(Boolean(second.pip)) - Number(Boolean(first.pip)));
  for (const { id } of targets) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Tern returned an invalid attachment block ID");
    if (tabFor(view, id)?.id === tab.id) view = closeBlock(project, id);
  }
  if (tabsIn(view).find(({ id }) => id === tab.id)?.blocks.some(attached)) {
    throw new Error(`Tern tab ${tab.id} still has attached blocks. Retry thread resolve.`);
  }
  return view;
}

export function close(project, launch, { withAttachments = false } = {}) {
  if (!launch) return;
  const before = inspect(project);
  const state = live(project, launch, before);
  if (state.state === "uncertain") throw new Error("cannot close an unconfirmed launch");
  const location = panePath(project, launch.id);
  if (state.block && !state.ended && ["starting", "working", "blocked", "idle"].includes(state.state)) {
    writeJson(join(location, "shutdown.json"), { at: now() }, true);
    const delay = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < 50; attempt++) {
      if (readJson(join(location, "runtime.json"))?.ended) break;
      if (launch.ui === "acp" && stopped(location)) break;
      Atomics.wait(delay, 0, 0, 50);
    }
  }
  const view = inspect(project);
  const final = live(project, launch, view);
  if (!final.ended && !(launch.ui === "acp" && stopped(location))) {
    throw new Error("Agent stop could not be confirmed; retry after it exits");
  }
  if (withAttachments) {
    const remaining = closeAttachments(project, launch, final.block ?? state.block, final.block ? view : before, view);
    const primary = matching(remaining, launch.id);
    if (primary) closeBlock(project, primary.pane);
  } else if (final.block) tern(project, ["close", String(final.block)]);
}
