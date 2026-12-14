import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { REPO, readJson, writeJson } from "../lib.ts";
import { current, location, nativeIntent, nativeMarker, nativePointer, owner, prepare, projectFor, readNative, serialized, writeView } from "./paseo-bindings.ts";
import { endpoint, endpointKey, object, paseoHome, PaseoUnavailable, withPaseo } from "./paseo-host.ts";
import { load } from "../thread-records.ts";
import type { AttachedView, CloseViewOptions, FrontendAdapter, HostContext, LaunchTarget, NativeChatCapability, ViewRef } from "./contract.ts";
import type { NativeBinding } from "./paseo-bindings.ts";
import type { PaseoHost } from "./paseo-host.ts";
import type { PaseoSettings } from "./paseo-settings.ts";

const provider = "tp-view-acp";
const argv = [process.execPath, join(REPO, "bin", "acp-attach.ts"), "--paseo"] as const;
const providerOptions = { auto_accept: false };
const providerConfig = { extends: "acp", label: "TP View", command: argv, enabled: true,
  options: providerOptions, paseoTools: { enabled: false } };
const label = "tp.view";

// Native capabilities are gated separately from the wider terminal and plugin version range.
const nativeVersions = new Set(["0.13.2", "0.16.2"]);
export const nativeCapabilities = ["text", "history", "tool-updates"] as const satisfies readonly NativeChatCapability[];

function requireOptIn(settings: PaseoSettings): void {
  if (settings.native_chat !== true) throw new Error("Enable native_chat in the Paseo frontend settings first");
}

function requireNativeHost(host: PaseoHost): void {
  if (!nativeVersions.has(host.version)) throw new Error("Native ACP is gated to Paseo " + [...nativeVersions].join(" or "));
  if (!host.instance) throw new Error("Native ACP requires the selected local Paseo daemon's PID receipt (check PASEO_HOME)");
  if (!["daemon.read", "workspace.read", "workspace.write"].every((permission) => host.permissions.includes(permission))) {
    throw new Error("This Paseo connection cannot inspect the provider or manage view agents");
  }
}

function checkProvider(value: unknown): void {
  if (value === undefined) throw new Error("Install the fixed Paseo provider with tp frontend install-native <id>");
  if (!isDeepStrictEqual(value, providerConfig)) throw new Error("Paseo provider " + provider + " differs from TP's fixed configuration");
}

export async function validateProvider(host: PaseoHost): Promise<void> {
  requireNativeHost(host);
  const { config } = await host.request("get_daemon_config_request", "get_daemon_config_response");
  checkProvider(object(object(config).providers)[provider]);
}

async function install({ settings }: HostContext<PaseoSettings>) {
  requireOptIn(settings);
  return withPaseo(settings, async (host) => {
    requireNativeHost(host);
    if (!host.permissions.includes("daemon.manage")) throw new Error("This Paseo connection cannot register providers");
    const { config } = await host.request("get_daemon_config_request", "get_daemon_config_response");
    const saved = object(object(config).providers)[provider];
    if (saved === undefined) {
      await host.request("set_daemon_config_request", "set_daemon_config_response", {
        config: { providers: { [provider]: providerConfig } },
      }, 15_000);
      await validateProvider(host);
    } else checkProvider(saved);
    return { message: "TP View is registered in Paseo. Use tp view native to attach it to an existing launch." };
  });
}

export function nativeRef(target: LaunchTarget, key: string, binding: NativeBinding, pending = false): ViewRef {
  return { target, adapter: "paseo", frontendId: binding.frontendId, endpointKey: key, viewId: binding.agentId,
    locator: { url: binding.url, machine: binding.serverId, agent: binding.agentId,
      ...(binding.workspace && { workspace: binding.workspace }), ...(pending && { state: "creating" }) } };
}

function matchingAgent(value: unknown, binding: NativeBinding, { archived = false } = {}): NativeBinding | undefined {
  const agent = object(value);
  const expectedState = archived ? typeof agent.archivedAt === "string" && agent.archivedAt.length > 0 : !agent.archivedAt;
  if (agent.id !== binding.agentId || agent.provider !== provider || agent.cwd !== binding.cwd ||
      object(agent.labels)[label] !== binding.marker || (binding.workspace !== undefined && binding.workspace !== agent.workspaceId) ||
      !expectedState) return;
  return { ...binding, workspace: typeof agent.workspaceId === "string" && agent.workspaceId ? agent.workspaceId : undefined };
}

async function fetchAgent(host: PaseoHost, binding: NativeBinding): Promise<unknown> {
  const { agent, error } = await host.request("fetch_agent_request", "fetch_agent_response", { agentId: binding.agentId });
  if (error || (agent === undefined)) throw new Error("Paseo could not confirm view agent " + binding.agentId);
  return agent;
}

export async function findNative(host: PaseoHost, binding: NativeBinding): Promise<NativeBinding | undefined> {
  if (binding.serverId === host.serverId) return matchingAgent(await fetchAgent(host, binding), binding);
}

async function archive(host: PaseoHost, binding: NativeBinding): Promise<void> {
  const result = await host.request("archive_agent_request", "agent_archived", { agentId: binding.agentId });
  if (result.agentId !== binding.agentId || typeof result.archivedAt !== "string" || !result.archivedAt) {
    throw new Error("Paseo could not confirm archival of view agent " + binding.agentId);
  }
}

async function hydrateHistory(host: PaseoHost, binding: NativeBinding): Promise<void> {
  // Generic ACP creates its timeline subscriber after session/new. A refresh loads history
  // through session/load, where Paseo captures it before registering the interactive runtime.
  if (!await findNative(host, binding)) throw new Error("Paseo no longer has the newly attached view agent");
  const { agentId, status } = await host.request("refresh_agent_request", "status", { agentId: binding.agentId }, 12_000);
  if (agentId !== binding.agentId || status !== "agent_refreshed") throw new Error("Paseo did not refresh the view history");
}

function removePointer(binding: NativeBinding, dir: string): void {
  const file = nativePointer(binding.cwd, binding.agentId);
  if (object(readJson(file)).dir === dir) rmSync(file, { force: true });
}

export async function closeNative(view: ViewRef, { skipOffline }: CloseViewOptions): Promise<void> {
  const project = projectFor(view.target), dir = join(location(project, view.target.launchId), view.endpointKey);
  const pending = view.locator.state === "creating";
  project.assertWritable();
  await serialized(dir, async () => {
    const binding = readNative(view.target, view.endpointKey, dir, pending);
    if (!binding || binding.agentId !== view.viewId || binding.serverId !== view.locator.machine) return;
    let found = false, inactiveConfirmed = false;
    try {
      await withPaseo({ url: binding.url }, async (host) => {
        if (host.serverId !== binding.serverId) return;
        const agent = await fetchAgent(host, binding);
        inactiveConfirmed = agent === null || Boolean(matchingAgent(agent, binding, { archived: true }));
        const live = matchingAgent(agent, binding);
        if (live) {
          await archive(host, live);
          found = true;
        }
      });
    } catch (error) {
      if (skipOffline && error instanceof PaseoUnavailable) return;
      throw error;
    }
    if (pending && !found && skipOffline) return;
    project.lock(() => {
      if (pending && !found) {
        const { owner, launchId } = view.target;
        const current = owner.kind === "thread" ? load(project, owner.id).launch : project.coordinator()?.launch;
        if (!inactiveConfirmed || current?.id === launchId) {
          throw new Error("Paseo view agent creation is still unconfirmed; retry after checking the daemon");
        }
      }
      removePointer(binding, dir);
      if (pending) rmSync(nativeIntent(dir), { force: true });
      else writeView(dir, "native");
    });
  });
}

function bridge(ctx: HostContext<PaseoSettings>, target: LaunchTarget) {
  requireOptIn(ctx.settings);
  const project = projectFor(target, ctx);
  project.lock(() => current(project, target));
  return { argv };
}

async function attach(ctx: HostContext<PaseoSettings>, target: LaunchTarget): Promise<AttachedView> {
  requireOptIn(ctx.settings);
  const project = projectFor(target, ctx), url = endpoint(ctx.settings), key = endpointKey(url);
  const dir = join(location(project, target.launchId), key);
  prepare(project, target, dir);
  return serialized(dir, async () => {
    const config = project.lock(() => current(project, target));
    const pending = nativeIntent(dir);
    let attempt: NativeBinding | undefined;
    let createdHere = false;
    let binding: NativeBinding;
    const saved = readNative(target, key, dir);
    try {
      binding = await withPaseo(ctx.settings, async (host) => {
        await validateProvider(host);
        const previous = readNative(target, key, dir, true);
        if (previous && previous.serverId !== host.serverId) throw new Error("The unconfirmed Paseo view belongs to a different daemon");
        const recovered = previous && await findNative(host, previous);
        if (recovered) return recovered;
        const live = saved && await findNative(host, saved);
        if (live) {
          if (previous) throw new Error("A different Paseo view creation remains unconfirmed; check the daemon before attaching");
          return live;
        }

        // A daemon-owned workspace in Paseo home keeps TP worktrees out of host lifecycle actions.
        const workspace = join(realpathSync(paseoHome()), "tp-acp-views");
        mkdirSync(workspace, { recursive: true, mode: 0o700 });
        const cwd = realpathSync(workspace), fromLaunch = relative(realpathSync(config.cwd), cwd);
        if (cwd !== workspace || (!isAbsolute(fromLaunch) && fromLaunch !== ".." && !fromLaunch.startsWith(".." + sep))) {
          throw new Error("The Paseo view directory must be outside the TP worktree");
        }
        if (previous && previous.cwd !== cwd) throw new Error("The unconfirmed Paseo view belongs to a different workspace directory");
        attempt = previous ?? { launchId: target.launchId, frontendId: ctx.frontendId, url, serverId: host.serverId,
          agentId: randomUUID(), cwd, marker: nativeMarker(target) };
        createdHere = !previous;
        const request = attempt;
        project.lock(() => {
          current(project, target);
          if (!previous) writeJson(pending, request, true);
          writeJson(nativePointer(cwd, request.agentId), { dir }, true);
        });
        const result = await host.request("agent.create.request", "agent.create.response", {
          agentId: attempt.agentId, idempotencyKey: "tp-view-" + attempt.agentId,
          config: { provider, cwd, title: `TP ${target.project}/${owner(target)}`.slice(0, 100), providerOptions, mcpServers: {} },
          labels: { [label]: attempt.marker }, autoArchive: false,
        }, 15_000);
        const confirmed = matchingAgent(result.agent, attempt);
        if (!confirmed || result.error) throw new Error(typeof result.error === "string" ? result.error : "Paseo returned a different view agent");
        return confirmed;
      });
    } catch (error) {
      const sent = attempt;
      if (!sent) throw error;
      // A disconnect may arrive before the creation is visible. Retrying uses the same agent ID
      // and daemon idempotency key until that exact agent is confirmed.
      const recovered = await withPaseo(ctx.settings, (host) => findNative(host, sent)).catch(() => undefined);
      if (!recovered) throw new Error("Paseo view agent creation is unconfirmed: " + (error as Error).message);
      binding = recovered;
    }
    try {
      if (saved?.agentId !== binding.agentId) {
        project.lock(() => current(project, target));
        await withPaseo(ctx.settings, (host) => hydrateHistory(host, binding));
      }
      project.lock(() => {
        current(project, target);
        if (saved && saved.agentId !== binding.agentId) removePointer(saved, dir);
        writeView(dir, "native", binding);
        rmSync(pending, { force: true });
      });
    } catch (error) {
      if (createdHere) {
        try {
          const archived = await withPaseo(ctx.settings, async (host) => {
            const live = await findNative(host, binding);
            if (!live) return false;
            await archive(host, live);
            return true;
          });
          if (archived) project.lock(() => {
            removePointer(binding, dir);
            rmSync(pending, { force: true });
          });
        } catch { /* Keep the intent for lifecycle reconciliation. */ }
      }
      throw error;
    }
    return { view: nativeRef(target, key, binding), reused: !createdHere };
  });
}

export const nativeChat = { bridge, attach, install } satisfies NonNullable<FrontendAdapter<PaseoSettings>["nativeChat"]>;
