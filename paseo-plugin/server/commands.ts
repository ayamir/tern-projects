import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface Installation {
  node: string;
  tp: string;
  root: string;
  frontend: string;
  project?: string;
}

interface Address { project: string; owner: string }
type Launch = Address & { launchId: string };
const execute = promisify(execFile);

// All verbs are fixed. The installation comes from TP on the daemon host, and RPC data
// only supplies identifiers and values for these commands.
export function commands({ node, tp, root, frontend }: Installation) {
  async function cli(...args: string[]): Promise<unknown> {
    try {
      const { stdout } = await execute(node, [tp, "--root", root, ...args, "--json"], { timeout: 45_000, maxBuffer: 16 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      throw new Error((typeof stderr === "string" && stderr.trim()) || (error as Error).message);
    }
  }
  function target(action: string, { project, owner, launchId }: Launch): string[] {
    return [
      owner === "coordinator" ? "coordinator" : "thread", action, project,
      ...(owner === "coordinator" ? [] : [owner]), "--launch-id", launchId,
    ];
  }
  return {
    projects: () => cli("list"),
    board: (project: string) => cli("dashboard", project),
    quota: () => cli("quota"),
    snapshot: ({ project, owner }: Address) => cli("view", "snapshot", project, owner),
    terminal: (launch: Launch) => cli(...target("attach", launch), "--frontend", frontend),
    prompt: (launch: Launch, text: string) => cli(...target("prompt", launch), "--text=" + text),
    stop: (launch: Launch, turn: string) => cli(...target("stop", launch), "--turn=" + turn),
    answer: ({ project, launchId, id, kind, value }: Launch & { id: string; kind: "option" | "text"; value: string }) =>
      cli("interaction", "answer", project, id, "--launch-id", launchId, (kind === "option" ? "--option=" : "--text=") + value),
    done: (project: string, id: string) => cli("inbox", "done", project, id),
    note: (project: string, id: string, text: string) => cli("activity", "note", project, id, "--text=" + text),
  };
}
