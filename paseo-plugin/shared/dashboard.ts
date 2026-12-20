import { z } from "zod";

export const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(80);
export const thread = z.string().regex(/^t-[0-9]{4,}$/).max(32);
const owner = z.union([thread, z.literal("coordinator")]);
export const uuid = z.uuid();
export const address = z.strictObject({ project: slug, owner });
export const launch = address.extend({ launchId: uuid });
const state = z.object({ state: z.string() });

const interaction = z.object({
  id: uuid, kind: z.enum(["permission", "input"]), title: z.string().optional(), message: z.string().optional(),
  mode: z.string().optional(), schema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).passthrough().optional(),
  options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.string().optional() })).optional(),
});
export type Interaction = z.infer<typeof interaction>;

export const projectList = z.array(z.object({ slug, name: z.string(), status: z.string().optional() }));
export const activity = z.object({
  id: thread, title: z.string(), question: z.string().optional(), focus: z.string().optional(),
  role: z.string(), status: z.string(), pinned: z.boolean(), count: z.number(), updated: z.string().optional(),
  latest: z.object({ kind: z.string(), text: z.string(), at: z.string() }).optional(),
});
const frontend = z.object({
  id: z.string(), adapter: z.string(), available: z.boolean(), enabled: z.boolean(), default: z.boolean(),
  endpointKey: z.string().optional(), version: z.string().optional(), reason: z.string().optional(),
  operations: z.array(z.string()), nativeChat: z.array(z.string()).optional(), nativeChatError: z.string().optional(),
});
const shownLaunch = state.extend({
  block: z.number().optional(), error: z.string().optional(), interactions: z.array(interaction).default([]),
  views: z.array(z.object({
    adapter: z.string(), frontendId: z.string(), endpointKey: z.string(), viewId: z.string(), kind: z.enum(["terminal", "native-chat"]),
  })).default([]),
});
export type DashboardLaunch = z.infer<typeof shownLaunch>;
const pr = z.object({ url: z.string(), state: z.string().optional(), review: z.string().optional() });
const dashboardThread = shownLaunch.extend({
  id: thread, title: z.string(), group: z.string(), role: z.string(), profile: z.string().optional(),
  interactive: z.boolean().optional(), repo: z.string().optional(), branch: z.string().optional(),
  progress: z.object({ percent: z.number(), activity: z.string() }).nullish(),
  pr: pr.optional(), reviewedPr: pr.optional(),
  research: z.object({ github: z.string().optional(), lastChecked: z.string().optional() }).optional(),
});
const project = z.object({
  slug, name: z.string(), goal: z.string().optional(), status: z.string().optional(), error: z.string().optional(),
  repos: z.array(z.object({ path: z.string(), id: z.string().optional() })).optional(),
  warning: z.string().optional(), ternError: z.string().optional(), ternFrontend: z.string().optional(),
  viewErrors: z.array(z.object({ adapter: z.string(), message: z.string(), frontendId: z.string().optional(), endpointKey: z.string().optional() })).default([]),
  frontends: z.array(frontend).default([]),
  coordinator: shownLaunch.extend({ profile: z.string() }).optional(),
  dispatcher: state.extend({ enabled: z.boolean(), profile: z.string().optional(), block: z.number().optional() }).optional(),
  threads: z.array(dashboardThread), resolvedThreads: z.array(dashboardThread).default([]),
  activity: z.array(activity),
  inbox: z.array(z.object({ id: z.string(), summary: z.string(), body: z.string().default("") })),
  governanceAlerts: z.array(z.object({
    id: z.string(), rule: z.string(), severity: z.string(),
    title: z.string(), detail: z.string(), path: z.string(), prompt: z.string(),
  })).optional(),
  pendingGates: z.array(z.object({
    id: z.string(), kind: z.enum(["dispatch", "merge", "decision"]), title: z.string(), summary: z.string(),
    behavior: z.string().optional(), architecture: z.string().optional(), risks: z.string().optional(),
    summaryDerived: z.boolean().optional(),
    ref: z.string().optional(), options: z.array(z.string()), status: z.literal("pending"), createdAt: z.string(),
  })).optional(),
  claims: z.array(z.object({
    id: z.string(), repo: z.string(), branch: z.string().optional(), note: z.string(), owner: z.string().optional(), createdAt: z.string(),
  })).optional(),
  wipLimit: z.number().int().nonnegative().optional(),
});
const version = z.literal(1).default(1);
export const dashboard = z.object({ snapshotVersion: version, project, updated: z.string() });
export const quota = z.object({
  snapshotVersion: version,
  updated: z.string(),
  sources: z.array(z.object({
    id: z.string(), error: z.string().optional(), subscriptions: z.array(z.object({
      provider: z.string(), name: z.string().optional(), plan: z.string().optional(), error: z.string().optional(),
      windows: z.array(z.object({
        name: z.string(), remaining: z.number(), resetsAt: z.string().optional(), unlimited: z.boolean().optional(),
        group: z.string().optional(), pool: z.string().optional(),
      })),
    })),
  })),
});
export const board = project.extend({ localFrontend: z.string() });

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
