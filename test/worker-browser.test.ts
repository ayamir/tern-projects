import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { workerBrowser, type BrowserCommandRunner } from "../orchestrator/worker-browser.ts";
import { startWorkerServices, type WorkerServices } from "../orchestrator/worker-services.ts";

const run = promisify(execFile);
const wrapper = fileURLToPath(new URL("../bin/worker-tools/ego-browser", import.meta.url));

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return (server.address() as AddressInfo).port;
}

function egoRunner(page: object): BrowserCommandRunner {
  return async (_file, [command, flag, script]) => {
    assert.equal(command, "nodejs");
    assert.equal(flag, "-e");
    const logs: unknown[] = [];
    try {
      await runInNewContext(`(async () => { ${script} })()`, {
        taskSpace: async () => ({ page: () => page, finish: async () => {} }),
        console: { log: (value: unknown) => logs.push(value) },
      });
    } catch (error) {
      throw Object.assign(new Error((error as Error).message), { stderr: String(error) });
    }
    return { stdout: logs.join("\n"), stderr: "" };
  };
}

function fakeEgo(page: object) {
  return workerBrowser(egoRunner(page));
}

async function browserRequest(service: WorkerServices, action: string, args: unknown, token = service.env.TP_SERVICE_TOKEN) {
  const res = await fetch("http://127.0.0.1:" + service.env.TP_SERVICE_PORT, {
    method: "POST", redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ action, args }),
  });
  return { status: res.status, body: await res.text() };
}

function uploadFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-ego-upload-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const roots = ["workspace", "library", "runtime"].map(name => join(root, name));
  const outside = join(root, "workspace-other");
  for (const directory of [...roots, outside]) mkdirSync(directory);
  const files = roots.map((directory, index) => {
    const file = join(directory, index ? "same name.png" : '图";片.png');
    writeFileSync(file, "fixture-" + index);
    return file;
  });
  const outsideFile = join(outside, "outside.png");
  writeFileSync(outsideFile, "unrelated fixture");
  return { root, roots, files, outside, outsideFile };
}

test("viewport uses the requested DPR through navigation and defaults to 1", async () => {
  const applied: number[][] = [];
  const navigations: string[] = [];
  const browser = fakeEgo({
    async cdp(name: string, args: { width: number; height: number; deviceScaleFactor: number }) {
      if (name === "Page.captureScreenshot") return { data: "dGVzdA==" };
      assert.equal(name, "Emulation.setDeviceMetricsOverride");
      applied.push([args.width, args.height, args.deviceScaleFactor]);
    },
    async goto(url: string) { navigations.push(url); },
  });
  await browser("viewport", ["500", "280"]);
  await browser("viewport", ["500", "280", "2"]);
  await browser("open", ["http://127.0.0.1:50200/app"]);
  assert.equal((await browser("screenshot", []) as Buffer).toString(), "test");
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
  const events: unknown[][] = [];
  class NativeSelect {
    declare options: { value: string; index: number; matches: () => boolean }[];
    declare selectedIndex: number;
    matches() { return false; }
    dispatchEvent(event: { type: string; bubbles: boolean }) { events.push([event.type, event.bubbles]); }
  }
  const select = new NativeSelect();
  select.options = [
    { value, index: 0, matches: () => true },
    { value, index: 1, matches: () => false },
  ];
  const browser = fakeEgo({
    async cdp(name: string, { expression, returnByValue }: { expression: string; returnByValue: boolean }) {
      assert.equal(name, "Runtime.evaluate");
      assert.equal(returnByValue, true);
      const page: Record<string, unknown> = {
        HTMLSelectElement: NativeSelect,
        document: { querySelector: (css: string) => css === selector ? select : {} },
        Event: class { declare type: string; declare bubbles: boolean; constructor(type: string, options: { bubbles: boolean }) { this.type = type; this.bubbles = options.bubbles; } },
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
  const request = async (...args: [string, unknown, string?]) => (await browserRequest(service, ...args)).status;
  assert.equal(await request("snapshot", [], "wrong-thread"), 403);
  assert.equal(await request("nodejs", ["console.log(1)"]), 400);
  assert.equal(await request("open", ["file:///"]), 400);
  assert.equal(await request("viewport", ["600", "300", "5"]), 400);
  assert.equal(await request("select", ["#choice"]), 400);
  assert.equal(await request("ssh-connect", []), 400);
});

test("setFiles passes a single file or a batch from the workspace, library and runtime as data", {
  skip: process.platform !== "darwin",
}, async t => {
  const { root, roots, files, outsideFile } = uploadFixture(t);
  const selector = 'input[data-key="one;two"]:is([multiple])';
  const calls: { input: string; files: string[] }[] = [];
  const runBrowserCommand = egoRunner({
    async setInputFiles(input: string, attached: Iterable<string>) {
      calls.push({ input, files: Array.from(attached) });
    },
  });
  const service = await startWorkerServices({ browser: true }, { uploadRoots: roots, uploadParent: root, runBrowserCommand });
  t.after(() => service.close());
  assert.equal((await browserRequest(service, "setFiles", [selector, files[0]])).status, 200);
  assert.equal((await browserRequest(service, "setFiles", [selector, ...files])).status, 200);
  assert.equal(calls.length, 2);
  for (const [call, submitted] of [[calls[0], files.slice(0, 1)], [calls[1], files]] as [typeof calls[0], string[]][]) {
    assert.equal(call.input, selector);
    assert.deepEqual(call.files.map(file => basename(file)), submitted.map(file => basename(file)));
    for (const file of call.files) {
      assert.ok(file.startsWith(root + sep));
      assert.ok(roots.every(directory => !file.startsWith(directory + sep)));
    }
  }
  assert.notEqual(calls[1].files[1], calls[1].files[2]);
  unlinkSync(files[0]);
  symlinkSync(outsideFile, files[0]);
  assert.deepEqual(calls[1].files.map(file => readFileSync(file, "utf8")), ["fixture-0", "fixture-1", "fixture-2"]);
  await service.close();
  assert.ok(calls.flatMap(call => call.files).every(file => !existsSync(file)));
});

test("chooseFiles arms the file chooser before clicking and attaches staged copies", {
  skip: process.platform !== "darwin",
}, async t => {
  const { root, roots, files } = uploadFixture(t);
  const events: unknown[][] = [];
  let attached: string[] | undefined;
  const runBrowserCommand = egoRunner({
    waitForFileChooser(options: { timeout: number }) {
      events.push(["arm", options.timeout]);
      return Promise.resolve({ async setFiles(paths: Iterable<string>) { attached = Array.from(paths); events.push(["setFiles"]); } });
    },
    async click(selector: string) { events.push(["click", selector]); },
    async setInputFiles() { events.push(["setInputFiles"]); },
  });
  const service = await startWorkerServices({ browser: true }, { uploadRoots: roots, uploadParent: root, runBrowserCommand });
  t.after(() => service.close());
  const selector = "button.attach";
  assert.equal((await browserRequest(service, "chooseFiles", [selector, ...files])).status, 200);
  assert.deepEqual(events, [["arm", 10000], ["click", selector], ["setFiles"]]);
  assert.deepEqual(attached!.map(file => basename(file)), files.map(file => basename(file)));
  for (const file of attached!) assert.ok(file.startsWith(root + sep));
});

test("setFiles falls back to a button's file chooser only for the non-input error", {
  skip: process.platform !== "darwin",
}, async t => {
  const { root, roots, files } = uploadFixture(t);
  const events: unknown[][] = [];
  let failure = "requires a file input";
  const runBrowserCommand = egoRunner({
    async setInputFiles(selector: string) {
      events.push(["setInputFiles", selector]);
      throw new Error(failure);
    },
    waitForFileChooser() {
      return Promise.resolve({ async setFiles(paths: string[]) { events.push(["setFiles", paths.length]); } });
    },
    async click(selector: string) { events.push(["click", selector]); },
  });
  const service = await startWorkerServices({ browser: true }, { uploadRoots: roots, uploadParent: root, runBrowserCommand });
  t.after(() => service.close());
  const button = "button.attach";
  assert.equal((await browserRequest(service, "setFiles", [button, ...files])).status, 200);
  assert.deepEqual(events, [["setInputFiles", button], ["click", button], ["setFiles", 3]]);
  events.length = 0;
  failure = "no element matches selector";
  const failed = await browserRequest(service, "setFiles", [".missing", files[0]]);
  assert.equal(failed.status, 400);
  assert.match(failed.body, /no element matches/);
  assert.deepEqual(events, [["setInputFiles", ".missing"]]);
});

test("setFiles rejects the entire request for disallowed attachments before calling Ego Lite", async t => {
  const { root, roots, files, outside, outsideFile } = uploadFixture(t);
  const [workspace] = roots;
  const escaped = join(workspace, "escaped.png");
  const escapedDirectory = join(workspace, "elsewhere");
  const hardlinked = join(workspace, "hardlinked.png");
  const fifo = join(workspace, "not-a-file");
  symlinkSync(outsideFile, escaped);
  symlinkSync(outside, escapedDirectory);
  linkSync(outsideFile, hardlinked);
  await run("mkfifo", [fifo]);
  let calls = 0;
  const service = await startWorkerServices({ browser: true }, {
    uploadRoots: roots, uploadParent: root,
    runBrowserCommand: async () => { calls++; return { stdout: 'TP_EGO_RESULT ""', stderr: "" }; },
  });
  t.after(() => service.close());
  const selector = "input[type=file]";
  assert.equal((await browserRequest(service, "setFiles", [selector, files[0]], "wrong-thread")).status, 403);
  const excluded = [
    "relative.png",
    join(homedir(), ".ssh/id_ed25519"),
    join(homedir(), ".codex/auth.json"),
    "/etc/hosts",
    workspace,
    fifo,
    escaped,
    join(escapedDirectory, basename(outsideFile)),
    hardlinked,
    workspace + "/../workspace-other/outside.png",
    outsideFile,
    join(workspace, "missing.png"),
  ];
  for (const action of ["setFiles", "chooseFiles"]) {
    for (const path of excluded) {
      const result = await browserRequest(service, action, [selector, files[0], path]);
      assert.ok([400, 403].includes(result.status), path);
      assert.ok(!result.body.includes(path), "validation errors should omit host paths");
    }
    for (const args of [[], [selector], [selector, {}]]) {
      assert.equal((await browserRequest(service, action, args)).status, 400);
    }
  }
  assert.equal(calls, 0);
  assert.ok(readdirSync(root).every(name => !name.startsWith(".tp-ego-upload-")));
});

test("the TP browser CLI bypasses environment proxies for its loopback bridge", async t => {
  let proxied = 0;
  const proxyPort = await listen(t, createServer((_, res) => { proxied++; res.writeHead(502).end(); }));
  const commands: unknown[] = [];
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
  const invoke = (...args: string[]) => run(process.execPath, [wrapper, ...args], { env, timeout: 5000 });
  assert.equal((await invoke("viewport", "500", "280", "2")).stdout.trim(), "ok");
  assert.equal((await invoke("select", "#choice", 'a";b')).stdout.trim(), "ok");
  assert.equal((await invoke("setFiles", "#attachments", "/fixture/a.png", "/fixture/b c.png")).stdout.trim(), "ok");
  assert.equal(proxied, 0);
  assert.deepEqual(commands, [
    { action: "viewport", args: ["500", "280", "2"] },
    { action: "select", args: ["#choice", 'a";b'] },
    { action: "setFiles", args: ["#attachments", "/fixture/a.png", "/fixture/b c.png"] },
  ]);
});

test("installed Ego Lite sets and uploads multiple files from a native file input", {
  skip: process.platform !== "darwin" || process.env.TP_TEST_EGO !== "1",
  timeout: 90000,
}, async t => {
  const { roots, files } = uploadFixture(t);
  const uploaded = Promise.withResolvers<string>();
  const port = await listen(t, createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/upload") {
      uploaded.resolve((await buffer(req)).toString());
      res.end("ok");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>TP upload fixture</title>
      <form method="post" action="/upload" enctype="multipart/form-data">
        <label>Attachments <input name="attachments" id="attachments" type="file" multiple></label>
        <button type="submit" id="submit">Upload</button>
      </form>`);
  }));
  const service = await startWorkerServices({ browser: true }, { uploadRoots: roots });
  const env = { ...process.env, ...service.env };
  const invoke = (...args: string[]) => run(process.execPath, [wrapper, ...args], { env, timeout: 65000 });
  let opened = false;
  t.after(async () => {
    try { if (opened) await invoke("finish"); } finally { await service.close(); }
  });
  await invoke("open", "http://127.0.0.1:" + port);
  opened = true;
  await invoke("setFiles", "#attachments", ...files.slice(1));
  await invoke("click", "#submit");
  const body = await uploaded.promise;
  assert.equal((body.match(/filename="same name\.png"/g) ?? []).length, 2);
  assert.match(body, /fixture-1/);
  assert.match(body, /fixture-2/);
});

// Mirrors GitHub's comment box: the file input exists only after the button is clicked.
for (const action of ["setFiles", "chooseFiles"]) {
  test(`installed Ego Lite ${action} uploads through a button-created file input`, {
    skip: process.platform !== "darwin" || process.env.TP_TEST_EGO !== "1",
    timeout: 90000,
  }, async t => {
    const { roots, files } = uploadFixture(t);
    const uploaded = Promise.withResolvers<string>();
    const port = await listen(t, createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/upload") {
        uploaded.resolve((await buffer(req)).toString());
        res.end("ok");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<title>TP dynamic upload fixture</title>
        <form id="form" method="post" action="/upload" enctype="multipart/form-data"></form>
        <button type="button" id="attach">Paste, drop, or click to add files</button>
        <button type="submit" form="form" id="submit">Upload</button>
        <script>
          document.getElementById("attach").onclick = () => {
            const input = document.createElement("input");
            input.type = "file";
            input.name = "attachments";
            input.multiple = true;
            document.getElementById("form").append(input);
            input.click();
          };
        </script>`);
    }));
    const service = await startWorkerServices({ browser: true }, { uploadRoots: roots });
    const env = { ...process.env, ...service.env };
    const invoke = (...args: string[]) => run(process.execPath, [wrapper, ...args], { env, timeout: 65000 });
    let opened = false;
    t.after(async () => {
      try { if (opened) await invoke("finish"); } finally { await service.close(); }
    });
    await invoke("open", "http://127.0.0.1:" + port);
    opened = true;
    await invoke(action, "#attach", ...files.slice(1));
    await invoke("click", "#submit");
    const body = await uploaded.promise;
    assert.equal((body.match(/filename="same name\.png"/g) ?? []).length, 2);
    assert.match(body, /fixture-1/);
    assert.match(body, /fixture-2/);
  });
}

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
  const invoke = (...args: string[]) => run(process.execPath, [wrapper, ...args], { env, timeout: 65000 });
  t.after(async () => { try { await invoke("finish"); } finally { await service.close(); } });
  const dir = mkdtempSync(join(tmpdir(), "tp-browser-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await invoke("open", "http://127.0.0.1:" + port);
  await invoke("wait", "#ready");
  await invoke("select", "#ready", "two");
  assert.match((await invoke("snapshot")).stdout, /picked two/);
  for (const [args, dimensions] of [[[], [500, 280]], [["2"], [1000, 560]]] as [string[], number[]][]) {
    await invoke("viewport", "500", "280", ...args);
    const file = join(dir, "viewport.png");
    await invoke("screenshot", file);
    const png = readFileSync(file);
    assert.equal(png.toString("ascii", 12, 16), "IHDR");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], dimensions);
  }
});
