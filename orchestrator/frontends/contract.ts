export type Operation =
  | "board" | "snapshot" | "context" | "dashboard"
  | "attach-view" | "list-views" | "focus" | "close-view"
  | "install-plugin" | "native-chat" | "terminal-view";

export type Owner = { kind: "coordinator" } | { kind: "dispatcher" } | { kind: "thread"; id: string };

export type LaunchTarget = Readonly<{
  root: string;
  project: string;
  owner: Owner;
  launchId: string;
}>;

export type FrontendSettings = Readonly<Record<string, unknown>>;

export type HostContext<S> = Readonly<{
  root: string;
  project?: string;
  frontendId: string;
  settings: S;
}>;

// Identity and locator in one frontend endpoint's namespace.
export type ViewRef = Readonly<{
  target: LaunchTarget;
  adapter: string;
  frontendId: string;
  endpointKey: string;
  viewId: string;
  locator: Readonly<Record<string, string>>;
}>;

export interface ViewObservation {
  readonly views: readonly ViewRef[];
  readonly error?: string;
  readonly issues?: readonly ViewIssue[];
}

export interface ViewIssue { message: string; frontendId?: string; endpointKey?: string }

export type NativeChatCapability = "text" | "history" | "tool-updates";

export type Probe =
  | { available: true; endpointKey: string; operations: readonly Operation[]; version?: string;
      nativeChat?: readonly NativeChatCapability[]; nativeChatError?: string }
  | { available: false; reason: string; endpointKey?: string; version?: string };

export interface FrontendDescriptor<S> {
  readonly id: string;
  readonly operations: readonly Operation[];
  // Validate only this adapter's supported fields before they reach a host or its commands.
  settings(raw: FrontendSettings): S;
}

export interface ViewQuery {
  // Read durable bindings, including ones whose host is currently offline.
  recorded?: boolean;
  // A user-facing list can verify recorded bindings when the host is reachable.
  verify?: boolean;
  // Explicit close can reconcile a recorded create whose receipt was lost.
  includePending?: boolean;
}

export interface AttachedView {
  view: ViewRef;
  reused: boolean;
  // Fields from an adapter's existing attach receipt used by older CLI consumers.
  receipt?: Readonly<Record<string, unknown>>;
}

export interface CloseViewOptions {
  withAttachments: boolean;
  // A lifecycle command may leave an offline binding for a subsequent cleanup attempt.
  skipOffline?: boolean;
}

export interface PluginInstallation {
  message: string;
}

export interface InstallPluginOptions {
  configureSidebar?: boolean;
}

export interface NativeChatBridge {
  argv: readonly [program: string, ...args: string[]];
}

type HostResult<T> = T | Promise<T>;

export interface FrontendAdapter<S> extends FrontendDescriptor<S> {
  probe(ctx: HostContext<S>): HostResult<Probe>;
  // A context selects a configured endpoint. Without it, query all recorded endpoints.
  listViews?(ctx: HostContext<S> | undefined, targets: readonly LaunchTarget[], query?: ViewQuery): HostResult<ViewObservation>;
  attachView?(ctx: HostContext<S>, target: LaunchTarget): HostResult<AttachedView>;
  focusView?(ctx: HostContext<S>, target: LaunchTarget): HostResult<ViewRef>;
  closeView?(view: ViewRef, options: CloseViewOptions): HostResult<void>;
  // Synchronous view cleanup that must succeed before a lifecycle write commits.
  closeLaunchBeforeCommit?(target: LaunchTarget, options: CloseViewOptions): undefined;
  installPlugin?(ctx: HostContext<S>, options?: InstallPluginOptions): HostResult<PluginInstallation>;
  diagnose?(ctx: HostContext<S>): readonly string[];
  nativeChat?: {
    bridge(ctx: HostContext<S>, target: LaunchTarget): NativeChatBridge;
    attach?(ctx: HostContext<S>, target: LaunchTarget): HostResult<AttachedView>;
    install?(ctx: HostContext<S>): HostResult<PluginInstallation>;
  };
}
