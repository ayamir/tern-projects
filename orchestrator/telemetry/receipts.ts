// Verify a complete issuer log against an independently held checkpoint. Never accept a
// local external.signal as input or derive a pin, permission or PR binding from the log.
import { verify, type KeyObject } from "node:crypto";
import { sha256 } from "../lib.ts";
import { canonicalJson, computeEventId, factKey, isUtc, validateEvent, type TelemetryEvent } from "./codec.ts";

type Signal = TelemetryEvent<"external.signal">;
type Kind = Signal["payload"]["kind"];
interface Binding {
  project: string;
  repo: string;
  pr: number | null;
  H: string | null;
  merge_oid: string | null;
  policy_version: string;
}

export interface Receipt extends Binding {
  issuer: string;
  seq: number;
  prev_hash: string | null;
  kind: Kind;
  occurred_at: string;
  target_id: string;
  result: Signal["payload"]["decision"];
  payload_digest: string;
  signature: string;
}

export interface ReceiptAuthority {
  issuer: string;
  publicKey: KeyObject;
  kinds: readonly Exclude<Kind, "correction">[];
  bindings: readonly Binding[];
  revoked?: ReadonlySet<string>;
}

const signedFields = ["issuer", "seq", "prev_hash", "kind", "project", "repo", "pr", "H", "merge_oid",
  "policy_version", "occurred_at", "target_id", "result", "payload_digest"] as const;
const fields = [...signedFields, "signature"] as const;
const hash = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

// Snapshot the closed scalar tuple once. Never invoke getters between verification and use.
function snapshot(input: Receipt): Receipt | null {
  if (Reflect.ownKeys(input).length !== fields.length) return null;
  const row = Object.create(null);
  for (const key of fields) {
    const value = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (value !== null && typeof value !== "string" && typeof value !== "number") return null;
    row[key] = value;
  }
  return row;
}

function bindingKey(b: Binding): string {
  return canonicalJson([b.project, b.repo, b.pr, b.H, b.merge_oid, b.policy_version]);
}

function signal(r: Receipt, receipt_id: string, observed_at: string): Signal {
  const fact = {
    schema_version: 1, event: "external.signal", project: r.project, ts: r.occurred_at, observed_at,
    time_quality: "source", policy_version: r.policy_version, source: "receipt", quality: "exact", backfilled: false,
    thread_id: null, launch_id: null, role: null, role_source: "unknown", profile: null, provider: null, model: null,
    family: null, repo: r.repo, issue: null, pr: r.pr, head_oid: r.H, round: null, task_type: null, duration_ms: null,
    outcome: "ok", missing: [], payload: {
      receipt_id, kind: r.kind, target_id: r.target_id, merge_oid: r.merge_oid, decision: r.result, severity: null,
    },
  } satisfies Omit<Signal, "event_id">;
  const event = { ...fact, event_id: computeEventId(fact.project, fact.event, factKey(fact)) };
  validateEvent(event);
  return event;
}

// The digest of the signed tuple is both receipt_id and the next prev_hash. Sequence starts
// at one with a null predecessor. A broken chain invalidates the entire batch, even its prefix.
export function verifyReceipts(rows: readonly Receipt[], authority: ReceiptAuthority,
  checkpoint: { count: number; head: string }, observedAt: string): Signal[] | null {
  try {
    const { issuer, publicKey, kinds, bindings } = authority;
    if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" || !isUtc(observedAt)
      || typeof issuer !== "string" || !/^[A-Za-z0-9._-]+$/.test(issuer)
      || rows.length !== checkpoint.count || !hash(checkpoint.head)) return null;

    const allowed = new Set(bindings.map(bindingKey));
    const active = new Map<string, { binding: string; event: Signal }>();
    const seen = new Set<string>();
    let previous: string | null = null, time = "";
    for (const [index, input] of rows.entries()) {
      const row = snapshot(input);
      if (!row || typeof row.signature !== "string" || row.signature.length !== 88
        || row.issuer !== issuer || row.seq !== index + 1 || row.prev_hash !== previous
        || !isUtc(row.occurred_at) || row.occurred_at < time || row.occurred_at > observedAt
        || !hash(row.payload_digest) || !hash(row.policy_version)
        || (row.pr === null) !== (row.H === null) || (row.merge_oid !== null && !row.H)
        || (row.kind === "merge" && !row.merge_oid)) return null;

      const binding = bindingKey(row);
      if (!allowed.has(binding)) return null;
      const wire = canonicalJson(signedFields.map(field => row[field]));
      const signature = Buffer.from(row.signature, "base64");
      if (signature.length !== 64 || signature.toString("base64") !== row.signature
        || !verify(null, Buffer.from(wire), publicKey, signature)) return null;
      const id = sha256(wire);
      const event = signal(row, id, observedAt);
      if (row.kind === "correction") {
        // The signed target is the superseded receipt ID, never an unsigned side field.
        const prior = active.get(row.target_id);
        if (!prior || prior.binding !== binding) return null;
        active.delete(row.target_id);
      } else {
        if (row.result === "revoked" || !kinds.includes(row.kind)) return null;
        const key = canonicalJson([row.kind, row.project, row.repo, row.pr, row.H, row.target_id]);
        if (seen.has(key)) return null;
        seen.add(key);
      }
      if (row.result !== "revoked" && !authority.revoked?.has(id)) active.set(id, { binding, event });
      previous = id;
      time = row.occurred_at;
    }
    return previous === checkpoint.head ? Array.from(active.values(), item => item.event) : null;
  } catch { return null; } // No parser excerpts, key material or crypto diagnostics leave this boundary.
}
