import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { workerBrowser } from "../orchestrator/worker-browser.mjs";
import { startWorkerServices } from "../orchestrator/worker-services.mjs";

const run = promisify(execFile);
const wrapper = fileURLToPath(new URL("../bin/worker-tools/ego-browser", import.meta.url));

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return server.address().port;
}

function fakeEgo(page) {
  return workerBrowser(async (_file, [command, flag, script]) => {
    assert.equal(command, "nodejs");
    assert.equal(flag, "-e");
    const logs = [];
    try {
      await runInNewContext(`(async () => { ${script} })()`, {
        taskSpace: async () => ({ page: () => page, finish: async () => {} }),
        console: { log: value => logs.push(value) },
      });
    } catch (error) {
      throw Object.assign(new Error(error.message), { stderr: String(error) });
    }
    return { stdout: logs.join("\n"), stderr: "" };
  });
}

test("viewport uses the requested DPR through navigation and defaults to 1", async () => {
  const applied = [];
  const navigations = [];
  const browser = fakeEgo({
    async cdp(name, args) {
      if (name === "Page.captureScreenshot") return { data: "dGVzdA==" };
      assert.equal(name, "Emulation.setDeviceMetricsOverride");
      applied.push([args.width, args.height, args.deviceScaleFactor]);
    },
    async goto(url) { navigations.push(url); },
  });
  await browser("viewport", ["500", "280"]);
  await browser("viewport", ["500", "280", "2"]);
  await browser("open", ["http://127.0.0.1:50200/app"]);
  assert.equal((await browser("screenshot", [])).toString(), "test");
  assert.deepEqual(navigations, ["http://127.0.0.1:50200/app"]);
  assert.deepEqual(applied, [[500, 280, 1], [500, 280, 2], [500, 280, 2], [500, 280, 2]]);
  for (const dpr of ["", "0.49", "4.01", "1e0", "NaN", "0x2", " 2", "2\n"]) {
    await assert.rejects(browser("viewport", ["500", "280", dpr]), /DPR/);
  }
  await assert.rejects(browser("viewport", ["4097", "280", "2"]), /dimensions/);
  assert.equal(applied.length, 4);
});

test("select treats selectors and option values as data and emits native events", async () => {
  const selector = 'select[data-name="one;two"]';
  const value = 'a"); globalThis.injected = true; //\n中文';
  const events = [];
  class NativeSelect {
    matches() { return false; }
    dispatchEvent(event) { events.push([event.type, event.bubbles]); }
  }
  const select = new NativeSelect();
  select.options = [
    { value, index: 0, matches: () => true },
    { value, index: 1, matches: () => false },
  ];
  const browser = fakeEgo({
    async cdp(name, { expression, returnByValue }) {
      assert.equal(name, "Runtime.evaluate");
      assert.equal(returnByValue, true);
      const page = {
        HTMLSelectElement: NativeSelect,
        document: { querySelector: css => css === selector ? select : {} },
        Event: class { constructor(type, options) { this.type = type; this.bubbles = options.bubbles; } },
      };
      const result = runInNewContext(expression, page);
      assert.equal(page.injected, undefined);
      return { result: { value: result } };
    },
  });
  await browser("select", [selector, value]);
  assert.equal(select.selectedIndex, 1);
  assert.deepEqual(events, [["input", true], ["change", true]]);
  await assert.rejects(browser("select", [selector, "missing"]), /no enabled option/);
  await assert.rejects(browser("select", ["input", value]), /native <select>/);
  await assert.rejects(browser("select", [selector, { value }]), /invalid browser command/);
  assert.equal(events.length, 2);
});

test("browser service requires the thread token and accepts only supported browser operations", async t => {
  const service = await startWorkerServices({ browser: true });
  t.after(() => service.close());
  const url = "http://127.0.0.1:" + service.env.TP_SERVICE_PORT;
  async function request(action, args, token = service.env.TP_SERVICE_TOKEN) {
    const res = await fetch(url, { method: "POST", redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ action, args }),
    });
    await res.text();
    return res.status;
  }
  assert.equal(await request("snapshot", [], "wrong-thread"), 403);
  assert.equal(await request("nodejs", ["console.log(1)"]), 400);
  assert.equal(await request("open", ["file:///"]), 400);
  assert.equal(await request("viewport", ["600", "300", "5"]), 400);
  assert.equal(await request("select", ["#choice"]), 400);
  assert.equal(await request("ssh-connect", []), 400);
});

test("the TP browser CLI bypasses environment proxies for its loopback bridge", async t => {
  let proxied = 0;
  const proxyPort = await listen(t, createServer((_, res) => { proxied++; res.writeHead(502).end(); }));
  const commands = [];
  const bridgePort = await listen(t, createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-token") return res.writeHead(403).end();
    commands.push(JSON.parse((await buffer(req)).toString()));
    res.end("ok");
  }));
  const proxy = "http://127.0.0.1:" + proxyPort;
  const env = {
    ...process.env, TP_SERVICE_PORT: String(bridgePort), TP_SERVICE_TOKEN: "test-token",
    HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "", NODE_USE_ENV_PROXY: "1",
  };
  const invoke = (...args) => run(process.execPath, [wrapper, ...args], { env, timeout: 5000 });
  assert.equal((await invoke("viewport", "500", "280", "2")).stdout.trim(), "ok");
  assert.equal((await invoke("select", "#choice", 'a";b')).stdout.trim(), "ok");
  assert.equal(proxied, 0);
  assert.deepEqual(commands, [
    { action: "viewport", args: ["500", "280", "2"] },
    { action: "select", args: ["#choice", 'a";b'] },
  ]);
});

test("installed Ego Lite opens a loopback page, changes its select and captures at 2x", {
  skip: process.platform !== "darwin" || process.env.TP_TEST_EGO !== "1",
}, async t => {
  const port = await listen(t, createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(`const select = document.querySelector("select");
        select.onchange = () => document.querySelector("output").textContent = "picked " + select.value;
        select.id = "ready";`);
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end(`<title>TP browser runtime fixture</title>
        <select aria-label="Choice"><option value="one">One</option><option value="two">Two</option></select>
        <output></output><script src="/app.js" defer></script>`);
    }
  }));
  const service = await startWorkerServices({ browser: true });
  const env = { ...process.env, ...service.env };
  const invoke = (...args) => run(process.execPath, [wrapper, ...args], { env, timeout: 65000 });
  t.after(async () => { try { await invoke("finish"); } finally { await service.close(); } });
  const dir = mkdtempSync(join(tmpdir(), "tp-browser-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await invoke("open", "http://127.0.0.1:" + port);
  await invoke("wait", "#ready");
  await invoke("select", "#ready", "two");
  assert.match((await invoke("snapshot")).stdout, /picked two/);
  for (const [args, dimensions] of [[[], [500, 280]], [["2"], [1000, 560]]]) {
    await invoke("viewport", "500", "280", ...args);
    const file = join(dir, "viewport.png");
    await invoke("screenshot", file);
    const png = readFileSync(file);
    assert.equal(png.toString("ascii", 12, 16), "IHDR");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], dimensions);
  }
});
