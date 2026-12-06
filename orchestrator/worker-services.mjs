import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { workerBrowser } from "./worker-browser.mjs";
import { browserUploads } from "./browser-uploads.mjs";
import { internalSsh } from "./internal-ssh.mjs";
import { workerHdiutil } from "./worker-hdiutil.mjs";

export async function startWorkerServices(config, {
  uploadRoots = [], uploadParent, runBrowserCommand,
  hdiutilRoots = [], hdiutilOptions,
} = {}) {
  const token = randomBytes(32).toString("hex");
  const uploads = config.browser ? browserUploads(uploadRoots, uploadParent) : undefined;
  const browser = config.browser ? workerBrowser(runBrowserCommand, uploads) : undefined;
  const ssh = config.internalSsh === true ? internalSsh() : undefined;
  const hdiutilLifetime = config.releasePackaging === true ? new AbortController() : undefined;
  const hdiutilCommands = new Set();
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
      const { action, args, cwd } = JSON.parse(Buffer.concat(chunks).toString());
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
      try {
        await browserCommand?.catch(() => {});
        await Promise.allSettled(hdiutilCommands);
        uploads?.close();
      } finally { await ssh?.close(); }
    },
  };
}
