// 项目级采样只读 TP 记录。把已核验的事件和下一份水位一起交回守护进程，由唯一写者提交。
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { GcReport } from "../gc.ts";
import { sha256 } from "../lib.ts";
import { normalizeOrigin } from "../pr.ts";
import type { Project } from "../project.ts";
import type { QuotaSnapshot } from "../quota.ts";
import { canonicalJson, isUtc, type TelemetryEvent } from "../telemetry/codec.ts";
import type { Hint } from "../telemetry/emit.ts";
import { policyVersion, type PolicyInputs } from "../telemetry/policy.ts";
import { verifyReceipts, type Receipt, type ReceiptAuthority } from "../telemetry/receipts.ts";
import { readRegular } from "../telemetry/segments.ts";
import type { ThreadRecord } from "../types.ts";
import { frictionEvents } from "./friction.ts";
import { detectHotspots, hashChanges, listActiveChanges, projectChanges, type ChangeSet, type Hotspot, type HotspotState } from "./hotspots.ts";
import { parseStrictJson } from "./incidents.ts";
import type { Notice, NotifyOptions } from "./notify/index.ts";
import { prTarget } from "./pr.ts";
import { inventoryResidue, observeQuota, projectGc, type QuotaState, type ResidueState } from "./resources.ts";
import { scanReviews } from "./review.ts";
import { createRulesCheckpoint, deserializeRulesState, evaluateRules } from "./rules.ts";

// 离线入口单独选择基线和在线水位。历史并集不向线上规则回灌。
export { backfillCommand, onlineWatermark, readUnion } from "./backfill.ts";

interface Feed extends Omit<ReceiptAuthority, "publicKey" | "revoked"> {
  file: string;
  publicKey: string;
  checkpoint: { count: number; head: string };
  revoked?: string[];
}

interface Settings {
  inbox?: boolean;
  lark?: { group: string; file: string };
  receipts?: Feed[];
  policyFile?: string;
  hotspots?: boolean;
  changesFile?: string;
  estimate?: boolean;
  gcFile?: string;
  quotaFile?: string;
}

export interface ObservationState {
  rules: Omit<ReturnType<typeof createRulesCheckpoint>, "wire"> & { state: unknown };
  hotspots: HotspotState;
  residue: ResidueState;
  quota: QuotaState;
}

// 只在根的私有配置里授权。不从被观察的项目、报告、回执或提示取得公钥、链头和发送地址。
function input<T>(path: string): T | null {
  if (!isAbsolute(path)) throw new Error("需要绝对路径");
  return readRegular(path, (fd, st) => {
    if (st.size > 32 * 1024 ** 2) throw new Error("观察输入过大");
    return parseStrictJson(readFileSync(fd, "utf8")) as T;
  }, true);
}

function settings(project: Project): Settings {
  const config = input<{ version: number; projects: Record<string, Settings> }>(join(project.root, ".watcher", "config.json"));
  if (!config) return {};
  if (config.version !== 1 || !config.projects || Array.isArray(config.projects)) throw new Error("无法识别监护配置");
  return Object.hasOwn(config.projects, project.slug) ? config.projects[project.slug] : {};
}

export function grants(project: Project): NotifyOptions {
  const { inbox, lark } = settings(project);
  return {
    inbox: inbox === true ? { project: project.slug } : undefined,
    lark: lark && typeof lark.group === "string" && typeof lark.file === "string"
      ? { project: project.slug, group: lark.group, webhooks: new Map([[lark.group, lark.file]]) } : undefined,
  };
}

function repository(thread: ThreadRecord) {
  return normalizeOrigin(thread.origin) ?? prTarget(thread.pr)?.repo
    ?? (/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(thread.repo) ? thread.repo : null);
}

function verifiedSignals(slug: string, threads: ThreadRecord[], reviews: TelemetryEvent[], options: Settings,
  observedAt: string, gap: () => void) {
  const verifiedReviews = new Map<string, TelemetryEvent<"review.submitted">>();
  const signals: TelemetryEvent<"external.signal">[] = [];
  const targets = new Map(threads.map(thread => [sha256(canonicalJson([slug, thread.id])), thread]));
  let policy: string | null = null;
  if (options.policyFile) {
    try { policy = policyVersion(input<PolicyInputs>(options.policyFile)!); } catch { /* 无法复核的策略保持未知。 */ }
    if (!policy) gap();
  }
  for (const feed of options.receipts ?? []) {
    try {
      const rows = input<Receipt[]>(feed.file);
      const verified = rows && verifyReceipts(rows, {
        ...feed, publicKey: createPublicKey(feed.publicKey), revoked: new Set(feed.revoked),
      }, feed.checkpoint, observedAt);
      if (!verified || !rows) { gap(); continue; }
      for (const event of verified) {
        if (event.project !== slug || (options.policyFile && policy !== event.policy_version)) { gap(); continue; }
        if (event.payload.kind === "resolve_approval") {
          const owner = targets.get(event.payload.target_id);
          if (!owner || !event.repo || repository(owner) !== event.repo || event.pr !== null
            || event.head_oid !== null || event.payload.merge_oid !== null) { gap(); continue; }
        }
        // 独立签发方须确认同一份已归档裁决的内容、身份、时间和目标。报告自述不产生授权。
        if (event.payload.kind === "review" && event.payload.decision === "confirmed") {
          const review = reviews.find(e => e.event_id === event.payload.target_id);
          const row = rows.find(r => r.kind === "review" && r.target_id === event.payload.target_id
            && r.repo === event.repo && r.pr === event.pr && r.H === event.head_oid);
          if (!review || review.event !== "review.submitted" || review.quality === "conflict" || !review.ts
            || review.repo !== event.repo || review.pr !== event.pr || review.head_oid !== event.head_oid || review.ts !== event.ts
            || !review.round || !review.head_oid || !review.family || !review.payload.author_family || !review.payload.author_thread
            || review.thread_id === review.payload.author_thread || review.payload.blocking_p01 === null
            || row?.payload_digest !== sha256(canonicalJson([review.thread_id, review.ts, review.round, review.family, review.payload]))) {
            gap();
            continue;
          }
          verifiedReviews.set(review.event_id, { ...review, quality: "exact", source: "receipt", policy_version: event.policy_version,
            payload: { ...review.payload, evidence: "verified", receipt_id: event.payload.receipt_id } });
        }
        signals.push(event);
      }
    } catch { gap(); }
  }
  return { policy, signals, verifiedReviews };
}

interface Round {
  now: number;
  key: string;
  threads: ThreadRecord[];
  launches: TelemetryEvent[];
  previous: TelemetryEvent[];
  hints: Hint[];
  state?: ObservationState;
  poll?: string;
  suspended?: boolean;
  maintenance?: boolean;
}

function hostFailures(slug: string, round: Round, policy: string | null) {
  if (!round.hints.length) return [];
  const { threads, now } = round;
  const observedAt = new Date(now).toISOString();
  const confirmed = new Set([...round.previous, ...round.launches].flatMap(e =>
    e.event === "launch.observed" && e.payload.stage === "confirmed" ? [e.thread_id + "/" + e.launch_id] : []));
  // 只接收当前线程已确认启动的宿主标量。缺少独立起止凭证时不推断阻塞时间。
  const failures: TelemetryEvent[] = [];
  for (const hint of round.hints) {
    if (hint.event !== "agent.error" || hint.project !== slug || !hint.phase || !hint.origin || !hint.capability) continue;
    const owner = threads.find(t => t.id === hint.thread_id);
    const { at_ms, launch_id, origin, phase, capability, code, status, failure } = hint;
    if (!owner?.launch?.confirmed || !launch_id || owner.launch.id !== launch_id || !at_ms || at_ms > now
      || !isUtc(owner.launch.at) || at_ms < Date.parse(owner.launch.at)
      || !confirmed.has(owner.id + "/" + launch_id)) continue;
    const incident_id = sha256(canonicalJson([slug, owner.id, launch_id, at_ms, origin, phase, capability,
      code ?? null, status ?? null, failure ?? null]));
    failures.push(...frictionEvents({ project: slug, repo: repository(owner), policy_version: policy, thread_id: owner.id,
      launch_id, incident_id, ts: new Date(at_ms).toISOString(), observed_at: observedAt },
    { origin, phase, capability, code, status, reason: failure }));
  }
  return failures;
}

function activeChanges({ threads, key, now }: Round, options: Settings, gap: () => void) {
  const observedAt = new Date(now).toISOString();
  const changes = [];
  if (options.hotspots === true) {
    for (const thread of threads) {
      if (!thread.launch?.confirmed || thread.last_group !== "working" || thread.role !== "worker" || !thread.working_copy) continue;
      const set = listActiveChanges(thread, { authorized: true, at: now });
      if (set) changes.push(hashChanges(key, set, now));
      else gap();
    }
  }
  if (options.changesFile) {
    try {
      const batch = input<{ at: string; changes: ChangeSet[] }>(options.changesFile);
      if (!batch || !isUtc(batch.at) || batch.at > observedAt || now - Date.parse(batch.at) >= 300_000) throw new Error();
      for (const set of batch.changes) {
        const owner = threads.find(thread => thread.id === set.thread_id);
        if (!owner?.launch?.confirmed || owner.launch.id !== set.launch_id || owner.role !== "worker"
          || repository(owner) !== set.repo || !["planned", "measured"].includes(set.method)
          || (set.method === "measured" ? set.origin !== "inventory" : !["assignment", "ci"].includes(set.origin))) { gap(); continue; }
        changes.push(hashChanges(key, { ...set, role: owner.role, role_source: "explicit" }, Date.parse(batch.at)));
      }
    } catch { gap(); }
  }
  return changes;
}

function notifications(slug: string, rules: ReturnType<typeof evaluateRules>, hotspots: Hotspot[], resources: TelemetryEvent[], now: number) {
  const notices: Notice[] = [];
  const since = new Map<string, number>();
  for (const item of rules.w03.findings) since.set(item.alert_key, rules.state.merges[item.repo + "#" + item.pr].first_observed_at);
  for (const item of rules.w04.findings) since.set(item.alert_key, rules.state.resolutions[item.thread_id].first_observed_at);
  for (const item of rules.w06.findings) since.set(item.alert_key, Date.parse(item.hops[0].at));
  for (const card of rules.cards) {
    const stamp = since.get(card.alert_key);
    if (stamp !== undefined) card.duration_ms = Math.max(0, now - stamp);
    if (card.due) notices.push({ ...card, project: slug });
  }
  for (const event of rules.alerts) {
    const { alert_key, transition } = event.payload;
    const stamp = since.get(alert_key) ?? rules.state.incidents.incidents[alert_key].opened_at;
    if (stamp !== null) event.duration_ms = Math.max(0, now - stamp);
    if (transition === "recover") notices.push({ ...event.payload, project: slug, duration_ms: event.duration_ms });
  }
  for (const event of resources) {
    if (event.event !== "watcher.alert") continue;
    const { channels, transition, subject_id } = event.payload;
    const pair = hotspots.find(item => item.subject === subject_id);
    if (pair) event.duration_ms = pair.sustained_ms;
    if (transition === "recover" || channels.some(c => c !== "local")) {
      notices.push({ ...event.payload, project: slug, duration_ms: event.duration_ms });
    }
  }
  return notices;
}

export async function observeProject(project: Project, round: Round) {
  const { slug } = project;
  const { now, previous, launches, key, state } = round;
  const observedAt = new Date(now).toISOString();
  const { settings: tp, profiles } = project.read();
  const options = settings(project);
  const candidates = [...profiles.values()].filter(p => !tp.thread_profiles.length || tp.thread_profiles.includes(p.name));
  const registered = new Map(candidates.map(p => [p.name, p]));
  // E04 的格式校验之外，再限定为项目已登记的身份，避免把任意模型名写入水位。
  const threads = round.threads.map(thread => {
    const profile = thread.profile && registered.get(thread.profile);
    const saved = thread.agent_settings;
    const matches = profile && profile.agent === saved?.agent && profile.model === saved.model;
    return { ...thread, profile: profile ? profile.name : undefined, agent_settings: matches ? saved : undefined };
  });
  const reviews = scanReviews(project, observedAt);
  let gaps = reviews.gaps;
  const gap = () => { gaps++; };
  for (const event of reviews.events) {
    if (event.profile && !registered.has(event.profile)) event.profile = null;
    if (event.model && !candidates.some(p => p.agent === event.provider && p.model === event.model)) {
      event.model = event.family = null;
      if (event.event === "review.submitted") event.payload.cross_family = null;
    }
  }

  const { signals, policy, verifiedReviews } = verifiedSignals(slug, threads, reviews.events, options, observedAt, gap);
  const failures = hostFailures(slug, round, policy);
  const prior = state && deserializeRulesState(state.rules, slug);
  if (prior) {
    // 每轮重验独立签发链，撤销、替换或丢失的授权不能依靠旧水位继续生效。
    prior.events = prior.events.filter(event => event.source !== "receipt" && !verifiedReviews.has(event.event_id));
    for (const watch of Object.values(prior.resolutions)) watch.approval_receipt = null;
    for (const watch of Object.values(prior.merges)) {
      if (watch.head_receipt) watch.head_oid = watch.head_receipt = null;
      watch.exception_receipt = watch.cleared_head = watch.source_merge_ts = null;
    }
  }
  // 保留账本上的原始签名仓库。只有验签、目标线程和所属仓均匹配后，才转换为 W04 的线程级授权。
  const projected = signals.map(event => event.payload.kind === "resolve_approval" ? { ...event, repo: null } : event);
  const rules = evaluateRules(prior, {
    project: slug, threads, seed_baseline: !prior, last_pr_poll_at: round.poll,
    events: [...launches, ...reviews.events.map(e => verifiedReviews.get(e.event_id) ?? e), ...projected],
    suspended: round.suspended, maintenance: round.maintenance, mute: tp.mute,
  }, now);

  const changes = activeChanges(round, options, gap);
  const changeEvents = await projectChanges(slug, changes, { observedAt, previous });
  const hot = await detectHotspots(slug, { observedAt, changes, threads, state: state?.hotspots });
  const residue = await inventoryResidue(project, { key, observedAt, state: state?.residue,
    estimate: { enabled: options.estimate === true, batch: 1 } });
  gaps += residue.gaps + residue.unknown;
  const gc: TelemetryEvent[] = [];
  if (options.gcFile) {
    try {
      const report = input<GcReport>(options.gcFile);
      if (!report || report.project !== slug || report.dryRun !== false) throw new Error();
      gc.push(...await projectGc(report, { key, observedAt }));
    } catch { gap(); }
  }
  let snapshot: QuotaSnapshot | null = null;
  if (options.quotaFile && (!state?.quota.sampled_at || now - state.quota.sampled_at >= 300_000)) {
    try { snapshot = input<QuotaSnapshot>(options.quotaFile); } catch { /* 本轮缺样。 */ }
    if (!snapshot) gap();
  }
  const quota = await observeQuota(slug, { observedAt, candidates: options.quotaFile ? candidates : [],
    state: state?.quota, snapshot,
    // 本入口只消费已授权的本地快照。过期或缺失算一次不可读，绝不回退到访问外部服务。
    sample: async () => { throw new Error("没有可用的配额快照"); },
  });
  if (snapshot && quota.readings.some(reading => reading.failure)) gap();

  const resources = [...hot.events, ...residue.events, ...quota.events];
  const notices = notifications(slug, rules, hot.hotspots, resources, now);
  const { wire, ...envelope } = createRulesCheckpoint(rules.state);
  const next: ObservationState = { rules: { ...envelope, state: wire },
    hotspots: hot.state, residue: residue.state, quota: quota.state };
  const events = [...reviews.events, ...signals, ...failures, ...rules.derived_events.filter(e => !e.backfilled),
    ...rules.alerts, ...changeEvents, ...gc, ...resources];
  const activeResources = [
    ["W05", hot.state.alerts], ["W07", residue.state.alerts], ["W08", quota.state.alerts],
  ] as const;
  const cards = activeResources.flatMap(([rule, alerts]) => Object.entries(alerts).flatMap(([alert_key, a]) =>
    a.phase === "open" || a.phase === "escalated" ? [{ rule, alert_key, severity: a.severity, episode: a.episode }] : []));
  return { events, notices, gaps, next, cards: [...rules.cards, ...cards], summary: {
    policy_version: policy, hotspots: hot.hotspots.length, residue_bytes: residue.total_bytes,
    residue_unknown: residue.unknown, quota: quota.group,
  } };
}
