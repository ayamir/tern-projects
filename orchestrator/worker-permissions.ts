import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { sha256 } from "./lib.ts";
import { repoIds, repoPath, type RepoEntry } from "./project.ts";
import type { Capabilities, Capability, Grant, GrantResource, LaunchConfig, LaunchGrants } from "./types.ts";

// The project settings the resolver reads: PROJECT.md front matter with its [[resources]] and [[workflows]].
export interface WorkerSettings {
  repos?: RepoEntry[];
  [key: string]: unknown;
}

// What a thread asks for.
export interface GrantRequest {
  repo?: string;
  lark?: boolean;
  browser?: boolean;
  docker?: boolean;
  agent_settings?: { agent?: string };
}

interface ResourceDeclaration {
  id: string;
  kind: string;
  repo?: string;
  slot?: string;
  instance?: string;
  workspace?: string;
  description?: string;
}

interface WorkflowDeclaration {
  id: string;
  repo: string;
  capability?: string;
  inputs?: string[];
  description?: string;
}

type Problem = { problem: string };
type Found = { path: string; index: number };

// Host policy. Projects select from these capability, resource and workflow types only; they
// cannot add host commands or raw Safehouse rules. Bump a revision when its launch changes.
export const GRANT_POLICY = 1;
const CAPABILITIES: Capability[] = ["lark", "browser", "internalSsh", "testRuntime", "hostTest", "docker", "ideTest", "releasePackaging"];
const REVISIONS = { browser: 4, testRuntime: 4, ideTest: 6, releasePackaging: 2 };
const VERSION_FLAGS: Partial<Record<Capability, keyof LaunchGrants>> = { browser: "browserRuntimeVersion", testRuntime: "testRuntimeVersion", ideTest: "ideRuntimeVersion", releasePackaging: "releasePackagingVersion" };
const RESOURCE_KINDS = ["git-objects-read", "git-checkout-read", "colima-docker", "colima-release"];
const FIELDS: Record<string, string[]> = {
  resources: ["id", "kind", "repo", "slot", "description"], workflows: ["id", "repo", "capability", "inputs", "description"],
  "colima-docker": ["id", "kind", "instance", "description"],
  // A Colima instance whose only host mount is the release workspace root.
  "colima-release": ["id", "kind", "instance", "workspace", "description"],
};
// A Colima profile name that stays one path component inside ~/.colima and one Seatbelt string.
export const dockerInstanceName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const LEGACY_DOCKER = "chipos-linux-x64";
// `open` names the kind of any number of extra inputs, each in the slot its resource names.
const WORKFLOWS: Record<string, { flag: "ideTest" | "releasePackaging"; setting: string; slots: Record<string, string>; open?: string }> = {
  "ide-test": { flag: "ideTest", setting: "ide_test_runtime", slots: { gateway: "git-objects-read" } },
  "release-packaging": {
    flag: "releasePackaging", setting: "release_packaging", slots: { instance: "colima-release" }, open: "git-checkout-read",
  },
};
// A slot becomes part of an environment variable name such as TP_RELEASE_CLI_TUI_REPO.
const openSlot = /^[a-z][a-z0-9-]{0,31}$/;

function declarations(settings: WorkerSettings): { resources: ResourceDeclaration[]; workflows: WorkflowDeclaration[] } {
  const table = <T,>(name: "resources" | "workflows"): T[] => {
    const list = settings[name] ?? [];
    if (!Array.isArray(list)) throw new Error(`[[${name}]] must be a list of tables`);
    const seen = new Set<string>();
    for (const item of list as Record<string, unknown>[]) {
      const where = `[[${name}]] ${typeof item?.id === "string" ? item.id : ""}`.trimEnd();
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} must be a table`);
      const docker = name === "resources" && ["colima-docker", "colima-release"].includes(item.kind as string);
      const extra = Object.keys(item).find((key) => !FIELDS[docker ? item.kind as string : name].includes(key));
      if (extra) throw new Error(`${where}: unsupported field ${extra}; project files can only reference host-implemented resources and workflows`);
      if (typeof item.id !== "string" || !item.id) throw new Error(`${where}: id is required`);
      if (seen.has(item.id)) throw new Error(`${where}: duplicate id`);
      seen.add(item.id);
      if (docker) {
        if (typeof item.instance !== "string" || !dockerInstanceName.test(item.instance)) {
          throw new Error(`${where}: instance must be a Colima profile name of letters, digits, - and _`);
        }
        if (item.kind === "colima-release" && (typeof item.workspace !== "string" || !isAbsolute(item.workspace) || /[\x00-\x1f\x7f:]/.test(item.workspace))) {
          throw new Error(`${where}: workspace must be an absolute path without colons or control characters`);
        }
      } else if (typeof item.repo !== "string" || !item.repo) throw new Error(`${where}: repo must name a registered repository ID`);
    }
    return list as T[];
  };
  const resources = table<ResourceDeclaration>("resources");
  for (const resource of resources) {
    if (!RESOURCE_KINDS.includes(resource.kind)) {
      throw new Error(`[[resources]] ${resource.id}: unsupported kind ${resource.kind}; the host implements ${RESOURCE_KINDS.join(", ")}`);
    }
  }
  const workflows = table<WorkflowDeclaration>("workflows");
  for (const workflow of workflows) {
    if (workflow.capability !== undefined && !Object.hasOwn(WORKFLOWS, workflow.capability)) {
      throw new Error(`[[workflows]] ${workflow.id}: unsupported capability ${workflow.capability}; the host implements ${Object.keys(WORKFLOWS).join(", ")}`);
    }
    if (workflow.inputs !== undefined && (!Array.isArray(workflow.inputs) || (workflow.inputs as unknown[]).some((input) => typeof input !== "string"))) {
      throw new Error(`[[workflows]] ${workflow.id}: inputs must list resource IDs`);
    }
  }
  return { resources, workflows };
}

function repositoriesById(entries: RepoEntry[]) {
  const ids = repoIds(entries);
  return new Map(entries.flatMap((repo, index) => ids[index] === undefined ? [] : [[ids[index], repo] as const]));
}

function missingWorkflowRepo(workflow: WorkflowDeclaration): string {
  const where = workflow.capability ? WORKFLOWS[workflow.capability].setting : "[[workflows]]";
  return `${where}: workflow ${workflow.id} names unregistered repository ID ${workflow.repo}`;
}

// Check dormant declarations too. Launch resolution below only binds enabled capabilities
// for the repository the thread is using.
export function workerBindingProblems(settings: WorkerSettings): string[] {
  const { resources, workflows } = declarations(settings);
  const repos = repositoriesById(settings.repos ?? []);
  const problems: string[] = [];
  for (const { id, repo } of resources) {
    if (repo !== undefined && !repos.has(repo)) problems.push(`[[resources]] ${id}: unregistered repository ID ${repo}`);
  }
  for (const workflow of workflows) {
    if (!repos.has(workflow.repo)) {
      problems.push(missingWorkflowRepo(workflow));
    } else if (workflow.capability) {
      try { bindWorkflow(workflow.capability, workflow, resources, repos); }
      catch (error) { problems.push((error as Error).message); }
    } else {
      for (const input of workflow.inputs ?? []) {
        if (!resources.some(({ id }) => id === input)) problems.push(`[[workflows]] ${workflow.id}: input ${input} is not a registered resource`);
      }
    }
  }
  return problems;
}

// GC also sees disabled workflows: their directories can outlive the capability switch.
export function configuredReleaseWorkspaces(settings: WorkerSettings): string[] {
  const { resources, workflows } = declarations(settings);
  const releaseInputs = new Set(workflows.filter(({ capability }) => capability === "release-packaging").flatMap(({ inputs }) => inputs ?? []));
  return resources.filter(({ id, kind }) => kind === "colima-release" && releaseInputs.has(id)).map(({ workspace }) => workspace!);
}

// Declared bindings: the workflow's inputs fill its capability's slots with registered repositories.
function bindWorkflow(capability: string, workflow: WorkflowDeclaration, resources: ResourceDeclaration[], repos: Map<string | undefined, RepoEntry>): GrantResource[] {
  const { setting, slots, open } = WORKFLOWS[capability];
  const where = `${setting}: workflow ${workflow.id}`;
  const bound: Record<string, GrantResource> = {};
  for (const input of workflow.inputs ?? []) {
    const resource = resources.find((item) => item.id === input);
    if (!resource) throw new Error(`${where}: input ${input} is not a registered resource`);
    const fitting = Object.keys(slots).filter((slot) => slots[slot] === resource.kind);
    const extra = resource.kind === open;
    const slot = (extra ? resource.slot ?? resource.id : resource.slot ?? (fitting.length === 1 ? fitting[0] : undefined)) as string;
    if (extra ? !openSlot.test(slot) || Object.hasOwn(slots, slot) || slot === "script" : !slot || slots[slot] !== resource.kind) {
      throw new Error(`${where}: input ${input} (${resource.kind}) needs a slot ${extra ? "of lowercase letters, digits and - other than script, " + Object.keys(slots).join(", ") : "among " + (fitting.join(", ") || "none")}`);
    }
    if (bound[slot]) throw new Error(`${where}: inputs ${bound[slot].id} and ${input} both fill ${slot}`);
    if (resource.kind === "colima-release") {
      let path;
      try { path = realpathSync.native(resource.workspace as string); }
      catch (error) { throw new Error(`${where}: input ${input}: ${(error as Error).message}`, { cause: error }); }
      // The instance mounts the declared path; an alias would let the registration and the mount disagree.
      if (path !== resource.workspace) throw new Error(`${where}: input ${input}: workspace ${resource.workspace} must be its canonical path ${path} without symbolic links`);
      bound[slot] = { workflow: workflow.id, slot, id: resource.id, kind: resource.kind, path, instance: resource.instance, access: "use" };
      continue;
    }
    const repo = repos.get(resource.repo);
    if (!repo) throw new Error(`${where}: input ${input} references unregistered repository ID ${resource.repo}`);
    let path;
    try { path = realpathSync.native(repoPath(repo.path)); }
    catch (error) { throw new Error(`${where}: input ${input}: ${(error as Error).message}`, { cause: error }); }
    bound[slot] = { workflow: workflow.id, slot, id: resource.id, kind: resource.kind, repo: resource.repo, path, access: "read" };
    // The first declared release input pins the Node version through its .nvmrc.
    if (extra && !Object.values(bound).some((item) => item.pinsNode)) bound[slot].pinsNode = true;
  }
  const missing = Object.keys(slots).filter((slot) => !bound[slot]);
  if (missing.length) throw new Error(`${where}: no input fills ${missing.join(", ")}`);
  if (open && !Object.values(bound).some((resource) => resource.kind === open)) throw new Error(`${where}: no ${open} input`);
  if (capability === "release-packaging") bound.script = scriptResource(workflow.id, workflow.repo, repos.get(workflow.repo)!.path, where);
  return Object.values(bound);
}

// Compatibility layer for projects registered before schemaVersion 2 that declare no workflow for a
// capability: the original repository-name rules. Newly registered projects never reach this.
const LEGACY: Record<string, string> = { "ide-test": "ide-dsh", "release-packaging": "global_script" };
const legacyResource = (capability: string, slot: string, kind: string, name: string, path: string): GrantResource => ({ workflow: capability, slot, id: name, kind, repo: name, path, access: "read" });

const dockerResource = (id: string, instance: string): GrantResource => ({ workflow: "docker", slot: "instance", id, kind: "colima-docker", instance, access: "use" });

// The packaging script repository the release workflow runs in, so moving it is grant drift.
function scriptResource(workflow: string, repo: string, registered: string, where: string): GrantResource {
  let path;
  try { path = realpathSync.native(repoPath(registered)); }
  catch (error) { throw new Error(`${where}: script repository ${repo}: ${(error as Error).message}`, { cause: error }); }
  return { workflow, slot: "script", id: repo, kind: "workflow-repo", repo, path, access: "run" };
}

// Legacy release: the chipos-release-x64 instance mounting .tp-release-work beside ide-dsh.
const LEGACY_RELEASE = "chipos-release-x64";

function legacyResources({ gatewayRepo, releaseRepos, dockerInstance }: { gatewayRepo?: string; releaseRepos?: { ide: string; cliTui: string; harness: string }; dockerInstance?: string }): GrantResource[] {
  return [
    ...(dockerInstance ? [dockerResource(LEGACY_DOCKER, dockerInstance)] : []),
    ...(gatewayRepo ? [legacyResource("ide-test", "gateway", "git-objects-read", "chipos-gateway", gatewayRepo)] : []),
    ...(releaseRepos ? [
      { ...legacyResource("release-packaging", "ide", "git-checkout-read", "ide-dsh", releaseRepos.ide), pinsNode: true },
      legacyResource("release-packaging", "cli-tui", "git-checkout-read", "ide-dsh-cli-tui", releaseRepos.cliTui),
      legacyResource("release-packaging", "harness", "git-checkout-read", "harness-cordis-based", releaseRepos.harness),
      { workflow: "release-packaging", slot: "instance", id: LEGACY_RELEASE, kind: "colima-release",
        path: join(dirname(releaseRepos.ide), ".tp-release-work"), instance: LEGACY_RELEASE, access: "use" },
    ] satisfies GrantResource[] : []),
  ];
}

function bindLegacy(capability: string, settings: WorkerSettings): GrantResource[] {
  if (capability === "ide-test") {
    const gateways = settings.repos!.filter((repo) => basename(repo.path) === "chipos-gateway");
    if (!gateways.length) throw new Error("ide_test_runtime requires a registered chipos-gateway repository");
    // A directory name cannot tell two checkouts apart; only a declared workflow input can.
    if (gateways.length > 1) {
      throw new Error(`ide_test_runtime: ${gateways.map(({ path }) => path).join(", ")} are all named chipos-gateway; give the Gateway a repos.id and declare an ide-test [[workflows]] entry with its git-objects-read input`);
    }
    return legacyResources({ gatewayRepo: gateways[0].path });
  }
  const releaseRepo = (name: string): string => {
    const named = (settings.repos ?? []).filter((repo) => typeof repo?.path === "string" && basename(repo.path) === name);
    if (!named.length) throw new Error(`release_packaging requires a registered ${name} repository`);
    // A directory name cannot tell two checkouts apart; only a declared workflow can.
    if (named.length > 1) {
      throw new Error(`release_packaging: ${named.map(({ path }) => path).join(", ")} are all named ${name}; give the repositories a repos.id and declare a release-packaging [[workflows]] entry`);
    }
    const { path } = named[0];
    try {
      const canonical = realpathSync.native(repoPath(path));
      if (basename(canonical) !== name) throw new Error("repository resolves to a different name");
      return canonical;
    } catch (error) {
      throw new Error(`release_packaging: invalid registered ${name} repository: ${(error as Error).message}`, { cause: error });
    }
  };
  const script = releaseRepo(LEGACY["release-packaging"]);
  return [
    ...legacyResources({ releaseRepos: { ide: releaseRepo("ide-dsh"), cliTui: releaseRepo("ide-dsh-cli-tui"), harness: releaseRepo("harness-cordis-based") } }),
    scriptResource("release-packaging", LEGACY["release-packaging"], script, "release_packaging"),
  ];
}

// Migration: the schemaVersion 2 declarations that bind exactly what the rules above bind for
// a legacy project, named like the legacy grant so the grant fingerprint stays the same. Only
// capabilities without a declared workflow are generated. File system reads only.
export interface LegacyDeclarations {
  repoIds: { index: number; path: string; id: string; write: boolean }[];
  resources: { id: string; kind: string; repo?: string; slot?: string; instance?: string; workspace?: string }[];
  workflows: { id: string; capability: string; repo: string; inputs: string[] }[];
  blockers: string[];
  notes: string[];
}

export function legacyDeclarations(settings: WorkerSettings): LegacyDeclarations {
  const { resources, workflows } = declarations(settings);
  const repos = settings.repos ?? [];
  const ids = repoIds(repos);
  const blockers: string[] = [], notes: string[] = [], idFor: Found[] = [];
  const plannedResources: LegacyDeclarations["resources"] = [], plannedWorkflows: LegacyDeclarations["workflows"] = [];
  // The one repository with this directory name, as the legacy rules require; its ID must equal the name.
  const find = (name: string): Found | Problem => {
    const named = repos.map((repo, index) => ({ ...repo, index })).filter((repo) => typeof repo.path === "string" && basename(repo.path) === name);
    if (named.length !== 1) return { problem: named.length ? `${named.map(({ path }) => path).join(", ")} are all named ${name}` : `no registered ${name} repository` };
    const [{ path, index }] = named;
    if (ids[index] !== name) return { problem: `${path} has repos.id ${ids[index] ?? "(ambiguous)"}, not ${name}` };
    return { path, index };
  };
  const plan = <T extends object>(capability: string, setting: string, build: () => (T | Problem)[]): T[] | undefined => {
    if (workflows.some((workflow) => workflow.capability === capability)) return;
    const found = build();
    const problem = (found.find((item) => (item as Problem).problem) as Problem | undefined)?.problem;
    if (problem) (settings[setting] === true ? blockers : notes).push(`${setting}: ${problem}`);
    else return found as T[];
  };
  // The declared input binds the Gateway's canonical path (bindWorkflow); the legacy rule used the
  // registered one. They only grant the same when the registered path is canonical and exists.
  const canonical = (found: Found | Problem): Found | Problem => {
    if ((found as Problem).problem) return found;
    try { return realpathSync.native((found as Found).path) === (found as Found).path ? found : { problem: `${(found as Found).path} is not its canonical path` }; }
    catch (error) { return { problem: `${(found as Found).path}: ${(error as Error).message}` }; }
  };
  const ide = plan<Found>("ide-test", "ide_test_runtime", () => [find(LEGACY["ide-test"]), canonical(find("chipos-gateway"))]);
  if (ide) {
    idFor.push(...ide);
    plannedResources.push({ id: "chipos-gateway", kind: "git-objects-read", repo: "chipos-gateway" });
    plannedWorkflows.push({ id: "ide-test", capability: "ide-test", repo: LEGACY["ide-test"], inputs: ["chipos-gateway"] });
  }
  const inputs = { ide: "ide-dsh", "cli-tui": "ide-dsh-cli-tui", harness: "harness-cordis-based" };
  const release = plan<Found | { workspace: string }>("release-packaging", "release_packaging", () => {
    const found = [find(LEGACY["release-packaging"]), ...Object.values(inputs).map(find)];
    if (found.some((item) => (item as Problem).problem)) return found;
    // The legacy workspace beside ide-dsh; a declared workspace must already exist at its canonical path.
    let workspace;
    try {
      workspace = join(dirname(realpathSync.native((found[1] as Found).path)), ".tp-release-work");
      if (realpathSync.native(workspace) !== workspace) return [{ problem: `release workspace ${workspace} is not its canonical path` }];
    } catch (error) { return [{ problem: `release workspace: ${(error as Error).message}` }]; }
    return [...found, { workspace }];
  });
  if (release) {
    idFor.push(...release.filter((item): item is Found => Boolean((item as Found).path)));
    plannedResources.push(
      ...Object.entries(inputs).map(([slot, name]) => ({ id: name, kind: "git-checkout-read", repo: name, slot })),
      { id: LEGACY_RELEASE, kind: "colima-release", instance: LEGACY_RELEASE, workspace: (release.at(-1) as { workspace: string }).workspace },
    );
    plannedWorkflows.push({
      id: "release-packaging", capability: "release-packaging", repo: LEGACY["release-packaging"], inputs: [...Object.values(inputs), LEGACY_RELEASE],
    });
  }
  // Legacy --docker used this instance for any thread that asked; the request flag stays required.
  if (!resources.some((resource) => resource.kind === "colima-docker")) {
    plannedResources.push({ id: LEGACY_DOCKER, kind: "colima-docker", instance: LEGACY_DOCKER });
  }
  const taken = plannedResources.find((planned) => resources.some((resource) => resource.id === planned.id));
  if (taken) blockers.push(`[[resources]] ${taken.id} is already declared`);
  return {
    repoIds: [...new Map(idFor.map(({ index }) => [index, { index, path: repos[index].path, id: basename(repos[index].path), write: repos[index].id === undefined }])).values()],
    resources: plannedResources, workflows: plannedWorkflows, blockers, notes,
  };
}

function canonical({ client, capabilities = {}, resources = [] }: { client?: string; capabilities?: Capabilities; resources?: GrantResource[] }): Omit<Grant, "fingerprint"> {
  return {
    policy: GRANT_POLICY, client: client ?? "codex",
    capabilities: Object.fromEntries(CAPABILITIES.filter((name) => Object.hasOwn(capabilities, name)).map((name) => [name, capabilities[name]])),
    resources: resources.map(({ workflow, slot, id, kind, repo, path, instance, access, pinsNode }) => Object.fromEntries(
      Object.entries({ workflow, slot, id, kind, repo, path, instance, access, pinsNode }).filter(([, value]) => value !== undefined)) as unknown as GrantResource)
      .sort((first: GrantResource, second: GrantResource) => `${first.workflow}/${first.slot}`.localeCompare(`${second.workflow}/${second.slot}`)),
  };
}

function sealed(record: { client?: string; capabilities?: Capabilities; resources?: GrantResource[] }): Grant {
  const body = canonical(record);
  return { ...body, fingerprint: sha256(JSON.stringify(body)) };
}

/**
 * The single grant resolver. From the project registration (settings), the thread's request and
 * the host policy it returns the normalized grant record that the brief, the Safehouse launch
 * and the idle restart comparison all consume. The record holds only comparable facts:
 * capabilities with their revisions, the client, and each bound resource's stable identity
 * (repository ID, canonical path, kind and access). Service tokens, loopback ports and private
 * directories are created per launch and never enter it.
 */
export function resolveWorkerGrant(settings: WorkerSettings, thread: GrantRequest, { legacy = false, client = thread.agent_settings?.agent, bind = true }: { legacy?: boolean; client?: string; bind?: boolean } = {}): Grant {
  const { resources, workflows } = declarations(settings);
  const repos = repositoriesById(settings.repos ?? []);
  const capabilities: Capabilities = {};
  const bound: GrantResource[] = [];
  for (const [capability, { flag, setting }] of Object.entries(WORKFLOWS)) {
    if (settings[setting] !== true) continue;
    const declared = workflows.filter((workflow) => workflow.capability === capability);
    if (declared.length) {
      const unknown = declared.find((workflow) => !repos.has(workflow.repo));
      if (unknown) throw new Error(missingWorkflowRepo(unknown));
      const matches = declared.filter((workflow) => thread.repo && repos.get(workflow.repo)?.path === thread.repo);
      if (matches.length > 1) throw new Error(`${setting}: workflows ${matches.map(({ id }) => id).join(", ")} all apply to ${thread.repo}`);
      if (!matches.length) continue;
      capabilities[flag] = REVISIONS[flag];
      if (bind) bound.push(...bindWorkflow(capability, matches[0], resources, repos));
    } else if (legacy && basename(thread.repo || "") === LEGACY[capability]) {
      capabilities[flag] = REVISIONS[flag];
      if (bind) bound.push(...bindLegacy(capability, settings));
    }
  }
  if (settings.lark === true || thread.lark === true) capabilities.lark = 1;
  if (settings.browser === true || thread.browser === true) capabilities.browser = REVISIONS.browser;
  if (settings.internal_server_ssh === true) capabilities.internalSsh = 1;
  if (settings.local_test_runtime === true || capabilities.ideTest || capabilities.releasePackaging) capabilities.testRuntime = REVISIONS.testRuntime;
  // Running commands outside Seatbelt needs the project's own local_test_runtime approval,
  // never one implied by an IDE or release workflow.
  if (settings.local_test_runtime === true) capabilities.hostTest = 1;
  // Release packaging replaces the shared Docker daemon with its own profile.
  if (thread.docker === true && !capabilities.releasePackaging) {
    capabilities.docker = 1;
    const instances = resources.filter((resource) => resource.kind === "colima-docker");
    if (instances.length > 1) throw new Error(`--docker: resources ${instances.map(({ id }) => id).join(", ")} all declare a Colima instance; keep one`);
    if (instances.length) bound.push(dockerResource(instances[0].id, instances[0].instance as string));
    else if (legacy) bound.push(...legacyResources({ dockerInstance: LEGACY_DOCKER }));
    else throw new Error('--docker requires a [[resources]] entry with kind = "colima-docker" and its instance in the project');
  }
  return sealed({ client, capabilities, resources: bound });
}

// Launch fields of a grant record, in the shape Safehouse and launch.json have always used.
export function launchGrants(record: Grant): LaunchGrants {
  const has = (name: string) => Object.hasOwn(record.capabilities, name);
  const of = (kind: string) => record.resources.filter((resource) => resource.kind === kind);
  const grants: Record<string, unknown> = Object.fromEntries(CAPABILITIES.filter((name) => name !== "docker").map((name) => [name, has(name)]));
  for (const [name, key] of Object.entries(VERSION_FLAGS)) if (has(name)) grants[key] = record.capabilities[name as Capability];
  const gateway = of("git-objects-read").find((resource) => resource.slot === "gateway");
  if (has("ideTest") && gateway) grants.gatewayRepo = gateway.path;
  const instance = of("colima-release")[0];
  if (has("releasePackaging") && instance) {
    grants.releaseInputs = Object.fromEntries(of("git-checkout-read").map(({ slot, path }) => [slot, path as string]));
    grants.releaseNode = of("git-checkout-read").find((resource) => resource.pinsNode)?.path;
    grants.releaseInstance = instance.instance;
    grants.releaseWorkspace = instance.path;
  }
  const docker = record.resources.find((resource) => resource.kind === "colima-docker");
  if (has("docker") && docker) grants.dockerInstance = docker.instance;
  return grants as LaunchGrants;
}

// Grant record of a launch: recorded by this resolver, or rebuilt from the flat fields of a launch
// started before grant records so that an unchanged legacy launch is not rebuilt.
export function effectiveGrant(launch: LaunchConfig | null | undefined): Grant | null {
  if (!launch) return null;
  if (launch.grant) return launch.grant;
  const capabilities: Capabilities = {};
  for (const name of CAPABILITIES) {
    if (name === "docker" ? launch.docker === true && launch.releasePackaging !== true : launch[name] === true) {
      capabilities[name] = VERSION_FLAGS[name] ? launch[VERSION_FLAGS[name]] as number ?? 0 : 1;
    }
  }
  const dockerInstance = capabilities.docker ? launch.dockerInstance ?? LEGACY_DOCKER : undefined;
  return sealed({ client: launch.profile, capabilities, resources: legacyResources({ ...launch, dockerInstance }) });
}

// Differences that require a new launch; empty when only per-launch values changed.
export function grantDrift(desired: Grant, effective: Grant | null | undefined): string[] {
  if (!effective) return ["no recorded launch grant"];
  const next = canonical(desired), prior = canonical(effective);
  const changes: string[] = [];
  if (next.client !== prior.client) changes.push(`client ${prior.client} -> ${next.client}`);
  for (const name of CAPABILITIES) {
    if (next.capabilities[name] !== prior.capabilities[name]) changes.push(`${name} ${prior.capabilities[name] ?? "off"} -> ${next.capabilities[name] ?? "off"}`);
  }
  const key = (resource: GrantResource) => `${resource.workflow}/${resource.slot}`;
  const describe = (resource: GrantResource | undefined) => (!resource ? "none"
    : resource.instance ? `colima:${resource.instance}${resource.path ? "@" + resource.path : ""}` : `${resource.repo}:${resource.path}`);
  for (const name of new Set([...prior.resources, ...next.resources].map(key))) {
    const before = prior.resources.find((resource) => key(resource) === name), after = next.resources.find((resource) => key(resource) === name);
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push(`resource ${name} ${describe(before)} -> ${describe(after)}`);
  }
  return changes;
}

// Launch configuration taken from its recorded grant. A record that does not match its own
// fingerprint, policy or client blocks the launch rather than falling back to the flat fields.
const REQUIRED: Record<string, string[]> = { ideTest: ["gateway"], releasePackaging: ["instance", "script"], docker: ["instance"] };

export function grantedLaunch<T extends LaunchConfig>(config: T): T {
  if (config.grant === undefined) return config;
  const { grant } = config;
  if (!grant || typeof grant !== "object" || Array.isArray(grant) || !grant.capabilities || typeof grant.capabilities !== "object"
      || Array.isArray(grant.capabilities) || !Array.isArray(grant.resources)) {
    throw new Error("launch grant is malformed");
  }
  for (const [name, slots] of Object.entries(REQUIRED)) {
    const missing = Object.hasOwn(grant.capabilities, name) && slots.find((slot) => !grant.resources.some((resource) => resource?.slot === slot));
    if (missing) throw new Error(`launch grant enables ${name} without its ${missing} resource`);
  }
  const unknown = Object.keys(grant.capabilities ?? {}).find((name) => !CAPABILITIES.includes(name as Capability));
  if (unknown) throw new Error(`launch grant names an unknown capability ${unknown}`);
  if (grant.policy !== GRANT_POLICY) throw new Error(`launch grant uses policy ${grant.policy}; this TP enforces policy ${GRANT_POLICY}`);
  if (sealed(grant).fingerprint !== grant.fingerprint) throw new Error("launch grant does not match its fingerprint");
  if (grant.client !== (config.profile ?? "codex")) throw new Error(`launch grant is for ${grant.client}, not ${config.profile}`);
  // Only the record binds resources; flat fields beside it never reach the sandbox.
  return {
    ...config, gatewayRepo: undefined, releaseRepos: undefined, releaseInputs: undefined, releaseNode: undefined, releaseInstance: undefined,
    releaseWorkspace: undefined, dockerInstance: undefined,
    ...launchGrants(grant), docker: Object.hasOwn(grant.capabilities, "docker"),
  };
}

// Compatibility entry points with the original repository-name rules, for callers without a
// project registration. workerGrants decides capabilities only; workerLaunchGrants also binds.
export const workerGrants = (settings: WorkerSettings, thread: GrantRequest): LaunchGrants => launchGrants(resolveWorkerGrant(settings, thread, { legacy: true, bind: false }));
export const workerLaunchGrants = (settings: WorkerSettings, thread: GrantRequest): LaunchGrants => launchGrants(resolveWorkerGrant(settings, thread, { legacy: true }));

// Environment variable naming each release input's read-only checkout, from its slot.
export const releaseInputVariable = (slot: string): string => `TP_RELEASE_${slot.toUpperCase().replaceAll("-", "_")}_REPO`;
const releaseEnv = (grant: Grant) => grant.resources.filter((resource) => resource.kind === "git-checkout-read").map(({ slot }) => releaseInputVariable(slot));

export function grantInstructions(grant: Grant): string[] {
  const has = (name: string) => Object.hasOwn(grant.capabilities, name);
  return [
    ...(has("docker") ? [`- Docker uses the Colima instance ${grant.resources.find((resource) => resource.kind === "colima-docker")?.instance}. Send files via the build context or docker cp. Host directories are not mounted.`] : []),
    ...(has("lark") ? ["- Lark CLI has access to the configured identity. Use lark-cli docs with --as user for the assigned documents."] : []),
    ...(has("browser") ? ["- Run ego-browser skill for browser commands. Use ego-browser viewport WIDTH HEIGHT [DPR], ego-browser select CSS_SELECTOR VALUE and ego-browser screenshot FILE. To attach files, use ego-browser setFiles SELECTOR FILE [FILE ...] with absolute paths inside your worktree, library, scratch or private test runtime; it works for a file input or a button that opens a file chooser. Use ego-browser chooseFiles SELECTOR FILE [FILE ...] to click a button and attach to the chooser it opens. Wait for an app selector before capturing a local service."] : []),
    ...(has("testRuntime") ? [
      "- Keep the launch-specific short $TMPDIR for tsx and other Unix sockets. Create Gateway test roots under it and use ps from PATH for the writer check. If the host standalone Codex CLI is installed, codex --version is available through PATH with a read-only release and private Codex state.",
      '- 若宿主机已安装受支持的 Tern，可后台运行 `TERN_CONFIG_DIR="$TMPDIR/tern-cfg" TERN_DAEMON_SOCKET="$TMPDIR/tern-d.sock" tern serve --control "$TMPDIR/tern-ctl.sock" --out "$TMPDIR/tern-out"` 进行无焦点离屏截图。控制 socket 就绪后，依次用 `tern ctl --control "$TMPDIR/tern-ctl.sock"` 发送 `size 800 450 2`、`ready`、`shot NAME` 和 `quit`。PNG 保存在 `$TMPDIR/tern-out/serve/<NAME>.png`，也可从 `tern ctl shot` 返回的 JSON `png` 字段读取路径。受 `SUN_LEN` 限制，请把控制 socket 直接放在本次启动的短 `$TMPDIR` 下。窗格内的交互式 shell 会重置 `PATH` 和 `PS1`，需要自定义环境时可在窗格中显式 `source`。',
    ] : []),
    ...(has("hostTest") ? [
      "- 需要 macOS 原生 `sandbox-exec` 的测试（如受管 Codex 真机测试）在本沙箱内会以 exit 71 失败。在工作树内把命令前置 `tp-host-test` 运行，例如 `tp-host-test pnpm --filter <包> exec node --import tsx --test tests/<文件>`：它在宿主测试运行时执行，沿用本次启动的 $TMPDIR 与私有工具状态，HOME 为合成的私有目录，可用 `--env KEY=VALUE` 传入 NODE_OPTIONS 等非凭据变量。",
    ] : []),
    ...(has("ideTest") ? ["- Run IDE build, startup and teardown through tp-ide-test in the same launch, e.g. tp-ide-test scripts/dev-private.sh --current --skip-ssh WORKSPACE. It supplies a private HOME and Codex state, pinned Node/Corepack, a read-only Apple C/C++ toolchain with validated DEVELOPER_DIR, build caches and a Gateway checkout with two private loopback ports. To choose ports, set GW_DEV_DATA_PORT and GW_DEV_MGMT_PORT on the first tp-ide-test invocation."] : []),
    ...(has("ideTest") ? [has("hostTest")
      ? "- 原生 IDE 中的受管 Codex 会再次调用 `sandbox-exec`，在普通 `tp-ide-test` 下以 exit 71 失败。验收原生 Codex 时把启动和收尾都换成 `tp-ide-test --native-codex`，例如 `tp-ide-test --native-codex scripts/dev-private.sh --current --skip-ssh WORKSPACE` 和 `tp-ide-test --native-codex scripts/dev-private-down.sh`。它在宿主测试运行时执行 TP 自带的 tp-ide-test，沿用本次启动的同一夹具（私有 HOME、Codex/ChipOS 状态、Node、缓存、Gateway 端口和实例），IDE 直接使用宿主 standalone Codex，tmux 与普通模式分开；另一模式正在运行本 IDE 时须先用该模式的 dev-private-down.sh 停止。支持 `--timeout SECONDS` 与 `--env GW_DEV_DATA_PORT=…`；启动结束时 TP 会停止本次启动的 tmux。"
      : "- 原生 Codex 的 IDE 验收入口 `tp-ide-test --native-codex` 还需要 local_test_runtime；缺少时请协调者开启后空闲重启本线程，不要自行绕过沙箱。"] : []),
    ...(has("releasePackaging") ? [`- With release_packaging, run this repository's packaging command through tp-release-pack, e.g. tp-release-pack ./build-offline.sh all. Use $TP_RELEASE_WORKSPACE for Docker bind mounts and writable packaging copies. ${releaseEnv(grant).join(", ")} are read-only inputs. The wrapper supplies a private HOME and caches, the Node version pinned by the first input, the Apple toolchain, Docker on the Colima instance ${grant.resources.find((resource) => resource.kind === "colima-release")?.instance}, and hdiutil create/verify.`] : []),
  ];
}
