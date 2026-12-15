import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { list as interactions } from "../interactions.ts";
import { writeJson } from "../lib.ts";
import { live, owns, runPath } from "../runs.ts";
import { isOpen, load } from "../thread-records.ts";
import { boundTerminal, isBindingId, location, matching, savedBinding } from "./herdr-bindings.ts";
import {
  canonicalSocket, getAgent, getPane, herdrEndpointKey, hostAt, panes, record, releaseAgent, reportAgent, reportPaneMetadata,
  socketInstance, type HerdrHost, type PaneAgentState,
} from "./herdr-host.ts";
import { inlineText } from "./tui-format.ts";
import { owner, projectFor, serialized } from "./view-bindings.ts";
import type { LaunchTarget } from "./contract.ts";
import type { Project } from "../project.ts";

const activeMs = 300, idleMs = 900, rpcTimeoutMs = 1_000;
const agentName = "tp", blockedLabel = "待回应";

export function agentMetadata(project: string, ownerName: string) {
  const clean = (value: string) => inlineText(value).replace(/[\p{Cc}\p{Cf}]/gu, "").toWellFormed();
  const token = (value: string) => clean(value).replace(/[^a-z0-9_-]/gi, "").slice(0, 80);
  return {
    display_agent: [...clean(`TP · ${ownerName}`)].slice(0, 64).join("").trimEnd(),
    state_labels: { blocked: blockedLabel },
    tokens: { tp_project: token(project), tp_owner: token(ownerName) },
  };
}

interface Report { state: PaneAgentState; message?: string }

function observation(project: Project, target: LaunchTarget, confirmIdle = false): Report | undefined {
  const thread = target.owner.kind === "thread" ? load(project, target.owner.id) : undefined;
  if (thread && !isOpen(thread)) return;
  const launch = thread ? thread.launch : project.coordinator()?.launch;
  if (!owns(launch) || launch.id !== target.launchId) return;
  const run = live(project, launch);
  if (run.state === "blocked" || (confirmIdle && run.state === "idle")) {
    const pending = interactions(runPath(project, launch.id)).filter(({ state }) => state === "pending");
    if (pending.length) {
      const approvals = pending.filter(({ kind }) => kind === "permission").length;
      const label = approvals === pending.length ? "approval" : approvals ? "request" : "question";
      return { state: "blocked", message: `${pending.length} ${label}${pending.length === 1 ? "" : "s"} pending` };
    }
    // Another view can commit the answer before the runner observes it and updates runtime.json.
    if (run.state === "blocked") return { state: "working" };
  }
  switch (run.state) {
    case "exited": case "error": case "gone": return;
    case "working": return { state: "working" };
    case "idle": return { state: run.error || run.stopping ? "unknown" : "idle" };
    default: return { state: "unknown" };
  }
}

const unchanged = (a: Report, b?: Report) => b !== undefined && a.state === b.state && a.message === b.message;
const pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }).catch(() => {});
const backoff = (ms: number) => Math.min(ms * 2, 2 * idleMs);

function readSequence(file: string, bindingId: string, perBinding: boolean): number {
  try {
    const saved = record(JSON.parse(readFileSync(file, "utf8")));
    if (!perBinding && isBindingId(saved.bindingId) && saved.bindingId !== bindingId) return 0;
    if (saved.bindingId === bindingId && typeof saved.seq === "number" && Number.isSafeInteger(saved.seq) && saved.seq >= 0) {
      return saved.seq;
    }
    throw new Error("Invalid Herdr agent sequence checkpoint");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

export async function reportHerdrView(target: LaunchTarget, bindingId: string, socket: string, paneId: string, signal: AbortSignal): Promise<void> {
  if (!isBindingId(bindingId) || !paneId) return;
  socket = canonicalSocket(socket);
  const project = projectFor(target);
  const key = herdrEndpointKey(socket), dir = join(location(project, target.launchId), key);
  const registered = () => {
    const binding = savedBinding(target, key, dir);
    if (binding?.bindingId === bindingId && binding.socket === socket) return binding;
  };
  let pending = registered();
  while (!signal.aborted && pending?.state === "creating") {
    await pause(activeMs, signal);
    pending = registered();
  }
  const binding = pending;
  const address = binding?.pane;
  if (signal.aborted || binding?.state !== "attached" || !address) return;

  const source = `tp:${bindingId}`;
  const authority = (pane: string) => ({ pane_id: pane, source, agent: agentName });
  const metadata = agentMetadata(project.slug, owner(target));
  const stillBound = () => {
    const saved = registered();
    return saved?.state === "attached" && saved.server === binding.server && saved.pane?.terminal === address.terminal;
  };
  // Protocol 22 omits the authority source for custom agents. Our blocked label is
  // visible only while applies_to_source matches. Other metadata can rename the agent.
  const ownsAgent = (info: NonNullable<Awaited<ReturnType<typeof getAgent>>>) =>
    info.agent === agentName && (info.sessionSource === undefined ? info.stateLabels.blocked === blockedLabel : info.sessionSource === source);
  const coveredLabel = (info: NonNullable<Awaited<ReturnType<typeof getAgent>>>) =>
    info.agent === agentName && (info.sessionSource === undefined || info.sessionSource === source)
    && typeof info.stateLabels.blocked === "string" && info.stateLabels.blocked !== blockedLabel;
  let knownPaneId = paneId, callerVerified = paneId === address.pane;
  const inspect = async (host: HerdrHost, checkAgent: boolean) => {
    let pane = await getPane(host, knownPaneId);
    if (!callerVerified) {
      if (!pane || !boundTerminal(binding, pane)) return;
      callerVerified = true;
    }
    if (!pane || pane.pane !== knownPaneId || !boundTerminal(binding, pane)) {
      const moved = matching(binding, await panes(host));
      if (!moved) return;
      pane = await getPane(host, moved.pane);
      if (!pane || pane.pane !== moved.pane || !boundTerminal(binding, pane)) {
        throw new Error("Herdr pane changed during lookup");
      }
    }
    let covered = coveredLabel(pane);
    if (pane.agent !== undefined ? !ownsAgent(pane) && !covered : pane.sessionSource !== undefined) return;
    if (checkAgent || pane.pane !== knownPaneId) {
      const entry = await getAgent(host, pane.pane);
      if (entry) {
        const coveredEntry = coveredLabel(entry);
        if (entry.terminal !== address.terminal || (!ownsAgent(entry) && !coveredEntry)) return;
        covered ||= coveredEntry;
      }
      if (entry?.agent !== pane.agent) throw new Error("Herdr agent changed during lookup");
    }
    if (!stillBound()) return;
    knownPaneId = pane.pane;
    return covered ? "covered" as const : pane;
  };

  await serialized(dir, async () => {
    // A new binding can start fresh even if a previous binding's checkpoint is unreadable.
    const perBinding = binding.agentSequence === "binding";
    const sequenceFile = join(dir, perBinding ? `agent-seq-${bindingId}.json` : "agent-seq.json");
    let seq: number;
    try { seq = readSequence(sequenceFile, bindingId, perBinding); }
    catch (error) {
      const reason = error instanceof SyntaxError ? "invalid JSON" : (error as Error).message;
      const message = `Cannot recover the Herdr agent sequence for binding ${bindingId} from ${sequenceFile}. ${reason}`;
      try { writeJson(join(dir, "agent-report-error.json"), { bindingId, at: new Date().toISOString(), message }, true); }
      catch { console.error(message); }
      return;
    }
    const nextSeq = () => {
      seq = Math.max(seq + 1, Date.now());
      if (!Number.isSafeInteger(seq)) throw new Error("Invalid Herdr agent sequence");
      writeJson(sequenceFile, { bindingId, seq }, true);
      return seq;
    };
    let host: HerdrHost | undefined;
    let staged = false, claimed = false, verify = true;
    let sent: Report | undefined;
    let retryMs = activeMs;
    while (!signal.aborted) {
      let delay: number;
      try {
        if (!stillBound() || socketInstance(socket) !== binding.server) return;
        const report = observation(project, target);
        if (!report) break;
        delay = report.state === "idle" ? idleMs : activeMs;
        if (verify || !unchanged(report, sent)) {
          const connected = host ??= hostAt(socket, rpcTimeoutMs);
          if (connected.instance !== binding.server) return;
          const status = await connected.guarded(async (request) => {
            const pane = await inspect(connected, verify);
            if (pane === "covered") return "covered";
            if (!pane || (!pane.agent && (claimed || sent))) return "lost";
            const latest = observation(project, target, true);
            if (signal.aborted || !latest) return "finished";
            if (pane.agent) staged = claimed = true;
            if (!staged) {
              // Herdr holds this presentation out of sight until this source owns the pane.
              // Staging it first also lets us identify a claim whose RPC receipt was lost.
              await reportPaneMetadata(request, { ...authority(pane.pane), source: "tp:ui", applies_to_source: source, ...metadata, seq: nextSeq() });
              staged = true;
              return "verify";
            }
            if (pane.agent && unchanged(latest, sent)) return "ready";
            sent = undefined;
            await reportAgent(request, { ...authority(pane.pane), ...latest, seq: nextSeq() });
            sent = latest;
            return claimed ? "ready" : "verify";
          });
          if (status === "lost") return;
          if (status === "finished") break;
          if (status === "covered") {
            verify = true;
            await pause(retryMs, signal);
            retryMs = backoff(retryMs);
            continue;
          }
          verify = status === "verify";
          if (verify) delay = activeMs;
        }
        retryMs = activeMs;
      } catch {
        verify = true;
        delay = retryMs;
        retryMs = backoff(retryMs);
      }
      await pause(delay, signal);
    }
    if (!host || !staged) return;
    const connected = host;
    retryMs = activeMs;
    do {
      try {
        if (!stillBound() || socketInstance(socket) !== binding.server) return;
        const covered = await connected.guarded(async (request) => {
          const pane = await inspect(connected, false);
          if (pane === "covered") return true;
          if (pane?.agent === agentName) {
            await releaseAgent(request, { ...authority(pane.pane), seq: nextSeq() });
          }
          return false;
        });
        if (!covered) return;
      } catch { /* Recheck ownership before retrying a failed release. */ }
      if (signal.aborted) return;
      await pause(retryMs, signal);
      retryMs = backoff(retryMs);
    } while (!signal.aborted);
  }, ".agent-report.lock", 3_000);
}
