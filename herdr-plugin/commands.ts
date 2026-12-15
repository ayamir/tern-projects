import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { record } from "../orchestrator/frontends/herdr-host.ts";
import { SNAPSHOT_VERSION } from "../orchestrator/snapshot.ts";
import type { LaunchTarget } from "../orchestrator/frontends/contract.ts";
import type { ActivityCard } from "../orchestrator/activity.ts";
import type { DashboardProject } from "../orchestrator/dashboard.ts";
import type { TerminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import type { AnswerFlags } from "../orchestrator/frontends/tui-interaction.ts";
import type { InboxItem } from "../orchestrator/inbox.ts";
import type { Interaction } from "../orchestrator/interactions.ts";
import type { QuotaSnapshot } from "../orchestrator/quota.ts";

export interface Installation { root: string; frontend: string; project?: string }
export interface ProjectSummary { slug: string; name: string; status: string }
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

const text = (value: string, joiners = true) => {
  if (!value.trim() || controls.test(joiners ? value.replace(/[\u200c\u200d]/gu, "") : value) || Buffer.byteLength(value) > 32_768) {
    throw new Error("Enter text without control characters (up to 32 KiB)");
  }
  return value;
};

export function viewInvocation(env: NodeJS.ProcessEnv) {
  const owner = ownerId(env.TP_HERDR_OWNER);
  const target: LaunchTarget = {
    root: dataRoot(env.TP_HERDR_ROOT), project: projectName(env.TP_HERDR_PROJECT), launchId: launchId(env.TP_HERDR_LAUNCH),
    owner: owner === "coordinator" ? { kind: "coordinator" } : { kind: "thread", id: owner },
  };
  const bindingId = launchId(env.TP_HERDR_BINDING);
  return {
    target, bindingId,
    args: [entry, "--root", target.root, "view", "tui", target.project, owner, "--launch-id", target.launchId, "--herdr-binding", bindingId],
  };
}

function envelope(data: unknown): Record<string, unknown> {
  const output = record(data);
  if (output.snapshotVersion !== undefined && output.snapshotVersion !== SNAPSHOT_VERSION) throw new Error("Unsupported TP snapshot version");
  return output;
}

export function dashboardProject(data: unknown): DashboardProject {
  const board = record(envelope(data).project) as Partial<DashboardProject>;
  if (typeof board.slug !== "string" || typeof board.name !== "string" || !Array.isArray(board.threads) ||
      !Array.isArray(board.activity) || !Array.isArray(board.inbox)) throw new Error("Invalid TP dashboard data");
  return board as DashboardProject;
}

export function quotaSnapshot(data: unknown): QuotaSnapshot {
  const quota = envelope(data) as unknown as QuotaSnapshot;
  if (!Array.isArray(quota.sources)) throw new Error("Invalid TP quota data");
  return quota;
}

export function commands(installation: Installation, readSignal?: AbortSignal) {
  const root = dataRoot(installation.root);
  const frontend = checked(installation.frontend, /^[a-z][a-z0-9-]{0,31}$/, "Herdr frontend ID");
  async function cli<T>(args: string[], signal?: AbortSignal): Promise<T> {
    try {
      const { stdout } = await execute(process.execPath, [entry, "--root", root, ...args, "--json"], {
        timeout: 40_000, maxBuffer: 16 * 1024 * 1024, signal,
      });
      return JSON.parse(stdout) as T;
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      throw new Error((typeof stderr === "string" && stderr.trim()) || (error as Error).message);
    }
  }
  const read = <T>(...args: string[]) => cli<T>(args, readSignal);
  const snapshot = (project: string, owner: string) => read<TerminalSnapshot>("view", "snapshot", projectName(project), ownerId(owner));
  const target = (action: string, project: string, owner: string, launch: string) => [
    owner === "coordinator" ? "coordinator" : "thread", action, projectName(project),
    ...(owner === "coordinator" ? [] : [threadId(owner)]), "--launch-id", launchId(launch),
  ];
  return {
    projects: () => read<ProjectSummary[]>("list"),
    board: (project: string) => read<{ project: DashboardProject }>("dashboard", projectName(project)),
    quota: () => read<unknown>("quota"),
    snapshot,
    activity: (project: string, thread: string) => read<ActivityCard>("activity", "show", projectName(project), threadId(thread)),
    inbox: (project: string) => read<InboxItem[]>("inbox", "list", projectName(project)),
    done: (project: string, item: string) => cli<{ count: number }>(["inbox", "done", projectName(project), inboxId(item)]),
    note: (project: string, thread: string, value: string) =>
      cli<ActivityCard>(["activity", "note", projectName(project), threadId(thread), "--text=" + text(value)]),
    async open(project: string, owner: string) {
      const { launchId: launch } = await snapshot(project, owner);
      if (!launch) throw new Error("This owner has no independent launch");
      return cli<{ view?: { viewId: string } }>([...target("attach", project, owner, launch), "--frontend", frontend]);
    },
    async prompt(project: string, owner: string, value: string, expectedLaunch?: string) {
      const launch = expectedLaunch ?? (await snapshot(project, owner)).launchId;
      if (!launch) throw new Error("This owner has no independent launch");
      return cli<{ state: string }>([...target("prompt", project, owner, launch), "--text=" + text(value)]);
    },
    async stop(project: string, owner: string) {
      const { launchId: launch, turn } = await snapshot(project, owner);
      if (!launch || !turn) throw new Error("This owner has no active turn");
      return cli<{ state: string }>([...target("stop", project, owner, launch), "--turn=" + text(turn, false)]);
    },
    async answer(project: string, owner: string, id: string, value: string | AnswerFlags, expectedLaunch?: string) {
      const requestId = interactionId(id);
      const view = await snapshot(project, owner);
      if (expectedLaunch !== undefined && view.launchId !== expectedLaunch) throw new Error("This launch is no longer current");
      const request = view.interactions.find((item) => item.id === requestId);
      if (!request) throw new Error("That request is no longer pending on this launch");
      const form = request.kind === "input" && request.mode === "form";
      const flags = typeof value !== "string" ? value : value === "/decline" ? { option: "decline" }
        : form ? { text: value } : { option: value };
      if (request.kind === "permission" && !request.options?.some(({ optionId }) => "option" in flags && optionId === flags.option)) {
        throw new Error("Choose an option listed for this approval");
      }
      return cli<Interaction>(["interaction", "answer", projectName(project), requestId, "--launch-id", launchId(view.launchId),
        "text" in flags ? "--text=" + text(flags.text) : "--option=" + text(flags.option, false)]);
    },
  };
}
