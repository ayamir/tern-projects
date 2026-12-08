import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { clean, openChat, type Chat, type ChatOutcome } from "../orchestrator/agent-chat.ts";
import { claude } from "../orchestrator/agent-claude.ts";
import { codex } from "../orchestrator/agent-codex.ts";
import { agentProfile } from "../orchestrator/config.ts";
import { now, readJson, writeJson } from "../orchestrator/lib.ts";
import { lifecycleStdio, withLifecycleLock } from "../orchestrator/lifecycle-lock.ts";
import { claimPrompt, interruptTurn, nextPrompt, queuePrompt } from "../orchestrator/prompt-queue.ts";
import { verifyLaunch, type LaunchPlacement } from "../orchestrator/working-copy.ts";
import type { AgentRequest, LaunchConfig, LegacyAgent, LegacyAgentClient } from "../orchestrator/types.ts";

// The pane agent starts only for a launch record; without one it fails at once, as before.
const config = readJson<LaunchConfig>(process.argv[2])!;
const location = dirname(process.argv[2]);
const runtime = join(location, "runtime.json");
const pending = new Map<string, AgentRequest>();
const calls = new Map<unknown, { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
let child: ChildProcessWithoutNullStreams | undefined, agent: LegacyAgent, input: Interface | undefined, chat: Chat | null | undefined,
  interval: NodeJS.Timeout | undefined, handleId = 0, turn: string | undefined, session = config.resume;
let ready = false, working = false, ending = false, ended = false, error = "";
const exited = Promise.withResolvers<void>();

function status(): void {
  const state = ended ? (error ? "error" : "exited") : pending.size ? "blocked" : working ? "working" : ready ? "idle" : "starting";
  writeJson(runtime, { state, session, turn, ended, error, ui: chat ? "chat" : "terminal", at: now() }, true);
  chat?.status(state, Boolean(turn) && !ending);
}

function write(message: unknown): void {
  if (!child!.stdin.writable) throw new Error(`${agent.name} input is closed`);
  child!.stdin.write(`${JSON.stringify(message)}\n`);
}

function call(id: string | number, method: string, message: unknown): Promise<unknown> {
  write(message);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      calls.delete(id);
      reject(new Error(`${method} timed out`));
    }, 20_000);
    calls.set(id, { resolve, reject, timer });
  });
}

function respond(id: unknown, result: unknown, failure?: string): void {
  const request = calls.get(id);
  if (!request) return;
  clearTimeout(request.timer);
  calls.delete(id);
  if (failure) request.reject(new Error(failure));
  else request.resolve(result);
}

function printRequest(handle: string, request: AgentRequest): void {
  const details = clean(JSON.stringify(request.details ?? {}, null, 2)).slice(0, 8000);
  console.log(`\n${clean(request.label)} #${handle}\n${details}`);
  console.log(request.input
    ? `Use /answer ${handle} <JSON> or /deny ${handle} in this block.`
    : `Use /approve ${handle} or /deny ${handle} in this block.`);
}

function ask(request: AgentRequest): void {
  const handle = String(++handleId);
  pending.set(handle, request);
  status();
  if (chat) chat.ask(handle, request);
  else printRequest(handle, request);
}

function settle(handle: string, outcome: ChatOutcome): void {
  pending.delete(handle);
  chat?.settle(handle, outcome);
}

function reply(handle: string, allow: boolean, content?: unknown): void {
  const request = pending.get(handle);
  if (!request || ending) throw new Error(`no pending request #${handle}`);
  request.reply(allow, content);
  settle(handle, allow ? "once" : "denied");
  status();
}

const client: LegacyAgentClient = {
  write, call, respond, ask,
  ending: () => ending,
  output(text) {
    if (chat) chat.output(text);
    else process.stdout.write(clean(text));
  },
  command(text) {
    if (chat) chat.command(text);
    else process.stdout.write(`\n$ ${clean(text)}\n`);
  },
  dismiss(id) {
    for (const [handle, item] of pending) if (item.id === id) settle(handle, "cancelled");
    status();
  },
  sessionOpened(id) {
    if (session === id) return;
    session = id;
    status();
  },
  turnStarted(id) {
    turn = id;
    working = true;
    status();
  },
  turnEnded(id, outcome, detail) {
    if (turn && id !== turn) return;
    for (const handle of pending.keys()) settle(handle, "cancelled");
    turn = undefined;
    working = false;
    status();
    if (chat) {
      chat.turnEnded();
      if (outcome === "interrupted") chat.notice("Turn interrupted");
      else if (outcome !== "completed") chat.notice(detail || `Turn ${outcome}`, "error");
    } else console.log(`\n[turn ${clean(outcome)}${detail ? `: ${clean(detail)}` : ""}]\n>`);
  },
};

function finish(reason?: string): void {
  if (ending) return;
  ending = true;
  error = reason ?? "";
  if (error) process.exitCode = 1;
  clearInterval(interval);
  input?.close();
  for (const handle of pending.keys()) settle(handle, "cancelled");
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    ended = true;
    status();
    exited.resolve();
  } else {
    child.kill("SIGTERM");
    setTimeout(() => child!.kill("SIGKILL"), 1500).unref();
  }
  if (error) {
    if (chat) chat.notice(error, "error");
    else console.error(`\n${clean(error)}`);
  }
}

function submit(text: string): void {
  if (!text.trim()) return;
  if (ending) throw new Error("the agent is closing");
  if (pending.size) throw new Error("answer the pending request first");
  queuePrompt(location, text, randomUUID());
}

function userLine(line: string): void {
  const action = /^\/(approve|deny|answer)\s+(\d+)(?:\s+(.*))?$/.exec(line);
  if (action) {
    const [, verb, handle, payload] = action;
    const request = pending.get(handle);
    if (!request) throw new Error(`no pending request #${handle}`);
    if (verb === "approve" && request.input === "required") throw new Error("use /answer with a JSON object");
    if (verb === "answer" && !request.input) throw new Error("use /approve or /deny for this request");
    const content = verb === "answer" ? JSON.parse(payload) : undefined;
    reply(handle, verb !== "deny", content);
    return;
  }
  submit(line);
}

function terminalInput(): void {
  console.log(`\n${clean(config.title)} · ${agent.name}${session ? ` ${clean(session)}` : ""}\nType a message and press Enter.\n>`);
  input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    try { userLine(line); } catch (failure) { console.error(clean((failure as Error).message)); }
  });
}

async function listenChat(native: Chat): Promise<void> {
  try {
    await native.listen();
  } catch (failure) {
    if (ending) return;
    try { await native.close(false); } catch {}
    if (ending) return;
    chat = undefined;
    console.error(`Tern chat unavailable: ${clean((failure as Error).message)}`);
    for (const [handle, request] of pending) printRequest(handle, request);
    status();
    if (ready) terminalInput();
  }
}

async function drain(): Promise<void> {
  if (ending) return;
  const interrupt = join(location, "interrupt.json");
  const request = readJson<{ turn?: string }>(interrupt);
  if (request) {
    rmSync(interrupt);
    if (turn && request.turn === turn) await agent.interrupt(turn);
  }
  if (!ready || working || pending.size) return;
  const next = nextPrompt(location);
  if (!next) return;
  working = true;
  status();
  claimPrompt(location, next.file);
  if (chat) chat.prompt(next.text);
  else console.log(`\n> ${clean(next.text)}\n`);
  try {
    await agent.prompt(next.text);
  } catch (failure) {
    finish(`Could not submit queued prompt: ${(failure as Error).message}`);
  }
}

async function start(): Promise<void> {
  if (process.argv[3] !== `tp-launch-${config.id}`) throw new Error("invalid launch marker");
  closeSync(openSync(join(location, "started"), "wx", 0o600));
  try {
    // Every recorded launch carries the identity of its working directory.
    verifyLaunch(config as LaunchPlacement);
  } catch (failure) {
    finish((failure as Error).message);
    return;
  }
  status();
  if (readJson(join(location, "shutdown.json"))) { finish(); return; }
  agent = (agentProfile(config.profile ?? "codex") === "claude" ? claude : codex)(config, client);
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(signal, () => finish());
  try {
    chat = await openChat({
      title: clean(config.title), agent: agent.name, submit, reply,
      stop: () => { if (turn && !ending) interruptTurn(location, turn); },
    });
  } catch (failure) {
    console.error(`Tern chat unavailable: ${clean((failure as Error).message)}`);
  }
  if (ending) return;
  if (readJson(join(location, "shutdown.json"))) { finish(); return; }
  if (chat) void listenChat(chat).catch((failure: Error) => finish(failure.message));
  status();
  // stdin, stdout and stderr are always pipes; lifecycleStdio() only adds lock descriptors after them.
  child = spawn(config.program ?? config.codex as string, agent.args, {
    cwd: config.cwd, stdio: lifecycleStdio(), env: agent.env ? { ...process.env, ...agent.env } : undefined,
  }) as ChildProcessWithoutNullStreams;
  child.on("error", (failure) => finish(failure.message));
  child.stdin.on("error", (failure) => finish(failure.message));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (chat) chat.notice(chunk, "warn");
    else process.stderr.write(clean(chunk));
  });
  child.on("close", (code, signal) => {
    finish(ending || code === 0 ? undefined : `${agent.name} exited (${signal || code})`);
    ended = true;
    status();
    for (const request of calls.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(`${agent.name} exited`));
    }
    exited.resolve();
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (ending) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object") return;
    try { agent.receive(message); } catch (failure) { finish((failure as Error).message); }
  });
  let draining = false;
  interval = setInterval(async () => {
    if (readJson(join(location, "shutdown.json"))) { finish(); return; }
    if (draining) return;
    draining = true;
    try { await drain(); } catch (failure) { finish((failure as Error).message); }
    finally { draining = false; }
  }, 250);
  await agent.start();
  if (ending) return;
  ready = true;
  status();
  if (!chat && !input) terminalInput();
}

try {
  await withLifecycleLock({ root: location }, async () => {
    try { await start(); }
    catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === "EEXIST") {
        console.error("This launch has already started. Use tp open or tp thread restart.");
        return;
      }
      finish((failure as Error).message);
    }
    await exited.promise;
    await chat?.close();
  }, ".agent.lock");
} catch (failure) {
  console.error(clean((failure as Error).message));
  process.exitCode = 1;
}
