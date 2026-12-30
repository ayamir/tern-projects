// tp thread, activity, interaction and chat.
import { Project, prefix } from "../core/project.ts";
import * as threads from "../runtime/threads.ts";
import { cliAdapter } from "../frontends/cli.ts";
import { ternAdapter } from "../frontends/tern.ts";
import * as presentation from "../frontends/presentation.ts";
import * as launches from "../runtime/launches.ts";
import { ownsCaller as coordinatorOwnsCaller } from "../runtime/coordinator.ts";
import * as activity from "../core/activity.ts";
import * as tracks from "../core/track.ts";
import * as interactions from "../runtime/interactions.ts";
import type { Delivery } from "../runtime/prompt-queue.ts";
import { contents, message, nice, requireOne, type Args, type Invocation } from "./options.ts";
import { frontends, ternViews, displayViews, board, attachView, detach, threadRetry, showThread, attachStartedThread, deliveryLine, showEvents } from "./views.ts";

export async function threadCommand(project: Project, action: string, id: string, args: Args) {
  if ((action === "start" || action === "restart") && args.quiet && args["no-quiet"]) {
    throw new Error("--quiet 与 --no-quiet 不能同时使用。");
  }
  const quiet = args["no-quiet"] ? false : args.quiet;
  if (action === "start") {
    if (args.repo?.length! > 1) throw new Error("a thread takes one --repo");
    const stage = args.track !== undefined && tracks.isStageRef(args.track) ? args.track : undefined;
    if (args.track !== undefined && !stage && tracks.requireBatch(project, args.track).stages?.length) {
      throw new Error("需要写明阶段，例如 k-0001/A/execute");
    }
    // Thread start requires the preferred frontend to be available before it dispatches.
    const selected = await frontends.select(project.root, args.frontend, { project: project.slug, fallback: false });
    const started = threads.start(project, {
      title: args.title, repo: args.repo?.[0], base: args.base, kind: args.kind,
      task: args["task-file"] !== undefined || !stage ? contents(requireOne(args["task-file"], "--task-file")) : undefined, profile: args.profile,
      requestId: args["request-id"], reviews: args.reviews, role: args.role, fromTask: args["from-task"], quiet, stage,
    });
    if (args.track !== undefined && !stage) {
      // The thread already runs, so a failed binding is reported and never hides it.
      try { tracks.bindThread(project, args.track, started.id); }
      catch (error) {
        process.exitCode = 1;
        console.error(`${started.id} 已启动，但没有绑定到 ${args.track}：${(error as Error).message}`);
      }
    }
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
      const { view, viewError } = threads.isOpen(thread) && ["starting", "working", "blocked", "idle"].includes(launches.live(project, thread.launch).state)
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
      const row = await presentation.threadRow(project, thread, displayViews(project, args.frontend));
      const report = threads.reportText(project, thread);
      if (args.json) nice({ ...row, report, quiet: row.quiet === true });
      else {
        showThread(row, false);
        console.log(`${threads.GROUPS[row.group]} · ${row.live.state}`);
        for (const request of row.live.interactions ?? []) console.log(interactions.line(request as interactions.Interaction));
        if (row.research) console.log(`GitHub: ${row.research.github}\nLast checked: ${row.research.last_checked ?? row.research.baseline}`);
        if (row.live.error || row.error) console.log(row.live.error || row.error);
        if (row.pr) console.log(`${row.pr_state}: ${row.pr}`);
        if (row.cleanup) nice(row.cleanup);
        console.log(report.trim());
      }
      break;
    }
    case "prompt": {
      const record = threads.prompt(project, id, message(args), args["request-id"],
        { steer: true, expectedLaunchId: args["launch-id"], reason: args.reason });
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
      const restarted = threads.restart(project, id, args.fresh, { revoke: args.revoke, profile: args.profile, role: args.role, quiet }, detach);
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
      showThread(result, args.json);
      if (!args.json && result.cleanup) nice(result.cleanup);
      break;
    }
    case "cleanup": nice(threads.cleanup(project, id, args["dry-run"], { ignoreKeep: args["ignore-keep"] })); break;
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

export function reviewCommand({ args, rest, openProject }: Invocation) {
  if (rest[0] !== "record" || rest.length !== 3) throw new Error("use tp review record <slug> <id> [--round N] [--verdict PASS|APPROVE|BLOCK] [--score N] [--counts P0,P1,P2,P3] [--head SHA]");
  const { recorded, ...entry } = threads.recordReview(openProject(rest[1]), rest[2], args);
  if (args.json) nice({ recorded, ...entry });
  else console.log(`${rest[2]} R${entry.round} ${entry.verdict} ${recorded ? "recorded" : "was already recorded"}`);
}

export function activityCommand(project: Project, action: string, id: string, args: Args) {
  if (action === "list") return nice(activity.list(project, threads.list(project)));
  const thread = threads.load(project, id);
  if (action === "show") return nice(activity.detail(project, thread));
  let result;
  switch (action) {
    case "note":
    case "ask":
    case "decide": {
      const kind = ({ note: "conclusion", ask: "question", decide: "decision" } as Record<string, string>)[action];
      result = activity.note(project, thread, kind, message(args), args["request-id"], { fromCoordinator: action === "ask" && coordinatorOwnsCaller(project) });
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

export function interactionCommand({ args, rest, openProject }: Invocation) {
  if (!["answer", "show"].includes(rest[0]) || rest.length !== 3) throw new Error("use tp interaction answer <slug> <interaction-id> --option ID | --text TEXT, or tp interaction show <slug> <interaction-id>");
  const result = rest[0] === "show" ? threads.interaction(openProject(rest[1]), rest[2])
    : threads.answer(openProject(rest[1]), rest[2], { option: args.option?.at(-1), text: args.text, expectedLaunchId: args["launch-id"] });
  if (args.json) nice(result);
  else console.log([result.id, result.thread, result.state, result.decision && interactions.describe(result.decision), result.delivery?.reason ?? result.reason].filter(Boolean).join(" · "));
}

export async function chatCommand(project: Project, { args, rest }: Invocation) {
  if ((args.repo?.length ?? 0) > 1 || rest.length !== 1) throw new Error("tp chat 需要一个项目，且最多指定一个 --repo");
  const selected = await frontends.select(project.root, args.frontend, { project: project.slug });
  const started = threads.startChat(project, { title: args.title, repo: args.repo?.[0], profile: args.profile,
    quiet: !args["no-quiet"] });
  if (!args.json && selected.fallback) console.error(`前端 ${selected.fallback.from} 不可用，使用 ${selected.id} · ${selected.fallback.reason}`);
  showThread(await attachStartedThread(selected, project, started), args.json);
  if (!args.json && selected.adapter === cliAdapter) {
    const command = prefix(project.root);
    console.log(`${command} thread prompt ${project.slug} ${started.id} --text TEXT\n${command} thread attach ${project.slug} ${started.id}`);
  }
}
