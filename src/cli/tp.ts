#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { brief as contextBrief } from "../core/context.ts";
import { readText } from "../core/lib.ts";
import { listTracks } from "../core/track-view.ts";
import { promptFile } from "../core/roles.ts";
import { Project, rootOf } from "../core/project.ts";
import { renderBoard } from "../frontends/presentation.ts";
import * as threads from "../runtime/threads.ts";
import { archive, coordinatorCommand, dispatcherCommand, openCommand, recoverCommand } from "./agents.ts";
import { help } from "./help.ts";
import { nice, options, requireOne, type Command, type Invocation } from "./options.ts";
import { claimCommand, claimsCommand, gateCommand, gcCommand, inboxCommand, routineCommand, setCommand, submitPrCommand, unclaimCommand } from "./project.ts";
import { dashboardCommand, doctorCommand, frontendCommand, initCommand, listCommand, profileCommand, quotaCommand, tickerCommand, viewCommand } from "./system.ts";
import { activityCommand, chatCommand, interactionCommand, reviewCommand, threadCommand } from "./thread.ts";
import { trackCommand } from "./track.ts";
import { board } from "./views.ts";

type ProjectCommand = (project: Project, invocation: Invocation) => unknown;

// `tp <command> <slug>`: the project comes first, and is opened before the command runs.
const projectCommands: Readonly<Record<string, ProjectCommand>> = {
  open: openCommand,
  recover: recoverCommand,
  async context(project, { args }) {
    if (args.active && (args.brief || args.json)) throw new Error("--active 不能与 --brief 或 --json 同时使用");
    if (!args.brief) return showBoard(project, args, true);
    if (args.json) throw new Error("--brief 输出纯文本，请单独使用");
    process.stdout.write(contextBrief(project));
  },
  board: (project, { args }) => showBoard(project, args, false),
  chat: chatCommand,
  claim: claimCommand,
  unclaim: unclaimCommand,
  claims: claimsCommand,
  "submit-pr": submitPrCommand,
  set: setCommand,
  pause: (project) => project.setState({ status: "paused" }),
  resume: (project) => project.setState({ status: "active" }),
  unarchive: (project) => project.setState({ status: "active" }),
  archive,
};

const commands: Readonly<Record<string, Command>> = {
  help: () => console.log(help),
  skill: () => console.log(readText(promptFile("coordinator"))),
  init: initCommand,
  list: listCommand,
  frontend: frontendCommand,
  dashboard: dashboardCommand,
  view: viewCommand,
  quota: quotaCommand,
  profile: profileCommand,
  ticker: tickerCommand,
  doctor: doctorCommand,
  report({ args, rest, openProject }) {
    // parseArgs takes `--waiting 600` as the flag plus a stray argument, which would wait 900 instead.
    if (args.waiting && rest.length) throw new Error(`--waiting takes no value; use --waiting-seconds ${rest[0]}`);
    const [slug, id, extra] = requireOne(args.thread, "--thread <slug>/<id>").split("/");
    if (extra !== undefined) throw new Error("--thread expects <slug>/<id>");
    threads.progress(openProject(slug), id, args.percent, args.activity, args["waiting-seconds"] ?? (args.waiting ? "900" : undefined));
  },
  interaction: interactionCommand,
  review: reviewCommand,
  thread: ({ args, rest, openProject }) => threadCommand(openProject(rest[1]), rest[0], rest[2], args),
  gc: gcCommand,
  activity: ({ args, rest, openProject }) => activityCommand(openProject(rest[1]), rest[0], rest[2], args),
  dispatcher({ args, rest, openProject }) {
    if (rest.length !== 2 || !["start", "stop", "restart", "status", "prompt", "attach"].includes(rest[0])) {
      throw new Error("use tp dispatcher start|stop|restart|status|prompt|attach <slug>");
    }
    return dispatcherCommand(openProject(rest[1]), rest[0], args);
  },
  coordinator: coordinatorCommand,
  inbox: inboxCommand,
  gate: gateCommand,
  track: trackCommand,
  routine: routineCommand,
};

async function showBoard(project: Project, args: Invocation["args"], seen: boolean): Promise<void> {
  const data = await board(project, seen, args.frontend);
  const active = seen && args.active;
  const tracks = seen ? listTracks(project, data.threads, { stagedOnly: !active }) : [];
  const rendered = tracks.length ? { ...data, tracks } : data;
  if (args.json) nice(rendered);
  else console.log(renderBoard(rendered, seen, active));
}

async function main(): Promise<void> {
  const { positionals, values: args } = parseArgs({ options, allowPositionals: true, strict: true });
  const [command = "help", ...rest] = positionals;
  const root = rootOf(args.root);
  const invocation: Invocation = { root, args, rest, openProject: (slug) => Project.open(root, requireOne(slug, "project slug")) };
  if (Object.hasOwn(commands, command)) return void await commands[command](invocation);
  if (!Object.hasOwn(projectCommands, command)) throw new Error(`unknown command ${command}`);
  // tp context finds its project from the current directory when no slug is given.
  const cwd = command === "context" && !rest.length ? realpathSync(process.cwd()) : "";
  const project = cwd && (!args.root || dirname(cwd) === root) ? Project.open(dirname(cwd), basename(cwd)) : invocation.openProject(rest[0]);
  await projectCommands[command](project, invocation);
}

try { await main(); }
catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
