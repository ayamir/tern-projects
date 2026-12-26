// Commands about a root rather than one project: tp init, list, dashboard, frontend, ticker, doctor, quota and profile.
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { autoModes, executable, namedProfile, readProfiles, requireAllowedProfile } from "../core/config.ts";
import { agentAdapter, agentExecutable } from "../runtime/adapters/index.ts";
import { INSTRUCTIONS_FILE, Project, create, listSlugs } from "../core/project.ts";
import { SETTINGS_FILE } from "../core/settings.ts";
import { writeJson } from "../core/lib.ts";
import { rememberConnection, ternAdapter } from "../frontends/tern.ts";
import { connection, endpointKey } from "../frontends/tern-host.ts";
import * as presentation from "../frontends/presentation.ts";
import { terminalSnapshot } from "../frontends/terminal-view.ts";
import { SNAPSHOT_VERSION } from "../frontends/snapshot.ts";
import * as ticker from "../runtime/ticker.ts";
import * as dashboard from "../frontends/dashboard.ts";
import { requireOperation, setEnabled } from "../frontends/registry.ts";
import { chooseProfile, quotaSnapshot } from "../core/quota.ts";
import { checkGovernance } from "../core/doctor.ts";
import type { FrontendSelection } from "../frontends/registry.ts";
import type { Probe } from "../frontends/types.ts";
import { nice, requireOne, type Invocation } from "./options.ts";
import { adapters, frontends, frontendLine, recordedViewSources, dashboardEndpoint } from "./views.ts";
import { viewCommand as projectViewCommand } from "./views.ts";

// The first project of a root also gets the root's config.json, for the user to add profiles to.
export function initCommand({ root, args, rest }: Invocation) {
  const created = create(root, requireOne(rest[0], "project slug"), {
    name: args.name, goal: args.goal, repos: args.repo, coordinatorProfile: args["coordinator-profile"], threadProfile: args["thread-profile"],
  });
  const config = join(root, "config.json");
  if (!existsSync(config)) {
    const frontend = ternAdapter.probe({ root, frontendId: ternAdapter.id, settings: {} }).available ? ternAdapter.id : "cli";
    writeJson(config, { profiles: {}, defaults: { frontend, modes: autoModes } });
  }
  rememberConnection(created);
  console.log(realpathSync(created.dir));
  console.error(`编辑 ${SETTINGS_FILE} 和 ${INSTRUCTIONS_FILE}，然后运行 tp open ${created.slug}`);
}

export function listCommand({ root, args, openProject }: Invocation) {
  const projects = [];
  for (const slug of listSlugs(root)) {
    const project = openProject(slug);
    if (project.status === "archived" && !args.all) continue;
    let name = slug;
    try { name = project.displayName(); } catch {} // One unreadable project.toml leaves the rest listed.
    projects.push({ slug, name, status: project.status });
  }
  if (args.json) nice(projects);
  else for (const project of projects) console.log(`${project.slug} · ${project.name} · ${project.status}`);
}

export async function frontendCommand({ root, args, rest }: Invocation) {
  const [action, id] = rest;
  if (action === "list" && rest.length === 1) {
    const entries = await frontends.list(root);
    if (args.json) nice(entries);
    else for (const entry of entries) console.log(frontendLine(entry));
  } else if (action === "add" && rest.length === 2) {
    const settings: unknown = args.settings === undefined ? undefined : JSON.parse(args.settings);
    nice(frontends.register(root, id, requireOne(args.adapter, "--adapter"), { replace: args.update, settings }));
  } else if (["enable", "disable"].includes(action) && rest.length === 2) nice(setEnabled(root, id, action === "enable"));
  else throw new Error("use tp frontend list, add <id> --adapter ADAPTER, or enable|disable <id>");
}

export async function dashboardCommand({ root, args, rest }: Invocation) {
  if (rest.length <= 1 && rest[0] !== "install" && args.json) {
    const endpoint = dashboardEndpoint(root, args.frontend, rest[0]);
    const probes = {
      results: new Map<string, Promise<Probe>>(),
      // Tern can override the registry per project.
      scope: ({ adapter, context }: FrontendSelection) => adapter === ternAdapter && context.project
        ? endpointKey(connection(Project.open(root, context.project), context.settings))
        : JSON.stringify(context.settings),
    };
    nice(await dashboard.snapshot(root, rest[0], (project) => presentation.board(project, {
      views: recordedViewSources, tern: endpoint ? endpointKey(connection(project, endpoint.context.settings)) : null,
    }), async (project) => ({
      frontends: (await frontends.list(root, project.slug, probes)).map(({ settings: _settings, ...capabilities }) => capabilities),
      ternFrontend: endpoint?.id,
    })));
  }
  else if (rest[0] === "install" && rest.length <= 2) {
    const selected = args.frontend === undefined ? frontends.requireActive(root, ternAdapter.id, rest[1])
      : frontends.configured(root, args.frontend, rest[1]);
    requireOperation(selected, "install-plugin");
    console.log((await selected.adapter.installPlugin!(selected.context)).message);
  } else throw new Error("use tp dashboard [<slug>] [--frontend TERN_ID] --json or tp dashboard install [<slug>] [--frontend ID]");
}

export function viewCommand({ args, rest, openProject }: Invocation) {
  const [action, slug, owner] = rest;
  if (action === "snapshot" && rest.length === 3) {
    const data = terminalSnapshot(openProject(slug), owner === "coordinator" ? { kind: "coordinator" } : { kind: "thread", id: owner });
    if (args.json) nice(data);
    else console.log([data.title, data.state, data.launchId, data.notice].filter(Boolean).join(" · "));
    return;
  }
  if (!((action === "list" && rest.length >= 2 && rest.length <= 3) || (action === "close" && rest.length === 3))) {
    throw new Error("use tp view list <slug> [<id>|coordinator] or tp view close|snapshot <slug> <id|coordinator>");
  }
  return projectViewCommand(openProject(slug), action, owner, args);
}

export async function quotaCommand({ args, rest }: Invocation) {
  if (rest.length || !args.json) throw new Error("use tp quota --json");
  nice({ snapshotVersion: SNAPSHOT_VERSION, ...await quotaSnapshot() });
}

export async function profileCommand({ rest, openProject }: Invocation) {
  const { settings, profiles } = openProject(rest[1]).read();
  const names = [...new Set(rest.slice(2))];
  if (!names.length) throw new Error("profile choose requires at least one profile name");
  nice(await chooseProfile(names.map((name) => namedProfile(profiles, requireAllowedProfile(settings, "thread", name))), settings.thread_profile));
}

export async function tickerCommand({ root, args, rest, openProject }: Invocation) {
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
}

export async function doctorCommand({ root, args, rest, openProject }: Invocation) {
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
  for (const program of ["git", "perl", "gh"]) check(program, () => executable(program));
  console.log("\n## Worker");
  for (const name of new Set(names)) {
    check(name, () => {
      const { agent, mode } = namedProfile(profiles, name);
      const program = agentExecutable(agent);
      agentAdapter(agent, program, mode);
      return program;
    });
  }
  console.log("\n## Frontends");
  const observed = new Map(adapters.map((adapter) => [adapter.id, frontends.active(root, adapter.id, project?.slug)]));
  for (const entry of await frontends.list(root, project?.slug)) {
    console.log(frontendLine(entry));
    const selected = observed.get(entry.adapter);
    if (entry.id !== selected?.id || !entry.available) continue;
    for (const line of selected.adapter.diagnose?.(selected.context) ?? []) console.log(line);
  }
}
