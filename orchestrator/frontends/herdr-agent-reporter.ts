import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { list as interactions } from "../interactions.ts";
import { writeJson } from "../lib.ts";
import { live, owns, runPath } from "../runs.ts";
import { boardGroup, isOpen, load, readProgress, type BoardGroup, type Progress } from "../thread-records.ts";
import { boundTerminal, isBindingId, location, matching, savedBinding } from "./herdr-bindings.ts";
import {
  canonicalSocket, getAgent, getPane, herdrEndpointKey, hostAt, panes, record, releaseAgent, reportAgent, reportPaneMetadata,
  socketInstance, type HerdrHost, type PaneAgentState,
} from "./herdr-host.ts";
import { inlineText } from "./tui-format.ts";
import { projectFor, serialized } from "./view-bindings.ts";
import type { LaunchTarget } from "./contract.ts";
import type { Project } from "../project.ts";
import type { LaunchRecord, LiveState, ThreadRecord } from "../types.ts";

const activeMs = 300, idleMs = 900, rpcTimeoutMs = 1_000;
const tokenTtlMs = 300_000, tokenRenewMs = tokenTtlMs / 3;
const agentName = "tp", blockedLabel = "待回应";
export const HEAD_MARK = "\u200B";
const ranks: Record<BoardGroup, string> = {
  "waiting-on-you": "1", "ready-for-review": "2", landing: "3", working: "4", idle: "5", deferred: "6", resolved: "7",
};
const clearTokens = { tp_project: null, tp_owner: null, tp_group: null, tp_rank: null, tp_sub: null };

type ThreadCard = Pick<ThreadRecord, "id" | "title" | "pr" | "status" | "sync_error"> & { group: BoardGroup; progress?: Progress | null };
const clean = (value: string) => inlineText(value.replace(/\r/g, " ")).replace(/[\p{Cc}\p{Cf}]/gu, "").toWellFormed().trim();
const shorten = (value: string, limit = 80) => [...value].slice(0, limit).join("").trimEnd();

function subLine(thread: ThreadCard, state: LiveState["state"]): string | null {
  const { group, progress } = thread;
  const percent = progress?.percent;
  const amount = typeof percent === "number" && percent >= 0 && percent < 100 ? `~${Math.round(percent)}%` : "";
  const activity = typeof progress?.activity === "string" ? clean(progress.activity) : "";
  const pr = /\/pull\/(\d+)\/?$/.exec(thread.pr ?? "")?.[1];
  let fact = "";
  if (group === "waiting-on-you") {
    const reason = state === "blocked" ? "blocked" : thread.status === "failed" || thread.sync_error ? "failed" : amount;
    fact = ["needs you", reason].filter(Boolean).join(" · ");
  } else if (group === "ready-for-review" || group === "landing") {
    fact = `${group === "landing" ? "landing" : "review"} · ${pr ? `PR #${pr}` : "report"}`;
  } else if (group === "working") fact = amount;
  return shorten([fact, activity === "Waiting for you" && group === "waiting-on-you" ? "" : activity].filter(Boolean).join(" · ")) || null;
}

export function agentMetadata(slug: string, paneId: string, card: string | ThreadCard, state: LiveState["state"]) {
  const thread = typeof card === "string" ? undefined : card;
  const rank = thread ? ranks[thread.group] : "0";
  const name = typeof card === "string" ? shorten(clean(card) || slug, 79) + HEAD_MARK
    : shorten([card.id, clean(card.title)].filter(Boolean).join(" · "));
  return {
    display_agent: name,
    tokens: {
      tp_project: slug, tp_owner: thread?.id ?? "coordinator", tp_rank: rank,
      tp_group: thread ? `${slug}!1!${rank}!${thread.id}` : `${slug}!0!${paneId}`,
      tp_sub: thread ? subLine(thread, state) : state === "blocked" ? "needs you · blocked" : null,
    },
  };
}

interface Report { state: PaneAgentState; message?: string }

function agentState(project: Project, launch: LaunchRecord, run: LiveState, confirmIdle: boolean): Report | undefined {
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

function observation(project: Project, target: LaunchTarget, pane: string, confirmIdle = false) {
  const thread = target.owner.kind === "thread" ? load(project, target.owner.id) : undefined;
  if (thread && !isOpen(thread)) return;
  const launch = thread ? thread.launch : project.coordinator()?.launch;
  if (!owns(launch) || launch.id !== target.launchId) return;
  const run = live(project, launch);
  const report = agentState(project, launch, run, confirmIdle);
  if (!report) return;
  const state = report.state === "blocked" ? { ...run, state: "blocked" as const } : run;
  const progress = thread && readProgress(thread);
  const card = thread ? { ...thread, progress, group: boardGroup(thread, state, progress) } : project.displayName();
  return { report, ...agentMetadata(project.slug, pane, card, state.state) };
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

export async function reportHerdrView(target: LaunchTarget, bindingId: string, socket: string, paneId: string, signal: AbortSignal,
    now = () => performance.now()): Promise<void> {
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
  const presentation = (pane: string, display_agent: string) => ({
    ...authority(pane), source: "tp:ui", applies_to_source: source, display_agent, state_labels: { blocked: blockedLabel },
  });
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
    let sent: Report | undefined, display: string | undefined;
    let sentTokens: ReturnType<typeof agentMetadata>["tokens"] | undefined;
    let bindingPaneId = address.pane;
    let renewAt = 0;
    const tokensDue = (tokens: NonNullable<typeof sentTokens>) => now() >= renewAt || !isDeepStrictEqual(sentTokens, tokens);
    let retryMs = activeMs;
    while (!signal.aborted) {
      let delay: number;
      try {
        if (!stillBound() || socketInstance(socket) !== binding.server) return;
        const observed = observation(project, target, knownPaneId);
        if (!observed) break;
        delay = observed.report.state === "idle" ? idleMs : activeMs;
        const savedPaneId = registered()?.pane?.pane;
        if (verify || savedPaneId !== bindingPaneId || !unchanged(observed.report, sent) ||
            observed.display_agent !== display || tokensDue(observed.tokens)) {
          const connected = host ??= hostAt(socket, rpcTimeoutMs);
          if (connected.instance !== binding.server) return;
          const status = await connected.guarded(async (request) => {
            const pane = await inspect(connected, verify);
            if (pane === "covered") return "covered";
            if (!pane || (!pane.agent && (claimed || sent))) return "lost";
            const latest = observation(project, target, pane.pane, true);
            if (signal.aborted || !latest) return "finished";
            if (pane.agent) staged = claimed = true;
            if (!staged) {
              // Herdr holds this presentation out of sight until this source owns the pane.
              // Staging it first also lets us identify a claim whose RPC receipt was lost.
              await reportPaneMetadata(request, { ...presentation(pane.pane, latest.display_agent), seq: nextSeq() });
              display = latest.display_agent;
              staged = true;
              return "verify";
            }
            if (!pane.agent || !unchanged(latest.report, sent)) {
              sent = undefined;
              await reportAgent(request, { ...authority(pane.pane), ...latest.report, seq: nextSeq() });
              sent = latest.report;
              return "verify";
            }
            if (latest.display_agent !== display) {
              if (pane.displayAgent === undefined || pane.displayAgent === display) {
                await reportPaneMetadata(request, { ...presentation(pane.pane, latest.display_agent), seq: nextSeq() });
                display = latest.display_agent;
                return "verify";
              }
              display = latest.display_agent;
            }
            if (tokensDue(latest.tokens)) {
              await reportPaneMetadata(request, { pane_id: pane.pane, source: "tp:ui", tokens: latest.tokens, ttl_ms: tokenTtlMs, seq: nextSeq() });
              sentTokens = latest.tokens;
              renewAt = now() + tokenRenewMs;
            }
            return "ready";
          });
          if (status === "lost" || status === "finished") break;
          bindingPaneId = savedPaneId ?? bindingPaneId;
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
    let cleared = false;
    retryMs = activeMs;
    do {
      try {
        if (!stillBound() || socketInstance(socket) !== binding.server) return;
        if (!cleared) {
          try {
            await connected.guarded(async (request) => {
              const pane = await inspect(connected, false);
              if (pane && pane !== "covered") {
                await reportPaneMetadata(request, { pane_id: pane.pane, source: "tp:ui", tokens: clearTokens, seq: nextSeq() });
                cleared = true;
              }
            });
          } catch { /* Unreachable metadata expires without holding up agent release. */ }
        }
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
