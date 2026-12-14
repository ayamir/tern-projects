import { mkdirSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readJson, sha256, writeJson } from "../lib.ts";
import { LifecycleBusy, withLifecycleLock } from "../lifecycle-lock.ts";
import { Project } from "../project.ts";
import { assertCurrent, runIdPattern, runPath } from "../runs.ts";
import { endpointKey, object } from "./paseo-host.ts";
import { paseoUrl } from "./paseo-settings.ts";
import type { HostContext, LaunchTarget, Owner } from "./contract.ts";
import type { PaseoSettings } from "./paseo-settings.ts";
import type { LaunchConfig } from "../types.ts";

export const endpointPattern = /^[a-f0-9]{16}$/;
export const owner = (target: LaunchTarget) => target.owner.kind === "thread" ? target.owner.id : "coordinator";
export const location = (project: Project, launchId: string) => project.path(".state", "views", "paseo", launchId);

export function projectFor(target: LaunchTarget, ctx?: HostContext<PaseoSettings>): Project {
  if (!runIdPattern.test(target.launchId)) throw new Error("invalid launch ID");
  if (ctx && (target.root !== ctx.root || (ctx.project !== undefined && target.project !== ctx.project))) {
    throw new Error("Paseo frontend context does not match the launch target");
  }
  return Project.open(target.root, target.project);
}

export function current(project: Project, target: LaunchTarget): LaunchConfig {
  const config = readJson<LaunchConfig>(runPath(project, target.launchId, "launch.json"));
  const binding = config && object(config.binding);
  const matches = target.owner.kind === "thread" ? binding?.thread === target.owner.id : binding?.coordinator === project.slug && !binding.thread;
  if (config?.id !== target.launchId || config.executor !== "run" || !matches) throw new Error("launch does not belong to this view target");
  assertCurrent(project, target.launchId);
  return config;
}

export function prepare(project: Project, target: LaunchTarget, dir: string): void {
  project.lock(() => {
    current(project, target);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  });
}

// Serialize attachments and closes for an endpoint without holding the synchronous project lock.
export async function serialized<T>(dir: string, action: () => Promise<T>, lock = ".view.lock"): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    let acquired = false;
    try {
      return await withLifecycleLock({ root: dir }, () => {
        acquired = true;
        return action();
      }, lock);
    } catch (error) {
      if (acquired || !(error instanceof LifecycleBusy) || Date.now() >= deadline) throw error;
      await sleep(50);
    }
  }
}

export const nativeIntent = (dir: string) => join(dir, "agent-creation.json");
export const viewFile = (dir: string) => join(dir, "view.json");
export const nativeMarker = (target: LaunchTarget) => sha256(JSON.stringify([target.root, target.project, target.owner.kind, owner(target), target.launchId]));
export const nativePointer = (cwd: string, agentId: string) => join(cwd, `.${agentId}.json`);

export interface NativeBinding {
  launchId: string;
  frontendId: string;
  url: string;
  serverId: string;
  agentId: string;
  cwd: string;
  workspace?: string;
  marker: string;
}

export function readNative(target: LaunchTarget, key: string, dir: string, pending = false): NativeBinding | undefined {
  try {
    const value = pending ? readJson(nativeIntent(dir)) : object(readJson(viewFile(dir))).native;
    const { launchId, frontendId, url, serverId, agentId, cwd, workspace, marker } = object(value);
    if (launchId !== target.launchId || marker !== nativeMarker(target) || typeof frontendId !== "string" ||
        typeof url !== "string" || paseoUrl(url) !== url || endpointKey(url) !== key || typeof serverId !== "string" || !serverId ||
        typeof agentId !== "string" || !runIdPattern.test(agentId) || typeof cwd !== "string" || !isAbsolute(cwd) ||
        (workspace !== undefined && (typeof workspace !== "string" || !workspace))) return;
    return { launchId, frontendId, url, serverId, agentId, cwd, workspace, marker };
  } catch { /* An unreadable binding confers no authority over a host agent. */ }
}

// The existing terminal receipt remains at the top level of view.json.
export function writeView(dir: string, part: "native" | "terminal", record?: object): void {
  const file = viewFile(dir);
  const { native, ...terminal } = object(readJson(file));
  const next = part === "native" ? { ...terminal, ...(record && { native: record }) }
    : { ...record, ...(native !== undefined && { native }) };
  if (Object.keys(next).length) writeJson(file, next, true);
  else rmSync(file, { force: true });
}

// The host supplies its agent ID. The only path it can open is TP's recorded view of a current launch.
export function nativeLaunch(agentId: string | undefined): string {
  if (!agentId || !runIdPattern.test(agentId)) throw new Error("Paseo ACP needs a valid host agent ID");
  const cwd = process.cwd();
  const { dir } = object(readJson(nativePointer(cwd, agentId)));
  if (typeof dir !== "string" || !isAbsolute(dir) || normalize(dir) !== dir) throw new Error("Paseo ACP needs a TP view binding path");
  const key = basename(dir), launchDir = dirname(dir), launchId = basename(launchDir);
  const projectDir = dirname(dirname(dirname(dirname(launchDir))));
  if (!endpointPattern.test(key) || !runIdPattern.test(launchId)) throw new Error("invalid Paseo ACP view binding");
  const project = Project.open(dirname(projectDir), basename(projectDir));
  if (dir !== join(location(project, launchId), key)) throw new Error("invalid Paseo ACP view path");
  const file = runPath(project, launchId, "launch.json");
  return project.lock(() => {
    const binding = object(readJson<LaunchConfig>(file)?.binding);
    const owner: Owner = typeof binding.thread === "string" ? { kind: "thread", id: binding.thread } : { kind: "coordinator" };
    const target = { root: project.root, project: project.slug, launchId, owner };
    if (![readNative(target, key, dir), readNative(target, key, dir, true)].some((record) => record?.agentId === agentId && record.cwd === cwd)) {
      throw new Error("Paseo ACP agent does not match the TP view binding");
    }
    current(project, target);
    return file;
  });
}
