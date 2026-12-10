import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(80);
const thread = z.string().regex(/^t-[0-9]{4,}$/).max(32);
const owner = z.union([thread, z.literal("coordinator")]);
const uuid = z.uuid();
const address = z.strictObject({ project: slug, owner });
const launch = address.extend({ launchId: uuid });
const state = z.object({ state: z.string() });

const interaction = z.object({
  id: uuid, kind: z.enum(["permission", "input"]), title: z.string().optional(), message: z.string().optional(),
  mode: z.string().optional(), schema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).passthrough().optional(),
  options: z.array(z.object({ optionId: z.string(), name: z.string() })).optional(),
});
export type Interaction = z.infer<typeof interaction>;

export const projectList = z.array(z.object({ slug, name: z.string(), status: z.string().optional() }));
export const activity = z.object({
  id: thread, title: z.string(), question: z.string().optional(), focus: z.string().optional(),
  latest: z.object({ text: z.string(), at: z.string() }).optional(),
});
export const board = z.object({
  slug, status: z.string().optional(), settings: z.object({ name: z.string().optional(), goal: z.string().optional() }),
  coordinator: state.extend({ profile: z.string() }),
  threads: z.array(z.object({
    id: thread, title: z.string(), group: z.string(), profile: z.string().optional(), live: state,
    progress: z.object({ percent: z.number(), activity: z.string() }).nullish(),
  })),
  activity: z.array(activity),
  inbox: z.array(z.object({ id: z.string(), summary: z.string(), body: z.string() })),
});

export const terminalSnapshot = z.object({
  ...address.shape, ...state.shape, title: z.string(), launchId: z.union([uuid, z.literal("")]), turn: z.string().optional(),
  notice: z.string().optional(), report: z.string().optional(), interactions: z.array(interaction),
});
export type TerminalSnapshot = z.infer<typeof terminalSnapshot>;

export const terminalReceipt = z.object({
  view: z.object({
    adapter: z.literal("paseo"),
    locator: z.object({ machine: z.string(), workspace: z.string(), terminal: z.string(), name: z.string() }),
  }),
}).transform(({ view }) => view.locator);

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
