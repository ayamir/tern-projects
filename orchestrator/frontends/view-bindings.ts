import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LifecycleBusy, withLifecycleLock } from "../lifecycle-lock.ts";
import { readJson } from "../lib.ts";
import { Project } from "../project.ts";
import { assertCurrent, runIdPattern, runPath } from "../runs.ts";
import type { LaunchConfig } from "../types.ts";
import type { HostContext, LaunchTarget } from "./contract.ts";

export const endpointPattern = /^[a-f0-9]{16}$/;
export const owner = (target: LaunchTarget): string => target.owner.kind === "thread" ? target.owner.id : "coordinator";
export const viewFile = (dir: string): string => join(dir, "view.json");

export function projectFor(target: LaunchTarget, ctx?: HostContext<unknown>): Project {
  if (!runIdPattern.test(target.launchId)) throw new Error("invalid launch ID");
  if (ctx && (target.root !== ctx.root || (ctx.project !== undefined && target.project !== ctx.project))) {
    throw new Error("frontend context does not match the launch target");
  }
  return Project.open(target.root, target.project);
}

export function current(project: Project, target: LaunchTarget): LaunchConfig {
  const config = readJson<LaunchConfig>(runPath(project, target.launchId, "launch.json"));
  const input = config?.binding;
  const binding = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const matches = target.owner.kind === "thread" ? binding.thread === target.owner.id : binding.coordinator === project.slug && !binding.thread;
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

// Serialize host operations without holding the synchronous project lock.
export async function serialized<T>(dir: string, action: () => Promise<T>, lock = ".view.lock", wait = 20_000): Promise<T> {
  const deadline = Date.now() + wait;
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
