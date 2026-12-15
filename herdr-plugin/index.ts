import { spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { reportHerdrView } from "../orchestrator/frontends/herdr-agent-reporter.ts";
import {
  canonicalSocket, contextWorkspace, focusedWorkspace, herdrEndpointKey, herdrPluginId, herdrPluginSource, hostAt, isWorkspaceId, record,
} from "../orchestrator/frontends/herdr-host.ts";
import { workspaceProject } from "../orchestrator/frontends/herdr-workspaces.ts";
import { readJson } from "../orchestrator/lib.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import { commands, dashboardProject, dataRoot, projectName, quotaSnapshot, viewInvocation } from "./commands.ts";
import { runDashboard, workspaceLookup } from "./dashboard.ts";

function plain(value: string): string {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, (char) => char === "\n" ? char : "");
}
const print = (value = "") => console.log(plain(value));

function interaction(request: Interaction): string {
  const name = request.kind === "permission" ? "Approval" : "Question";
  const details = request.options?.map(({ optionId, name }) => `${optionId} (${name})`).join(", ")
    ?? (request.mode === "form" ? JSON.stringify(request.schema) : "accept or /decline");
  return `${name} ${request.id} · ${request.title ?? request.message ?? "Waiting for input"}\n  ${details}`;
}

const help = [
  "projects · project SLUG · board · quota",
  "view OWNER · pending OWNER · answer OWNER REQUEST VALUE · prompt OWNER TEXT",
  "activity THREAD · note THREAD TEXT · inbox · done ITEM · quit",
  "OWNER is a thread ID or coordinator. Enter /decline as VALUE to decline a question.",
].join("\n");

export async function focusedProject(root: string, socket: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const host = hostAt(socket);
  const trigger = env.TP_HERDR_TRIGGER_WORKSPACE;
  const workspace = isWorkspaceId(trigger) ? trigger
    : contextWorkspace(env.HERDR_PLUGIN_CONTEXT_JSON) ?? await focusedWorkspace(host);
  if (workspace) return workspaceProject(root, host, workspace);
}

export function dashboardLines(data: unknown): string[] {
  const board = dashboardProject(data);
  if (board.error) return [`${board.name} · ${board.error}`];
  const lines = [`${board.name} · ${board.status ?? "active"}`];
  if (board.goal) lines.push(board.goal);
  const details = (launch: DashboardProject["threads"][number] | NonNullable<DashboardProject["coordinator"]>) => {
    for (const view of launch.views ?? []) lines.push(`  ${view.frontendId} · ${view.kind} · ${view.viewId}`);
    for (const request of launch.interactions ?? []) {
      lines.push(`  ${request.kind === "permission" ? "Approval" : "Question"} ${request.id} · ${request.title ?? request.message ?? "Waiting for input"}`);
    }
    if (launch.error) lines.push(`  ${launch.error}`);
  };
  if (board.coordinator) {
    lines.push(`coordinator · ${board.coordinator.profile} · ${board.coordinator.state}`);
    details(board.coordinator);
  }
  const issues = board.viewErrors ?? [];
  for (const { adapter, frontendId, endpointKey, message } of issues) {
    lines.push(`${frontendId ?? adapter}${endpointKey ? ` (${endpointKey})` : ""} · ${message}`);
  }
  if (board.warning && board.warning !== board.coordinator?.error && !issues.some(({ message }) => message === board.warning)) lines.push(board.warning);
  for (const thread of [...board.threads, ...board.resolvedThreads ?? []]) {
    const progress = thread.progress ? ` · ${thread.progress.percent}% ${thread.progress.activity}` : "";
    const pr = thread.pr ? ` · PR ${thread.pr.state ?? ""}` : "";
    lines.push(`${thread.id} · ${thread.title} · ${thread.role} · ${thread.group} · ${thread.state}${progress}${pr}`);
    details(thread);
  }
  if (board.activity.length) {
    lines.push("\nActivity");
    for (const card of board.activity.slice(0, 5)) lines.push(`${card.id} · ${card.question ?? card.latest?.text ?? card.title}`);
  }
  if (board.inbox.length) {
    lines.push("\nInbox");
    for (const { id, summary } of board.inbox) lines.push(`${id} · ${summary}`);
  }
  if (board.frontends?.length) lines.push("\nFrontends");
  for (const endpoint of board.frontends ?? []) {
    const status = endpoint.available ? endpoint.operations.join(", ") : endpoint.reason;
    lines.push([endpoint.id, endpoint.version, status, endpoint.nativeChat?.join(", "), endpoint.nativeChatError].filter(Boolean).join(" · "));
  }
  return lines;
}

export function quotaLines(data: unknown): string[] {
  const { sources } = quotaSnapshot(data);
  const lines: string[] = [];
  for (const source of sources) {
    lines.push([source.id, source.error].filter(Boolean).join(" · "));
    for (const subscription of source.subscriptions) {
      lines.push("  " + [subscription.name ?? subscription.provider, subscription.plan, subscription.error].filter(Boolean).join(" · "));
      for (const window of subscription.windows) {
        const resets = window.resetsAt ? ` · resets ${window.resetsAt}` : "";
        lines.push(`    ${window.name} · ${window.unlimited ? "Unlimited" : window.remaining + "% left"}${resets}`);
      }
    }
  }
  return lines.length ? lines : ["No subscription quotas available."];
}

async function dashboard(socket: string): Promise<void> {
  const configDir = process.env.HERDR_PLUGIN_CONFIG_DIR;
  if (!configDir || !isAbsolute(configDir)) throw new Error("Herdr did not provide a plugin configuration directory");
  const { root, frontend, project } = record(readJson(join(configDir, `tp-${herdrEndpointKey(socket)}.json`)));
  if (typeof frontend !== "string") throw new Error("Install TP Projects for this session with tp dashboard install --frontend ID");
  const installation = { root: dataRoot(root), frontend, project: project === undefined ? undefined : projectName(project) };
  const suggestion = installation.project === undefined ? focusedProject(installation.root, socket) : undefined;
  if (process.stdin.isTTY && process.stdout.isTTY) {
    const reads = new AbortController();
    try {
      await runDashboard(commands(installation, reads.signal), installation.project, { input: process.stdin, output: process.stdout }, suggestion);
    } finally { reads.abort(); }
    return;
  }
  const tp = commands(installation);
  const lookup = suggestion && await workspaceLookup(suggestion);
  let selected = installation.project ?? (lookup && "slug" in lookup ? lookup.slug : undefined);
  async function showProjects() {
    const projects = await tp.projects();
    print(projects.map(({ slug, name, status }) => `${slug} · ${name} · ${status}`).join("\n") || "No active TP projects.");
    if (projects.length === 1 && !selected) selected = projects[0].slug;
  }
  async function showBoard(slug: string) {
    print(dashboardLines(await tp.board(slug)).join("\n"));
  }

  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    print("TP Projects");
    print(help);
    if (lookup && "error" in lookup) print(lookup.error);
    else if (lookup && !selected) print("Workspace is unlinked. Use project SLUG to switch projects.");
    if (!selected) await showProjects();
    if (selected) await showBoard(selected);
    const closed = new AbortController();
    input.on("close", () => closed.abort());
    for (;;) {
      const line = (await input.question(`\nTP${selected ? " " + selected : ""}> `, { signal: closed.signal })).trim();
      const [, action, arg = "", rest = ""] = /^(\S+)(?:\s+(\S+)(?:\s+(.*))?)?$/.exec(line) ?? [];
      try {
        if (action === "quit" || action === "q") return;
        if (action === "projects") await showProjects();
        else if (action === "project") {
          const slug = projectName(arg);
          await showBoard(slug);
          selected = slug;
        } else if (action === "help") print(help);
        else if (action === "quota") print(quotaLines(await tp.quota()).join("\n"));
        else if (!selected) print("Use project SLUG to select a project.");
        else if (action === "board" || !action) await showBoard(selected);
        else if (action === "view") {
          const { view } = await tp.open(selected, arg);
          if (view) return;
          print("This owner has no attachable launch.");
        } else if (action === "pending") {
          const { interactions } = await tp.snapshot(selected, arg);
          print(interactions.map(interaction).join("\n") || "No pending approvals or questions.");
        } else if (action === "answer") {
          const [, id, value] = /^(\S+)\s+(.+)$/.exec(rest) ?? [];
          if (!id) throw new Error("Use answer OWNER REQUEST VALUE");
          print("Interaction " + (await tp.answer(selected, arg, id, value)).state);
        } else if (action === "prompt") print("Prompt " + (await tp.prompt(selected, arg, rest)).state);
        else if (action === "activity") {
          const { entries } = await tp.activity(selected, arg);
          print(entries?.map(({ at, kind, text }) => `${at} · ${kind}\n${text}`).join("\n") || "No activity.");
        } else if (action === "note") {
          await tp.note(selected, arg, rest);
          print("Note saved.");
        } else if (action === "inbox") {
          const items = await tp.inbox(selected);
          print(items.map(({ id, summary, body }) => [id, summary, body].filter(Boolean).join("\n")).join("\n\n") || "Inbox is empty.");
        } else if (action === "done") print(`${(await tp.done(selected, arg)).count} Inbox item marked done.`);
        else print("Use help for the available commands.");
      } catch (error) { print((error as Error).message); }
    }
  } catch (error) {
    if (!["ABORT_ERR", "ERR_USE_AFTER_CLOSE"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    input.close();
    process.stdin.destroy();
  }
}

async function main() {
  switch (process.argv[2]) {
    case "open": {
      const socket = canonicalSocket(process.env.HERDR_SOCKET_PATH);
      const workspace = contextWorkspace(process.env.HERDR_PLUGIN_CONTEXT_JSON);
      const result = await hostAt(socket).request("plugin.pane.open", {
        plugin_id: herdrPluginId, entrypoint: "dashboard", cwd: herdrPluginSource, focus: true,
        ...(workspace && { env: { TP_HERDR_TRIGGER_WORKSPACE: workspace } }),
      });
      if (result.type !== "ok" && result.type !== "plugin_pane_opened") throw new Error("Herdr did not open TP Projects");
      break;
    }
    case "view": {
      const { target, bindingId, args } = viewInvocation(process.env);
      const child = spawn(process.execPath, args, { stdio: "inherit" });
      const stopped = new AbortController();
      const signals = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
      const stop = (signal: NodeJS.Signals) => {
        stopped.abort();
        child.kill(signal);
      };
      for (const signal of signals) process.on(signal, stop);
      const reporter = reportHerdrView(target, bindingId, process.env.HERDR_SOCKET_PATH ?? "", process.env.HERDR_PANE_ID ?? "", stopped.signal)
        .catch(() => {});
      try {
        const [status] = await once(child, "exit");
        process.exitCode = typeof status === "number" ? status : 1;
      } finally {
        stopped.abort();
        await reporter;
        for (const signal of signals) process.off(signal, stop);
      }
      break;
    }
    case "dashboard":
      await dashboard(canonicalSocket(process.env.HERDR_SOCKET_PATH));
      break;
    default: throw new Error("Unknown TP Projects entrypoint");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    console.error(plain((error as Error).message));
    process.exitCode = 1;
  }
}
