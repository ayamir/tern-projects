// Project settings and records: tp set, gc, inbox, gate, claims, routine and submit-pr.
import { createInterface } from "node:readline/promises";
import { Project, set } from "../core/project.ts";
import * as threads from "../runtime/threads.ts";
import * as presentation from "../frontends/presentation.ts";
import { approveRoutine, pendingRoutines } from "../runtime/ticker/routine-runs.ts";
import * as inbox from "../core/inbox.ts";
import * as gates from "../core/gate.ts";
import * as claims from "../core/claims.ts";
import * as routines from "../runtime/routines.ts";
import * as gc from "../core/gc.ts";
import { sweepResolvedRemoteBranches } from "../core/gc-remote-branches.ts";
import { nice, requireOne, type Invocation } from "./options.ts";
import { frontends } from "./views.ts";

async function approve(project: Project, name: string) {
  const routine = routines.loadAll(project).routines.find((item) => item.name === name);
  if (!routine?.command) throw new Error("no matching routine command");
  if (!process.stdin.isTTY) throw new Error("approve a routine at your terminal");
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await input.question(`Approve this scheduled command?\n${routine.command}\nType approve to confirm: `);
    if (answer !== "approve") throw new Error("routine approval cancelled");
    approveRoutine(project, name, routine.command);
  } finally { input.close(); }
  console.log(`approved ${name}`);
}

export function gcCommand({ args, rest, openProject }: Invocation) {
  if (rest.length !== 1) throw new Error("use tp gc <slug> [--dry-run] [--ignore-keep] [--json]");
  const project = openProject(rest[0]);
  const report = gc.collect(project, threads.cleanup, { preview: args["dry-run"], ignoreKeep: args["ignore-keep"] });
  const remoteBranches = sweepResolvedRemoteBranches(project, { preview: report.dryRun, ignoreKeep: args["ignore-keep"] });
  const result = {
    ...report,
    categories: {
      ...report.categories,
      remote_branches: gc.summarize(remoteBranches, report.dryRun),
    },
  };
  if (args.json) nice(result);
  else console.log(gc.render(result));
  if (Object.values(result.categories).some(({ counts }) => counts.error)) process.exitCode = 1;
}

export function inboxCommand({ args, rest, openProject }: Invocation) {
  const project = openProject(rest[1]);
  if (rest[0] === "done") {
    const count = inbox.done(project, rest.slice(2), args.all);
    if (args.json) nice({ count });
    else console.log(count);
  }
  else if (rest[0] === "list") nice(inbox.unhandled(project));
  else throw new Error("inbox takes list or done");
}

export function gateCommand({ args, rest, openProject }: Invocation) {
  const project = openProject(rest[1]);
  if (rest[0] === "add") {
    const gate = gates.add(project, { kind: args.kind, title: args.title, summary: args.summary, behavior: args.behavior,
      architecture: args.architecture, risks: args.risks, ref: args.ref, track: args.track, options: args.option });
    if (args.json) nice(gate);
    else console.log(gate.id);
  } else if (rest[0] === "list") {
    const list = gates.list(project, args.all);
    if (args.json) nice(list);
    else if (list.length) console.log(list.map((gate) => [
      `${gate.id} · ${gate.kind} · ${gate.status} · ${gate.title}`,
      ...(gate.track ? [`  专题 · ${gate.track}`] : []),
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
}

export async function routineCommand({ rest, openProject }: Invocation) {
  const project = openProject(rest[1]);
  // `pending`: claims still recorded and lost results awaiting reconciliation, as in the Inbox.
  if (rest[0] === "list") nice({ ...routines.loadAll(project), pending: pendingRoutines(project) });
  else if (rest[0] === "approve") await approve(project, rest[2]);
  else throw new Error("routine takes list or approve");
}

export function claimCommand(project: Project, { args, rest }: Invocation) {
  if (args.repo?.length !== 1 || rest.length !== 1) throw new Error("tp claim 需要一个项目和一个 --repo");
  const claim = claims.add(project, { repo: args.repo[0], branch: args.branch, note: requireOne(args.note, "--note"), owner: args.owner });
  if (args.json) nice(claim);
  else console.log(claim.id);
}

export function unclaimCommand(project: Project, { args, rest }: Invocation) {
  if (rest.length !== 2) throw new Error("请使用 tp unclaim <slug> <id>");
  const claim = claims.remove(project, rest[1]);
  if (args.json) nice(claim);
  else console.log(`${claim.id} 已释放`);
}

export function claimsCommand(project: Project, { args, rest }: Invocation) {
  if (rest.length !== 1) throw new Error("请使用 tp claims <slug>");
  const records = claims.list(project);
  if (args.json) nice(records);
  else console.log(records.length ? records.map(presentation.claimLine).join("\n") : "暂无外部手工声明");
}

export function submitPrCommand(project: Project, { args, rest }: Invocation) {
  if (rest.length !== 2) throw new Error("请使用 tp submit-pr <slug> <PR_URL>");
  const item = inbox.submitPr(project, rest[1], { note: args.note, authorFamily: args["author-family"] });
  if (args.json) nice(item);
  else console.log(`${item.subject} 已提交复审 · ${item.id}`);
}

export function setCommand(project: Project, { args, rest }: Invocation) {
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
}
