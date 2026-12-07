import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BrowserUploads } from "./browser-uploads.ts";

const run = promisify(execFile);

// selectOption runs in the page (serialized with toString), where these DOM globals exist.
interface PageOption { value: string; index: number; matches(selector: string): boolean }
interface PageSelect {
  options: ArrayLike<PageOption>;
  selectedIndex: number;
  matches(selector: string): boolean;
  dispatchEvent(event: Event): boolean;
}
declare const document: { querySelector(selector: string): unknown };
declare const HTMLSelectElement: new () => PageSelect;

// Runs a command with Ego Lite's host-side Node helper; tests substitute a stand-in.
export type BrowserCommandRunner = (file: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number }) =>
  Promise<{ stdout: string; stderr: string }>;

export interface ViewportMetrics { width: number; height: number; deviceScaleFactor: number; mobile: boolean }

// Executes one worker browser command; a screenshot returns PNG bytes.
export type WorkerBrowser = (action: string, args: unknown) => Promise<unknown>;

function selectOption(selector: string, value: string) {
  const select = document.querySelector(selector);
  if (!(select instanceof HTMLSelectElement) || select.matches(":disabled")) {
    return "selector must identify an enabled native <select>";
  }
  const option = Array.from(select.options).find(option => option.value === value && !option.matches(":disabled"));
  if (!option) return "no enabled option has the requested value";
  select.selectedIndex = option.index;
  select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return "";
}

// Dynamic choosers open only after a click, so the chooser must be armed before it.
const chooseFilesScript = `
    const chooserPromise = page.waitForFileChooser({timeout: 10000});
    await page.click(args[0]);
    const chooser = await chooserPromise;
    await chooser.setFiles(args.slice(1));`;

// Only these fixed scripts run in Ego Lite's host-side Node helper.
// Worker arguments are serialized as data. Screenshot bytes return to the worker.
const operations = new Map([
  ["open", [1, "await page.goto(args[0])"]],
  ["snapshot", [0, "result = await page.snapshot()"]],
  ["click", [1, "await page.click(args[0])"]],
  ["fill", [2, "await page.fill(args[0], args[1])"]],
  ["select", [2, `
    const expression = "(" + ${JSON.stringify(selectOption.toString())} + ")(" + args.map(value => JSON.stringify(value)).join(",") + ")";
    const selection = await page.cdp("Runtime.evaluate", {expression, returnByValue: true});
    if (selection.exceptionDetails) throw new Error("could not select an option using this CSS selector");
    if (selection.result.value) throw new Error(selection.result.value);
  `]],
  ["chooseFiles", [2, chooseFilesScript]],
  // shortcut: fallback keys on Ego Lite's "requires a file input" error text; unverified on this host, check with TP_TEST_EGO=1.
  ["setFiles", [2, `
    try { await page.setInputFiles(args[0], args.slice(1)); }
    catch (error) {
      if (!String(error).includes("requires a file input")) throw error;
      ${chooseFilesScript}
    }`]],
  ["press", [2, "await page.press(args[0], args[1])"]],
  ["wait", [1, "await page.waitForSelector(args[0])"]],
  ["viewport", [2, ""]],
  ["screenshot", [0, 'result = (await page.cdp("Page.captureScreenshot", {format: "png"})).data']],
  ["finish", [0, "await task.finish({keep: []})"]],
]);

function viewportMetrics([width, height, dpr = "1"]: string[]): ViewportMetrics {
  if (![width, height].every(arg => /^\d{1,4}$/.test(arg) && Number(arg) > 0 && Number(arg) <= 4096)) {
    throw new Error("viewport dimensions must be between 1 and 4096");
  }
  if (!/^(?:[0-4](?:\.\d+)?|\.\d+)$/.test(dpr) || Number(dpr) < 0.5 || Number(dpr) > 4) {
    throw new Error("viewport DPR must be a decimal number between 0.5 and 4");
  }
  return { width: Number(width), height: Number(height), deviceScaleFactor: Number(dpr), mobile: false };
}

async function scriptFor(space: string, action: string, args: unknown, viewport: ViewportMetrics | undefined, uploads: BrowserUploads | undefined) {
  const operation = operations.get(action);
  const upload = action === "setFiles" || action === "chooseFiles";
  if (!operation || !Array.isArray(args) || !args.every(arg => typeof arg === "string") ||
      (args.length !== operation[0] && !(action === "viewport" && args.length === 3) &&
        !(upload && args.length > 2))) {
    throw new Error("invalid browser command");
  }
  if (action === "open" && !["http:", "https:"].includes(new URL(args[0]).protocol)) throw new Error("HTTP(S) URL required");
  if (upload) {
    if (!uploads) throw new Error("file uploads are unavailable");
    const [selector, ...files] = args as string[];
    args = [selector, ...(await uploads.stage(files))];
  }
  const metrics = action === "viewport" ? viewportMetrics(args as string[]) : viewport;
  const script = `const task = await taskSpace(${JSON.stringify(space)});
    const args = ${JSON.stringify(args)};
    const page = task.page("p1");
    let result = "";
    ${metrics && action !== "finish" ? `await page.cdp("Emulation.setDeviceMetricsOverride", ${JSON.stringify(metrics)});` : ""}
    ${operation[1]};
    console.log("TP_EGO_RESULT " + JSON.stringify(result));`;
  return { script, metrics };
}

export function workerBrowser(runCommand: BrowserCommandRunner = run, uploads?: BrowserUploads): WorkerBrowser {
  const space = "TP worker " + randomUUID();
  let viewport: ViewportMetrics | undefined;
  return async function execute(action: string, args: unknown) {
    const { script, metrics } = await scriptFor(space, action, args, viewport, uploads);
    const { stdout, stderr } = await runCommand(join(homedir(), ".local/bin/ego-browser"), ["nodejs", "-e", script], {
      cwd: homedir(), timeout: 60000, maxBuffer: 32 * 1024 * 1024,
    }).catch((error: { stderr?: string }) => { throw new Error(error.stderr?.trim().slice(-1500) || "Ego Lite command failed"); });
    const prefix = "TP_EGO_RESULT ";
    const line = (stdout + "\n" + stderr).split("\n").find(line => line.startsWith(prefix));
    if (!line) throw new Error("Ego Lite returned no result");
    const result = JSON.parse(line.slice(prefix.length));
    if (action === "viewport") viewport = metrics;
    if (action === "finish") {
      viewport = undefined;
      uploads?.close();
    }
    return action === "screenshot" ? Buffer.from(result, "base64") : result;
  };
}
