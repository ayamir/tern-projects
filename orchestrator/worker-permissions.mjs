import { basename } from "node:path";

export function workerGrants(settings, thread) {
  const ideTest = settings.ide_test_runtime === true && basename(thread.repo || "") === "ide-dsh";
  const testRuntime = settings.local_test_runtime === true || ideTest;
  const browser = settings.browser === true || thread.browser === true;
  return {
    lark: settings.lark === true || thread.lark === true,
    browser,
    internalSsh: settings.internal_server_ssh === true,
    testRuntime,
    ideTest,
    ...(browser ? { browserRuntimeVersion: 4 } : {}),
    ...(testRuntime ? { testRuntimeVersion: 1 } : {}),
    ...(ideTest ? { ideRuntimeVersion: 5 } : {}),
  };
}

export function workerLaunchGrants(settings, thread) {
  const grants = workerGrants(settings, thread);
  if (!grants.ideTest) return grants;
  const gatewayRepo = settings.repos.find(repo => basename(repo.path) === "chipos-gateway")?.path;
  if (!gatewayRepo) throw new Error("ide_test_runtime requires a registered chipos-gateway repository");
  return { ...grants, gatewayRepo };
}

export function grantInstructions(thread, grants) {
  return [
    ...(thread.docker ? ["- Docker uses chipos-linux-x64. Send files via the build context or docker cp. Host directories are not mounted."] : []),
    ...(grants.lark ? ["- Lark CLI has access to the configured identity. Use lark-cli docs with --as user for the assigned documents."] : []),
    ...(grants.browser ? ["- Run ego-browser skill for browser commands. Use ego-browser viewport WIDTH HEIGHT [DPR], ego-browser select CSS_SELECTOR VALUE and ego-browser screenshot FILE. To attach files, use ego-browser setFiles SELECTOR FILE [FILE ...] with absolute paths inside your worktree, library, scratch or private test runtime; it works for a file input or a button that opens a file chooser. Use ego-browser chooseFiles SELECTOR FILE [FILE ...] to click a button and attach to the chooser it opens. Wait for an app selector before capturing a local service."] : []),
    ...(grants.testRuntime ? ["- Keep the launch-specific short $TMPDIR for tsx and other Unix sockets. Create Gateway test roots under it and use ps from PATH for the writer check. If the host standalone Codex CLI is installed, codex --version is available through PATH with a read-only release and private Codex state."] : []),
    ...(grants.ideTest ? ["- Run IDE build, startup and teardown through tp-ide-test in the same launch, e.g. tp-ide-test scripts/dev-private.sh --current --skip-ssh WORKSPACE. It supplies a private HOME and Codex state, pinned Node/Corepack, a read-only Apple C/C++ toolchain with validated DEVELOPER_DIR, build caches and a Gateway checkout with two private loopback ports. To choose ports, set GW_DEV_DATA_PORT and GW_DEV_MGMT_PORT on the first tp-ide-test invocation."] : []),
  ];
}
