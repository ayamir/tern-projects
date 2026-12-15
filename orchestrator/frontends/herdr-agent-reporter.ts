import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { list as interactions } from "../interactions.ts";
import { readJson, writeJson } from "../lib.ts";
import { live, owns, runPath } from "../runs.ts";
import { isOpen, load } from "../thread-records.ts";
import { isBindingId, location, matching, savedBinding } from "./herdr-bindings.ts";
import {
  canonicalSocket, getAgent, getPane, herdrEndpointKey, HerdrRpcError, hostAt, releaseAgent, reportAgent, reportPaneMetadata,
  samePane, socketInstance, type HerdrHost, type PaneAgentState,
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
  if (signal.aborted || binding?.state !== "attached" || !address || address.pane !== paneId) return;

  const source = `tp:${bindingId}`;
  const authority = { pane_id: paneId, source, agent: agentName };
  const metadata = agentMetadata(project.slug, owner(target));
  const stillBound = () => {
    const saved = registered();
    return saved?.state === "attached" && saved.server === binding.server && saved.pane && samePane(saved.pane, address);
  };
  // Protocol 22 exposes the effective presentation, which is only visible for applies_to_source.
  const ownsAgent = (info: NonNullable<Awaited<ReturnType<typeof getAgent>>>) =>
    info.agent === agentName && (info.sessionSource === undefined || info.sessionSource === source)
    && info.displayAgent === metadata.display_agent && info.stateLabels.blocked === blockedLabel;
  const inspect = async (host: HerdrHost, checkAgent: boolean) => {
    const entry = checkAgent ? await getAgent(host, paneId) : undefined;
    if (entry && (!samePane(entry, address) || !ownsAgent(entry))) return;
    const pane = await getPane(host, paneId);
    if (!pane || !matching(binding, [pane]) || !stillBound() ||
        (checkAgent && entry?.agent !== pane.agent) ||
        (pane.agent !== undefined ? !ownsAgent(pane) : pane.sessionSource !== undefined)) return;
    return pane;
  };

  await serialized(dir, async () => {
    // Keep the sequence across wrapper restarts, including clock rollback and lost receipts.
    const sequenceFile = join(dir, "agent-seq.json");
    const previous = readJson<{ bindingId: string; seq: number }>(sequenceFile);
    let seq = previous?.bindingId === bindingId ? previous.seq : 0;
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid Herdr agent sequence");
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
            if (!pane || (!pane.agent && (claimed || sent))) return "lost";
            const latest = observation(project, target, true);
            if (signal.aborted || !latest) return "finished";
            if (pane.agent) staged = claimed = true;
            if (!staged) {
              // Herdr holds this presentation out of sight until this source owns the pane.
              // Staging it first also lets us identify a claim whose RPC receipt was lost.
              await reportPaneMetadata(request, { ...authority, source: "tp:ui", applies_to_source: source, ...metadata, seq: nextSeq() });
              staged = true;
              return "verify";
            }
            if (pane.agent && unchanged(latest, sent)) return "ready";
            sent = undefined;
            await reportAgent(request, { ...authority, ...latest, seq: nextSeq() });
            sent = latest;
            return claimed ? "ready" : "verify";
          });
          if (status === "lost") return;
          if (status === "finished") break;
          verify = status === "verify";
          if (verify) delay = activeMs;
        }
        retryMs = activeMs;
      } catch (error) {
        if (error instanceof HerdrRpcError && error.code === "pane_not_found") return;
        verify = true;
        delay = retryMs;
        retryMs = Math.min(retryMs * 2, 2 * idleMs);
      }
      await pause(delay, signal);
    }
    if (host && staged && stillBound()) {
      const connected = host;
      await connected.guarded(async (request) => {
        if ((await inspect(connected, false))?.agent === agentName) {
          await releaseAgent(request, { ...authority, seq: nextSeq() });
        }
      });
    }
  }, ".agent-report.lock", 3_000);
}
