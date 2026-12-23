// Records TP persists under a project's .state/ and threads/ and shares across modules.
// Type-only: nothing here runs, and it imports no module that could reach Tern.
import type { AgentCapabilities } from "./acp-client.ts";
import type { ProfileSettings } from "./config.ts";
import type { ConfigSelection } from "./session-config.ts";

// A launch as its owner (thread or coordinator record) keeps it. `ui` "run" is an independent
// runner under .state/runs/<id>/; any other value is a legacy Tern pane under .state/panes/<id>/.
export interface LaunchRecord {
  id: string;
  at?: string;
  confirmed?: boolean;
  ui?: string;
  pid?: number;
  fresh_from?: FreshFrom;
  tab?: number | string;
  block?: number;
  grant?: unknown;
  releaseWorkspace?: string;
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
}

export type ThreadKind = "worktree" | "tab" | "checkout";
export type ThreadStatus = "starting" | "open" | "failed" | "deferred" | "resolved";
export type ThreadRole = "worker" | "reviewer" | "researcher" | "triager";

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
  sandbox?: "safehouse" | "none";
  quiet?: boolean;
  interactive?: boolean;
  docker?: boolean;
  lark?: boolean;
  browser?: boolean;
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
  grant?: Grant | null;
  pending_grant?: PendingGrant;
  report_hash?: string;
  acked_report_hash?: string;
  quiet_report_hash?: string;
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

// The top-level result still describes the worktree. The other targets are independent.
export interface CleanupOutcome {
  gone?: boolean;
  repository?: string;
  blocked?: string;
  error?: string;
  retained?: boolean;
  reason?: string;
  bytes?: number;
  scratch?: DirectoryCleanup;
  release_work?: {
    directories: DirectoryCleanup[];
    removed: string[];
    blocked?: string;
    error?: string;
  };
}

// The model, mode and thinking setting an ACP session reported.
export interface SessionConfig {
  model?: string;
  mode?: string;
  thinking?: string;
}

// .state/runs/<id>/runtime.json (and a legacy pane's): the state its runner last recorded.
export interface RuntimeRecord {
  state?: string;
  session?: string;
  session_config?: SessionConfig | null;
  turn?: string;
  steering?: boolean;
  // The independent runner's ACP handshake, available after transcript rotation.
  agent_capabilities?: AgentCapabilities;
  startup_mode?: string;
  ended?: boolean;
  error?: string;
  resume_failed?: boolean;
  // The runner opened its session with the configuration it was asked for.
  opened?: boolean;
  ui?: string;
  pid?: number;
  close_if_idle?: boolean;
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


// Host worker authorization (worker-permissions.ts). Capability names and their revisions.
export type Capability = "lark" | "browser" | "internalSsh" | "testRuntime" | "hostTest" | "docker" | "ideTest" | "releasePackaging";
export type Capabilities = Partial<Record<Capability, number>>;

// One bound resource of a grant: its stable identity and the access the worker gets.
export interface GrantResource {
  workflow: string;
  slot: string;
  id: string;
  kind: string;
  repo?: string;
  path?: string;
  instance?: string;
  access: "read" | "use" | "run";
  pinsNode?: boolean;
}

// The normalized grant record (policy GRANT_POLICY) a launch is started with.
export interface Grant {
  policy: number;
  client: string;
  capabilities: Capabilities;
  resources: GrantResource[];
  fingerprint: string;
}

// A thread's grant change that waits for a restart.
export interface PendingGrant {
  fingerprint: string;
  changes: string[];
  at: string;
}

// Flat launch fields derived from a grant, in the shape Safehouse and launch.json use.
export interface LaunchGrants {
  lark?: boolean;
  browser?: boolean;
  internalSsh?: boolean;
  testRuntime?: boolean;
  hostTest?: boolean;
  ideTest?: boolean;
  releasePackaging?: boolean;
  browserRuntimeVersion?: number;
  testRuntimeVersion?: number;
  ideRuntimeVersion?: number;
  releasePackagingVersion?: number;
  gatewayRepo?: string;
  releaseInputs?: Record<string, string>;
  releaseNode?: string;
  releaseInstance?: string;
  releaseWorkspace?: string;
  dockerInstance?: string;
}

// .state/runs/<id>/launch.json (and a legacy pane's launch.json): what the runner starts.
export interface LaunchConfig extends LaunchGrants {
  id?: string;
  executor?: string;
  title?: string;
  profile?: string;
  program?: string;
  model?: string;
  thinking?: string;
  mode?: string;
  native?: boolean;
  sandbox?: string;
  docker?: boolean;
  grant?: Grant;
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
  // A legacy Tern pane's daemon, for keystrokes the runner sends to its own pane.
  tern?: { command: string; socket?: string; configDir?: string };
  fresh_from?: FreshFrom;
  additionalDirectories?: string[];
  // Launches recorded before grant records bound the legacy release checkouts by name.
  releaseRepos?: { ide: string; cliTui: string; harness: string };
  [key: string]: unknown;
}

// A legacy pane agent's (bin/agent.ts) request for approval or an answer.
export interface AgentRequest {
  id: unknown;
  tool?: string;
  label: string;
  details?: Record<string, unknown>;
  input?: "required" | "optional";
  questions?: unknown;
  formatAnswers?: (values: Record<string, unknown>) => unknown;
  reply(allow: boolean, content?: unknown): void;
}

// What bin/agent.ts offers the Claude Code and Codex protocol adapters (agent-claude.ts, agent-codex.ts).
export interface LegacyAgentClient {
  write(message: unknown): void;
  call(id: string | number, method: string, message: unknown): Promise<unknown>;
  respond(id: unknown, result: unknown, failure?: string): void;
  ask(request: AgentRequest): void;
  ending(): boolean;
  output(text: string | undefined): void;
  command(text: string): void;
  dismiss(id: unknown): void;
  sessionOpened(id: string): void;
  turnStarted(id: string): void;
  turnEnded(id: string, outcome: string, detail?: string): void;
}

// A protocol adapter for a legacy pane agent; `receive` takes each parsed stdout line.
export interface LegacyAgent {
  name: string;
  args: string[];
  env?: Record<string, string | undefined>;
  receive(message: unknown): void;
  start(): Promise<unknown>;
  prompt(text: string): unknown;
  interrupt(turn: string): Promise<unknown>;
}
