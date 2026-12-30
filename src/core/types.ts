// Records TP persists under a project's .state/ and threads/ and shares across modules.
// Type-only: nothing here runs, and it imports no module that could reach Tern.
import type { AgentCapabilities } from "./acp.ts";
import type { ProfileSettings } from "./config.ts";
import type { ConfigSelection } from "./session-config.ts";

// Whose launch it is.
export type Owner = { kind: "coordinator" } | { kind: "dispatcher" } | { kind: "thread"; id: string };

// A launch as its owner (thread, coordinator or dispatcher record) keeps it. Its runner lives
// under .state/runs/<id>/.
export interface LaunchRecord {
  id: string;
  at?: string;
  confirmed?: boolean;
  pid?: number;
  fresh_from?: FreshFrom;
}

// The launch and session a fresh session replaced (thread restart --fresh, coordinator open).
export interface FreshFrom {
  launch: string;
  session?: string;
}

// .state/coordinator.json
export interface CoordinatorRecord {
  launch?: LaunchRecord | null;
  profile?: string;
  agent_settings?: ProfileSettings;
  error?: string;
}

// .state/dispatcher.json
export interface DispatcherRecord {
  enabled: boolean;
  profile: string;
  launch?: LaunchRecord | null;
  agent_settings?: ProfileSettings;
  refresh_pending?: true;
}

export type ThreadKind = "worktree" | "tab" | "checkout";
export type ThreadStatus = "starting" | "open" | "failed" | "deferred" | "resolved";
export type ThreadRole = "worker" | "reviewer" | "researcher" | "triager";

export type TrackStageStatus = "pending" | "waiting-gate" | "running" | "done" | "failed" | "skipped";

export interface TrackStage {
  id: string;
  title: string;
  profile?: string;
  role?: ThreadRole;
  repo?: string;
  taskFile?: string;
  prompt?: string;
  gate?: { kind: "decision" | "dispatch" | "merge"; summary?: string };
  status?: TrackStageStatus;
  thread?: string;
  gateId?: string;
  note?: string;
  updatedAt?: string;
}

// Filesystem identity of a managed worktree: "dev:ino" file IDs for a worktree TP created.
export interface CreatedGitIdentity {
  git_dir: string;
  directory: string;
  registration: string;
}

// An adopted worktree's identity: "dev:ino:birthtimeNs" IDs plus its .git link and repository.
export interface AdoptedGitIdentity extends CreatedGitIdentity {
  link: string;
  repository: string;
}

// A planned or created managed Git worktree (working-copy.ts). `identity` is set once the
// worktree is confirmed and `phase` moves from "planned" to "ready".
export interface WorkingCopyRecord {
  owner: string;
  backend: "git-worktree";
  phase: "planned" | "ready";
  baseline: string;
  source: string;
  machine?: string;
  branch: string;
  path: string;
  nonce: string;
  identity: CreatedGitIdentity | AdoptedGitIdentity | null;
  blocker: string;
  // Explicit seed mode: check out this commit after verifying checkout filters.
  seed?: { oid: string };
  // Present for a worktree adopted instead of created.
  adoption?: { origin?: { commit?: string; source?: string } };
}

// threads/<id>.json
export interface ThreadRecord {
  id: string;
  title: string;
  repo: string;
  origin: string;
  branch: string;
  base: string;
  status: ThreadStatus;
  kind: ThreadKind;
  role?: ThreadRole;
  profile?: string;
  agent_settings?: ProfileSettings;
  cwd: string;
  thread_dir: string;
  quiet?: boolean;
  interactive?: boolean;
  directory: string;
  working_copy: WorkingCopyRecord | null;
  dependencies?: string[];
  launch: LaunchRecord | null;
  created: string;
  updated?: string;
  fingerprint?: string;
  request_id?: string;
  reviews?: string;
  error?: string;
  sync_error?: string;
  report_hash?: string;
  acked_report_hash?: string;
  quiet_report_hash?: string;
  // Rounds of work after the first: follow-up prompts, restarts and rechecks.
  rework_count?: number;
  // A reviewer's verdicts already in the ledger, which TP itself never reads back.
  verdicts?: { round: number; report: string; verdict: string }[];
  activity_report_hash?: string;
  last_report_change?: string;
  pr?: string;
  pr_state?: string;
  pr_review?: string;
  pr_summary?: PrSummaryRecord;
  pr_sequence?: number;
  pr_unknown?: boolean;
  pr_followups?: PrFollowup[];
  merged_at?: string;
  pr_merge_commit?: string;
  reviewed_pr?: ReviewedPr;
  research?: ResearchRecord;
  recheck?: { commit: string } | undefined;
  cleanup?: CleanupOutcome;
  archived_at?: string;
  resolved_reason?: string;
  last_state?: string;
  last_state_change?: string;
  last_group?: string;
  last_state_launch?: string;
  state_sequence?: number;
  // An idle stop not yet reported: inside its grace period or a declared wait (ticker/thread-update.ts).
  // `report` is the report_hash at the time, so a later report withdraws it.
  pending_stop?: { launch: string; sequence: number; since: string; report?: string };
  [key: string]: unknown;
}

// A follow-up prompt a PR routine queued for a thread (ticker.ts).
export interface PrFollowup {
  key: string;
  name: string;
  text: string;
}

// The reviewed PR a reviewer thread follows (ticker.ts).
export interface ReviewedPr {
  url: string;
  state: string;
  merged_at: string;
}

// The PR summary the ticker records (pr.ts PrSummary).
export interface PrSummaryRecord {
  state: string;
  review_decision: string;
  failing_checks: string[];
  comment_count: number;
  commenters: string[];
  activity: Record<string, number>;
  head_oid: string;
  merge_commit?: string;
  merged_at?: string;
}

// A deferred research thread's record (threads.ts defer/recheck).
export interface ResearchRecord {
  github?: string;
  baseline?: string;
  reproduction?: string;
  last_checked?: string;
}

export interface DirectoryCleanup {
  path: string;
  gone?: boolean;
  blocked?: string;
  error?: string;
  bytes?: number;
}

// The top-level result describes the worktree; the scratch directory is reclaimed independently.
export interface CleanupOutcome {
  gone?: boolean;
  repository?: string;
  blocked?: string;
  error?: string;
  retained?: boolean;
  reason?: string;
  bytes?: number;
  scratch?: DirectoryCleanup;
}

// The model, mode and thinking setting an ACP session reported.
export interface SessionConfig {
  model?: string;
  mode?: string;
  thinking?: string;
}

// .state/runs/<id>/runtime.json: the state its runner last recorded.
export interface RuntimeRecord {
  state?: string;
  session?: string;
  session_config?: SessionConfig | null;
  turn?: string;
  steering?: boolean;
  // The runner's ACP handshake, available after transcript rotation.
  agent_capabilities?: AgentCapabilities;
  startup_mode?: string;
  ended?: boolean;
  error?: string;
  resume_failed?: boolean;
  // The runner opened its session with the configuration it was asked for.
  opened?: boolean;
  pid?: number;
  at?: string;
}

// Execution state of a launch: its runtime record, queue, liveness and pending interactions.
export interface LiveState extends Omit<RuntimeRecord, "state"> {
  state: string;
  // A turn failed, but its session is still open for another prompt or idle-only restart.
  turn_error?: boolean;
  reason?: string;
  queued?: number;
  pending?: boolean;
  stopping?: boolean;
  interactions?: unknown[];
}

// .state/runs/<id>/launch.json: what the runner starts.
export interface LaunchConfig {
  id?: string;
  title?: string;
  // The client (claude, codex or antigravity); `profile_name` is the profile it was launched from.
  profile?: string;
  profile_name?: string;
  program?: string;
  model?: string;
  thinking?: string;
  mode?: string;
  native?: boolean;
  adapter: { command: string; args: string[]; env?: Record<string, string> };
  cwd: string;
  binding?: { coordinator?: string; dispatcher?: string; thread?: string; request_id?: string; fingerprint?: string };
  // dirIdentity(cwd) when the launch was recorded; the runner refuses another directory.
  identity?: string;
  workingCopy?: WorkingCopyRecord | null;
  brief?: string;
  prompt?: string;
  resume?: string;
  // The resumed session's configuration, kept until the session opens.
  original?: SessionConfig | null;
  // Model and thinking choices from a Tern view of the session being resumed.
  viewConfig?: ConfigSelection[];
  // tp thread restart --profile: the resumed session is set to this launch's model, thinking and mode.
  reconfigure?: boolean;
  recheckCommit?: string;
  fresh_from?: FreshFrom;
  additionalDirectories?: string[];
  [key: string]: unknown;
}
