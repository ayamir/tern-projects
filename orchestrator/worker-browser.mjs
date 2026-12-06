import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Only these fixed scripts run in Ego Lite's host-side Node helper.
// Worker arguments are serialized as data. Screenshot bytes return to the worker.
const operations = new Map([
  ["open", [1, "await page.goto(args[0])"]],
  ["snapshot", [0, "result = await page.snapshot()"]],
  ["click", [1, "await page.click(args[0])"]],
  ["fill", [2, "await page.fill(args[0], args[1])"]],
  ["press", [2, "await page.press(args[0], args[1])"]],
  ["wait", [1, "await page.waitForSelector(args[0])"]],
  ["viewport", [2, 'await page.cdp("Emulation.setDeviceMetricsOverride", {width: Number(args[0]), height: Number(args[1]), deviceScaleFactor: 1, mobile: false})']],
  ["screenshot", [0, 'result = (await page.cdp("Page.captureScreenshot", {format: "png"})).data']],
  ["finish", [0, "await task.finish({keep: []})"]],
]);

function scriptFor(space, action, args, viewport) {
  const operation = operations.get(action);
  if (!operation || !Array.isArray(args) || args.length !== operation[0] || !args.every(arg => typeof arg === "string")) {
    throw new Error("invalid browser command");
  }
  if (action === "open" && !["http:", "https:"].includes(new URL(args[0]).protocol)) throw new Error("HTTP(S) URL required");
  if (action === "viewport" && !args.every(arg => /^\d{1,4}$/.test(arg) && Number(arg) > 0 && Number(arg) <= 4096)) {
    throw new Error("viewport dimensions must be between 1 and 4096");
  }
  return `const task = await taskSpace(${JSON.stringify(space)});
    const args = ${JSON.stringify(args)};
    const page = task.page("p1");
    let result = "";
    ${viewport && !["viewport", "finish"].includes(action) ? `await page.cdp("Emulation.setDeviceMetricsOverride", ${JSON.stringify(viewport)});` : ""}
    ${operation[1]};
    console.log("TP_EGO_RESULT " + JSON.stringify(result));`;
}

export function workerBrowser() {
  const space = "TP worker " + randomUUID();
  let viewport;
  return async function execute(action, args) {
    const script = scriptFor(space, action, args, viewport);
    const { stdout, stderr } = await run(join(homedir(), ".local/bin/ego-browser"), ["nodejs", "-e", script], {
      cwd: homedir(), timeout: 60000, maxBuffer: 32 * 1024 * 1024,
    }).catch(error => { throw new Error(error.stderr?.trim().slice(-1500) || "Ego Lite command failed"); });
    const prefix = "TP_EGO_RESULT ";
    const line = (stdout + "\n" + stderr).split("\n").find(line => line.startsWith(prefix));
    if (!line) throw new Error("Ego Lite returned no result");
    const result = JSON.parse(line.slice(prefix.length));
    if (action === "viewport") viewport = { width: Number(args[0]), height: Number(args[1]), deviceScaleFactor: 1, mobile: false };
    if (action === "finish") viewport = undefined;
    return action === "screenshot" ? Buffer.from(result, "base64") : result;
  };
}
