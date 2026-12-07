import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { repoPath } from "./project.mjs";

export function workerGrants(settings, thread) {
  const ideTest = settings.ide_test_runtime === true && basename(thread.repo || "") === "ide-dsh";
  const releasePackaging = settings.release_packaging === true && basename(thread.repo || "") === "global_script";
  const testRuntime = settings.local_test_runtime === true || ideTest || releasePackaging;
  const browser = settings.browser === true || thread.browser === true;
  return {
    lark: settings.lark === true || thread.lark === true,
    browser,
    internalSsh: settings.internal_server_ssh === true,
    testRuntime,
    ideTest,
    releasePackaging,
    ...(browser ? { browserRuntimeVersion: 4 } : {}),
    ...(testRuntime ? { testRuntimeVersion: 2 } : {}),
    ...(ideTest ? { ideRuntimeVersion: 5 } : {}),
    ...(releasePackaging ? { releasePackagingVersion: 1 } : {}),
  };
}

export function workerLaunchGrants(settings, thread) {
  const grants = workerGrants(settings, thread);
  if (grants.ideTest) {
    const gatewayRepo = settings.repos.find(repo => basename(repo.path) === "chipos-gateway")?.path;
    if (!gatewayRepo) throw new Error("ide_test_runtime requires a registered chipos-gateway repository");
    grants.gatewayRepo = gatewayRepo;
  }
  if (grants.releasePackaging) {
    const releaseRepo = name => {
      const path = settings.repos?.find(repo => typeof repo?.path === "string" && basename(repo.path) === name)?.path;
      if (!path) throw new Error(`release_packaging requires a registered ${name} repository`);
      try {
        const canonical = realpathSync.native(repoPath(path));
        if (basename(canonical) !== name) throw new Error("repository resolves to a different name");
        return canonical;
      } catch (error) {
        throw new Error(`release_packaging: invalid registered ${name} repository: ${error.message}`, { cause: error });
      }
    };
    grants.releaseRepos = {
      ide: releaseRepo("ide-dsh"),
      cliTui: releaseRepo("ide-dsh-cli-tui"),
      harness: releaseRepo("harness-cordis-based"),
    };
  }
  return grants;
}

export function grantInstructions(thread, grants) {
  return [
    ...(thread.docker && !grants.releasePackaging ? ["- Docker uses chipos-linux-x64. Send files via the build context or docker cp. Host directories are not mounted."] : []),
    ...(grants.lark ? ["- Lark CLI has access to the configured identity. Use lark-cli docs with --as user for the assigned documents."] : []),
    ...(grants.browser ? ["- Run ego-browser skill for browser commands. Use ego-browser viewport WIDTH HEIGHT [DPR], ego-browser select CSS_SELECTOR VALUE and ego-browser screenshot FILE. To attach files, use ego-browser setFiles SELECTOR FILE [FILE ...] with absolute paths inside your worktree, library, scratch or private test runtime; it works for a file input or a button that opens a file chooser. Use ego-browser chooseFiles SELECTOR FILE [FILE ...] to click a button and attach to the chooser it opens. Wait for an app selector before capturing a local service."] : []),
    ...(grants.testRuntime ? [
      "- Keep the launch-specific short $TMPDIR for tsx and other Unix sockets. Create Gateway test roots under it and use ps from PATH for the writer check. If the host standalone Codex CLI is installed, codex --version is available through PATH with a read-only release and private Codex state.",
      '- 若宿主机已安装受支持的 Tern，可后台运行 `TERN_CONFIG_DIR="$TMPDIR/tern-cfg" TERN_DAEMON_SOCKET="$TMPDIR/tern-d.sock" tern serve --control "$TMPDIR/tern-ctl.sock" --out "$TMPDIR/tern-out"` 进行无焦点离屏截图。控制 socket 就绪后，依次用 `tern ctl --control "$TMPDIR/tern-ctl.sock"` 发送 `size 800 450 2`、`ready`、`shot NAME` 和 `quit`。PNG 保存在 `$TMPDIR/tern-out/serve/<NAME>.png`，也可从 `tern ctl shot` 返回的 JSON `png` 字段读取路径。受 `SUN_LEN` 限制，请把控制 socket 直接放在本次启动的短 `$TMPDIR` 下。窗格内的交互式 shell 会重置 `PATH` 和 `PS1`，需要自定义环境时可在窗格中显式 `source`。',
    ] : []),
    ...(grants.ideTest ? ["- Run IDE build, startup and teardown through tp-ide-test in the same launch, e.g. tp-ide-test scripts/dev-private.sh --current --skip-ssh WORKSPACE. It supplies a private HOME and Codex state, pinned Node/Corepack, a read-only Apple C/C++ toolchain with validated DEVELOPER_DIR, build caches and a Gateway checkout with two private loopback ports. To choose ports, set GW_DEV_DATA_PORT and GW_DEV_MGMT_PORT on the first tp-ide-test invocation."] : []),
    ...(grants.releasePackaging ? ["- With release_packaging, run tp-release-pack ./build-offline.sh all from global_script. Use $TP_RELEASE_WORKSPACE for Docker bind mounts and writable packaging copies. The TP_RELEASE_*_REPO paths are read-only inputs. The wrapper supplies a private HOME and caches, the pinned Node and Apple toolchain, the release Docker profile, and hdiutil create/verify."] : []),
  ];
}
