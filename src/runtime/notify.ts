// [notify] command in project.toml: runs once for each new pending gate or doctor alert, with the
// news as JSON on stdin. What it does with them (chat, mail, a desktop banner) is the project's business.
import { checkGovernance, type GovernanceAlert } from "../core/doctor.ts";
import { list as listGates, type Gate } from "../core/gate.ts";
import { now, readJson, secondsSince, sh, writeJson } from "../core/lib.ts";
import type { Project } from "../core/project.ts";

const RETRY_SECONDS = 300;

interface Notified {
  sent: string[];
  failed_at?: string;
}

export interface Notification {
  v: 1;
  ts: string;
  project: string;
  name: string;
  gates: Gate[];
  alerts: Pick<GovernanceAlert, "id" | "rule" | "title" | "detail" | "path">[];
}

export function notify(project: Project, at = Date.now()): void {
  const { settings } = project.read();
  if (!settings.notify_command.length || settings.mute) return;
  const file = project.path(".state", "notify.json");
  const state = readJson<Notified>(file, { sent: [] });
  if (state.failed_at && secondsSince(state.failed_at, at) < RETRY_SECONDS) return;
  const gates = listGates(project), alerts = checkGovernance(project);
  const sent = new Set(state.sent), fresh = ({ id }: { id: string }) => !sent.has(id);
  const news: Notification = {
    v: 1, ts: now(), project: project.slug, name: project.displayName(settings), gates: gates.filter(fresh),
    alerts: alerts.filter(fresh).map(({ id, rule, title, detail, path }) => ({ id, rule, title, detail, path })),
  };
  // Only what is still open is remembered, so a problem that comes back is announced again.
  const open = [...gates, ...alerts].map(({ id }) => id);
  if (!news.gates.length && !news.alerts.length) {
    if (state.failed_at || open.length !== sent.size) writeJson(file, { sent: open });
    return;
  }
  const result = sh(settings.notify_command, project.dir, `${JSON.stringify(news)}\n`, { timeout: 10_000 });
  writeJson(file, result.ok ? { sent: open } : { ...state, failed_at: new Date(at).toISOString() });
  if (!result.ok) throw new Error(`notify command failed: ${result.out || (result.timedOut ? "timed out" : `exit ${result.code}`)}`);
}
