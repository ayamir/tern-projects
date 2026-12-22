#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { agentAdapter, agentExecutable, executable, namedProfile, readProfiles, requireAllowedProfile, safehouseExecutable } from "../orchestrator/config.ts";
import { REPO, readJson, readText } from "../orchestrator/lib.ts";
import { Project, create, legacyWriters, listSlugs, prefix, rootOf, set, setLegacyWriters } from "../orchestrator/project.ts";
import * as coordinator from "../orchestrator/coordinator.ts";
import * as dispatcher from "../orchestrator/dispatcher.ts";
import * as threads from "../orchestrator/threads.ts";
import { cliAdapter } from "../orchestrator/frontends/cli.ts";
import { herdrAdapter, herdrTuiBinding } from "../orchestrator/frontends/herdr.ts";
import { sweepResolvedThreadWorkspaces } from "../orchestrator/frontends/herdr-workspaces.ts";
import { paseoAdapter } from "../orchestrator/frontends/paseo.ts";
import { rememberConnection, ternAdapter } from "../orchestrator/frontends/tern.ts";
import { connection, endpointKey } from "../orchestrator/frontends/tern-host.ts";
import * as presentation from "../orchestrator/frontends/presentation.ts";
import { terminalConnection, terminalSnapshot } from "../orchestrator/frontends/terminal-view.ts";
import { runTui } from "../orchestrator/frontends/tui.ts";
import * as launches from "../orchestrator/launches.ts";
import * as runs from "../orchestrator/runs.ts";
import { SNAPSHOT_VERSION } from "../orchestrator/snapshot.ts";
import * as ticker from "../orchestrator/ticker.ts";
import * as inbox from "../orchestrator/inbox.ts";
import * as gates from "../orchestrator/gates.ts";
import * as claims from "../orchestrator/claims.ts";
import { brief as contextBrief } from "../orchestrator/context.ts";
import * as routines from "../orchestrator/routines.ts";
import * as dashboard from "../orchestrator/dashboard.ts";
import { createRegistry, requireOperation, setEnabled } from "../orchestrator/frontends.ts";
import * as activity from "../orchestrator/activity.ts";
import * as migrate from "../orchestrator/migrate.ts";
import * as gc from "../orchestrator/gc.ts";
import { sweepResolvedRemoteBranches } from "../orchestrator/gc-remote-branches.ts";
import * as interactions from "../orchestrator/interactions.ts";
import { chooseProfile, quotaSnapshot } from "../orchestrator/quota.ts";
import { checkGovernance } from "../orchestrator/watcher/governance.ts";
import type { SessionUpdate } from "../orchestrator/acp-client.ts";
import type { FrontendListing, FrontendSelection } from "../orchestrator/frontends.ts";
import type { FrontendAdapter, FrontendSettings, LaunchTarget, Owner, Probe } from "../orchestrator/frontends/contract.ts";
import type { AfterRunClose } from "../orchestrator/launches.ts";
import type { MigrationPreview } from "../orchestrator/migrate.ts";
import type { Delivery } from "../orchestrator/prompt-queue.ts";
import type { EventPage } from "../orchestrator/snapshot.ts";
import { ROLES } from "../orchestrator/thread-role.ts";
import type { CoordinatorRecord, LaunchConfig, LaunchRecord, LiveState, ThreadRecord } from "../orchestrator/types.ts";

const text = { type: "string" } as const, flag = { type: "boolean" } as const;
const options = {
  root: text, name: text, goal: text, repo: { ...text, multiple: true }, json: flag, fresh: flag, brief: flag,
  title: text, "task-file": text, "from-task": text, "request-id": text, kind: text, base: text,
  github: text, ref: text, docker: flag, lark: flag, browser: flag, revoke: flag, unsandboxed: flag, sandboxed: flag,
  quiet: flag, "no-quiet": flag, "if-enabled": flag,
  reviews: text, role: text, profile: text, "coordinator-profile": text, "thread-profile": text, text, "text-file": text, thread: text, percent: text, activity: text,
  add: text, line: text, adapter: text, update: flag, all: flag, "dry-run": flag, "ignore-keep": flag, "no-ticker": flag, "ticker-token": text,
  frontend: text, settings: text, cursor: text, option: { ...text, multiple: true }, turn: text, "launch-id": text, "herdr-binding": text, "coordinator-only": flag,
  summary: text, behavior: text, architecture: text, risks: text, action: text, choice: text, note: text, branch: text, owner: text,
  "author-family": text,
  "configure-sidebar": flag,
} satisfies ParseArgsOptionsConfig;
type Args = ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true; strict: true }>>["values"];
// A thread as the CLI shows it: its record, maybe its board row and the view it opened.
type ShownThread = ThreadRecord & { view?: ReturnType<typeof presentation.attachReceipt>; viewError?: string; live?: { block?: number } };
const adapters: readonly FrontendAdapter<FrontendSettings>[] = [cliAdapter, ternAdapter, paseoAdapter, herdrAdapter];
const frontends = createRegistry(adapters);
const help = `TP (Tern Project)

tp new <slug> [--name NAME] [--goal GOAL] [--repo PATH ...]
    [--coordinator-profile NAME] [--thread-profile NAME]
tp help
tp skill
tp open <slug> [--frontend ID] [--profile NAME] [--fresh] [--coordinator-only] [--no-ticker] [--json]
tp recover <slug> [--json]
tp list [--all] [--json]
tp context [<slug>] [--frontend ID] [--json]
tp context <slug> --brief
tp chat <slug> [--title TITLE] [--repo PATH] [--profile NAME] [--unsandboxed] [--no-quiet] [--frontend tern] [--json]
tp claim <slug> --repo PATH_OR_ID [--branch NAME] --note TEXT [--owner NAME] [--json]
tp unclaim <slug> <id> [--json]
tp claims <slug> [--json]
tp submit-pr <slug> <PR_URL> [--note TEXT] [--author-family codex|claude|gemini] [--json]
tp board <slug> [--frontend ID] [--json]
tp dashboard [<slug>] [--frontend TERN_ID] --json
tp dashboard install [<slug>] [--frontend ID] [--configure-sidebar]
tp view list <slug> [<id>|coordinator] [--frontend ID] [--launch-id ID] [--json]
tp view close <slug> <id|coordinator> [--frontend ID] [--launch-id ID] [--json]
tp view native <slug> <id|coordinator> --frontend ID [--launch-id ID] [--json]
tp view snapshot <slug> <id|coordinator> [--json]
tp view tui <slug> <id|coordinator> [--cursor CURSOR] [--launch-id ID]
tp quota --json
tp profile choose <slug> <name> [name ...]
tp coordinator attach <slug> [--frontend ID] [--launch-id ID] [--json]
tp coordinator restart <slug> [--profile NAME] [--fresh] [--frontend ID] [--json]
tp coordinator prompt <slug> (--text TEXT | --text-file FILE) [--launch-id ID] [--request-id ID] [--json]
tp coordinator stop <slug> [--launch-id ID] [--turn TURN] [--json]
tp dispatcher start <slug> [--profile NAME] [--fresh] [--json]
tp dispatcher stop <slug> [--json]
tp dispatcher restart <slug> [--profile NAME] [--fresh] [--json]
tp dispatcher status <slug> [--json]
tp dispatcher prompt <slug> (--text TEXT | --text-file PATH) [--request-id ID] [--json]
tp dispatcher attach <slug> [--frontend tern] [--json]
tp set <slug> KEY VALUE [--json]
tp set <slug> frontend ID|default
tp set <slug> release_packaging true|false
tp set <slug> governance_max_pending_gates N
tp set <slug> repos.replace OLD_PATH NEW_PATH [--json]
tp pause|resume|archive|unarchive <slug>
tp legacy-writers on|off
tp thread start <slug> --title TITLE --task-file FILE [--repo PATH] [--base REF]
    [--kind worktree|tab|checkout] [--profile NAME] [--role ${ROLES.join("|")}] [--docker] [--lark] [--browser] [--from-task TITLE] [--reviews URL] [--request-id ID]
    [--unsandboxed] [--quiet | --no-quiet] [--frontend ID] [--json]
tp thread list <slug> [--frontend ID] [--json]
tp thread show <slug> <id> [--frontend ID] [--json]
tp thread focus <slug> <id> [--frontend ID] [--launch-id ID]
tp thread stop <slug> <id> [--launch-id ID] [--turn TURN] [--json]
tp thread attach <slug> <id> [--frontend ID] [--launch-id ID] [--cursor CURSOR] [--json]
tp thread events <slug> <id> [--frontend ID] [--cursor CURSOR] [--json]
tp thread delivery <slug> <id> [--request-id ID] [--json]
tp thread restart <slug> <id> [--profile NAME] [--role ${ROLES.join("|")}] [--fresh] [--lark] [--browser] [--unsandboxed | --sandboxed] [--quiet | --no-quiet] [--revoke] [--frontend ID] [--json]
tp thread defer <slug> <id> [--github URL] [--base REF] [--text TEXT | --text-file FILE] [--json]
tp thread recheck <slug> <id> --ref REF [--fresh] [--json]
tp thread ack <slug> <id>
tp thread resolve <slug> <id> [--json]
tp thread cleanup <slug> <id> [--dry-run] [--ignore-keep]
tp gc <slug> [--dry-run] [--ignore-keep] [--json]
tp thread prompt <slug> <id> (--text TEXT | --text-file FILE) [--launch-id ID] [--request-id ID] [--json]
tp interaction answer <slug> <interaction-id> (--option ID | --text TEXT) [--launch-id ID] [--json]
tp interaction show <slug> <interaction-id> [--json]
tp thread next <slug> <id> [--add TEXT] [--line N [--launch-id ID] [--request-id ID]]
tp library organize <slug>
tp report --thread <slug>/<id> --percent N --activity TEXT
tp activity list <slug>
tp activity show <slug> <id>
tp activity note|ask|decide <slug> <id> (--text TEXT | --text-file FILE) [--request-id ID] [--json]
tp activity pin <slug> <id> [--text FOCUS | --text-file FILE] [--json]
tp activity unpin <slug> <id> [--json]
tp inbox list <slug>
tp inbox done <slug> [id ... | --all] [--json]
tp gate add <slug> --kind dispatch|merge|decision --title TITLE [--summary SUMMARY]
    [--behavior TEXT] [--architecture TEXT] [--risks TEXT] [--ref REF] [--option TEXT ...] [--json]
tp gate list <slug> [--all] [--json]
tp gate resolve <slug> <id> --action approve|reject|defer|close [--choice TEXT] [--note TEXT] [--json]
tp routine list <slug>
tp routine approve <slug> <name>
tp ticker start|status|stop|run
tp ticker tick <slug>
tp watcher start [--json]
tp watcher run [--once] [--interval-ms N] [--json]
tp watcher stop [--json]
tp watcher status [--project SLUG] [--json]
tp watcher events <slug> [--event NAME] [--thread ID] [--limit N] [--json]
tp watcher backfill <slug> [--through THREAD] [--as-of ISO] [--dry-run | --publish --expect-input DIGEST] [--json]
tp frontend list [--json]
tp frontend add <id> --adapter ${adapters.map(({ id }) => id).join("|")} [--settings JSON] [--update]
tp frontend enable|disable <id>
tp frontend install-native <id>
tp doctor [slug] [--profile NAME]
tp migrate preview|apply [<slug> ...] [--json]
tp migrate rollback <slug> [--json]

Run tp context from a project directory to omit the slug. list --all includes
archived projects. Use --root PATH to select a TP root. migrate preview reads
the root. apply moves legacy projects to schemaVersion 2, and rollback restores
the project registration if its snapshot still matches and no newer data exists.
Use --task-file - or --text-file - to read multiline text from standard input.
gate add takes --summary or at least one of --behavior, --architecture and --risks.
thread prompt and next --line start a turn when idle and require steering
support during an active turn. Check pending input with thread show or attach
and submit a decision with interaction answer. Use --launch-id to guard an
action against a replaced launch. view list and close can target old launch IDs
when an owner is supplied. thread stop interrupts the active turn (or checks
the specified --turn). The launch keeps its session for the next prompt.
thread restart --profile switches an open thread to another allowed profile
in place (same thread, worktree, branch, scratch, library and report). The same
client resumes its session with the new model, thinking setting and mode (those
the profile leaves out return to what the client reports a new session starts
with; when it cannot tell, use --fresh); another
client (or routing) needs --fresh. A running turn needs --revoke to end it now.
thread restart --role changes the role and resumes the existing session.
New Triager threads default to --quiet. Use --no-quiet to enable notifications.
coordinator restart gracefully closes an idle runner and reopens its session.
While a turn is active, finish it before retrying.
--fresh or a different --profile starts a new session.
thread cleanup and gc preview without writing files when given --dry-run.
--ignore-keep overrides cleanup.json retention; all other safety checks apply.
Each Worker and coordinator has a local execution process. Multiple frontends
can attach to the same launch. Closing a view leaves its runner and pending
input in place. New roots prefer cli. Use --frontend ID to select a registered
Tern, Paseo or Herdr endpoint. Otherwise TP uses the project preference, then
the root default. Set the project preference to default to inherit again.
An explicit unavailable endpoint fails before dispatch. open can fall back to
cli when the preferred endpoint is unavailable.
thread start requires its selected or preferred frontend. frontend list shows
the operations the probed endpoint supports.

Legacy launches that older TP versions started in a Tern pane stay there while
working or waiting for an answer. thread restart (or open for the coordinator)
hands one over to an independent run, resuming the same session: TP waits until
its runner has exited and starts nothing when the exit cannot be confirmed. A
compatible runner is asked to end once idle. A runner of an older release
(c4df246) would stop on any request, even mid-turn, so this automatic handoff
never asks it: finish or answer its turn in its Tern pane, exit that Agent, then
hand over. Explicit actions still end it: thread restart --revoke (a permission
change, --profile or --fresh) and thread resolve stop it at once, mid-turn too; thread stop
only interrupts the current turn. It kept
no session configuration and answered approvals only in its pane, so neither
is carried over. migrate preview lists these launches under handoff.
Run legacy-writers on before an older TP writes the same root and off once
every older TP is upgraded or stopped. migrate rollback restores the registration
only while no new launch, prompt, receipt or approval was recorded since the
migration, no turn is running and the registration files hold no other edits;
otherwise stay on this version and reconcile with thread delivery, interaction
show|answer and recover. tp doctor reports both.`;

const frontendLine = ({ id, adapter, available, reason, operations, default: preferred, version, nativeChat, nativeChatError }: FrontendListing) =>
  `${id} · ${available ? "available" : "unavailable"}${reason ? ` · ${reason}` : ""} · adapter ${adapter}${version ? ` ${version}` : ""}${preferred ? " · default" : ""}${operations.length ? ` · ${operations.join(", ")}` : ""}${nativeChat ? ` (${nativeChat.join(", ")})` : ""}${nativeChatError ? ` · native ACP: ${nativeChatError}` : ""}`;

const viewSources = ({ adapter, context }: FrontendSelection): presentation.ViewSource[] =>
  adapter.listViews ? [{ adapter: adapter.id, frontendId: context.frontendId, read: (targets) => adapter.listViews!(context, targets) }] : [];

function ternViews(project: Project): presentation.ViewSource[] {
  const frontend = frontends.active(project.root, ternAdapter.id, project.slug);
  return frontend ? viewSources(frontend) : [];
}

function displayViews(project: Project, requested?: string): presentation.ViewSource[] {
  if (requested !== undefined) return viewSources(frontends.configured(project.root, requested, project.slug, { allowDisabled: true }));
  return [...ternViews(project), ...recordedViewSources.filter(({ adapter }) => adapter !== "tern")];
}

const recordedViewSources = adapters.flatMap((adapter): presentation.ViewSource[] => adapter.listViews
  ? [{ adapter: adapter.id, read: (targets) => adapter.listViews!(undefined, targets) }] : []);

const board = (project: Project, seen = false, frontend?: string) => presentation.board(project, { seen, views: displayViews(project, frontend) });

function dashboardEndpoint(root: string, requested?: string, project?: string): FrontendSelection | undefined {
  if (requested === undefined) return frontends.active(root, ternAdapter.id, project);
  const selected = frontends.configured(root, requested, project, { allowDisabled: true });
  if (selected.adapter !== ternAdapter) throw new Error("dashboard --frontend selects a Tern endpoint for block IDs");
  return selected;
}

// After a launch is confirmed, a view that cannot be opened is reported with the command that
// retries it (`retry`: the tp arguments after the root); the launch keeps running.
async function attachView(selected: FrontendSelection, project: Project, owner: Owner, launch: LaunchRecord | null | undefined,
    retry: string, { bestEffort = false } = {}) {
  if (!runs.owns(launch) || !selected.probe?.operations.includes("attach-view") || !selected.adapter.attachView) return {};
  try {
    const attached = await selected.adapter.attachView(selected.context, presentation.launchTarget(project, owner, launch));
    return { view: presentation.attachReceipt(attached) };
  }
  catch (error) {
    if (!bestEffort) process.exitCode = 1;
    return { viewError: `${(error as Error).message}; the launch keeps running, retry with: ${prefix(project.root)} ${retry} --frontend ${selected.id}` };
  }
}

// Explicit lifecycle commands clean up registered views after execution has ended.
const pendingViewCloses: { target: LaunchTarget; withAttachments: boolean }[] = [];
const detach: AfterRunClose = (project, launch, { withAttachments = false }) => {
  const binding = readJson<LaunchConfig>(runs.runPath(project, launch.id, "launch.json"))?.binding;
  const owner: Owner | undefined = binding?.thread ? { kind: "thread", id: binding.thread }
    : binding?.dispatcher === project.slug ? { kind: "dispatcher" }
    : binding?.coordinator ? { kind: "coordinator" } : undefined;
  if (!owner) return;
  const target = presentation.launchTarget(project, owner, launch);
  if (owner.kind === "dispatcher") return ternAdapter.closeLaunchBeforeCommit(target, { withAttachments, skipOffline: true });
  pendingViewCloses.push({ target, withAttachments });
  for (const adapter of adapters) adapter.closeLaunchBeforeCommit?.(target, { withAttachments, skipOffline: true });
};

async function closeDetachedViews(): Promise<void> {
  // Asynchronous host calls follow the project commit.
  for (const { target, withAttachments } of pendingViewCloses.splice(0)) {
    for (const adapter of adapters) {
      if (adapter.closeLaunchBeforeCommit || !adapter.listViews || !adapter.closeView) continue;
      const failed = (error: unknown) => {
        if (!withAttachments) return;
        console.error(adapter.id + " view cleanup: " + (error as Error).message);
        process.exitCode = 1;
      };
      try {
        const { views } = await adapter.listViews(undefined, [target], { recorded: true, includePending: true });
        for (const view of views) {
          try { await adapter.closeView(view, { withAttachments, skipOffline: true }); }
          catch (error) { failed(error); }
        }
      } catch (error) { failed(error); }
    }
  }
}

async function attachNative(project: Project, owner: Owner, args: Args) {
  const launch = owner.kind === "thread" ? threads.load(project, owner.id).launch : project.coordinator()?.launch;
  launches.requireExpected(launch, args["launch-id"]);
  if (!runs.owns(launch)) throw new Error("An independent launch is required for a native view");
  const frontend = requireOne(args.frontend, "--frontend ID");
  const selected = await frontends.select(project.root, frontend, { project: project.slug, operation: "native-chat" });
  const attach = selected.adapter.nativeChat?.attach;
  if (!attach) throw new Error(`Use the regular attach command for the ${frontend} frontend`);
  const receipt = await attach(selected.context, presentation.launchTarget(project, owner, launch));
  if (args.json) nice(presentation.attachReceipt(receipt));
  else console.log(presentation.viewLabel(receipt.view));
}

function historicalViewTarget(project: Project, ownerId: string | undefined, launchId: string): LaunchTarget {
  if (!ownerId || !runs.runIdPattern.test(launchId)) throw new Error("--launch-id requires an owner and an independent launch ID");
  const config = readJson<{ id?: string; executor?: string; binding?: { thread?: string; coordinator?: string } }>(runs.runPath(project, launchId, "launch.json"));
  const owner: Owner = ownerId === "coordinator" ? { kind: "coordinator" } : { kind: "thread", id: ownerId };
  const matches = owner.kind === "thread" ? config?.binding?.thread === owner.id : config?.binding?.coordinator === project.slug;
  if (!matches || config?.id !== launchId || config.executor !== "run") throw new Error("launch does not belong to this view target");
  return { root: project.root, project: project.slug, owner, launchId };
}

async function viewCommand(project: Project, action: string, ownerId: string | undefined, args: Args) {
  const selected = args.frontend === undefined ? undefined : frontends.configured(project.root, args.frontend, project.slug, { allowDisabled: true });
  if (selected) requireOperation(selected, action === "close" ? "close-view" : "list-views");
  const targets: LaunchTarget[] = [];
  if (args["launch-id"] !== undefined) targets.push(historicalViewTarget(project, ownerId, args["launch-id"]));
  else {
    if (!ownerId || ownerId === "coordinator") {
      const launch = project.coordinator()?.launch;
      if (runs.owns(launch)) targets.push(presentation.launchTarget(project, { kind: "coordinator" }, launch));
    }
    const items = !ownerId ? threads.list(project) : ownerId === "coordinator" ? [] : [threads.load(project, ownerId)];
    for (const { id, launch } of items) {
      if (runs.owns(launch)) targets.push(presentation.launchTarget(project, { kind: "thread", id }, launch));
    }
  }
  const views = [];
  for (const adapter of selected ? [selected.adapter] : adapters) {
    if (!adapter.listViews || (action === "close" && !adapter.closeView)) continue;
    const { views: found, error } = await adapter.listViews(selected?.context, targets, {
      recorded: true, includePending: action === "close", verify: action === "list",
    });
    if (error) console.error(error);
    for (const view of found) {
      if (action === "close") await adapter.closeView?.(view, { withAttachments: true });
      views.push(view);
    }
  }
  if (args.json) nice(views);
  else for (const view of views) {
    const owner = view.target.owner.kind === "thread" ? view.target.owner.id : "coordinator";
    console.log(`${action === "close" ? "closed · " : ""}${owner} · ${view.frontendId} · ${presentation.viewLabel(view)}`);
  }
}
const threadRetry = (project: Project, id: string) => `thread attach ${project.slug} ${id}`;

async function attachOpenThreads(selected: FrontendSelection, project: Project) {
  const attached: ({ id: string; launchId: string; state: LiveState["state"] } & Awaited<ReturnType<typeof attachView>>)[] = [];
  if (!selected.probe?.operations.includes("attach-view") || !selected.adapter.attachView) return attached;
  for (const { id, status, launch } of threads.list(project)) {
    if (status !== "open" || !runs.owns(launch)) continue;
    const { state } = runs.live(project, launch);
    if (!["starting", "working", "blocked", "idle"].includes(state)) continue;
    const result = await attachView(selected, project, { kind: "thread", id }, launch, threadRetry(project, id), { bestEffort: true });
    attached.push({ id, launchId: launch.id, state, ...result });
  }
  return attached;
}
const nice = (value: unknown) => console.log(JSON.stringify(value, null, 2));
// Acceptance by the client and completion of its turn are shown separately.
const deliveryLine = ({ key, state, completed, error }: Delivery) => [key, state,
  completed && `turn ${completed.error ? `failed: ${completed.error}` : completed.stopReason ?? "ended"}`, error].filter(Boolean).join(" · ");

function showEvents({ reset, launchId, cursor, events }: EventPage) {
  if (reset) console.log(reset.reason === "launch" ? `New launch ${launchId}; the earlier report and thread state are kept.` : `Cursor is older than the retained events; replaying from the snapshot.`);
  for (const { message } of events) {
    const text = message.method === "session/update" && (message.params as SessionUpdate | undefined)?.update?.content?.text;
    if (text) process.stdout.write(text);
  }
  console.log(`\ncursor ${cursor}`);
}
const requireOne = <T>(value: T | undefined, name: string): T => {
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const contents = (file: string) => file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
const message = (args: Args) => args["text-file"] ? contents(args["text-file"]) : requireOne(args.text, "--text or --text-file");

function showThread(thread: ShownThread, json: boolean | undefined) {
  const sandbox = thread.sandbox === "none" ? "none" : "safehouse";
  const block = thread.view?.block ?? thread.live?.block ?? thread.launch?.block;
  const view = thread.view;
  const terminal = view && "adapter" in view && typeof view.viewId === "string"
    ? " · " + (view.adapter === "paseo" ? "Paseo terminal" : `${String(view.adapter)} view`) + " " + view.viewId : "";
  if (json) nice({ ...thread, sandbox, unsandboxed: sandbox === "none", quiet: thread.quiet === true });
  else console.log(`${thread.id} · ${thread.title} · ${thread.profile ?? "codex"} · ${thread.status}${!threads.isDeferred(thread) && block ? ` · Tern block ${block}` : terminal}\n${thread.cwd}\nSandbox: ${sandbox}${sandbox === "none" ? " [unsandboxed]" : ""}`);
  if (!json && thread.interactive) console.log(["手工会话", thread.repo || "独立目录", thread.branch].filter(Boolean).join(" · "));
  if (!json && thread.quiet === true) console.log("Quiet: on");
  if (!json && thread.viewError) console.error(thread.viewError);
}

async function attachStartedThread(selected: FrontendSelection, project: Project, started: ThreadRecord): Promise<ShownThread> {
  if (!threads.isOpen(started) || threads.isDeferred(started)) return started;
  return { ...started, ...await attachView(selected, project, { kind: "thread", id: started.id }, started.launch, threadRetry(project, started.id)) };
}

async function threadCommand(project: Project, action: string, id: string, args: Args) {
  if ((action === "start" || action === "restart") && args.quiet && args["no-quiet"]) {
    throw new Error("--quiet 与 --no-quiet 不能同时使用。");
  }
  if ((action === "start" || action === "restart") && args.unsandboxed && args.sandboxed) {
    throw new Error("--unsandboxed 与 --sandboxed 不能同时使用，请选择一种沙箱模式。");
  }
  const quiet = args["no-quiet"] ? false : args.quiet;
  if (action === "start") {
    if (args.repo?.length! > 1) throw new Error("a thread takes one --repo");
    // Thread start requires the preferred frontend to be available before it dispatches.
    const selected = await frontends.select(project.root, args.frontend, { project: project.slug, fallback: false });
    const started = threads.start(project, {
      title: args.title, repo: args.repo?.[0], base: args.base, kind: args.kind,
      task: contents(requireOne(args["task-file"], "--task-file")), profile: args.profile,
      requestId: args["request-id"], reviews: args.reviews, role: args.role, fromTask: args["from-task"], docker: args.docker,
      lark: args.lark, browser: args.browser,
      sandbox: args.unsandboxed ? "none" : "safehouse", quiet,
    });
    return showThread(await attachStartedThread(selected, project, started), args.json);
  }
  if (action === "list") {
    const data = await board(project, false, args.frontend);
    if (args.json) nice(data.threads);
    else console.log(presentation.renderBoard({ ...data, inbox: [] }));
    return;
  }
  const thread = threads.load(project, id);
  const owner = { kind: "thread", id } as const;
  switch (action) {
    case "attach": {
      // Attaching reads the thread's current state; it never dispatches or restarts.
      launches.requireExpected(thread.launch, args["launch-id"]);
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
      // A Tern view of a launch that still runs; an ended launch only has its record to show. Its
      // state needs no Tern view; the row below asks for the view's block once.
      const { view, viewError } = threads.isOpen(thread) && ["starting", "working", "blocked", "idle"].includes(launches.observer(project).live(thread.launch).state)
        ? await attachView(selected, project, owner, thread.launch, threadRetry(project, id)) : {};
      const views = selected.adapter.id === cliAdapter.id && args.frontend !== undefined ? ternViews(project)
        : displayViews(project, selected.adapter.id === ternAdapter.id || selected.adapter.id === cliAdapter.id ? undefined : selected.id);
      const row = await presentation.threadRow(project, thread, views);
      const report = threads.reportText(project, thread);
      // With --cursor, attaching also replays the events this view missed.
      const events = args.cursor === undefined ? undefined : await presentation.events(project, thread, args.cursor, views);
      if (args.json) nice({ project: project.slug, frontend: selected.id, ...(selected.fallback && { fallback: selected.fallback }), thread: row, report, ...(events && { events }), ...(view && { view }), ...(viewError && { viewError }) });
      else {
        showThread({ ...row, view, viewError }, false);
        console.log(`${selected.id} · launch ${row.launch?.id ?? "none"} · ${row.live.state}`);
        for (const request of row.live.interactions ?? []) console.log(interactions.line(request as interactions.Interaction));
        console.log(report.trim());
        if (events) showEvents(events);
      }
      break;
    }
    case "events": {
      const events = await presentation.events(project, thread, args.cursor, displayViews(project, args.frontend));
      if (args.json) nice(events);
      else showEvents(events);
      break;
    }
    case "delivery": {
      const records = threads.deliveries(project, thread, args["request-id"]);
      if (args.json) nice(records);
      else for (const record of [records].flat().filter(Boolean) as Delivery[]) console.log(deliveryLine(record));
      break;
    }
    case "show": {
      const sandbox: NonNullable<ThreadRecord["sandbox"]> = thread.sandbox === "none" ? "none" : "safehouse";
      const row = { ...await presentation.threadRow(project, thread, displayViews(project, args.frontend)), sandbox, unsandboxed: sandbox === "none", grant_status: threads.grantStatus(project, thread) };
      const report = threads.reportText(project, thread);
      if (args.json) nice({ ...row, report, quiet: row.quiet === true });
      else {
        showThread(row, false);
        console.log(`${threads.GROUPS[row.group]} · ${row.live.state}`);
        for (const request of row.live.interactions ?? []) console.log(interactions.line(request as interactions.Interaction));
        if (row.research) console.log(`GitHub: ${row.research.github}\nLast checked: ${row.research.last_checked ?? row.research.baseline}`);
        if (row.live.error || row.error) console.log(row.live.error || row.error);
        const { effective, changes, error } = row.grant_status;
        if (effective) console.log(`Grant ${effective.fingerprint.slice(0, 12)}${changes.length ? ` · pending: ${changes.join("; ")}` : ""}`);
        if (error) console.log(`Grant: ${error}`);
        if (row.pr) console.log(`${row.pr_state}: ${row.pr}`);
        if (row.cleanup) nice(row.cleanup);
        console.log(report.trim());
      }
      break;
    }
    case "prompt": {
      const record = threads.prompt(project, id, message(args), args["request-id"], { steer: true, expectedLaunchId: args["launch-id"] });
      if (args.json) nice(record);
      else console.log(`${id} follow-up submitted: ${deliveryLine(record!)}`);
      break;
    }
    case "focus": {
      launches.requireExpected(thread.launch, args["launch-id"]);
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug, defaultAdapter: ternAdapter.id, operation: "focus" });
      if (!thread.launch) throw new Error("pane is unstarted");
      const view = await selected.adapter.focusView!(selected.context, presentation.launchTarget(project, owner, thread.launch));
      console.log(presentation.viewLabel(view));
      break;
    }
    case "stop":
      threads.stop(project, id, { turn: args.turn, expectedLaunchId: args["launch-id"] });
      if (args.json) nice({ state: "interrupt requested" });
      else console.log(`${id} interrupt requested`);
      break;
    case "restart": {
      // The new launch is shown in the requested frontend, else where the project or root prefers; an
      // unavailable preference needs no view. An unavailable --frontend fails before any launch.
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
      const restarted = threads.restart(project, id, args.fresh, {
        ...args, sandbox: args.unsandboxed ? "none" : args.sandboxed ? "safehouse" : undefined,
        quiet,
      }, detach);
      showThread({ ...restarted, ...await attachView(selected, project, owner, restarted.launch, threadRetry(project, id)) }, args.json);
      break;
    }
    case "defer":
      showThread(threads.defer(project, id, {
        github: args.github, base: args.base,
        reproduction: args["text-file"] ? contents(args["text-file"]) : args.text,
      }, detach), args.json);
      break;
    case "recheck":
      return threads.recheck(project, id, requireOne(args.ref, "--ref"), args.fresh, detach).then((result) => showThread(result, args.json));
    case "ack":
      project.lock(() => {
        const current = threads.load(project, id);
        threads.save(project, current, { acked_report_hash: current.report_hash });
      });
      console.log(`${id} report acknowledged`);
      break;
    case "resolve": {
      if (args["dry-run"]) throw new Error("use thread cleanup --dry-run to preview thread resource removal");
      const result = threads.resolveThread(project, id, "manual", detach);
      await closeDetachedViews();
      await sweepResolvedThreadWorkspaces(project, { only: id });
      showThread(result, args.json);
      if (!args.json && result.cleanup) nice(result.cleanup);
      break;
    }
    case "cleanup": nice(threads.cleanup(project, id, args["dry-run"], undefined, { ignoreKeep: args["ignore-keep"] })); break;
    case "next": {
      if (args.add !== undefined) threads.addNext(project, id, args.add);
      const next = threads.nextLines(project, id);
      if (args.line !== undefined) {
        const selected = next[Number(args.line) - 1];
        if (!selected) throw new Error("no such Next action");
        threads.prompt(project, id, selected, args["request-id"], { steer: true, expectedLaunchId: args["launch-id"] });
        console.log(`${id} Next action submitted`);
      } else console.log(next.map((line, index) => `${index + 1}. ${line}`).join("\n"));
      break;
    }
    default: throw new Error(`unknown thread action ${action}`);
  }
}

function activityCommand(project: Project, action: string, id: string, args: Args) {
  if (action === "list") return nice(activity.list(project, threads.list(project)));
  const thread = threads.load(project, id);
  if (action === "show") return nice(activity.detail(project, thread));
  let result;
  switch (action) {
    case "note":
    case "ask":
    case "decide": {
      const kind = ({ note: "conclusion", ask: "question", decide: "decision" } as Record<string, string>)[action];
      result = activity.note(project, thread, kind, message(args), args["request-id"]);
      break;
    }
    case "pin": {
      const focus = args.text !== undefined || args["text-file"] !== undefined ? message(args) : undefined;
      result = activity.pin(project, thread, true, focus);
      break;
    }
    case "unpin": result = activity.pin(project, thread, false); break;
    default: throw new Error(`unknown activity action ${action}`);
  }
  if (args.json) nice(result);
  else console.log(`${id} activity updated`);
}

async function dispatcherCommand(project: Project, action: string, args: Args): Promise<void> {
  if (action === "prompt") {
    if (args.text !== undefined && args["text-file"] !== undefined) throw new Error("use either --text or --text-file");
    dispatcher.prompt(project, message(args), args["request-id"]);
    if (args.json) nice({ state: "queued" });
    else console.log("dispatcher follow-up queued");
    return;
  }
  const data = action === "start" || action === "restart" ? dispatcher.start(project, {
    profile: args.profile, fresh: args.fresh, restart: action === "restart", ifEnabled: args["if-enabled"], afterRunClose: detach,
  }) : action === "stop" ? dispatcher.stop(project, detach) : dispatcher.status(project);
  let view: Awaited<ReturnType<typeof attachView>> = {};
  if (action === "attach") {
    if (!data.enabled || !runs.owns(data.launch) || data.ended) throw new Error(`start the dispatcher with tp dispatcher start ${project.slug}`);
    const frontend = dashboardEndpoint(project.root, args.frontend, project.slug);
    if (!frontend) throw new Error("the dispatcher requires a Tern frontend to attach");
    const selected = await frontends.select(project.root, frontend.id, { project: project.slug, operation: "attach-view" });
    view = await attachView(selected, project, { kind: "dispatcher" }, data.launch, `dispatcher attach ${project.slug}`);
  }
  if (args.json) nice({ ...data, ...view });
  else {
    if (view.viewError) console.error(view.viewError);
    console.log([project.slug + " dispatcher", data.enabled ? "enabled" : "disabled", data.profile, data.state,
      data.pid && `pid ${data.pid}`, data.launch && `launch ${data.launch.id}`, view.view?.block && `Tern block ${view.view.block}`].filter(Boolean).join(" · "));
  }
}

function archive(project: Project) {
  return project.lock(() => {
    for (const launch of [project.dispatcher()?.launch, project.coordinator()?.launch, ...threads.list(project).filter(threads.isOpen).map((item) => item.launch)]) {
      launches.close(project, launch, {}, detach);
    }
    project.setState({ status: "archived" });
  });
}

async function approve(project: Project, name: string) {
  const routine = routines.loadAll(project).routines.find((item) => item.name === name);
  if (!routine?.command) throw new Error("no matching routine command");
  if (!process.stdin.isTTY) throw new Error("approve a routine at your terminal");
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await input.question(`Approve this scheduled command?\n${routine.command}\nType approve to confirm: `);
    if (answer !== "approve") throw new Error("routine approval cancelled");
    ticker.approveRoutine(project, name, routine.command);
  } finally { input.close(); }
  console.log(`approved ${name}`);
}

function migrationPreview({ ticker, legacyWriters, frontend, foreign, projects }: MigrationPreview) {
  console.log(`ticker · ${ticker.upgraded ? "ready" : `pid ${ticker.pid} writes an older format; restart it with this TP before apply`}`);
  if (legacyWriters) console.log("legacy writers · on; upgrade older TP versions and run tp legacy-writers off before apply");
  if (frontend.planned) console.log(`frontend · default becomes ${frontend.planned}`);
  for (const { slug, reason } of foreign) console.log(`foreign · ${slug} · ${reason}`);
  for (const project of projects) {
    console.log(`\n${project.slug} · ${project.status} · ${project.action} · ${project.threads.length} threads · ${project.launches.length} launches`);
    for (const blocker of project.blockers ?? []) console.log(`  blocked · ${blocker}`);
    for (const note of project.notes ?? []) console.log(`  note · ${note}`);
    for (const { id, capability, repo, inputs } of project.plan?.workflows ?? []) console.log(`  workflow ${id} · ${capability} · ${repo} · ${inputs.join(", ")}`);
    for (const { id, kind, repo, instance } of project.plan?.resources ?? []) console.log(`  resource ${id} · ${kind} · ${repo ?? instance}`);
    if (project.plan?.endpoint) console.log(`  endpoint · ${JSON.stringify(project.plan.endpoint)}`);
    if (project.endpoints.differs) console.log(`  endpoints differ · ${JSON.stringify({ legacy: project.endpoints.legacy, own: project.endpoints.own, frontend: project.endpoints.frontend })}`);
    const counts = (receipts: Record<string, number>) => Object.entries(receipts).filter(([, count]) => count).map(([state, count]) => `${state} ${count}`).join(", ");
    const total: Record<string, number> = {};
    for (const { receipts } of project.launches) for (const [state, count] of Object.entries(receipts)) total[state] = (total[state] ?? 0) + count;
    console.log(`  history · ${project.launches.length} launches · ${counts(total) || "no receipts"}`);
    // Only launches that still need attention: not ended, unsettled receipts or unknown files.
    for (const { id, executor, owner, ended, receipts, unknown } of project.launches) {
      if (ended && !unknown.length && !receipts.queued && !receipts.delivering && !receipts.uncertain && !receipts.failed) continue;
      console.log(`  launch ${id} · ${executor} · ${owner ?? "history"} · ${ended ? "ended" : "not ended"}${counts(receipts) ? ` · ${counts(receipts)}` : ""}${unknown.length ? ` · unknown ${unknown.join(", ")}` : ""}`);
    }
    for (const { target, launchId, state, approval, executor } of project.handoff) console.log(`  handoff · ${target} · ${launchId} · ${state}${approval ? " · approval pending" : ""} · ${executor} executor`);
  }
}

async function main() {
  // Keep Watcher and its option table off every existing command's path.
  const argv = process.argv.slice(2);
  const commandIndex = argv[0] === "--root" ? 2 : argv[0]?.startsWith("--root=") ? 1 : 0;
  if (argv[commandIndex] === "watcher") {
    const { watcher } = await import("../orchestrator/watcher/cli.ts");
    process.exitCode = await watcher(argv.slice(0, commandIndex), argv.slice(commandIndex + 1));
    return;
  }
  if (process.env.TP_WATCHER_SOCKET && ["ticker", "gc"].includes(argv[commandIndex])) {
    try {
      const { emitHint } = await import("../orchestrator/telemetry/emit.ts");
      ticker.setTickerHintSender(h => emitHint(h.kind === "tick"
        ? { event: "ticker.tick", project: h.project, at_ms: Date.parse(h.at) }
        : { event: "pr.observed", project: h.project, thread_id: h.thread, sequence: h.sequence }));
      gc.observeGc(report => {
        if (!report.dryRun) emitHint({ event: "cleanup.completed", project: report.project, at_ms: Date.now() });
      });
    } catch { /* 提示不可用时仍执行原命令。 */ }
  }
  const { positionals, values: args } = parseArgs({ options, allowPositionals: true, strict: true });
  const [command, ...rest] = positionals;
  if (args["configure-sidebar"] && !(command === "dashboard" && rest[0] === "install")) {
    throw new Error("--configure-sidebar is available with tp dashboard install --frontend HERDR_ID");
  }
  const root = rootOf(args.root);
  const openProject = (slug: string | undefined) => Project.open(root, requireOne(slug, "project slug"));
  if (!command || command === "help") { console.log(help); return; }
  if (command === "skill") { console.log(readText(join(REPO, "skill", "COORDINATOR.md"))); return; }
  if (command === "new") {
    const created = create(root, requireOne(rest[0], "project slug"), {
      name: args.name, goal: args.goal, repos: args.repo, coordinatorProfile: args["coordinator-profile"], threadProfile: args["thread-profile"],
    });
    rememberConnection(created);
    console.log(realpathSync(created.dir));
    return;
  }
  if (command === "legacy-writers") {
    if (!["on", "off"].includes(rest[0]) || rest.length !== 1) throw new Error("use tp legacy-writers on or off");
    setLegacyWriters(root, rest[0] === "on");
    console.log(rest[0] === "on" ? "legacy writers protocol on; worktree removal waits until it is off" : "legacy writers protocol off");
    return;
  }
  if (command === "frontend") {
    const [action, id] = rest;
    if (action === "list" && rest.length === 1) {
      const entries = await frontends.list(root);
      if (args.json) nice(entries);
      else for (const entry of entries) console.log(frontendLine(entry));
    } else if (action === "add" && rest.length === 2) {
      const settings: unknown = args.settings === undefined ? undefined : JSON.parse(args.settings);
      nice(frontends.register(root, id, requireOne(args.adapter, "--adapter"), { replace: args.update, settings }));
    } else if (action === "install-native" && rest.length === 2) {
      const selected = frontends.configured(root, id);
      const install = selected.adapter.nativeChat?.install;
      if (!install) throw new Error(`frontend ${id} has no native provider to register`);
      console.log((await install(selected.context)).message);
    } else if (["enable", "disable"].includes(action) && rest.length === 2) nice(setEnabled(root, id, action === "enable"));
    else throw new Error("use tp frontend list, add <id> --adapter ADAPTER, enable|disable <id> or install-native <id>");
    return;
  }
  if (command === "migrate") {
    const [action, ...slugs] = rest;
    type Applied = ReturnType<typeof migrate.apply>;
    type Restored = ReturnType<typeof migrate.rollback>;
    let result: MigrationPreview | Applied | Restored;
    if (action === "preview") result = migrate.preview(root, slugs);
    else if (action === "apply") result = migrate.apply(root, slugs);
    else if (action === "rollback" && slugs.length === 1) result = migrate.rollback(openProject(slugs[0]));
    else throw new Error("use tp migrate preview|apply [<slug> ...] or tp migrate rollback <slug>");
    if (args.json) nice(result);
    else if (action === "rollback") console.log(`${(result as Restored).slug} · ${(result as Restored).outcome} · ${(result as Restored).files.join(", ")}`);
    else if (action === "apply") for (const { slug, outcome, blockers = [], error } of (result as Applied).projects) console.log([slug, outcome, ...blockers, error].filter(Boolean).join(" · "));
    else migrationPreview(result as MigrationPreview);
    if (action === "apply" && (result as Applied).projects.some(({ outcome }) => outcome === "error")) process.exitCode = 1;
    return;
  }
  if (command === "list") {
    const projects = [];
    for (const slug of listSlugs(root)) {
      const project = openProject(slug);
      if (project.status === "archived" && !args.all) continue;
      projects.push({ slug, name: project.displayName(), status: project.status });
    }
    if (args.json) nice(projects);
    else for (const project of projects) console.log(`${project.slug} · ${project.name} · ${project.status}`);
    return;
  }
  if (command === "dashboard") {
    if (rest.length <= 1 && rest[0] !== "install" && args.json) {
      const endpoint = dashboardEndpoint(root, args.frontend, rest[0]);
      const probes = {
        results: new Map<string, Promise<Probe>>(),
        // Tern can override the registry per project. The other adapters resolve the same
        // registered settings for every project, including a Herdr session name.
        scope: ({ adapter, context }: FrontendSelection) => adapter === ternAdapter && context.project
          ? endpointKey(connection(Project.open(root, context.project), context.settings))
          : JSON.stringify(context.settings),
      };
      nice(await dashboard.snapshot(root, rest[0], (project) => {
        const tern = endpoint ? endpointKey(connection(project, endpoint.context.settings)) : undefined;
        return presentation.board(project, { views: recordedViewSources, tern: tern === undefined ? null
          : { endpointKey: tern, legacy: tern === endpointKey(connection(project)) } });
      }, async (project) => ({
        frontends: (await frontends.list(root, project.slug, probes)).map(({ settings: _settings, ...capabilities }) => capabilities),
        ternFrontend: endpoint?.id,
      })));
    }
    else if (rest[0] === "install" && rest.length <= 2) {
      const selected = args.frontend === undefined ? frontends.requireActive(root, ternAdapter.id, rest[1])
        : frontends.configured(root, args.frontend, rest[1]);
      if (args["configure-sidebar"] && selected.adapter.id !== herdrAdapter.id) {
        throw new Error("--configure-sidebar requires a Herdr frontend");
      }
      requireOperation(selected, "install-plugin");
      console.log((await selected.adapter.installPlugin!(selected.context, { configureSidebar: args["configure-sidebar"] })).message);
    } else throw new Error("use tp dashboard [<slug>] [--frontend TERN_ID] --json or tp dashboard install [<slug>] [--frontend ID] [--configure-sidebar]");
    return;
  }
  if (command === "view") {
    const [action, slug, owner] = rest;
    if (action === "native" && rest.length === 3) {
      const target: Owner = owner === "coordinator" ? { kind: "coordinator" } : { kind: "thread", id: owner };
      return attachNative(openProject(slug), target, args);
    }
    if ((action === "snapshot" || action === "tui") && rest.length === 3) {
      const project = openProject(slug);
      const target: Owner = owner === "coordinator" ? { kind: "coordinator" } : { kind: "thread", id: owner };
      if (action === "snapshot") {
        const data = terminalSnapshot(project, target);
        if (args.json) nice(data);
        else console.log([data.title, data.state, data.launchId, data.notice].filter(Boolean).join(" · "));
        return;
      }
      const launchId = args["launch-id"];
      if (launchId !== undefined && !runs.runIdPattern.test(launchId)) throw new Error("--launch-id must be an independent launch ID");
      const binding = args["herdr-binding"] === undefined ? undefined : herdrTuiBinding({
        root, project: project.slug, owner: target, launchId: requireOne(launchId, "--launch-id"),
      }, args["herdr-binding"]);
      if (binding && process.stdin.isTTY && process.stdout.isTTY) process.stdout.write("\x1b]0;" + binding.title + "\x07");
      return runTui(terminalConnection(project, target), { cursor: args.cursor, launchId, attached: binding?.attached });
    }
    if (!((action === "list" && rest.length >= 2 && rest.length <= 3) || (action === "close" && rest.length === 3))) {
      throw new Error("use tp view list <slug> [<id>|coordinator] or tp view close|native|snapshot|tui <slug> <id|coordinator>");
    }
    return viewCommand(openProject(slug), action, owner, args);
  }
  if (command === "quota") {
    if (rest.length || !args.json) throw new Error("use tp quota --json");
    nice({ snapshotVersion: SNAPSHOT_VERSION, ...await quotaSnapshot() });
    return;
  }
  if (command === "profile" && rest[0] === "choose") {
    const { settings, profiles } = openProject(rest[1]).read();
    const names = [...new Set(rest.slice(2))];
    if (!names.length) throw new Error("profile choose requires at least one profile name");
    nice(await chooseProfile(names.map((name) => namedProfile(profiles, requireAllowedProfile(settings, "thread", name))), settings.thread_profile));
    return;
  }
  if (command === "ticker") {
    switch (rest[0]) {
      case "start": nice(await ticker.start(root)); break;
      case "status": nice(ticker.status(root)); break;
      case "stop": console.log(await ticker.stop(root) ? "ticker stop requested" : "ticker is stopped"); break;
      case "tick": ticker.tick(openProject(rest[1]), { forcePr: true }); break;
      case "run": {
        const token = args["ticker-token"] || randomUUID();
        if (!args["ticker-token"]) process.title = `tp --ticker-token ${token}`;
        await ticker.run(root, token);
        break;
      }
      default: throw new Error("ticker takes start, status, stop, run or tick");
    }
    return;
  }
  if (command === "doctor") {
    const project = rest[0] ? openProject(rest[0]) : undefined;
    if (project) {
      const alerts = checkGovernance(project);
      console.log(`## 治理告警 · ${alerts.length} 条`);
      for (const { rule, title, path, detail } of alerts) console.log(`${rule} · ${title} · ${path} · ${detail}`);
      console.log("");
    }
    const { settings, profiles }: { settings?: ReturnType<Project["read"]>["settings"]; profiles: ReturnType<typeof readProfiles>["profiles"] } = project ? project.read() : readProfiles(root);
    const names = args.profile !== undefined ? [args.profile] : settings ? [settings.coordinator_profile, settings.thread_profile] : ["codex"];
    // Core and Worker problems fail the check; an unavailable frontend only reports its reason.
    const check = (label: string, find: () => string) => {
      try { console.log(`${label} · ${find()}`); }
      catch (error) {
        console.log(`${label} · missing · ${(error as Error).message}`);
        process.exitCode = 1;
      }
    };
    console.log("## Core");
    for (const program of ["git", "perl", "rsync", "gh"]) check(program, () => executable(program));
    console.log("\n## Worker");
    check("worker sandbox", safehouseExecutable);
    for (const name of new Set(names)) {
      check(name, () => {
        const { agent, mode } = namedProfile(profiles, name);
        const program = agentExecutable(agent);
        agentAdapter(agent, program, mode);
        return program;
      });
    }
    // Migration state: the legacy writers protocol and, for a project, legacy launches awaiting handoff.
    console.log("\n## Data root");
    console.log(`legacy writers · ${legacyWriters(root) ? "on; resource cleanup waits until tp legacy-writers off" : "off"}`);
    for (const { target, launchId, state, approval, executor } of project ? migrate.preview(root, [project.slug]).projects[0]?.handoff ?? [] : []) {
      const how = target === "coordinator" ? `tp open ${project!.slug}` : `tp thread restart ${project!.slug} ${target}`;
      // An older runner stops on any shutdown request, so only its own pane may end it.
      const next = executor === "older" ? `older executor · finish${approval ? " or answer" : ""} its turn in its Tern pane, exit that Agent, then hand over with ${how}`
        : `hand over with ${how} once idle`;
      console.log(`legacy launch · ${target} · ${launchId} · ${state}${approval ? " · approval pending" : ""} · ${next}`);
    }
    console.log("\n## Frontends");
    const observed = new Map(adapters.map((adapter) => [adapter.id, frontends.active(root, adapter.id, project?.slug)]));
    for (const entry of await frontends.list(root, project?.slug)) {
      console.log(frontendLine(entry));
      const selected = observed.get(entry.adapter);
      if (entry.id !== selected?.id || !entry.available) continue;
      for (const line of selected.adapter.diagnose?.(selected.context) ?? []) console.log(line);
    }
    return;
  }
  if (command === "report") {
    const [slug, id, extra] = requireOne(args.thread, "--thread <slug>/<id>").split("/");
    if (extra !== undefined) throw new Error("--thread expects <slug>/<id>");
    threads.progress(openProject(slug), id, args.percent, args.activity);
    return;
  }
  if (command === "interaction") {
    if (!["answer", "show"].includes(rest[0]) || rest.length !== 3) throw new Error("use tp interaction answer <slug> <interaction-id> --option ID | --text TEXT, or tp interaction show <slug> <interaction-id>");
    const result = rest[0] === "show" ? threads.interaction(openProject(rest[1]), rest[2])
      : threads.answer(openProject(rest[1]), rest[2], { option: args.option?.at(-1), text: args.text, expectedLaunchId: args["launch-id"] });
    if (args.json) nice(result);
    else console.log([result.id, result.thread, result.state, result.decision && interactions.describe(result.decision), result.delivery?.reason ?? result.reason].filter(Boolean).join(" · "));
    return;
  }
  if (command === "thread") return threadCommand(openProject(rest[1]), rest[0], rest[2], args);
  if (command === "gc") {
    if (rest.length !== 1) throw new Error("use tp gc <slug> [--dry-run] [--ignore-keep] [--json]");
    const project = openProject(rest[0]);
    const report = gc.collect(project, { preview: args["dry-run"], ignoreKeep: args["ignore-keep"] });
    const workspaces = await sweepResolvedThreadWorkspaces(project, { preview: report.dryRun });
    const remoteBranches = sweepResolvedRemoteBranches(project, { preview: report.dryRun, ignoreKeep: args["ignore-keep"] });
    const result = {
      ...report,
      categories: {
        ...report.categories,
        herdr_workspaces: gc.summarize(workspaces, report.dryRun),
        remote_branches: gc.summarize(remoteBranches, report.dryRun),
      },
    };
    if (args.json) nice(result);
    else console.log(gc.render(result));
    if (Object.values(result.categories).some(({ counts }) => counts.error)) process.exitCode = 1;
    return;
  }
  if (command === "library" && rest[0] === "organize") return nice(threads.organizeLibrary(openProject(rest[1])));
  if (command === "activity") return activityCommand(openProject(rest[1]), rest[0], rest[2], args);
  if (command === "dispatcher") {
    if (rest.length !== 2 || !["start", "stop", "restart", "status", "prompt", "attach"].includes(rest[0])) {
      throw new Error("use tp dispatcher start|stop|restart|status|prompt|attach <slug>");
    }
    return dispatcherCommand(openProject(rest[1]), rest[0], args);
  }
  if (command === "coordinator") {
    const project = openProject(rest[1]);
    const expectedLaunchId = args["launch-id"];
    if (rest[0] === "prompt") {
      coordinator.prompt(project, message(args), args["request-id"], { expectedLaunchId, steer: expectedLaunchId !== undefined });
      if (args.json) nice({ state: "queued" });
      else console.log("coordinator follow-up queued");
    } else if (rest[0] === "stop") {
      coordinator.stop(project, { expectedLaunchId, turn: args.turn });
      if (args.json) nice({ state: "interrupt requested" });
      else console.log("coordinator interrupt requested");
    } else if (rest[0] === "attach") {
      const owner = { kind: "coordinator" } as const;
      const launch = project.coordinator()?.launch;
      launches.requireExpected(launch, expectedLaunchId);
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
      const data = terminalSnapshot(project, owner);
      const shown = data.launchId === launch?.id && ["starting", "working", "blocked", "idle"].includes(data.state)
        ? await attachView(selected, project, owner, launch, "coordinator attach " + project.slug) : {};
      if (args.json) nice({ ...data, frontend: selected.id, ...(selected.fallback && { fallback: selected.fallback }), ...shown });
      else {
        console.log([data.title, data.state, data.launchId, data.notice].filter(Boolean).join(" · "));
        if (shown.viewError) console.error(shown.viewError);
      }
    } else if (rest[0] === "restart") {
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
      const { record, live } = coordinator.restart(project, args.fresh, args.profile, detach);
      const launch = record.launch!;
      const shown = await attachView(selected, project, { kind: "coordinator" }, launch, `coordinator attach ${project.slug}`);
      if (args.json) nice({
        project: project.slug, frontend: selected.id, ...(selected.fallback && { fallback: selected.fallback }),
        coordinator: { launchId: launch.id, profile: record.profile, state: live.state, confirmed: launch.confirmed }, ...shown,
      });
      else {
        if (selected.fallback) console.error(`frontend ${selected.fallback.from} is unavailable (${selected.fallback.reason}); using ${selected.id}`);
        if (shown.viewError) console.error(shown.viewError);
        console.log(`${project.slug} coordinator · ${selected.id} · launch ${launch.id} · ${live.state}`);
      }
    } else throw new Error("use tp coordinator attach|restart|prompt|stop <slug>");
    return;
  }
  if (command === "inbox") {
    const project = openProject(rest[1]);
    if (rest[0] === "done") {
      const count = inbox.done(project, rest.slice(2), args.all);
      if (args.json) nice({ count });
      else console.log(count);
    }
    else if (rest[0] === "list") nice(inbox.unhandled(project));
    else throw new Error("inbox takes list or done");
    return;
  }
  if (command === "gate") {
    const project = openProject(rest[1]);
    if (rest[0] === "add") {
      const gate = gates.add(project, { kind: args.kind, title: args.title, summary: args.summary, behavior: args.behavior,
        architecture: args.architecture, risks: args.risks, ref: args.ref, options: args.option });
      if (args.json) nice(gate);
      else console.log(gate.id);
    } else if (rest[0] === "list") {
      const list = gates.list(project, args.all);
      if (args.json) nice(list);
      else if (list.length) console.log(list.map((gate) => [
        `${gate.id} · ${gate.kind} · ${gate.status} · ${gate.title}`,
        ...(!gates.summaryDerived(gate) ? [`  ${gate.summary}`] : []),
        ...(gate.behavior ? [`  行为变化 · ${gate.behavior}`] : []),
        ...(gate.architecture ? [`  架构影响 · ${gate.architecture}`] : []),
        ...(gate.risks ? [`  风险/未闭环 · ${gate.risks}`] : []),
      ].join("\n")).join("\n"));
      else console.log("暂无闸门");
    } else if (rest[0] === "resolve") {
      const gate = gates.resolve(project, rest[2], requireOne(args.action, "--action"), { choice: args.choice, note: args.note });
      if (args.json) nice(gate);
      else console.log(`${gate.id} · ${gate.status}`);
    } else throw new Error("请使用 tp gate add|list|resolve <slug>");
    return;
  }
  if (command === "routine") {
    const project = openProject(rest[1]);
    // `pending`: claims still recorded and lost results awaiting reconciliation, as in the Inbox.
    if (rest[0] === "list") nice({ ...routines.loadAll(project), pending: ticker.pendingRoutines(project) });
    else if (rest[0] === "approve") await approve(project, rest[2]);
    else throw new Error("routine takes list or approve");
    return;
  }
  const cwd = command === "context" && !rest.length ? realpathSync(process.cwd()) : "";
  const project = cwd && (!args.root || dirname(cwd) === root)
    ? Project.open(dirname(cwd), basename(cwd))
    : openProject(rest[0]);
  switch (command) {
    case "open": {
      // An explicit frontend that cannot be used fails here, before any launch exists.
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
      const opened = coordinator.open(project, args.fresh, args.profile, detach);
      // open() returns once the coordinator record holds its launch.
      const { launch, profile } = opened.record as CoordinatorRecord & { launch: LaunchRecord };
      const retry = selected.adapter === ternAdapter ? `open ${project.slug}` : `coordinator attach ${project.slug}`;
      const owner = { kind: "coordinator" } as const;
      const { view, viewError } = await attachView(selected, project, owner, launch, retry);
      const openedThreads = args["coordinator-only"] ? [] : await attachOpenThreads(selected, project);
      if (openedThreads.length && view && selected.probe?.operations.includes("focus") && selected.adapter.focusView) {
        try { await selected.adapter.focusView(selected.context, presentation.launchTarget(project, owner, launch)); }
        catch (error) { console.error(`Could not focus the coordinator view: ${(error as Error).message}`); }
      }
      if (!args["no-ticker"]) await ticker.start(root);
      const block = view?.block || opened.pane?.block || launch.block;
      if (args.json) {
        nice({
          project: project.slug, frontend: selected.id, ...(selected.fallback && { fallback: selected.fallback }),
          coordinator: { launchId: launch.id, profile, state: opened.live.state, confirmed: launch.confirmed, ...(block && { block }) },
          ...(view && { view }), ...(viewError && { viewError }), threads: openedThreads,
        });
        break;
      }
      if (selected.fallback) console.error(`frontend ${selected.fallback.from} is unavailable (${selected.fallback.reason}); using ${selected.id}`);
      if (viewError) console.error(viewError);
      console.log(block
        ? `${project.slug} coordinator · Tern block ${block} · launch ${launch.id}`
        : `${project.slug} coordinator · ${selected.id} · launch ${launch.id} · ${opened.live.state}`);
      if (openedThreads.length) {
        const attached = openedThreads.filter((thread) => thread.view).length;
        const failures = openedThreads.filter((thread) => thread.viewError);
        console.log(`${attached} thread view${attached === 1 ? "" : "s"} attached${failures.length ? ` · ${failures.length} failed` : ""}`);
        for (const thread of failures) console.error(`${thread.id} · ${thread.viewError}`);
      }
      break;
    }
    case "recover": {
      const results = coordinator.recover(project, detach);
      if (args.json) nice(results);
      else for (const { id, launchId, outcome, state, resumed, block, error, reason } of results) {
        console.log(`${id} · ${resumed ? "resumed · " : ""}${state}${block ? ` · Tern block ${block}` : ""}${launchId ? ` · launch ${launchId} · ${outcome}` : ""}${error || reason ? ` · ${error || reason}` : ""}`);
      }
      if (results.some(({ error, outcome }) => error || outcome === "needs_reconcile")) process.exitCode = 1;
      break;
    }
    case "context":
    case "board": {
      if (command === "context" && args.brief) {
        if (args.json) throw new Error("--brief 输出纯文本，请单独使用");
        process.stdout.write(contextBrief(project));
        break;
      }
      const data = await board(project, command === "context", args.frontend);
      if (args.json) nice(data);
      else console.log(presentation.renderBoard(data, command === "context"));
      break;
    }
    case "chat": {
      if ((args.repo?.length ?? 0) > 1 || rest.length !== 1) throw new Error("tp chat 需要一个项目，且最多指定一个 --repo");
      const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
      const started = threads.startChat(project, { title: args.title, repo: args.repo?.[0], profile: args.profile,
        quiet: !args["no-quiet"], sandbox: args.unsandboxed ? "none" : "safehouse" });
      const owner = { kind: "thread", id: started.id } as const;
      if (!args.json && selected.fallback) console.error(`前端 ${selected.fallback.from} 不可用，使用 ${selected.id} · ${selected.fallback.reason}`);
      if (!args.json && selected.adapter === cliAdapter && process.stdin.isTTY && process.stdout.isTTY) {
        await runTui(terminalConnection(project, owner), { launchId: started.launch?.id });
        break;
      }
      showThread(await attachStartedThread(selected, project, started), args.json);
      if (!args.json && selected.adapter === cliAdapter) console.log(`${prefix(project.root)} view tui ${project.slug} ${started.id}`);
      break;
    }
    case "claim": {
      if (args.repo?.length !== 1 || rest.length !== 1) throw new Error("tp claim 需要一个项目和一个 --repo");
      const claim = claims.add(project, { repo: args.repo[0], branch: args.branch, note: requireOne(args.note, "--note"), owner: args.owner });
      if (args.json) nice(claim);
      else console.log(claim.id);
      break;
    }
    case "unclaim": {
      if (rest.length !== 2) throw new Error("请使用 tp unclaim <slug> <id>");
      const claim = claims.remove(project, rest[1]);
      if (args.json) nice(claim);
      else console.log(`${claim.id} 已释放`);
      break;
    }
    case "claims": {
      if (rest.length !== 1) throw new Error("请使用 tp claims <slug>");
      const records = claims.list(project);
      if (args.json) nice(records);
      else console.log(records.length ? records.map(presentation.claimLine).join("\n") : "暂无外部手工声明");
      break;
    }
    case "submit-pr": {
      if (rest.length !== 2) throw new Error("请使用 tp submit-pr <slug> <PR_URL>");
      const item = inbox.submitPr(project, rest[1], { note: args.note, authorFamily: args["author-family"] });
      if (args.json) nice(item);
      else console.log(`${item.subject} 已提交复审 · ${item.id}`);
      break;
    }
    case "set": {
      const key = requireOne(rest[1], "setting");
      const values = rest.slice(2);
      let value = values.join(" ");
      if (key === "frontend") {
        if (values.length !== 1) throw new Error('use tp set <slug> frontend <id|default|"">');
        if (value === "default") value = "";
        if (value) frontends.configured(project.root, value, project.slug);
      }
      const settings = set(project, key, key === "repos.replace" ? values : value);
      if (args.json) nice(settings);
      break;
    }
    case "pause": project.setState({ status: "paused" }); break;
    case "resume":
    case "unarchive": project.setState({ status: "active" }); break;
    case "archive": archive(project); break;
    default: throw new Error(`unknown command ${command}`);
  }
}

try { await main(); }
catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
finally { await closeDetachedViews(); }
