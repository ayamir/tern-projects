// Runs the ACP agent of one launch and relays between it and TP's own ACP client: it opens the
// session, hands over queued prompts, records requests that wait for a person, and writes the
// launch's runtime.json. Frontends attach to those records and never to its streams.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { AcpMessage, AgentCapabilities, InitializeResult, PromptParams, SessionResult, TurnResult } from "../../core/acp.ts";
import { record as account } from "../../core/ledger.ts";
import { now, readJson, readText, writeJson } from "../../core/lib.ts";
import { lifecycleStdio } from "../../core/lock.ts";
import type { LaunchConfig } from "../../core/types.ts";
import { headlessClient } from "../acp-client.ts";
import { nativeClaudeEnv, useNativeClaude } from "../adapters/claude.ts";
import { methods as personal } from "../interactions.ts";
import { acceptDelivery, acceptShutdown, beginDelivery, completeDelivery, delivering, deliveryRpc, endDelivery, nextPrompt, promptFiles,
  type PromptRecord } from "../prompt-queue.ts";
import { createDialogs, type Rpc, type Written } from "./dialogs.ts";
import { createSession, type SessionOpenParams } from "./session.ts";
import { writeState } from "./state.ts";
import { createTurns, type TurnOutcome } from "./turns.ts";

// The queued prompt being handed to the agent.
interface RunnerDelivery extends PromptRecord { file: string; deadline: number; steerId?: Rpc; attempt?: "steer" | "prompt" }
export interface ShutdownRequest { id?: string; ifIdle?: boolean }

const steeringMethod = "_session/steering";
const inputTimeout = 15_000;
const frame = (message: unknown): string => `${JSON.stringify(message)}\n`;

export async function relay(config: LaunchConfig, location: string, env: NodeJS.ProcessEnv): Promise<void> {
  const antigravity = config.profile === "antigravity";
  const nativeClaude = config.profile === "claude" && config.native;
  // A resumed session with view edits keeps the model it last had.
  const model = config.resume && !config.reconfigure && config.viewConfig ? config.original?.model : config.model;
  if (config.profile === "claude") {
    delete env.CLAUDECODE;
    if (nativeClaude) Object.assign(env, nativeClaudeEnv(model));
    else if (model?.includes("/")) env.ANTHROPIC_CUSTOM_MODEL_OPTION = model;
  }
  const shutdown = join(location, "shutdown.json");
  const client = headlessClient({ cwd: config.cwd, resume: config.resume, transcript: join(location, "events.jsonl") });
  // stdin, stdout and stderr are always pipes; lifecycleStdio() only adds lock descriptors after them.
  const child = spawn(config.adapter.command, config.adapter.args, { cwd: config.cwd, env, stdio: lifecycleStdio() }) as ChildProcessWithoutNullStreams;
  const toAgent = (message: unknown, done?: Written): boolean => child.stdin.write(frame(message), done);
  const toClient = (message: unknown): boolean => client.output.write(frame(message));

  const turns = createTurns({ fresh: !config.resume });
  // The runner's own replies passing through the client, by JSON-RPC ID: run once written.
  const ownReplies = new Map<Rpc, Written>();
  const exited = Promise.withResolvers<void>();
  let ending = false, ended = false, crashed = false, pipeFailed = false, steering = false;
  let error = "", turnError: string | undefined, deliveryError = "";
  let initializeId: Rpc, agentCapabilities: AgentCapabilities | undefined, delivery: RunnerDelivery | undefined;
  let killTimer: NodeJS.Timeout | undefined, interval: NodeJS.Timeout | undefined;

  const session = createSession({
    config, location, toAgent, toClient, stop, changed: status, ending: () => ending,
    opened() { error = ""; turnError = undefined; },
    failed(reason) { error = reason; },
  });
  const dialogs = createDialogs({
    launchId: config.id, location, session: () => session.id, turn: turns.current, changed: status,
    // Through the client, so the transcript records it.
    cancel: client.cancel,
    respond(id, result, done) {
      ownReplies.set(id, done);
      client.respond({ jsonrpc: "2.0", id, result });
    },
  });

  function status(): void {
    const failure = turnError || error;
    const state = ended ? (failure ? "error" : "exited") : dialogs.size ? "blocked"
      : turns.size || delivery ? "working" : turnError ? "error" : session.ready ? "idle" : "starting";
    writeState(location, {
      state, session: session.id, session_config: session.config, turn: turns.current(), steering, startup_mode: session.startupMode,
      agent_capabilities: agentCapabilities,
      // The session opened with this launch's configuration confirmed.
      ...(session.ready && { opened: true }),
      ended, error: failure || deliveryError, resume_failed: session.resumeFailed,
    });
  }

  function stop(reason = ""): void {
    if (ending) return;
    ending = true;
    error = reason;
    clearInterval(interval);
    session.close(reason);
    child.stdin.end();
    if (child.pid) {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref();
    }
  }

  // Test hook (TP_RUNNER_FAULT=after-send:<request ID>): the runner dies after handing that
  // delivery to ACP but before recording it, optionally TP_RUNNER_FAULT_DELAY ms later.
  function crashAfterSend(): boolean {
    if (process.env.TP_RUNNER_FAULT !== `after-send:${delivery!.key}`) return false;
    crashed = true;
    setTimeout(() => process.exit(87), Number(process.env.TP_RUNNER_FAULT_DELAY) || 0);
    return true;
  }

  function confirmDelivery(turn: string | undefined): void {
    if (!crashAfterSend()) {
      acceptDelivery(location, delivery!.file);
      if (turn) turns.accepted(turn, delivery!.file);
    }
    delivery = undefined;
    deliveryError = "";
  }

  function recordSteering(message: AcpMessage): void {
    if (delivery?.steerId === undefined || delivery.steerId !== message.id) return;
    const outcome = (message.result as TurnResult | undefined)?.outcome;
    if (outcome === "injected" || outcome === "startedNewTurn") confirmDelivery(turns.current());
    else {
      // Input that wasn't steered goes out as an ordinary prompt once the turn ends.
      delete delivery.steerId;
      delete delivery.attempt;
      if (outcome !== "promptRequired") deliveryError = message.error?.message ?? "ACP could not steer the active turn";
    }
    status();
  }

  function completeTurn({ files, stopReason, error, durationMs, usage }: TurnOutcome): void {
    turnError = error;
    if (crashed) return;
    for (const file of files) completeDelivery(location, file, { stopReason, error });
    // <project>/.state/runs/<launch ID>
    const dir = dirname(dirname(dirname(location)));
    if (config.binding) account({ dir, slug: basename(dir) }, "turn.completed", {
      profile: config.profile_name ?? config.profile ?? "", agent: config.profile ?? "", model: session.config?.model ?? config.model ?? null,
      durationMs, stopReason: stopReason ?? null, error: error !== undefined, usage,
    }, { threadId: config.binding.thread, launchId: config.id });
  }

  // The frame that goes on to the agent, or undefined for none.
  function fromClient(message: AcpMessage): AcpMessage | undefined {
    const { id, method } = message;
    if (!method) {
      const sent = ownReplies.get(id);
      if (!sent) return message;
      ownReplies.delete(id);
      toAgent(message, sent);
      return;
    }
    if (method === "initialize") initializeId = id;
    if (method === "session/new" || method === "session/load") {
      if (nativeClaude) useNativeClaude(message.params as SessionOpenParams, nativeClaudeEnv(model), { cwd: config.cwd, model });
      session.open(message);
      return message;
    }
    const kind = method === steeringMethod ? "steer" : method === "session/prompt" ? "prompt" : undefined;
    if (!kind) return message;
    const { sessionId, prompt } = message.params as PromptParams;
    const handedOver = delivery && delivery.attempt === kind && id === deliveryRpc(delivery.file, kind);
    if (kind === "prompt") {
      turnError = undefined;
      const turn = turns.start(id, sessionId);
      if (handedOver) confirmDelivery(turn);
      status();
      return message;
    }
    if (handedOver) delivery!.steerId = id;
    if (!antigravity) return message;
    // Antigravity takes a second prompt into its running turn instead of a steering request.
    const active = [...turns.prompts].find(([, entry]) => entry.session === sessionId && entry.replaces === undefined);
    if (active && ![...turns.prompts.values()].some(({ replaces }) => replaces === active[0])) {
      turns.prompts.set(id, { ...active[1], replaces: active[0] });
      status();
      return { ...message, method: "session/prompt", params: { sessionId, prompt } };
    }
    const response: AcpMessage = active
      ? { jsonrpc: "2.0", id, error: { code: -32000, message: "Antigravity is applying another steer" } }
      : { jsonrpc: "2.0", id, result: { outcome: "promptRequired", reason: "noRunningTurn" } };
    recordSteering(response);
    toClient(response);
  }

  function initialized(message: AcpMessage): void {
    initializeId = undefined;
    const result = message.result as InitializeResult & SessionResult | undefined;
    if (result) agentCapabilities = result.agentCapabilities ?? {};
    if (antigravity && result) result._meta = { ...result._meta, steering: { supported: true } };
    steering = result?._meta?.steering?.supported === true;
    session.initialized(result);
    status();
  }

  // The frame that goes on to the client, or undefined for none.
  function fromAgent(message: AcpMessage): AcpMessage | undefined {
    if (message.method) {
      session.track(message);
      turns.track(message);
      if (personal.has(message.method) && message.id !== undefined) dialogs.open(message);
      else if (message.method === "$/cancel_request") dialogs.end((message.params as { requestId?: Rpc } | undefined)?.requestId, "cancelled", "the agent withdrew it");
      return message;
    }
    if (session.settle(message)) return;
    session.track(message);
    if (initializeId !== undefined && message.id === initializeId) initialized(message);
    const prompt = turns.prompts.get(message.id);
    if (prompt && (message.result as TurnResult | undefined)?.stopReason === "end_turn") {
      const continuation = [...turns.prompts].find(([, entry]) => entry.replaces === message.id);
      if (continuation) {
        const [id, entry] = continuation;
        turns.prompts.delete(message.id);
        delete entry.replaces;
        entry.replyTo = prompt.replyTo ?? message.id;
        const response: AcpMessage = { jsonrpc: "2.0", id, result: { outcome: "injected" } };
        recordSteering(response);
        return response;
      }
    }
    // A replaced prompt that ended otherwise: its steer was applied, and it has no turn left to report.
    const forwarded: AcpMessage = prompt?.replaces !== undefined && message.result ? { ...message, result: { outcome: "injected" } } : message;
    recordSteering(forwarded);
    if (session.awaits(message.id)) return session.answered(message);
    if (!prompt) return message;
    const outcome = turns.finish(message, dialogs.cancelled(prompt.turn));
    if (outcome) completeTurn(outcome);
    if (![...turns.prompts.values()].some((entry) => entry.session === prompt.session)) dialogs.endSession(prompt.session, "its turn ended");
    status();
    return prompt.replaces === undefined && prompt.replyTo !== undefined ? { ...forwarded, id: prompt.replyTo } : forwarded;
  }

  function connect(input: Readable, output: Writable, observe: (message: AcpMessage) => AcpMessage | undefined) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (ending || !line.trim()) return;
      try {
        const forwarded = observe(JSON.parse(line));
        if (forwarded) output.write(frame(forwarded));
      } catch (failure) { stop((failure as Error).message); }
    });
    return reader;
  }

  // Steer into the active turn, otherwise send an ordinary prompt.
  function handOver(): void {
    delivery!.attempt = turns.size ? "steer" : "prompt";
    void client[delivery!.attempt](session.id!, delivery!.text, deliveryRpc(delivery!.file, delivery!.attempt), delivery!.prompt);
  }

  // What keeps an idle-only shutdown from being accepted, or "" when idle.
  function busy(): string {
    if (!session.ready || session.opening) return "its session is opening";
    if (dialogs.size) return "a request waits for an answer";
    if (turns.size) return "a turn is running";
    if (session.changing) return "a session configuration change is pending";
    if (delivery || delivering(location)) return "a prompt is claimed";
    return promptFiles(join(location, "queue")).length ? "a prompt is queued" : "";
  }

  // TP_RUNNER_SHUTDOWN_HOLD suspends the runner, while that file exists, at an idle-only request:
  // between finding itself idle and taking it (the file is empty), or after taking it and checking
  // again (the file says "accepted"), so tests can interleave a caller at that point.
  function holdShutdown(point: string): void {
    const hold = process.env.TP_RUNNER_SHUTDOWN_HOLD;
    if (!hold || !existsSync(hold) || readText(hold).trim() !== point) return;
    writeFileSync(`${hold}.held`, "");
    while (existsSync(hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }

  // Takes a shutdown request; true once the runner is ending.
  function takeShutdown(): boolean {
    const request = readJson<ShutdownRequest>(shutdown);
    if (!request) return false;
    let reason: string | undefined = request.ifIdle ? busy() : "";
    // An idle-only request is taken only if its caller has not withdrawn it meanwhile (then the
    // runner goes on), and is still refused if a prompt arrived before it was taken.
    if (request.ifIdle && !reason) {
      holdShutdown("");
      reason = acceptShutdown(location) ? busy() : undefined;
      if (reason === "") holdShutdown("accepted");
    }
    if (reason === "") { stop(); return true; }
    if (reason) {
      const { id } = readJson<ShutdownRequest>(join(location, "shutdown-accepted.json")) ?? request;
      // Prompts may be queued again once the accepted request is gone, before its caller hears why.
      rmSync(join(location, "shutdown-accepted.json"), { force: true });
      rmSync(shutdown, { force: true });
      writeJson(join(location, "shutdown-refused.json"), { id, reason, at: now() }, true);
    }
    return false;
  }

  function poll(): void {
    // Checked before anything is claimed below, so an accepted idle-only request ends an idle runner.
    if (takeShutdown()) return;
    // An accepted interrupt goes first, so no answer decided meanwhile reaches its turn.
    dialogs.takeInterrupt();
    dialogs.poll();
    session.poll();
    if (delivery) {
      // The client may confirm synchronously, clearing `delivery`.
      if (!delivery.attempt && !turns.size) return handOver();
      if (turns.size) delivery.deadline = Date.now() + inputTimeout;
      else if (Date.now() >= delivery.deadline) throw new Error("ACP did not accept the queued prompt");
      return;
    }
    if (crashed || !session.ready || session.opening || (turns.size ? !steering : dialogs.size)) return;
    const queued = nextPrompt(location, { steerOnly: turns.size > 0 });
    if (!queued || !beginDelivery(location, queued.file)) return;
    delivery = { ...queued, deadline: Date.now() + inputTimeout };
    status();
    handOver();
  }

  status();
  const clientInput = connect(client.input, child.stdin, fromClient);
  const agentInput = connect(child.stdout, client.output, fromAgent);
  child.stderr.pipe(process.stderr, { end: false });
  child.stdin.on("error", (failure: NodeJS.ErrnoException) => {
    pipeFailed = !ending && failure.code === "EPIPE";
    stop(failure.message);
  });
  child.on("error", (failure) => stop(failure.message));
  child.once("close", (code, signal) => {
    const exit = code === 0 ? "" : `ACP adapter exited (${signal ?? code})`;
    // An adapter that exited on its own: its exit status explains the failed write to it.
    if (exit && pipeFailed) error = exit;
    stop(exit);
    clearTimeout(killTimer);
    ended = true;
    // The relay never forwarded a pending prompt; a steer it forwarded may have been applied.
    if (delivery && !crashed) {
      endDelivery(location, delivery.file, delivery.steerId === undefined ? "failed" : "uncertain", error || "the runner stopped");
    }
    dialogs.endAll("the runner stopped");
    turns.prompts.clear();
    status();
    exited.resolve();
  });
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"];
  const handleSignal = () => stop();
  for (const signal of signals) process.on(signal, handleSignal);
  // TP_RUNNER_POLL_MS lets tests hold a recorded decision before the runner delivers it.
  interval = setInterval(() => {
    try { poll(); } catch (failure) { stop((failure as Error).message); }
  }, Number(process.env.TP_RUNNER_POLL_MS) || 250);
  client.open().catch((failure) => stop(`ACP session: ${failure.message}`));
  await exited.promise;
  clientInput.close();
  agentInput.close();
  for (const signal of signals) process.off(signal, handleSignal);
  if (error) throw new Error(error);
}
