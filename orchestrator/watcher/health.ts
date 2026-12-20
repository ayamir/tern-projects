import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256, validateSlug, writeAtomic } from "../lib.ts";
import { assertDirectory, pathExists } from "../thread-records.ts";
import { computeEventId, factKey, validateEvent, type CommonFields, type TelemetryEvent, type TelemetryFact } from "../telemetry/codec.ts";
import { privateDirectory, readRegular, regular } from "../telemetry/segments.ts";
import { checkStateBudget } from "../telemetry/store.ts";
import type { GovernanceAlert } from "./governance.ts";

const limit = 32 * 1024 * 1024;
export interface Health {
  heartbeat_at: string;
  last_ok: string | null;
  gaps: number;
  dropped_known: number;
  bad_lines: number;
}

// These observations have no model, user text, repository or policy attribution.
export function observation(project: string, observed_at: string, source: "watcher" | "inbox"): Omit<CommonFields, "event" | "event_id"> {
  return {
    schema_version: 1, project, observed_at, ts: observed_at, time_quality: "observed", source,
    backfilled: false, quality: "derived", missing: [], thread_id: null, launch_id: null, role: null,
    role_source: "unknown", profile: null, provider: null, model: null, family: null, repo: null,
    issue: null, pr: null, head_oid: null, round: null, task_type: null, policy_version: null,
    duration_ms: null, outcome: "unknown",
  };
}

export function checkedEvent<N extends "inbox.changed" | "watcher.alert">(fact: TelemetryFact<N>): TelemetryEvent<N>;
export function checkedEvent(fact: TelemetryFact): TelemetryEvent {
  const event_id = computeEventId(fact.project, fact.event, factKey(fact));
  const event = { ...fact, event_id };
  validateEvent(event);
  return event;
}

// Capture the directory identities once per service lifetime. A replacement, including a
// different private directory at the same name, cannot inherit the previous writer's lock.
export class HealthFiles {
  readonly dir: string;
  private readonly id: string;
  private readonly projects = new Map<string, string>();
  private lock?: string;

  constructor(root: string) {
    assertDirectory(root);
    this.dir = join(root, ".watcher");
    this.id = privateDirectory(this.dir, true);
  }

  check() {
    if (privateDirectory(this.dir) !== this.id) throw new Error("监护目录已变更");
    const lock = regular(lstatSync(join(this.dir, "daemon.lock")));
    this.lock ??= lock;
    if (this.lock !== lock) throw new Error("监护锁已变更");
  }

  private directory(slug?: string) {
    this.check();
    if (slug === undefined) return this.dir;
    validateSlug(slug);
    const dir = join(this.dir, slug), previous = this.projects.get(slug);
    const id = privateDirectory(dir, !previous);
    if (previous && previous !== id) throw new Error("项目监护目录已变更");
    this.projects.set(slug, id);
    return dir;
  }

  private write(file: string, value: unknown, slug?: string) {
    const data = JSON.stringify(value) + "\n";
    if (slug) checkStateBudget(dirname(this.dir), slug, Buffer.byteLength(data));
    if (Buffer.byteLength(data) > limit) throw new Error("监护状态超出容量");
    const path = join(this.directory(slug), file);
    const existing = pathExists(path);
    if (existing) regular(existing);
    this.directory(slug);
    writeAtomic(path, data, true);
    this.directory(slug);
    regular(lstatSync(path));
  }

  private read(file: string, slug?: string) {
    return readRegular(join(this.directory(slug), file), (fd, st) => {
      if (st.size > limit) throw new Error("监护状态超出容量");
      return JSON.parse(readFileSync(fd, "utf8"));
    }, true);
  }

  privateKey(slug: string, required = false): string {
    const saved = this.read("key.json", slug);
    if (saved !== null) {
      if (typeof saved !== "string" || !/^[a-f0-9]{64}$/.test(saved)) throw new Error("无法核对项目编号密钥");
      return saved;
    }
    if (required) throw new Error("缺少原项目编号密钥");
    const key = randomBytes(32).toString("hex");
    this.write("key.json", key, slug);
    return key;
  }

  stopRequested(instance: string) {
    const request = this.read("stop.json");
    return request?.instance === instance;
  }

  requestStop(instance: string) {
    this.write("stop.json", { instance });
  }

  heartbeat(value: Health & { instance: string; pid: number; started_at: string; running?: boolean; faults?: Record<string, string> }) {
    this.write("daemon.json", { version: 1, ...value });
  }

  publish<T extends Health>(slug: string, health: T) {
    this.write("health.json", { version: 1, ...health }, slug);
  }

  publishGovernance(slug: string, checkedAt: string, alerts: GovernanceAlert[]) {
    this.write("governance.json", { version: 1, checkedAt, alerts }, slug);
  }

  // A partially written or foreign checkpoint cannot safely reset episode numbers.
  load<T>(slug: string): T | undefined {
    const record = this.read("alerts.json", slug);
    if (record === null) return;
    if (record?.version !== 1 || record.project !== slug || !record.state
      || record.digest !== sha256(JSON.stringify(record.state))) throw new Error("无法核对监护水位");
    return record.state;
  }

  save(slug: string, state: unknown) {
    this.write("alerts.json", { version: 1, project: slug, digest: sha256(JSON.stringify(state)), state }, slug);
  }
}
