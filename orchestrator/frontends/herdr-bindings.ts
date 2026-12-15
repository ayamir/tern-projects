import { join } from "node:path";
import type { Project } from "../project.ts";
import { readJson } from "../lib.ts";
import { owns, runIdPattern } from "../runs.ts";
import { isOpen, list } from "../thread-records.ts";
import { herdrEndpointKey, samePane, type HerdrHost, type HerdrPane, type PaneAddress } from "./herdr-host.ts";
import { herdrDescriptor, herdrSocket } from "./herdr-settings.ts";
import { owner, viewFile } from "./view-bindings.ts";
import type { LaunchTarget, Owner } from "./contract.ts";

export interface Binding {
  launchId: string;
  owner: string;
  frontendId: string;
  socket: string;
  server: string;
  bindingId: string;
  session?: string;
  workspace?: string;
  agentSequence?: "binding";
  state: "creating" | "attached";
  pane?: PaneAddress;
  tabLabel?: string;
  paneLabel?: string;
}

export const location = (project: Project, launchId: string) => project.path(".state", "views", herdrDescriptor.id, launchId);
export const title = (binding: Binding) => "TP view " + binding.bindingId;
export const isBindingId = (value: unknown): value is string => typeof value === "string" && value.length === 36 && runIdPattern.test(value);

export function savedBinding(target: LaunchTarget, key: string, dir: string): Binding | undefined {
  const binding = readJson<Binding>(viewFile(dir));
  if (!binding) return;
  const { launchId, frontendId, socket, server, bindingId, state, pane } = binding;
  if (launchId !== target.launchId || binding.owner !== owner(target) || !isBindingId(bindingId) ||
      typeof frontendId !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(frontendId) ||
      typeof server !== "string" || !/^\d+:\d+:\d+:\d+$/.test(server) ||
      (binding.agentSequence !== undefined && binding.agentSequence !== "binding") ||
      !(state === "creating" || (state === "attached" && pane)) || herdrEndpointKey(herdrSocket(socket)) !== key) {
    throw new Error("invalid Herdr view binding");
  }
  return binding;
}

export const boundTerminal = (binding: Binding, pane: HerdrPane): boolean =>
  pane.terminal === binding.pane?.terminal && pane.title === title(binding);

export function matching(binding: Binding, shown: HerdrPane[], markerRequired = true): HerdrPane | undefined {
  const matches = shown.filter((pane) => {
    // An attached terminal keeps its identity when Herdr moves it. Creation still checks placement.
    if (binding.state === "attached") return boundTerminal(binding, pane);
    if (markerRequired && binding.workspace && binding.workspace !== pane.workspace) return false;
    if (binding.pane && !samePane(pane, binding.pane)) return false;
    return (binding.pane && !markerRequired) || pane.title === title(binding);
  });
  if (matches.length > 1) throw new Error("Multiple Herdr panes claim this TP view binding");
  return matches[0];
}

export function hasBoundView(project: Project, host: HerdrHost, shown: HerdrPane[]): boolean {
  if (!shown.some(({ title }) => title?.startsWith("TP view "))) return false;
  const key = herdrEndpointKey(host.path);
  const bound = (owner: Owner, launchId: string) => {
    if (!runIdPattern.test(launchId)) return false;
    const binding = savedBinding({ root: project.root, project: project.slug, owner, launchId }, key, join(location(project, launchId), key));
    return binding?.state === "attached" && binding.socket === host.path && binding.server === host.instance && Boolean(matching(binding, shown));
  };
  const coordinator = project.coordinator()?.launch;
  return (owns(coordinator) && bound({ kind: "coordinator" }, coordinator.id)) ||
    list(project).some((thread) => isOpen(thread) && owns(thread.launch) && bound({ kind: "thread", id: thread.id }, thread.launch.id));
}
