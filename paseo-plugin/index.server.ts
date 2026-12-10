import { isAbsolute } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { commands } from "./server/commands.ts";
import installation from "./server/installation.json" with { type: "json" };
import {
  activity, answerRpc, board, boardRpc, doneRpc, noteRpc, projectList, projectsRpc,
  promptRpc, snapshotRpc, stopRpc, terminalReceipt, terminalRpc, terminalSnapshot,
} from "./shared/dashboard.ts";

const absolutePath = z.string().refine(isAbsolute);
const configuration = z.object({
  node: absolutePath, tp: absolutePath, root: absolutePath,
  frontend: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), project: z.string().optional(),
});

export default function contribute(server: PluginServerContext) {
  const result = configuration.safeParse(installation);
  if (!result.success) throw new Error("Install TP Projects with tp dashboard install --frontend ID");
  const cli = commands(result.data);
  server.handle(projectsRpc, async () => {
    const projects = projectList.parse(await cli.projects());
    const preferred = projects.findIndex(({ slug }) => slug === result.data.project);
    if (preferred > 0) projects.unshift(...projects.splice(preferred, 1));
    return projects;
  });
  server.handle(boardRpc, async ({ project }) => board.parse(await cli.board(project)));
  server.handle(snapshotRpc, async (address) => terminalSnapshot.parse(await cli.snapshot(address)));
  server.handle(terminalRpc, async (launch) => {
    const result = terminalReceipt.safeParse(await cli.terminal(launch));
    if (!result.success) throw new Error("No Paseo terminal was opened. Check that this launch is still active and the daemon supports workspace terminals.");
    return result.data;
  });
  server.handle(promptRpc, async (input) => promptRpc.output.parse(await cli.prompt(input, input.text)));
  server.handle(stopRpc, async (input) => stopRpc.output.parse(await cli.stop(input, input.turn)));
  server.handle(answerRpc, async (input) => answerRpc.output.parse(await cli.answer(input)));
  server.handle(doneRpc, async ({ project, id }) => doneRpc.output.parse(await cli.done(project, id)));
  server.handle(noteRpc, async ({ project, id, text }) => activity.parse(await cli.note(project, id, text)));
  return () => {};
}
