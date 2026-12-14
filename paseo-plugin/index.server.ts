import { isAbsolute } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { commands } from "./server/commands.ts";
import installation from "./server/installation.json" with { type: "json" };
import { activity, dashboard, projectList, terminalReceipt, terminalSnapshot } from "./shared/dashboard.ts";
import { answerRpc, boardRpc, doneRpc, noteRpc, projectsRpc, promptRpc, quotaRpc, snapshotRpc, stopRpc, terminalRpc } from "./shared/rpc.ts";

const absolutePath = z.string().refine(isAbsolute);
const configuration = z.object({
  node: absolutePath, tp: absolutePath, root: absolutePath,
  frontend: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), project: z.string().optional(),
});

export default function contribute(server: PluginServerContext) {
  const result = configuration.safeParse(installation);
  if (!result.success) throw new Error("Install TP Projects with tp dashboard install --frontend ID");
  const cli = commands(result.data);
  server.handle(projectsRpc, async (input) => {
    projectsRpc.input.parse(input);
    const projects = projectList.parse(await cli.projects());
    const preferred = projects.findIndex(({ slug }) => slug === result.data.project);
    if (preferred > 0) projects.unshift(...projects.splice(preferred, 1));
    return projects;
  });
  server.handle(boardRpc, async (input) => ({
    ...dashboard.parse(await cli.board(boardRpc.input.parse(input).project)).project, localFrontend: result.data.frontend,
  }));
  server.handle(quotaRpc, async (input) => {
    quotaRpc.input.parse(input);
    return quotaRpc.output.parse(await cli.quota());
  });
  server.handle(snapshotRpc, async (input) => terminalSnapshot.parse(await cli.snapshot(snapshotRpc.input.parse(input))));
  server.handle(terminalRpc, async (input) => {
    const result = terminalReceipt.safeParse(await cli.terminal(terminalRpc.input.parse(input)));
    if (!result.success) throw new Error("No Paseo terminal was opened. Check that this launch is still active and the daemon supports workspace terminals.");
    return result.data;
  });
  server.handle(promptRpc, async (input) => {
    const request = promptRpc.input.parse(input);
    return promptRpc.output.parse(await cli.prompt(request, request.text));
  });
  server.handle(stopRpc, async (input) => {
    const request = stopRpc.input.parse(input);
    return stopRpc.output.parse(await cli.stop(request, request.turn));
  });
  server.handle(answerRpc, async (input) => answerRpc.output.parse(await cli.answer(answerRpc.input.parse(input))));
  server.handle(doneRpc, async (input) => {
    const { project, id } = doneRpc.input.parse(input);
    return doneRpc.output.parse(await cli.done(project, id));
  });
  server.handle(noteRpc, async (input) => {
    const { project, id, text } = noteRpc.input.parse(input);
    return activity.parse(await cli.note(project, id, text));
  });
  return () => {};
}
