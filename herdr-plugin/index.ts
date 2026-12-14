import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";
import { canonicalSocket, herdrEndpointKey, herdrPluginId, herdrPluginSource, hostAt, record } from "../orchestrator/frontends/herdr-host.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import { commands, dataRoot, projectName, viewCommand } from "./commands.ts";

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
  "projects · project SLUG · board",
  "view OWNER · pending OWNER · answer OWNER REQUEST VALUE · prompt OWNER TEXT",
  "activity THREAD · note THREAD TEXT · inbox · done ITEM · quit",
  "OWNER is a thread ID or coordinator. Enter /decline as VALUE to decline a question.",
].join("\n");

async function dashboard(socket: string): Promise<void> {
  const configDir = process.env.HERDR_PLUGIN_CONFIG_DIR;
  if (!configDir || !isAbsolute(configDir)) throw new Error("Herdr did not provide a plugin configuration directory");
  const { root, frontend, project } = record(JSON.parse(readFileSync(join(configDir, `tp-${herdrEndpointKey(socket)}.json`), "utf8")));
  if (typeof frontend !== "string") throw new Error("Install TP Projects for this session with tp dashboard install --frontend ID");
  const installation = { root: dataRoot(root), frontend, project: project === undefined ? undefined : projectName(project) };
  const tp = commands(installation);
  let selected = installation.project;
  async function showProjects() {
    const projects = await tp.projects();
    print(projects.map(({ slug, name, status }) => `${slug} · ${name} · ${status}`).join("\n") || "No active TP projects.");
    if (projects.length === 1 && !selected) selected = projects[0].slug;
  }
  async function showBoard(slug: string) {
    const board = await tp.board(slug);
    print(`${board.settings.name || slug} · ${board.status ?? "active"}`);
    print(`coordinator · ${board.coordinator.profile} · ${board.coordinator.state}`);
    for (const thread of board.threads) {
      const progress = thread.progress ? ` · ${thread.progress.percent}% ${thread.progress.activity}` : "";
      const pr = thread.pr ? ` · PR ${thread.pr_state ?? ""}` : "";
      print(`${thread.id} · ${thread.title} · ${thread.group} · ${thread.live.state}${progress}${pr}`);
    }
    if (board.activity.length) {
      print("\nActivity");
      for (const card of board.activity.slice(0, 5)) print(`${card.id} · ${card.question ?? card.latest?.text ?? card.title}`);
    }
    if (board.inbox.length) {
      print("\nInbox");
      for (const { id, summary } of board.inbox) print(`${id} · ${summary}`);
    }
  }

  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  try {
    print("TP Projects");
    print(help);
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
  const socket = canonicalSocket(process.env.HERDR_SOCKET_PATH);
  switch (process.argv[2]) {
    case "open": {
      const result = await hostAt(socket).request("plugin.pane.open", {
        plugin_id: herdrPluginId, entrypoint: "dashboard", cwd: herdrPluginSource, focus: true,
      });
      if (result.type !== "ok" && result.type !== "plugin_pane_opened") throw new Error("Herdr did not open TP Projects");
      break;
    }
    case "view": {
      const child = spawn(process.execPath, viewCommand(process.env), { stdio: "inherit" });
      const [status] = await once(child, "exit");
      process.exitCode = typeof status === "number" ? status : 1;
      break;
    }
    case "dashboard":
      await dashboard(socket);
      break;
    default: throw new Error("Unknown TP Projects entrypoint");
  }
}

try { await main(); }
catch (error) {
  console.error(plain((error as Error).message));
  process.exitCode = 1;
}
