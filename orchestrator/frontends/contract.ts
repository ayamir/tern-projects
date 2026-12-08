export type Owner = { kind: "coordinator" } | { kind: "thread"; id: string };

export type LaunchTarget = Readonly<{
  root: string;
  project: string;
  owner: Owner;
  launchId: string;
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
}
