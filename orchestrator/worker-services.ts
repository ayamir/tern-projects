import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { workerBrowser, type BrowserCommandRunner } from "./worker-browser.ts";
import { browserUploads } from "./browser-uploads.ts";
import { internalSsh } from "./internal-ssh.ts";
import { workerHdiutil, type HdiutilOptions, type HdiutilResult } from "./worker-hdiutil.ts";
import { hostTest, NATIVE_TMUX, stopLaunchTmux, type HostTestOptions, type HostTestResult, type HostTestRuntime } from "./worker-host-test.ts";
import type { LaunchGrants } from "./types.ts";

// A runner may install one lossy observer. Only host-selected scalars cross this boundary.
export type WorkerObservation = Readonly<{
  at_ms: number;
  phase: "prepare" | "service";
  origin: "preflight" | "service";
  capability: "workspace" | "release" | "docker" | "test_runtime" | "host_test" | "browser" | "ssh" | "unknown";
  status?: 400 | 403;
  reason?: "capability_denied" | "environment_init";
  code?: "EPERM" | "EACCES";
}>;
type Observer = (observation: WorkerObservation) => void | Promise<unknown>;
let observer: Observer | undefined;
export function setWorkerObserver(next?: Observer): void { observer = next; }

export function observeWorkerFailure(origin: WorkerObservation["origin"], capability: WorkerObservation["capability"],
  result: 400 | 403 | "capability_denied" | "environment_init", error?: unknown): void {
  const send = observer;
  if (!send) return;
  try {
    const code = error && Object.getOwnPropertyDescriptor(error, "code")?.value;
    const observation: WorkerObservation = {
      at_ms: Date.now(), origin, phase: origin === "service" ? "service" : "prepare", capability,
      ...(typeof result === "number" ? { status: result } : { reason: result }),
      ...(code === "EPERM" || code === "EACCES" ? { code } : {}),
    };
    setImmediate(() => { Promise.resolve().then(() => send(observation)).catch(() => {}); }).unref();
  } catch { /* Observation cannot affect the launch or service response. */ }
}

export interface WorkerServiceOptions {
  uploadRoots?: string[];
  uploadParent?: string;
  runBrowserCommand?: BrowserCommandRunner;
  hdiutilRoots?: string[];
  hdiutilOptions?: HdiutilOptions;
  hostTestRoots?: string[];
  hostTestRuntime?: HostTestRuntime;
  hostTestOptions?: Pick<HostTestOptions, "environment" | "kill">;
  // Host-resolved IDE runtime; with ideTest and hostTest it enables tp-ide-test --native-codex.
  hostTestIde?: Record<string, string>;
}

// The loopback tool service a sandboxed worker reaches through TP_SERVICE_PORT and TP_SERVICE_TOKEN.
export interface WorkerServices {
  env: Record<string, string>;
  sshPolicy: string | undefined;
  // Process groups of host tests that survived SIGKILL, for the test runtime to keep its directory.
  close(): Promise<{ leaked: number[] }>;
}

export async function startWorkerServices(config: Pick<LaunchGrants, "browser" | "internalSsh" | "releasePackaging" | "hostTest" | "ideTest">, {
  uploadRoots = [], uploadParent, runBrowserCommand,
  hdiutilRoots = [], hdiutilOptions, hostTestRoots = [], hostTestRuntime, hostTestOptions, hostTestIde,
}: WorkerServiceOptions = {}): Promise<WorkerServices> {
  const token = randomBytes(32).toString("hex");
  const uploads = config.browser ? browserUploads(uploadRoots, uploadParent) : undefined;
  const browser = config.browser ? workerBrowser(runBrowserCommand, uploads) : undefined;
  const ssh = config.internalSsh === true ? internalSsh() : undefined;
  const hdiutilLifetime = config.releasePackaging === true ? new AbortController() : undefined;
  const hdiutilCommands = new Set<Promise<HdiutilResult>>();
  const hostTestLifetime = config.hostTest === true && hostTestRuntime ? new AbortController() : undefined;
  const hostTests = new Set<Promise<HostTestResult>>();
  // Native IDE tests need both grants; the IDE runtime is never taken from the request.
  const ide = hostTestLifetime && config.ideTest === true ? hostTestIde : undefined;
  let ideStarted = false;
  // Process groups that survived SIGKILL and may still use the launch's runtime directory.
  const leaked = new Set<number>();
  let browserCommand: Promise<unknown> | undefined;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/" || request.headers.origin !== undefined ||
        request.headers.authorization !== "Bearer " + token || request.headers["content-type"] !== "application/json") {
      response.writeHead(403).end();
      observeWorkerFailure("service", "unknown", 403);
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 32768) throw new Error("worker service command too long");
        chunks.push(chunk);
      }
      const { action, args, cwd, env, timeout } = JSON.parse(Buffer.concat(chunks).toString());
      if (action === "host-test" || action === "host-ide-test") {
        const native = action === "host-ide-test";
        if (!hostTestLifetime || (native && !ide)) {
          response.writeHead(403).end(native ? "tp-ide-test --native-codex needs both ide_test_runtime and local_test_runtime in this launch" : "");
          observeWorkerFailure("service", "host_test", 403);
          return;
        }
        if (native) ideStarted = true;
        // A disconnected client stops the command and its whole process group.
        const disconnected = new AbortController();
        response.once("close", () => disconnected.abort());
        const command = hostTest({ args, cwd, env, timeout }, hostTestRoots, hostTestRuntime!, {
          ...hostTestOptions, ...(native && { ide }), signal: AbortSignal.any([hostTestLifetime.signal, disconnected.signal]),
          write: (stream, data) => response.write(JSON.stringify({ [stream]: data.toString("base64") }) + "\n"),
          // A slow client holds back the command's output instead of growing this process.
          drain: () => once(response, "drain", { signal: disconnected.signal }).catch(() => {}),
        }).then((result) => {
          if (result.leaked) leaked.add(result.leaked);
          return result;
        });
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        hostTests.add(command);
        try { response.end(JSON.stringify(await command) + "\n"); } finally { hostTests.delete(command); }
        return;
      }
      if (action === "hdiutil") {
        if (!hdiutilLifetime) { response.writeHead(403).end(); observeWorkerFailure("service", "release", 403); return; }
        const command = workerHdiutil(args, cwd, hdiutilRoots, { ...hdiutilOptions, signal: hdiutilLifetime.signal });
        hdiutilCommands.add(command);
        try {
          const result = await command;
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        } finally { hdiutilCommands.delete(command); }
        return;
      }
      if (action === "ssh-connect" && ssh) {
        await ssh.connect();
        response.end();
        return;
      }
      if (!browser) {
        response.writeHead(403).end();
        observeWorkerFailure("service", action === "ssh-connect" ? "ssh" : "browser", 403);
        return;
      }
      if (browserCommand) { response.writeHead(409).end("browser is busy"); return; }
      browserCommand = browser(action, args);
      try { response.end(await browserCommand as string | Buffer); } finally { browserCommand = undefined; }
    } catch (error) {
      response.writeHead(400).end((error as Error).message);
      observeWorkerFailure("service", "unknown", 400, error);
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    await ssh?.close();
    throw error;
  }
  server.unref();
  return {
    env: { TP_SERVICE_PORT: String((server.address() as AddressInfo).port), TP_SERVICE_TOKEN: token, ...(ssh && { TP_SSH_CONFIG: ssh.config }) },
    sshPolicy: ssh?.policy,
    async close() {
      server.close();
      server.closeAllConnections();
      hdiutilLifetime?.abort();
      hostTestLifetime?.abort();
      try {
        await browserCommand?.catch(() => {});
        await Promise.allSettled([...hdiutilCommands, ...hostTests]);
        // A native IDE outlives its command in tmux; it must not outlive the launch outside Seatbelt.
        if (ideStarted) stopLaunchTmux(join(hostTestRuntime!.dir, NATIVE_TMUX));
        uploads?.close();
      } finally { await ssh?.close(); }
      return { leaked: [...leaked] };
    },
  };
}
