import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ActivityCard } from "../orchestrator/activity.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import type { Interaction } from "../orchestrator/interactions.ts";

export interface Installation { root: string; frontend: string; project?: string }
const execute = promisify(execFile);
const entry = fileURLToPath(new URL("../bin/tp.ts", import.meta.url));
const controls = /[\p{Cc}\p{Cf}]/u;

function checked(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || controls.test(value) || !pattern.test(value)) throw new Error("Invalid " + label);
  return value;
}

export const projectName = (value: unknown) => checked(value, /^[a-z0-9][a-z0-9-]{0,39}$/, "TP project");
const threadId = (value: unknown) => checked(value, /^t-[0-9]{4,16}$/, "TP thread");
const ownerId = (value: unknown) => value === "coordinator" ? value : threadId(value);
const launchId = (value: unknown) => checked(value, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, "TP launch");
const interactionId = (value: unknown) => checked(value, /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/, "TP interaction");
const inboxId = (value: unknown) => checked(value, /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/, "Inbox item ID");

export function dataRoot(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || controls.test(value)) throw new Error("Invalid TP data root");
  return value;
}

const text = (value: string) => {
  if (!value.trim() || controls.test(value) || Buffer.byteLength(value) > 32_768) throw new Error("Enter text without control characters (up to 32 KiB)");
  return value;
};

export function viewCommand(env: NodeJS.ProcessEnv): string[] {
  return [entry, "--root", dataRoot(env.TP_HERDR_ROOT), "view", "tui", projectName(env.TP_HERDR_PROJECT), ownerId(env.TP_HERDR_OWNER),
    "--launch-id", launchId(env.TP_HERDR_LAUNCH), "--herdr-binding", launchId(env.TP_HERDR_BINDING)];
}

export function commands(installation: Installation) {
  const root = dataRoot(installation.root);
  const frontend = checked(installation.frontend, /^[a-z][a-z0-9-]{0,31}$/, "Herdr frontend ID");
  async function cli<T>(...args: string[]): Promise<T> {
    try {
      const { stdout } = await execute(process.execPath, [entry, "--root", root, ...args, "--json"], {
        timeout: 40_000, maxBuffer: 16 * 1024 * 1024,
      });
      return JSON.parse(stdout) as T;
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      throw new Error((typeof stderr === "string" && stderr.trim()) || (error as Error).message);
    }
  }
  const snapshot = (project: string, owner: string) => cli<TerminalSnapshot>("view", "snapshot", projectName(project), ownerId(owner));
  const target = (action: string, project: string, owner: string, launch: string) => [
    owner === "coordinator" ? "coordinator" : "thread", action, projectName(project),
    ...(owner === "coordinator" ? [] : [threadId(owner)]), "--launch-id", launchId(launch),
  ];
  return {
    projects: () => cli<{ slug: string; name: string; status: string }[]>("list"),
    board: (project: string) => cli<{ project: DashboardProject }>("dashboard", projectName(project)),
    quota: () => cli<unknown>("quota"),
    snapshot,
    activity: (project: string, thread: string) => cli<ActivityCard>("activity", "show", projectName(project), threadId(thread)),
    inbox: (project: string) => cli<InboxItem[]>("inbox", "list", projectName(project)),
    done: (project: string, item: string) => cli<{ count: number }>("inbox", "done", projectName(project), inboxId(item)),
    note: (project: string, thread: string, value: string) =>
      cli<ActivityCard>("activity", "note", projectName(project), threadId(thread), "--text=" + text(value)),
    async open(project: string, owner: string) {
      const { launchId: launch } = await snapshot(project, owner);
      if (!launch) throw new Error("This owner has no independent launch");
      return cli<{ view?: { viewId: string } }>(...target("attach", project, owner, launch), "--frontend", frontend);
    },
    async prompt(project: string, owner: string, value: string) {
      const { launchId: launch } = await snapshot(project, owner);
      return cli<{ state: string }>(...target("prompt", project, owner, launch), "--text=" + text(value));
    },
    async answer(project: string, owner: string, id: string, value: string) {
      const requestId = interactionId(id);
      const view = await snapshot(project, owner);
      const request = view.interactions.find((item) => item.id === requestId);
      if (!request) throw new Error("That request is no longer pending on this launch");
      const response = text(value);
      const form = request.kind === "input" && request.mode === "form" && response !== "/decline";
      const option = response === "/decline" ? "decline" : response;
      if (request.kind === "permission" && !request.options?.some(({ optionId }) => optionId === option)) {
        throw new Error("Choose an option listed for this approval");
      }
      return cli<Interaction>("interaction", "answer", projectName(project), requestId, "--launch-id", launchId(view.launchId),
        form ? "--text=" + response : "--option=" + option);
    },
  };
}
