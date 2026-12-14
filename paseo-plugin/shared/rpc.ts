import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { activity, address, board, launch, projectList, quota, slug, terminalSnapshot, thread, uuid } from "./dashboard.ts";

const result = z.object({ state: z.string() });
const answer = z.discriminatedUnion("kind", [
  launch.extend({ id: uuid, kind: z.literal("option"), value: z.string().max(4096) }),
  launch.extend({ id: uuid, kind: z.literal("text"), value: z.string().max(32_768) }),
]);

export const projectsRpc = defineRpc({
  name: "tp-dashboard.projects", input: z.strictObject({}), output: projectList,
});
export const boardRpc = defineRpc({
  name: "tp-dashboard.board", input: z.strictObject({ project: slug }), output: board,
});
export const quotaRpc = defineRpc({ name: "tp-dashboard.quota", input: z.strictObject({}), output: quota });
export const snapshotRpc = defineRpc({
  name: "tp-dashboard.snapshot", input: address, output: terminalSnapshot,
});
export const terminalRpc = defineRpc({
  name: "tp-dashboard.terminal", input: launch, output: z.object({
    machine: z.string(), workspace: z.string(), terminal: z.string(), name: z.string(),
  }),
});
export const promptRpc = defineRpc({
  name: "tp-dashboard.prompt", input: launch.extend({ text: z.string().trim().min(1).max(32_768) }), output: result,
});
export const stopRpc = defineRpc({
  name: "tp-dashboard.stop", input: launch.extend({ turn: z.string().min(1).max(128) }), output: result,
});
export const answerRpc = defineRpc({ name: "tp-dashboard.answer", input: answer, output: result });
export const doneRpc = defineRpc({
  name: "tp-dashboard.inbox.done",
  input: z.strictObject({ project: slug, id: z.string().regex(/^[0-9][a-zA-Z0-9_.-]*$/).max(256) }),
  output: z.object({ count: z.number() }),
});
export const noteRpc = defineRpc({
  name: "tp-dashboard.activity.note",
  input: z.strictObject({ project: slug, id: thread, text: z.string().trim().min(1).max(2000) }), output: activity,
});
