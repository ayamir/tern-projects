import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readJson, sha256, writeJson } from "../lib.ts";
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
  expectedDir: string;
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
  const mapping = readJson<WorkspaceMapping>(file);
  if (!mapping) return;
  const { workspaceId, state } = mapping;
  if (mapping.version !== 1 || mapping.rootHash !== scope.rootHash || mapping.slug !== project.slug ||
      mapping.socketPath !== scope.host.path || typeof mapping.server !== "string" || !/^\d+:\d+:\d+:\d+$/.test(mapping.server) ||
      typeof mapping.expectedDir !== "string" || !isAbsolute(mapping.expectedDir) ||
      typeof mapping.nonce !== "string" || !/^[a-f0-9]{24}$/.test(mapping.nonce) || typeof mapping.defaultLabel !== "string" ||
      !(state === "creating" ? workspaceId === undefined || isWorkspaceId(workspaceId) : state === "attached" && isWorkspaceId(workspaceId))) {
    throw new Error(`Invalid Herdr workspace mapping in ${file}`);
  }
  return mapping;
}

function registeredProjects(scope: Scope): Project[] {
  return listSlugs(scope.root).map((slug) => new Project(scope.root, slug));
}

function claims(projects: Project[], scope: Scope, id: string): WorkspaceMapping[] {
  return projects.flatMap((project) => {
    const mapping = readMapping(project, scope);
    return mapping?.server === scope.host.instance && mapping.workspaceId === id ? [mapping] : [];
  });
}

function workspaceDirectory(project: Project, repos: { path: string }[]): string {
  if (repos.length === 1) {
    try { return repoPath(repos[0].path); }
    catch { /* The registered repo may have been moved or removed. */ }
  }
  return realpathSync(project.dir);
}

async function recoverCreation(host: HerdrHost, mapping: WorkspaceMapping): Promise<Workspace> {
  const message = `Herdr workspace creation for ${mapping.slug} is unconfirmed. Inspect the workspace list, then retry to check the same creation intent.`;
  try {
    const candidates = (await workspaces(host)).filter((entry) => entry.label === temporaryLabel(mapping));
    if (candidates.length === 1 && !conflictsWithTokens(candidates[0], mapping)) return candidates[0];
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  throw new Error(message);
}

// A single lock for each root and endpoint also serializes checking other projects' claims.
// Project locks cover only durable writes, while the endpoint lock spans the Herdr requests.
export async function projectWorkspace(project: Project, host: HerdrHost): Promise<string> {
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
    if (mapping && mapping.server !== host.instance) {
      clear();
      mapping = undefined;
    }
    let shown: Workspace | undefined;
    if (mapping?.workspaceId) {
      shown = await workspace(host, mapping.workspaceId);
      if (!shown) {
        clear();
        mapping = undefined;
      }
    }
    if (!mapping) {
      mapping = {
        version: 1, rootHash: scope.rootHash, slug: project.slug, socketPath: host.path, server: host.instance,
        expectedDir: workspaceDirectory(project, settings.repos), nonce: randomBytes(12).toString("hex"),
        state: "creating", defaultLabel: label,
      };
      save(mapping);
      try { shown = await createWorkspace(host, temporaryLabel(mapping), mapping.expectedDir); }
      catch (error) {
        // A checked RPC error is a rejection. A missing receipt leaves the intent in place.
        if (error instanceof HerdrRpcError) {
          clear();
          throw error;
        }
      }
    }
    shown ??= await recoverCreation(host, mapping);
    const id = shown.id;
    if (claims(registeredProjects(scope), scope, id).some(({ slug }) => slug !== project.slug) || conflictsWithTokens(shown, mapping)) {
      throw new Error(`Herdr workspace ${id} is claimed by another project`);
    }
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
    let defaultLabel = claim.defaultLabel;
    if (isDefault(shown.label) && shown.label !== label) {
      await host.guarded(async (request) => {
        const live = await workspace(host, id);
        if (!live || !matchesTokens(live, claim)) throw new Error(`Herdr workspace ${id} changed during attach`);
        if (isDefault(live.label) && live.label !== label) {
          await renameWorkspace(request, id, label);
          defaultLabel = label;
        }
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
  const mapped = claims(projects, scope, id);
  const [claim] = mapped;
  if (mapped.length > 1 || conflictsWithTokens(shown, claim)) return;
  if (claim && matchesTokens(shown, claim)) return claim.slug;
  const inventory = (await panes(host)).filter((pane) => pane.workspace === id);
  const verified = projects.filter((project) => hasBoundView(project, host, inventory));
  if (verified.length === 1 && (!claim || verified[0].slug === claim.slug)) return verified[0].slug;
}
