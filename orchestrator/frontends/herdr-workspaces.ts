import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { sha256, writeJson } from "../lib.ts";
import { listSlugs, Project } from "../project.ts";
import { canonicalDirectory, names, problem } from "../reclamation/directory.ts";
import { live, owns } from "../runs.ts";
import { idPattern, load } from "../thread-records.ts";
import type { DirectoryCleanup } from "../types.ts";
import { hasBoundView } from "./herdr-bindings.ts";
import {
  agents, canonicalSocket, closePane, closeWorkspace, createWorkspace, getPane, herdrEndpointKey, HerdrRpcError, hostAt,
  idleShell, isWorkspaceId, moveWorkspace, paneAddress, panes, renameWorkspace, reportWorkspaceMetadata, samePane, tabInfo,
  workspace, workspaces, type HerdrHost, type PaneAddress,
} from "./herdr-host.ts";
import { herdrSocket } from "./herdr-settings.ts";
import { inlineText } from "./tui-format.ts";
import { serialized } from "./view-bindings.ts";

interface WorkspaceMapping {
  version: 1;
  rootHash: string;
  slug: string;
  owner?: string; // Absent in older Home mappings.
  socketPath: string;
  server: string;
  workspaceId?: string;
  rootPane?: PaneAddress;
  // Initial shell directory at creation time, retained for diagnostics.
  expectedDir: string;
  createdAt?: number;
  nonce: string;
  state: "creating" | "attached";
  defaultLabel: string;
}

function scopeFor(root: string, host: HerdrHost) {
  const canonicalRoot = realpathSync(root);
  return { root: canonicalRoot, rootHash: sha256(canonicalRoot), key: herdrEndpointKey(host.path), host };
}
type Scope = ReturnType<typeof scopeFor>;
type Workspace = NonNullable<Awaited<ReturnType<typeof workspace>>>;

export const HOME_MARK = "\u2800";
const homeOwner = "coordinator";
const workspaceOwner = (mapping: WorkspaceMapping) => mapping.owner ?? homeOwner;
const mappingDir = (project: Project) => project.path(".state", "herdr-workspaces");
const mappingFile = (project: Project, key: string, owner: string) =>
  project.path(".state", "herdr-workspaces", key + (owner === homeOwner ? "" : "." + owner) + ".json");
const temporaryLabel = (mapping: WorkspaceMapping) =>
  `TP ${mapping.slug}${workspaceOwner(mapping) === homeOwner ? "" : "/" + mapping.owner} [${mapping.nonce}]`;
function tokens(mapping: WorkspaceMapping) {
  const owner = workspaceOwner(mapping);
  return {
    tp_project: mapping.slug, tp_root: mapping.rootHash, tp_ref: mapping.nonce,
    ...(owner !== homeOwner && { tp_owner: owner }),
  };
}
const projectTokenKeys = ["tp_project", "tp_root", "tp_ref", "tp_owner"] as const;
const creationGraceMs = 30_000;

function matchesTokens(shown: Workspace, mapping: WorkspaceMapping): boolean {
  const expected = tokens(mapping);
  return projectTokenKeys.every((key) => shown.tokens[key] === expected[key]);
}

function conflictsWithTokens(shown: Workspace, mapping?: WorkspaceMapping): boolean {
  const expected = mapping && tokens(mapping);
  return projectTokenKeys.some((key) => shown.tokens[key] !== undefined && shown.tokens[key] !== expected?.[key]);
}

function readClaim(project: Project, key: string, owner: string): WorkspaceMapping | undefined {
  const file = mappingFile(project, key, owner);
  const message = `Invalid Herdr workspace mapping for ${project.slug} in ${file}`;
  let mapping: WorkspaceMapping;
  try {
    if (!lstatSync(file).isFile()) throw new Error("mapping is not a regular file");
    mapping = JSON.parse(readFileSync(file, "utf8"));
    if (herdrEndpointKey(herdrSocket(mapping?.socketPath)) !== key) throw new Error("socket does not match the mapping key");
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(message, { cause: error });
  }
  const { workspaceId, state, rootPane } = mapping;
  if (mapping.version !== 1 || typeof mapping.rootHash !== "string" || !/^[a-f0-9]{64}$/.test(mapping.rootHash) || mapping.slug !== project.slug ||
      (mapping.owner === undefined ? owner !== homeOwner : mapping.owner !== owner) ||
      typeof mapping.server !== "string" || !/^\d+:\d+:\d+:\d+$/.test(mapping.server) ||
      typeof mapping.expectedDir !== "string" || !isAbsolute(mapping.expectedDir) ||
      (mapping.createdAt !== undefined && (!Number.isSafeInteger(mapping.createdAt) || mapping.createdAt < 0)) ||
      typeof mapping.nonce !== "string" || !/^[a-f0-9]{24}$/.test(mapping.nonce) || typeof mapping.defaultLabel !== "string" ||
      !(state === "creating" ? workspaceId === undefined || isWorkspaceId(workspaceId) : state === "attached" && isWorkspaceId(workspaceId))) {
    throw new Error(message);
  }
  if (rootPane !== undefined) {
    try {
      const address = paneAddress({ pane_id: rootPane.pane, terminal_id: rootPane.terminal, workspace_id: rootPane.workspace, tab_id: rootPane.tab });
      if (owner === homeOwner || address.workspace !== workspaceId) throw new Error("invalid initial pane");
    } catch (error) { throw new Error(message, { cause: error }); }
  }
  return mapping;
}

function readMapping(project: Project, scope: Scope, owner: string): WorkspaceMapping | undefined {
  const mapping = readClaim(project, scope.key, owner);
  if (mapping?.socketPath === scope.host.path && mapping.rootHash === scope.rootHash && mapping.server === scope.host.instance) return mapping;
}

function registeredProjects(scope: Scope): Project[] {
  return listSlugs(scope.root).map((slug) => new Project(scope.root, slug));
}

function mappingOwners(project: Project, scope: Scope): string[] {
  try {
    const prefix = scope.key + ".";
    const threads = readdirSync(mappingDir(project)).filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
      .map((file) => file.slice(prefix.length, -5)).filter((owner) => idPattern.test(owner));
    return [homeOwner, ...threads];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [homeOwner];
    throw error;
  }
}

function inventory(scope: Scope) {
  const mapped: WorkspaceMapping[] = [], invalid: { slug: string; file: string }[] = [];
  for (const project of registeredProjects(scope)) {
    let owners: string[];
    try { owners = mappingOwners(project, scope); }
    catch { invalid.push({ slug: project.slug, file: mappingDir(project) }); continue; }
    for (const owner of owners) {
      try {
        const mapping = readMapping(project, scope, owner);
        if (mapping?.workspaceId) mapped.push(mapping);
      } catch { invalid.push({ slug: project.slug, file: mappingFile(project, scope.key, owner) }); }
    }
  }
  return { mapped, invalid };
}

function invalidMappings(invalid: ReturnType<typeof inventory>["invalid"]): string {
  return `Cannot verify workspace mapping for ${invalid.map(({ slug, file }) => `${slug} (${file})`).join(", ")}`;
}

function unconfirmedCreation(mapping: WorkspaceMapping, file: string, detail: string, cause?: unknown): Error {
  return new Error(
    `Herdr workspace creation for ${mapping.slug} is unconfirmed. ${detail} Check the temporary label ${temporaryLabel(mapping)} and mapping file ${file}.`,
    { cause },
  );
}

async function recoverCreation(host: HerdrHost, mapping: WorkspaceMapping, file: string): Promise<Workspace | undefined> {
  let candidates: Workspace[];
  try {
    candidates = (await workspaces(host)).filter((entry) => entry.label === temporaryLabel(mapping));
  } catch (error) {
    throw unconfirmedCreation(mapping, file, "Workspace inventory failed.", error);
  }
  if (candidates.length > 1) throw unconfirmedCreation(mapping, file, "Multiple workspaces have the temporary label.");
  const [found] = candidates;
  if (found && conflictsWithTokens(found, mapping)) {
    throw unconfirmedCreation(mapping, file, "The workspace with the temporary label has conflicting TP metadata.");
  }
  return found;
}

// The endpoint lock covers choosing a Workspace and mounting a view there,
// so a concurrent TP attach cannot race the empty Workspace check.
export function withWorkspaceLock<T>(project: Project, host: HerdrHost, action: () => Promise<T>, wait?: number): Promise<T> {
  const scope = scopeFor(project.root, host);
  return serialized(scope.root, action, `.herdr-workspaces-${scope.key}.lock`, wait);
}

interface ThreadWorkspace { id: string; cwd: string; label: string }

const defaultLabelFor = (project: Project, thread?: ThreadWorkspace) =>
  thread?.label ?? `${inlineText(project.displayName()).toWellFormed() || project.slug} [${project.slug}]${HOME_MARK}`;

// Called under the endpoint lock for a verified, reused view.
export async function syncWorkspaceLabel(project: Project, host: HerdrHost, id: string, thread?: ThreadWorkspace): Promise<void> {
  const scope = scopeFor(project.root, host), owner = thread?.id ?? homeOwner;
  const mapping = readMapping(project, scope, owner);
  if (mapping?.state !== "attached" || mapping.workspaceId !== id) return;
  const label = defaultLabelFor(project, thread);
  if (label === mapping.defaultLabel) return;
  await host.guarded(async (request) => {
    const shown = await workspace(host, id);
    if (!shown || shown.label !== mapping.defaultLabel || !matchesTokens(shown, mapping)) return;
    await renameWorkspace(request, id, label);
    project.lock(() => writeJson(mappingFile(project, scope.key, owner), { ...mapping, defaultLabel: label }, true));
  });
}

// Called with the endpoint lock held. Project locks cover only durable writes.
export async function ensureWorkspace(project: Project, host: HerdrHost, thread?: ThreadWorkspace, now = Date.now) {
  const scope = scopeFor(project.root, host);
  const owner = thread?.id ?? homeOwner;
  if (thread && !idPattern.test(owner)) throw new Error("invalid Herdr thread workspace owner");
  const file = mappingFile(project, scope.key, owner);
  const save = (mapping: WorkspaceMapping) => project.lock(() => {
    mkdirSync(mappingDir(project), { recursive: true, mode: 0o700 });
    writeJson(file, mapping, true);
  });
  const clear = () => project.lock(() => rmSync(file, { force: true }));
  const label = defaultLabelFor(project, thread);
  let mapping = readMapping(project, scope, owner);
  if (thread && mapping?.expectedDir !== thread.cwd) mapping = undefined;
  let shown: Workspace | undefined;
  let created = false;
  let initialPane: PaneAddress | undefined;
  if (mapping?.workspaceId) {
    shown = await workspace(host, mapping.workspaceId);
  } else if (mapping) {
    const checkedAt = now();
    const createdAt = Math.min(mapping.createdAt ?? checkedAt, checkedAt);
    if (mapping.createdAt !== createdAt) {
      // Start the grace period again if the wall clock moved backwards.
      mapping = { ...mapping, createdAt };
      save(mapping);
    }
    shown = await recoverCreation(host, mapping, file);
    if (!shown && checkedAt - createdAt < creationGraceMs) {
      throw unconfirmedCreation(mapping, file, "Retry after the 30-second grace period.");
    }
  }
  if (!mapping || !shown) {
    mapping = {
      version: 1, rootHash: scope.rootHash, slug: project.slug, owner, socketPath: host.path, server: host.instance,
      expectedDir: thread?.cwd ?? realpathSync(project.dir), nonce: randomBytes(12).toString("hex"),
      createdAt: now(), state: "creating", defaultLabel: label,
    };
    save(mapping);
    try {
      const receipt = await createWorkspace(host, temporaryLabel(mapping), mapping.expectedDir);
      shown = receipt;
      initialPane = thread && receipt.rootPane;
      created = true;
    } catch (error) {
      // A checked RPC error is a rejection. A missing receipt leaves the intent in place.
      if (error instanceof HerdrRpcError) {
        clear();
        throw error;
      }
      shown = await recoverCreation(host, mapping, file);
      if (!shown) throw unconfirmedCreation(mapping, file, "Retry after the 30-second grace period.", error);
    }
  }
  const id = shown.id;
  const { mapped, invalid } = inventory(scope);
  const competing = mapped.filter((entry) => entry.workspaceId === id &&
    (entry.slug !== project.slug || workspaceOwner(entry) !== owner));
  if (competing.length) {
    throw new Error(`Herdr workspace ${id} is claimed by another project or owner (${competing.map((entry) => `${entry.slug}/${workspaceOwner(entry)}`).join(", ")})`);
  }
  if (conflictsWithTokens(shown, mapping)) throw new Error(`Herdr workspace ${id} has conflicting TP metadata for ${project.slug}`);
  // A fresh create receipt or complete matching metadata establishes ownership on this server.
  if (invalid.length && !created && !matchesTokens(shown, mapping)) throw new Error(invalidMappings(invalid));
  if (!mapping.workspaceId) {
    mapping = { ...mapping, owner, workspaceId: id, ...(initialPane && { rootPane: initialPane }) };
    save(mapping);
  }
  const claim = mapping;
  if (!matchesTokens(shown, claim)) {
    await host.guarded(async (request) => {
      const live = await workspace(host, id);
      if (!live || conflictsWithTokens(live, claim) || (claim.state === "attached" &&
          !(owner === homeOwner && hasBoundView(project, host, (await panes(host)).filter((pane) => pane.workspace === id))))) {
        throw new Error(`Herdr workspace ${id} has no verified TP ownership for ${project.slug}`);
      }
      await reportWorkspaceMetadata(request, id, tokens(claim));
    });
  }
  const isDefault = (value: string) => value === claim.defaultLabel || (claim.state === "creating" && value === temporaryLabel(claim));
  let defaultLabel = shown.label === label ? label : claim.defaultLabel;
  if (isDefault(shown.label) && shown.label !== label) {
    await host.guarded(async (request) => {
      const live = await workspace(host, id);
      if (!live || !matchesTokens(live, claim)) throw new Error(`Herdr workspace ${id} changed during attach`);
      if (live.label !== label && !isDefault(live.label)) return;
      if (live.label !== label) await renameWorkspace(request, id, label);
      defaultLabel = label;
    });
  }
  if (claim.state !== "attached" || defaultLabel !== claim.defaultLabel || claim.owner === undefined) {
    save({ ...claim, owner, state: "attached", defaultLabel });
  }
  return { id, initialPane };
}

export function projectWorkspace(project: Project, host: HerdrHost, now = Date.now): Promise<string> {
  return withWorkspaceLock(project, host, async () => {
    const { id } = await ensureWorkspace(project, host, undefined, now);
    await sortWorkspaces(project.root, host);
    return id;
  });
}

function activeMapping(scope: Scope, mapping: WorkspaceMapping): boolean {
  const owner = workspaceOwner(mapping);
  if (owner === homeOwner) return true;
  const project = new Project(scope.root, mapping.slug);
  try {
    const thread = load(project, owner);
    return thread.status === "open" && owns(thread.launch) &&
      ["starting", "working", "blocked", "idle"].includes(live(project, thread.launch).state);
  } catch { return false; }
}

// Keep a longest subsequence already in the desired order. Every other Space
// must move at least once, and inserting backwards before its successor moves it once.
function workspaceAnchors(current: string[], wanted: string[]): Set<string> {
  const positions = new Map(wanted.map((id, index) => [id, index]));
  const lengths = current.map(() => 1), previous = current.map(() => -1);
  let longest = -1;
  for (let i = 0; i < current.length; i++) {
    for (let j = 0; j < i; j++) {
      if (positions.get(current[j])! < positions.get(current[i])! && lengths[j] + 1 > lengths[i]) {
        lengths[i] = lengths[j] + 1;
        previous[i] = j;
      }
    }
    if (longest < 0 || lengths[i] > lengths[longest]) longest = i;
  }
  const anchors = new Set<string>();
  for (let i = longest; i >= 0; i = previous[i]) anchors.add(current[i]);
  return anchors;
}

// Called with the endpoint lock held. A concurrently edited sidebar can be
// reconciled on the next operation.
export async function sortWorkspaces(root: string, host: HerdrHost): Promise<void> {
  try {
    const scope = scopeFor(root, host);
    const shown = await workspaces(host);
    const current = shown.map(({ id }) => id);
    if (new Set(current).size !== current.length) return;
    const { mapped } = inventory(scope);
    const managed: { id: string; mapping: WorkspaceMapping }[] = [];
    for (const entry of shown) {
      const claims = mapped.filter(({ workspaceId }) => workspaceId === entry.id);
      const [mapping] = claims;
      if (claims.length === 1 && mapping.state === "attached" && matchesTokens(entry, mapping) && activeMapping(scope, mapping)) {
        managed.push({ id: entry.id, mapping });
      }
    }
    managed.sort((a, b) => a.mapping.slug.localeCompare(b.mapping.slug, "en") ||
      workspaceOwner(a.mapping).localeCompare(workspaceOwner(b.mapping), "en", { numeric: true }));
    const wanted = managed.map(({ id }) => id);
    const managedIds = new Set(wanted);
    wanted.push(...current.filter((id) => !managedIds.has(id)));
    const anchors = workspaceAnchors(current, wanted);
    for (let i = wanted.length - 1; i >= 0; i--) {
      const id = wanted[i];
      if (anchors.has(id)) continue;
      const at = current.indexOf(id);
      // Herdr indexes the slot before removing the moved Workspace.
      const insert = i + 1 < wanted.length ? current.indexOf(wanted[i + 1]) : current.length;
      const after = await moveWorkspace(host, id, insert);
      current.splice(at, 1);
      current.splice(insert - Number(at < insert), 0, id);
      if (after.length !== current.length || after.some((entry, index) => entry.id !== current[index])) return;
    }
  } catch { /* Sidebar order is best effort. */ }
}

export async function closeInitialShell(host: HerdrHost, initial: PaneAddress, view: PaneAddress): Promise<void> {
  if (initial.workspace !== view.workspace || initial.pane === view.pane || initial.terminal === view.terminal || initial.tab === view.tab) return;
  const untouched = async () => {
    const pane = await getPane(host, initial.pane);
    return pane && samePane(initial, pane) && pane.revision === 0 && pane.focused === false && !pane.label &&
      (await tabInfo(host, initial)).paneCount === 1;
  };
  const deadline = performance.now() + 1_500;
  try {
    for (;;) {
      const initializing = await host.guarded(async (request) => {
        if (!await untouched() || !(await panes(host)).some((pane) => samePane(pane, view))) return false;
        if (!await idleShell(host, initial)) return true;
        if (await untouched()) await closePane(request, initial);
        return false;
      });
      const remaining = deadline - performance.now();
      if (!initializing || remaining <= 0) return;
      await sleep(Math.min(remaining, 150));
    }
  } catch { /* Keep the initial shell if it cannot be verified or closed. */ }
}

async function pruneMappedWorkspace(scope: Scope, mapping: WorkspaceMapping, id: string, preview: boolean): Promise<boolean> {
  const { host } = scope;
  return host.guarded(async (request) => {
    const shown = await workspace(host, id);
    // Herdr can remove the Workspace when its last pane closes.
    if (!shown) return true;
    if (mapping.state !== "attached") return false;
    const { mapped } = inventory(scope);
    if (!matchesTokens(shown, mapping) || mapped.filter(({ workspaceId }) => workspaceId === id).length !== 1) return false;
    const remaining = (await panes(host)).filter((pane) => pane.workspace === id);
    if (shown.paneCount !== remaining.length || shown.tabCount !== remaining.length || remaining.length > 1) return false;
    const [shell] = remaining;
    // Never close a user's added pane, even when it is an idle shell.
    if (shell && (!mapping.rootPane || !samePane(shell, mapping.rootPane))) return false;
    if ((await agents(host)).some((agent) => agent.workspace === id)) return false;
    if (shell && !await idleShell(host, shell)) return false;
    const [checked, latestPanes] = await Promise.all([workspace(host, id), panes(host)]);
    if (!checked) return true;
    if (!matchesTokens(checked, mapping) || checked.paneCount !== shown.paneCount || checked.tabCount !== shown.tabCount) return false;
    const latest = latestPanes.filter((pane) => pane.workspace === id);
    if (latest.length !== remaining.length || (shell && !samePane(shell, latest[0]))) return false;
    if (preview) return true;
    try { await closeWorkspace(request, id); }
    catch { /* Reconcile a lost close receipt against the same server. */ }
    return !await workspace(host, id);
  });
}

export async function pruneThreadWorkspace(project: Project, host: HerdrHost, owner: string, id: string, wait?: number): Promise<void> {
  if (!idPattern.test(owner)) return;
  try {
    await withWorkspaceLock(project, host, async () => {
      const scope = scopeFor(project.root, host);
      const mapping = readMapping(project, scope, owner);
      if (mapping?.workspaceId !== id || mapping.state !== "attached") return;
      if (await pruneMappedWorkspace(scope, mapping, id, false)) {
        project.lock(() => rmSync(mappingFile(project, scope.key, owner), { force: true }));
      }
      await sortWorkspaces(project.root, host);
    }, wait);
  } catch { /* The TP view detached. Keep any Workspace with uncertain ownership or contents. */ }
}

export async function sweepResolvedThreadWorkspaces(project: Project, { preview = false, only }: { preview?: boolean; only?: string } = {}) {
  const results: (DirectoryCleanup & { thread?: string })[] = [];
  let files: string[];
  try { files = names(mappingDir(project)); }
  catch (error) { return [{ path: mappingDir(project), blocked: problem(error) }]; }
  for (const file of files) {
    const match = /^([a-f0-9]{16})\.(t-\d{4,})\.json$/.exec(file);
    if (!match) continue;
    const [, key, thread] = match;
    if (only && thread !== only) continue;
    const path = mappingFile(project, key, thread);
    try {
      if (load(project, thread).status !== "resolved") continue;
      const claim = readClaim(project, key, thread);
      if (!claim) continue;
      if (canonicalSocket(claim.socketPath) !== claim.socketPath) throw new Error("Herdr socket path changed");
      const host = hostAt(claim.socketPath), scope = scopeFor(project.root, host);
      const sweep = async () => {
        const current = readClaim(project, key, thread);
        if (!current || load(project, thread).status !== "resolved") return;
        if (current.socketPath !== host.path || current.rootHash !== scope.rootHash) throw new Error("Herdr workspace mapping has a different owner");
        const gone = current.server !== host.instance ||
          (current.workspaceId && await pruneMappedWorkspace(scope, current, current.workspaceId, preview));
        if (!gone) throw new Error("Herdr Workspace still has panes, processes or unconfirmed ownership");
        if (!preview) project.lock(() => {
          if (!canonicalDirectory(mappingDir(project)) || !isDeepStrictEqual(readClaim(project, key, thread), current)) {
            throw new Error("Herdr workspace mapping changed during cleanup");
          }
          rmSync(path);
        });
        results.push({ path, thread });
      };
      if (preview) await sweep();
      else await withWorkspaceLock(project, host, sweep);
    } catch (error) { results.push({ path, thread, blocked: problem(error) }); }
  }
  return results;
}

export async function workspaceProject(root: string, host: HerdrHost, id: string): Promise<string | undefined> {
  const scope = scopeFor(root, host);
  const found = (await workspaces(host)).filter((entry) => entry.id === id);
  if (found.length !== 1) return;
  const [shown] = found;
  const projects = registeredProjects(scope);
  const { mapped, invalid } = inventory(scope);
  const claims = mapped.filter(({ workspaceId }) => workspaceId === id);
  const [claim] = claims;
  if (claims.length > 1) {
    throw new Error(`Herdr workspace ${id} is claimed by multiple project mappings (${claims.map((entry) => `${entry.slug}/${workspaceOwner(entry)}`).join(", ")})`);
  }
  if (claim && matchesTokens(shown, claim)) return claim.slug;
  if (conflictsWithTokens(shown, claim)) {
    const damaged = invalid.find(({ slug }) => shown.tokens.tp_root === scope.rootHash && shown.tokens.tp_project === slug);
    if (damaged) throw new Error(invalidMappings([damaged]));
    if (claim) throw new Error(`Herdr workspace ${id} has conflicting TP metadata for ${claim.slug}`);
    return;
  }
  const shownPanes = (await panes(host)).filter((pane) => pane.workspace === id);
  const verified: Project[] = [], errors: string[] = [];
  if (invalid.length) errors.push(invalidMappings(invalid));
  for (const project of projects) {
    try {
      if (hasBoundView(project, host, shownPanes)) verified.push(project);
    } catch (error) {
      errors.push(`Cannot verify Herdr view binding for ${project.slug}: ${(error as Error).message}`);
    }
  }
  if (verified.length === 1 && (!claim || verified[0].slug === claim.slug)) return verified[0].slug;
  if (errors.length) throw new Error(errors.join(" · "));
}
