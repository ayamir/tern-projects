import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentNames, executable } from "./config.mjs";
import { REPO, TP_LAUNCHER, now, readJson, sha256, sh, writeJson } from "./lib.mjs";
import { released, withLifecycleLock } from "./lifecycle-lock.mjs";
import {
  busyError, delivering, interruptTurn, promptFiles, queuePrompt, requestShutdown, shutdownAccepted, stoppingError, withdrawShutdown,
} from "./prompt-queue.mjs";
import { cancelTurn } from "./interactions.mjs";
import { assertCurrent, runPath } from "./runs.mjs";
import * as frontends from "./frontends.mjs";

const bridge = join(REPO, "bin", "acp-attach.mjs");

export const panePath = (project, id, ...parts) => project.path(".state", "panes", id, ...parts);
// Directory identity and launch checks belong to the working-copy module; re-exported for older importers.
export { dirIdentity, verifyLaunch } from "./working-copy.mjs";
// The prompt queue is shared by every execution backend; re-exported for older importers.
export { claimPrompt, interruptTurn, nextPrompt, promptReceipt, queuePrompt } from "./prompt-queue.mjs";

const connectionFile = (project) => project.path(".state", "tern.json");

// Tern endpoint, per field in this fixed order: the project's own Tern record (.state/tern.json),
// legacy project.json fields, then the connection of the selected Tern frontend (by default the
// active one). Without any of them Tern uses its default endpoint.
export function connection(project, settings = frontends.active(project.root, "tern")?.settings) {
  const own = readJson(connectionFile(project)) ?? {}, legacy = project.state();
  const frontend = settings ?? {};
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

function tern(project, args, endpoint = connection(project)) {
  const { socket, configDir: config } = endpoint;
  const result = sh([process.env.TP_TERN || "tern", ...args], undefined, undefined, {
    timeout: 8000,
    env: { TERN_DAEMON_SOCKET: socket || undefined, TERN_CONFIG_DIR: config || undefined, TERN_PANE: undefined, TERN_WINDOW_KEY: undefined },
  });
  if (!result.ok) throw new Error(`tern ${args[0]}: ${result.out}`);
  return result.stdout;
}

export function inspect(project, endpoint) {
  const view = JSON.parse(tern(project, ["inspect", "--json"], endpoint));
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

export function live(project, launch, view) {
  if (!launch) return { state: "unstarted" };
  if (!view) return { state: "unknown" };
  const pane = matching(view, launch.id);
  const location = panePath(project, launch.id);
  // Read in the reverse order a prompt advances, as runs.live() does.
  const queued = promptFiles(join(location, "queue")).length;
  const claimed = delivering(location);
  // A runtime that is not an object (JSON null) says nothing: the pane and launch lock decide.
  const recorded = readJson(join(location, "runtime.json"), {});
  const state = recorded && typeof recorded === "object" ? recorded : {};
  if (!pane && !state.ended && !launch.confirmed) return { ...state, state: "uncertain" };
  if (!pane || pane.exited != null) {
    const ended = Boolean(state.ended || released(location));
    return { ...state, ended, state: state.state === "error" ? "error" : ended ? "exited" : "gone", block: pane?.pane };
  }
  return {
    ...state, queued, block: pane.pane, ...(shutdownAccepted(location) && { stopping: true }),
    state: state.ended ? (state.state === "error" ? "error" : "exited") : state.state === "idle" && (queued || claimed) ? "working" : state.state ?? "starting",
  };
}

export function sessionNames(project) {
  const suffix = `${project.slug}-${sha256(project.dir).slice(0, 10)}`;
  return [`tp-${suffix}`, `pp-${suffix}`];
}

// Confirms a legacy Tern launch whose pane already runs it. New launches are independent runs
// (runs.mjs) that Tern only shows through attach().
export function dispatch(project, existing, record) {
  const view = inspect(project);
  const pane = matching(view, existing.id);
  if (!pane) throw new Error(`no pane for launch ${existing.id}; use restart after checking its status. The original launch was retained.`);
  const tab = existing.tab ?? (existing.confirmed ? undefined : tabFor(view, pane.pane)?.id);
  const found = { ...existing, confirmed: true, block: pane.pane, tab };
  record(found);
  return found;
}

// A Tern view of an independent launch: its pane runs bin/acp-attach.mjs, which shows the launch
// and forwards native input and answers, so closing it never ends the launch. Each Tern endpoint
// keeps its own record of where the pane is, in Tern's namespace; attaching again rebuilds it.
export const viewPath = (project, id, ...parts) => project.path(".state", "views", "tern", id, ...parts);
const endpointKey = ({ socket, configDir }) => sha256(`${socket}\0${configDir}`).slice(0, 16);
const viewDir = (project, id, endpoint) => viewPath(project, id, endpointKey(endpoint));
export const viewRecord = (project, launch, endpoint = connection(project)) => launch && readJson(join(viewDir(project, launch.id, endpoint), "view.json"));
// Every endpoint's view of this launch.
export const viewRecords = (project, launch) => (existsSync(viewPath(project, launch.id)) ? readdirSync(viewPath(project, launch.id)) : [])
  .map((key) => readJson(viewPath(project, launch.id, key, "view.json"))).filter((record) => record?.endpoint);

// The pane showing this launch in `view` (inspected at `endpoint`), if Tern still has one.
export function viewBlock(project, launch, view, endpoint) {
  if (!viewRecord(project, launch, endpoint)) return;
  try { return matching(view, launch.id)?.pane; } catch { return undefined; }
}

// Opens a view of a running independent launch in the selected Tern frontend (by default the
// active one), or returns the one already open there. It never starts, restarts or messages the
// launch. Attaches to one endpoint are serialized, so concurrent callers converge on one pane;
// every write is a project write that first rechecks that the launch is still current.
export function attach(project, launch, location, frontend = frontends.active(project.root, "tern")) {
  const endpoint = connection(project, frontend?.settings);
  const dir = viewDir(project, launch.id, endpoint), native = join(dir, "tern");
  const config = project.lock(() => {
    assertCurrent(project, launch.id);
    mkdirSync(native, { recursive: true, mode: 0o700 });
    return readJson(join(location, "launch.json"));
  });
  return withLifecycleLock({ root: dir }, () => {
    let view = inspect(project, endpoint);
    let pane = matching(view, launch.id);
    // A pane whose view process exited shows nothing; it is replaced.
    if (pane && pane.exited != null) {
      view = closeBlock(project, pane.pane, endpoint);
      pane = undefined;
    }
    let block = pane?.pane, tab = pane && tabFor(view, pane.pane)?.id;
    if (!pane) {
      const marker = launchMarker(launch.id);
      const session = project.lock(() => {
        assertCurrent(project, launch.id);
        writeJson(join(native, "settings.json"), {
          agents: { custom: [{ id: marker, name: agentNames[config.profile] ?? "Agent", command: TP_LAUNCHER, args: ["--node", bridge, join(location, "launch.json"), marker] }], own_tools: [marker] },
        }, true);
        return readJson(join(location, "runtime.json"))?.session;
      });
      const [name, legacyName] = sessionNames(project);
      const existing = view.sessions.find((item) => item.name === name) ?? view.sessions.find((item) => item.name === legacyName);
      try {
        const result = JSON.parse(tern(project, [
          "new", existing ? "tab" : "session", existing?.name ?? name, "--json", "--keep-open", "--cwd", config.cwd,
          "--", "/usr/bin/env", `TERN_CONFIG_DIR=${native}`, ...(process.env.TP_ATTACH_TRACE ? [`TP_ATTACH_TRACE=${process.env.TP_ATTACH_TRACE}`] : []), executable(process.env.TP_TERN || "tern"), "acp", marker, ...(session ? ["--resume", session] : []),
        ], endpoint));
        if (!Number.isSafeInteger(result.block) || result.block <= 0) throw new Error("Tern did not return a block ID");
        ({ block, tab } = result);
      } catch (error) {
        // The reply may be lost after Tern created the pane.
        view = inspect(project, endpoint);
        const found = matching(view, launch.id);
        if (!found) throw new Error(`Tern view of launch ${launch.id} could not be opened: ${error.message}`, { cause: error });
        block = found.pane;
        tab = tabFor(view, block)?.id;
      }
      try { tern(project, ["rename", String(block), config.title.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100)], endpoint); } catch {}
    }
    const record = { launchId: launch.id, block, ...(Number.isSafeInteger(tab) && tab > 0 && { tab }), frontend: frontend?.id ?? "tern", endpoint, at: now() };
    return project.lock(() => {
      try { assertCurrent(project, launch.id); }
      catch (error) {
        // The launch was replaced or ended meanwhile: the new pane would show a stale launch.
        if (!pane) try { closeBlock(project, block, endpoint); } catch {}
        throw error;
      }
      writeJson(join(dir, "view.json"), record, true);
      return { ...record, reused: Boolean(pane) };
    });
  }, ".view.lock", { wait: 15_000 });
}

// Closes the launch's view pane at every endpoint that recorded one (and, with attachments, the
// splits and PiPs of its tab). Only views go; the launch was ended or keeps running on its own.
export function detach(project, launch, { withAttachments = false } = {}) {
  for (const { endpoint, tab } of viewRecords(project, launch)) {
    let view;
    // Tern not running shows nothing; a view pane left behind only shows the ended launch.
    try { view = inspect(project, endpoint); } catch { continue; }
    const owner = matching(view, launch.id)?.pane;
    if (withAttachments) view = closeAttachments(project, { ...launch, tab }, owner, view, view, endpoint);
    const primary = matching(view, launch.id);
    if (primary) closeBlock(project, primary.pane, endpoint);
  }
}

export function queue(project, launch, text, key = randomUUID(), view = inspect(project), { steer = false } = {}) {
  const status = live(project, launch, view);
  if (!["starting", "idle", "working", "blocked"].includes(status.state)) throw new Error(`pane is ${status.state}; restart it before prompting`);
  if (status.stopping) throw stoppingError(launch.id);
  queuePrompt(panePath(project, launch.id), text, key, { steer });
}

export function focus(project, launch, frontend) {
  const endpoint = connection(project, frontend?.settings);
  const view = inspect(project, endpoint);
  const block = launch?.ui === "run" ? viewBlock(project, launch, view, endpoint) : live(project, launch, view).block;
  if (!block) throw new Error(launch?.ui === "run" ? "no Tern view shows this launch; run tp thread attach --frontend tern first" : `pane is ${live(project, launch, view).state}`);
  tern(project, ["focus", String(block)], endpoint);
  return block;
}

export function interrupt(project, launch, turn) {
  const state = live(project, launch, inspect(project));
  if (!state.turn || !["working", "blocked"].includes(state.state)) throw new Error(`there is no active turn (${state.state})`);
  if (turn !== undefined && turn !== state.turn) throw new Error(`turn ${turn} is not the active turn ${state.turn}`);
  cancelTurn(panePath(project, launch.id), state.turn);
  interruptTurn(panePath(project, launch.id), state.turn);
}

function closeBlock(project, block, endpoint) {
  let failure;
  try { tern(project, ["close", String(block)], endpoint); }
  catch (error) { failure = error; }
  const view = inspect(project, endpoint);
  if (tabFor(view, block) || view.panes.some((pane) => pane.pane === block)) {
    throw failure ?? new Error(`Tern block ${block} is still open`);
  }
  return view;
}

function closeAttachments(project, launch, owner, layout, view, endpoint) {
  const title = readJson(join(launch.ui === "run" ? runPath(project, launch.id) : panePath(project, launch.id), "launch.json"))?.title;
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
    if (tabFor(view, id)?.id === tab.id) view = closeBlock(project, id, endpoint);
  }
  if (tabsIn(view).find(({ id }) => id === tab.id)?.blocks.some(attached)) {
    throw new Error(`Tern tab ${tab.id} still has attached blocks. Retry thread resolve.`);
  }
  return view;
}

export const olderExecutorError = (id) => Object.assign(new Error(`launch ${id} runs an older executor that cannot be ended only when idle, `
  + "so it keeps running on its Tern channel and nothing was started. Finish or answer its turn there and exit that Agent "
  + "(or close its Tern pane)"), { older: true });

// `ifIdle` ends an ACP launch only if its runner finds nothing queued, claimed or running (runs.close()).
export function close(project, launch, { withAttachments = false, ifIdle = false } = {}) {
  if (!launch) return;
  const before = inspect(project);
  const state = live(project, launch, before);
  if (state.state === "uncertain") throw new Error("cannot close an unconfirmed launch");
  const location = panePath(project, launch.id);
  if (state.block && !state.ended && ["starting", "working", "blocked", "idle"].includes(state.state)) {
    // An older runner (c4df246) stops on any request: an idle-only one could end a turn it just began.
    if (ifIdle && launch.ui === "acp" && !state.close_if_idle) throw olderExecutorError(launch.id);
    const refused = requestShutdown(location, ifIdle && launch.ui === "acp");
    const delay = new Int32Array(new SharedArrayBuffer(4));
    const answered = () => refused() || readJson(join(location, "runtime.json"))?.ended || (launch.ui === "acp" && released(location));
    const wait = () => { for (let attempt = 0; attempt < 50 && !answered(); attempt++) Atomics.wait(delay, 0, 0, 50); };
    wait();
    // A withdrawal that loses to the runner taking the request waits for that runner's answer.
    if (ifIdle && launch.ui === "acp" && !answered() && !withdrawShutdown(location)) wait();
    if (refused()) throw busyError(launch.id, refused());
  }
  const view = inspect(project);
  const final = live(project, launch, view);
  if (!final.ended && !(launch.ui === "acp" && released(location))) {
    throw new Error("Agent stop could not be confirmed; retry after it exits");
  }
  if (withAttachments) {
    const remaining = closeAttachments(project, launch, final.block ?? state.block, final.block ? view : before, view);
    const primary = matching(remaining, launch.id);
    if (primary) closeBlock(project, primary.pane);
  } else if (final.block) tern(project, ["close", String(final.block)]);
}
