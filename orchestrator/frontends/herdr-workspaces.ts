import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256, writeJson } from "../lib.ts";
import { listSlugs, Project, repoPath } from "../project.ts";
import { hasBoundView } from "./herdr-bindings.ts";
import {
  createWorkspace, herdrEndpointKey, HerdrRpcError, isWorkspaceId, panes, renameWorkspace, reportWorkspaceMetadata,
  workspace, workspaces, type HerdrHost,
} from "./herdr-host.ts";
import { inlineText } from "./tui-format.ts";
import { serialized } from "./view-bindings.ts";

interface WorkspaceMapping {
  version: 1;
  rootHash: string;
  slug: string;
  socketPath: string;
  server: string;
  workspaceId?: string;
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

const mappingDir = (project: Project) => project.path(".state", "herdr-workspaces");
const mappingFile = (project: Project, scope: Scope) => project.path(".state", "herdr-workspaces", scope.key + ".json");
const temporaryLabel = ({ slug, nonce }: WorkspaceMapping) => `TP ${slug} [${nonce}]`;
const tokens = ({ slug, rootHash, nonce }: WorkspaceMapping) => ({ tp_project: slug, tp_root: rootHash, tp_ref: nonce });
const projectTokenKeys = ["tp_project", "tp_root", "tp_ref"] as const;
const creationGraceMs = 30_000;

function matchesTokens(shown: Workspace, mapping: WorkspaceMapping): boolean {
  const expected = tokens(mapping);
  return projectTokenKeys.every((key) => shown.tokens[key] === expected[key]);
}

function conflictsWithTokens(shown: Workspace, mapping?: WorkspaceMapping): boolean {
  const expected = mapping && tokens(mapping);
  return projectTokenKeys.some((key) => shown.tokens[key] !== undefined && shown.tokens[key] !== expected?.[key]);
}

function readMapping(project: Project, scope: Scope): WorkspaceMapping | undefined {
  const file = mappingFile(project, scope);
  const message = `Invalid Herdr workspace mapping for ${project.slug} in ${file}`;
  let mapping: WorkspaceMapping;
  try { mapping = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(message, { cause: error });
  }
  if (!mapping) throw new Error(message);
  const { workspaceId, state } = mapping;
  if (mapping.version !== 1 || typeof mapping.rootHash !== "string" || !/^[a-f0-9]{64}$/.test(mapping.rootHash) || mapping.slug !== project.slug ||
      mapping.socketPath !== scope.host.path || typeof mapping.server !== "string" || !/^\d+:\d+:\d+:\d+$/.test(mapping.server) ||
      typeof mapping.expectedDir !== "string" || !isAbsolute(mapping.expectedDir) ||
      (mapping.createdAt !== undefined && (!Number.isSafeInteger(mapping.createdAt) || mapping.createdAt < 0)) ||
      typeof mapping.nonce !== "string" || !/^[a-f0-9]{24}$/.test(mapping.nonce) || typeof mapping.defaultLabel !== "string" ||
      !(state === "creating" ? workspaceId === undefined || isWorkspaceId(workspaceId) : state === "attached" && isWorkspaceId(workspaceId))) {
    throw new Error(message);
  }
  if (mapping.rootHash === scope.rootHash && mapping.server === scope.host.instance) return mapping;
}

function registeredProjects(scope: Scope): Project[] {
  return listSlugs(scope.root).map((slug) => new Project(scope.root, slug));
}

function claims(projects: Project[], scope: Scope, id: string) {
  const mapped: WorkspaceMapping[] = [], invalid: Project[] = [];
  for (const project of projects) {
    try {
      const mapping = readMapping(project, scope);
      if (mapping?.workspaceId === id) mapped.push(mapping);
    } catch { invalid.push(project); }
  }
  return { mapped, invalid };
}

function invalidMappings(projects: Project[], scope: Scope): string {
  return `Cannot verify workspace mapping for ${projects.map((project) => `${project.slug} (${mappingFile(project, scope)})`).join(", ")}`;
}

function workspaceDirectory(project: Project, repos: { path: string }[]): string {
  if (repos.length === 1) {
    try { return repoPath(repos[0].path); }
    catch { /* The registered repo may have been moved or removed. */ }
  }
  return realpathSync(project.dir);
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

// A single lock for each root and endpoint also serializes checking other projects' claims.
// Project locks cover only durable writes, while the endpoint lock spans the Herdr requests.
export async function projectWorkspace(project: Project, host: HerdrHost, now = Date.now): Promise<string> {
  const scope = scopeFor(project.root, host);
  const file = mappingFile(project, scope);
  const save = (mapping: WorkspaceMapping) => project.lock(() => {
    mkdirSync(mappingDir(project), { recursive: true, mode: 0o700 });
    writeJson(file, mapping, true);
  });
  const clear = () => project.lock(() => rmSync(file, { force: true }));
  return serialized(scope.root, async () => {
    const { settings } = project.read();
    const label = `${inlineText(project.displayName(settings)).toWellFormed() || project.slug} [${project.slug}]`;
    let mapping = readMapping(project, scope);
    let shown: Workspace | undefined;
    let created = false;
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
        version: 1, rootHash: scope.rootHash, slug: project.slug, socketPath: host.path, server: host.instance,
        expectedDir: workspaceDirectory(project, settings.repos), nonce: randomBytes(12).toString("hex"),
        createdAt: now(), state: "creating", defaultLabel: label,
      };
      save(mapping);
      try {
        shown = await createWorkspace(host, temporaryLabel(mapping), mapping.expectedDir);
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
    const { mapped, invalid } = claims(registeredProjects(scope).filter(({ slug }) => slug !== project.slug), scope, id);
    if (mapped.length) {
      throw new Error(`Herdr workspace ${id} is claimed by another project (${mapped.map(({ slug }) => slug).join(", ")})`);
    }
    if (conflictsWithTokens(shown, mapping)) throw new Error(`Herdr workspace ${id} has conflicting TP metadata for ${project.slug}`);
    // A fresh create receipt or complete matching metadata establishes ownership on this server.
    if (invalid.length && !created && !matchesTokens(shown, mapping)) throw new Error(invalidMappings(invalid, scope));
    if (!mapping.workspaceId) {
      mapping = { ...mapping, workspaceId: id };
      save(mapping);
    }
    const claim = mapping;
    if (!matchesTokens(shown, claim)) {
      await host.guarded(async (request) => {
        const live = await workspace(host, id);
        if (!live || conflictsWithTokens(live, claim) || (claim.state === "attached" &&
            !hasBoundView(project, host, (await panes(host)).filter((pane) => pane.workspace === id)))) {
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
    if (claim.state !== "attached" || defaultLabel !== claim.defaultLabel) save({ ...claim, state: "attached", defaultLabel });
    return id;
  }, `.herdr-workspaces-${scope.key}.lock`);
}

export async function workspaceProject(root: string, host: HerdrHost, id: string): Promise<string | undefined> {
  const scope = scopeFor(root, host);
  const found = (await workspaces(host)).filter((entry) => entry.id === id);
  if (found.length !== 1) return;
  const [shown] = found;
  const projects = registeredProjects(scope);
  const { mapped, invalid } = claims(projects, scope, id);
  const [claim] = mapped;
  if (mapped.length > 1) throw new Error(`Herdr workspace ${id} is claimed by multiple projects (${mapped.map(({ slug }) => slug).join(", ")})`);
  if (claim && matchesTokens(shown, claim)) return claim.slug;
  if (conflictsWithTokens(shown, claim)) {
    const damaged = invalid.find(({ slug }) => shown.tokens.tp_root === scope.rootHash && shown.tokens.tp_project === slug);
    if (damaged) throw new Error(invalidMappings([damaged], scope));
    if (claim) throw new Error(`Herdr workspace ${id} has conflicting TP metadata for ${claim.slug}`);
    return;
  }
  const inventory = (await panes(host)).filter((pane) => pane.workspace === id);
  const verified: Project[] = [], errors: string[] = [];
  if (invalid.length) errors.push(invalidMappings(invalid, scope));
  for (const project of projects) {
    try {
      if (hasBoundView(project, host, inventory)) verified.push(project);
    } catch (error) {
      errors.push(`Cannot verify Herdr view binding for ${project.slug}: ${(error as Error).message}`);
    }
  }
  if (verified.length === 1 && (!claim || verified[0].slug === claim.slug)) return verified[0].slug;
  if (errors.length) throw new Error(errors.join(" · "));
}
