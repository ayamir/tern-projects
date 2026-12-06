import { basename } from "node:path";

export function workerGrants(settings, thread) {
  const ideTest = settings.ide_test_runtime === true && basename(thread.repo || "") === "ide-dsh";
  return {
    lark: settings.lark === true || thread.lark === true,
    browser: settings.browser === true || thread.browser === true,
    internalSsh: settings.internal_server_ssh === true,
    testRuntime: settings.local_test_runtime === true || ideTest,
    ideTest,
    ...(ideTest ? { ideRuntimeVersion: 3 } : {}),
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
    ...(grants.browser ? ["- Use ego-browser skill for the TP worker command syntax. Use ego-browser screenshot FILE to save a PNG in your workspace."] : []),
    ...(grants.testRuntime ? ["- Create isolated test services, Gateway roots and Unix sockets under the launch-specific $TMPDIR. Use ps from PATH for the Gateway writer check."] : []),
    ...(grants.ideTest ? ["- Run IDE build and acceptance commands through tp-ide-test, e.g. tp-ide-test scripts/dev-private.sh --current --skip-ssh WORKSPACE. It prepares a private HOME (including extensions), Gateway checkout, process tools, pinned Node/Corepack and native build caches."] : []),
  ];
}
