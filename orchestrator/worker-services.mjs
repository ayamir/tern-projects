import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { workerBrowser } from "./worker-browser.mjs";
import { browserUploads } from "./browser-uploads.mjs";
import { internalSsh } from "./internal-ssh.mjs";
import { workerHdiutil } from "./worker-hdiutil.mjs";
import { hostTest } from "./worker-host-test.mjs";

export async function startWorkerServices(config, {
  uploadRoots = [], uploadParent, runBrowserCommand,
  hdiutilRoots = [], hdiutilOptions, hostTestRoots = [], hostTestRuntime, hostTestOptions,
} = {}) {
  const token = randomBytes(32).toString("hex");
  const uploads = config.browser ? browserUploads(uploadRoots, uploadParent) : undefined;
  const browser = config.browser ? workerBrowser(runBrowserCommand, uploads) : undefined;
  const ssh = config.internalSsh === true ? internalSsh() : undefined;
  const hdiutilLifetime = config.releasePackaging === true ? new AbortController() : undefined;
  const hdiutilCommands = new Set();
  const hostTestLifetime = config.hostTest === true && hostTestRuntime ? new AbortController() : undefined;
  const hostTests = new Set();
  // Process groups that survived SIGKILL and may still use the launch's runtime directory.
  const leaked = new Set();
  let browserCommand;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/" || request.headers.origin !== undefined ||
        request.headers.authorization !== "Bearer " + token || request.headers["content-type"] !== "application/json") {
      response.writeHead(403).end();
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 32768) throw new Error("worker service command too long");
        chunks.push(chunk);
      }
      const { action, args, cwd, env, timeout } = JSON.parse(Buffer.concat(chunks).toString());
      if (action === "host-test") {
        if (!hostTestLifetime) { response.writeHead(403).end(); return; }
        // A disconnected client stops the command and its whole process group.
        const disconnected = new AbortController();
        response.once("close", () => disconnected.abort());
        const command = hostTest({ args, cwd, env, timeout }, hostTestRoots, hostTestRuntime, {
          ...hostTestOptions, signal: AbortSignal.any([hostTestLifetime.signal, disconnected.signal]),
          write: (stream, data) => response.write(JSON.stringify({ [stream]: data.toString("base64") }) + "\n"),
          // A slow client holds back the command's output instead of growing this process.
          drain: () => once(response, "drain", { signal: disconnected.signal }).catch(() => {}),
        }).then(result => {
          if (result.leaked) leaked.add(result.leaked);
          return result;
        });
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        hostTests.add(command);
        try { response.end(JSON.stringify(await command) + "\n"); } finally { hostTests.delete(command); }
        return;
      }
      if (action === "hdiutil") {
        if (!hdiutilLifetime) { response.writeHead(403).end(); return; }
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
      if (!browser) { response.writeHead(403).end(); return; }
      if (browserCommand) { response.writeHead(409).end("browser is busy"); return; }
      browserCommand = browser(action, args);
      try { response.end(await browserCommand); } finally { browserCommand = undefined; }
    } catch (error) {
      response.writeHead(400).end(error.message);
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    await ssh?.close();
    throw error;
  }
  server.unref();
  return {
    env: { TP_SERVICE_PORT: String(server.address().port), TP_SERVICE_TOKEN: token, ...(ssh && { TP_SSH_CONFIG: ssh.config }) },
    sshPolicy: ssh?.policy,
    async close() {
      server.close();
      server.closeAllConnections();
      hdiutilLifetime?.abort();
      hostTestLifetime?.abort();
      try {
        await browserCommand?.catch(() => {});
        await Promise.allSettled([...hdiutilCommands, ...hostTests]);
        uploads?.close();
      } finally { await ssh?.close(); }
      return { leaked: [...leaked] };
    },
  };
}
