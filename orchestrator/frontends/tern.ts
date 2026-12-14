import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { executable } from "../config.ts";
import { REPO, TP_LAUNCHER, readText, sh, writeJson } from "../lib.ts";
import { Project } from "../project.ts";
import { runPath } from "../runs.ts";
import * as views from "../tern.ts";
import { command, connection, endpointKey, inspect, launchMarker, sessionNames } from "./tern-host.ts";
import { ternDescriptor, type TernSettings } from "./tern-settings.ts";
import type { FrontendAdapter, HostContext, LaunchTarget, PluginInstallation } from "./contract.ts";

const program = () => process.env.TP_TERN || "tern";
const hostProject = (ctx: HostContext<TernSettings>): Project | undefined => ctx.project === undefined ? undefined : Project.open(ctx.root, ctx.project);

function targetProject(target: LaunchTarget, ctx?: HostContext<TernSettings>): Project {
  if (ctx && (ctx.root !== target.root || (ctx.project !== undefined && ctx.project !== target.project))) {
    throw new Error("frontend context does not match the launch target");
  }
  return Project.open(target.root, target.project);
}

export { rememberConnection } from "./tern-host.ts";

const nativeChat = {
  bridge(ctx, target) {
    const project = targetProject(target, ctx);
    return { argv: [TP_LAUNCHER, "--node", join(REPO, "bin", "acp-attach.ts"), runPath(project, target.launchId, "launch.json"), launchMarker(target.launchId)] };
  },
} satisfies NonNullable<FrontendAdapter<TernSettings>["nativeChat"]>;

export const ternAdapter = {
  ...ternDescriptor,
  probe(ctx) {
    const endpoint = connection(hostProject(ctx), ctx.settings);
    const key = endpointKey(endpoint);
    try { executable(program()); } catch { return { available: false, endpointKey: key, reason: `Tern executable not found (${program()})` }; }
    const release = sh([program(), "--version"], undefined, undefined, { timeout: 8_000 });
    const version = release.ok ? /^tern (\S+)/i.exec(release.stdout)?.[1] : undefined;
    try { inspect(undefined, endpoint); }
    catch (error) { return { available: false, endpointKey: key, version, reason: `Tern daemon is not reachable: ${(error as Error).message}` }; }
    return { available: true, endpointKey: key, version, operations: this.operations };
  },
  listViews(ctx, targets, { recorded = false } = {}) {
    const first = targets[0];
    if (!first) return { views: [] };
    const project = targetProject(first, ctx);
    if (targets.some((target) => target.root !== first.root || target.project !== first.project)) {
      throw new Error("view targets must belong to the same project");
    }
    return views.listViews(project, targets, ctx && connection(project, ctx.settings), recorded);
  },
  attachView(ctx, target) {
    const project = targetProject(target, ctx);
    return views.attach(project, target, ctx.frontendId, connection(project, ctx.settings), nativeChat.bridge(ctx, target));
  },
  focusView(ctx, target) {
    const project = targetProject(target, ctx);
    return views.focus(project, target, ctx.frontendId, connection(project, ctx.settings));
  },
  closeView(view, options) {
    if (view.adapter !== this.id) throw new Error("view belongs to another adapter");
    views.closeView(targetProject(view.target), view, options);
  },
  closeLaunchBeforeCommit(target, options) {
    const project = targetProject(target);
    for (const view of views.listViews(project, [target], undefined, true).views) {
      try { views.closeView(project, view, options); }
      catch (error) { if (options.withAttachments) throw error; }
    }
  },
  installPlugin,
  diagnose(ctx) {
    const project = hostProject(ctx);
    const endpoint = connection(project, ctx.settings);
    const lines = [sh([program(), "--version"]).stdout.trim()];
    if (project) {
      try { lines.push(`${inspect(project, endpoint).panes.length} Tern panes visible`); }
      catch (error) { lines.push(`Tern panes unavailable · ${(error as Error).message}`); }
    }
    return lines;
  },
  nativeChat,
} satisfies FrontendAdapter<TernSettings>;

// Plugin installation is local and also works when the daemon is offline.
function installPlugin(ctx: HostContext<TernSettings>): PluginInstallation {
  const project = hostProject(ctx);
  const quickProject = project && { dir: project.dir, sessions: sessionNames(project) };
  const tern = executable(program());
  const endpoint = connection(project, ctx.settings);
  const env = {
    TERN_CONFIG_DIR: endpoint.configDir || process.env.TERN_CONFIG_DIR || undefined,
    TERN_DAEMON_SOCKET: endpoint.socket || process.env.TERN_DAEMON_SOCKET || undefined,
  };
  const plugins = sh([tern, "plugin", "dir", "--json"], undefined, undefined, { env });
  if (!plugins.ok) throw new Error(plugins.out);
  const result = JSON.parse(plugins.stdout) as { dir?: unknown } | null;
  if (typeof result?.dir !== "string" || !isAbsolute(result.dir)) throw new Error("Tern did not return a plugin directory");
  const plugin = "tp-dashboard", source = join(REPO, "tern-plugin");
  if (readText(join(result.dir, `${plugin}.path`)).trim() !== source) {
    const linked = sh([tern, "plugin", "link", source, "--json"], undefined, undefined, { timeout: 65_000, env });
    if (!linked.ok) throw new Error(linked.out);
    if (linked.stderr.trim()) console.error(linked.stderr.trim());
  }
  const state = process.platform === "linux" && !env.TERN_CONFIG_DIR
    ? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "tern")
    : dirname(result.dir);
  const data = join(state, "plugin-data", plugin);
  mkdirSync(data, { recursive: true });
  writeJson(join(data, "tp.json"), { tp: TP_LAUNCHER, tern, root: ctx.root, frontend: ctx.frontendId, quickProject }, true);
  return { message: "Open TP 项目看板 in the Tern command palette." };
}
