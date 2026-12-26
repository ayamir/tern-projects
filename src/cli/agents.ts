// The project's own agents: tp open, recover, coordinator, dispatcher and archive.
import { Project } from "../core/project.ts";
import * as coordinator from "../runtime/coordinator.ts";
import * as dispatcher from "../runtime/dispatcher.ts";
import * as threads from "../runtime/threads.ts";
import { ternAdapter } from "../frontends/tern.ts";
import * as presentation from "../frontends/presentation.ts";
import { terminalSnapshot } from "../frontends/terminal-view.ts";
import * as launches from "../runtime/launches.ts";
import * as ticker from "../runtime/ticker.ts";
import type { CoordinatorRecord, LaunchRecord } from "../core/types.ts";
import { message, nice, type Args, type Invocation } from "./options.ts";
import { frontends, dashboardEndpoint, attachView, detach, attachOpenThreads } from "./views.ts";

export async function openCommand(project: Project, { root, args }: Invocation) {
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
  const block = view?.block;
  if (args.json) {
    nice({
      project: project.slug, frontend: selected.id, ...(selected.fallback && { fallback: selected.fallback }),
      coordinator: { launchId: launch.id, profile, state: opened.live.state, confirmed: launch.confirmed, ...(block && { block }) },
      ...(view && { view }), ...(viewError && { viewError }), threads: openedThreads,
    });
    return;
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
}

export function recoverCommand(project: Project, { args }: Invocation) {
  const results = coordinator.recover(project, detach);
  if (args.json) nice(results);
  else for (const { id, launchId, outcome, state, resumed, error, reason } of results) {
    console.log(`${id} · ${resumed ? "resumed · " : ""}${state}${launchId ? ` · launch ${launchId} · ${outcome}` : ""}${error || reason ? ` · ${error || reason}` : ""}`);
  }
  if (results.some(({ error, outcome }) => error || outcome === "needs_reconcile")) process.exitCode = 1;
}

export async function coordinatorCommand({ args, rest, openProject }: Invocation) {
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
}

export async function dispatcherCommand(project: Project, action: string, args: Args): Promise<void> {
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
    if (!data.enabled || !data.launch || data.ended) throw new Error(`start the dispatcher with tp dispatcher start ${project.slug}`);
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

export function archive(project: Project) {
  return project.lock(() => {
    for (const launch of [project.dispatcher()?.launch, project.coordinator()?.launch, ...threads.list(project).filter(threads.isOpen).map((item) => item.launch)]) {
      launches.close(project, launch, {}, detach);
    }
    project.setState({ status: "archived" });
  });
}
