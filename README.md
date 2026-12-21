# TP（Tern Project）

`tp` 负责项目登记、派工、Git worktree、消息队列、报告、Inbox、PR 跟进和结案。协调员和各条任务线程各有一个本机执行进程。CLI、Stencil Tern、Paseo 和 Herdr 可以同时查看和操作同一次启动，使用同一份事件和审批记录。

这个独立 Node.js 项目沿用 [Paseo Projects](https://github.com/ayamir/paseo-projects) 的项目文件约定和本机 Git 工作流，也承继自 [herdr-projects](https://github.com/eliasstravik/herdr-projects)。默认数据目录是本目录的 `projects/`，也可以用 `--root` 或 `TP_ROOT` 指定一个独立根目录。

## 开始

需要所选 Agent 的本机 CLI 与登录凭据、mise、Git、Perl 和 rsync。macOS Worker 需要 Agent Safehouse。跟进 GitHub PR 还需要已登录的 `gh`。`tp doctor` 会统一检查这些组件，包括 `gh`、Worker 沙箱和已登记前端。`mise.toml` 固定 TP 的 Node 版本，`mise exec -- npm ci` 安装 ACP 适配器。

新数据根默认使用 CLI。先启动协调员，再向同一会话发送任务。

```sh
brew install eugene1g/safehouse/agent-safehouse
mise install
mise exec -- npm ci
bin/tp new billing --name 'Billing' --goal 'Ship invoices' --repo "$HOME/dev/billing"
bin/tp open billing
bin/tp coordinator prompt billing --text '找出发票金额的舍入规则，提出验证方案。'
bin/tp board billing --json
```

使用 Tern 时，先运行 Stencil Tern 并开启 **Settings › Terminal › Programs › Native program surfaces**。若项目已经用 CLI 启动，直接附着已有协调员即可。

```sh
bin/tp open billing --frontend tern
bin/tp dashboard install billing --frontend tern
```

在 Tern 会话切换器打开 `tp-billing-…`，选择协调员标签。已有独立协调员也可用 `bin/tp coordinator attach billing --frontend tern` 打开视图。按 Enter 发送，按 Shift+Enter 换行。协调员给出派工提案后可在原对话确认。Paseo 和 Herdr 的显式接入命令见[前端矩阵](docs/frontends.md)。

macOS 上新派工的 Worker、Reviewer、Researcher 和 Triager 默认通过 Agent Safehouse 启动，重启和恢复保留线程的沙箱设置，旧记录未设置时仍使用 Safehouse。沙盒启动失败时线程会报错。沙箱线程的 Codex、Claude Code 和 Antigravity Full Access 设置仅在沙盒内生效。协调者仍在宿主机运行，已启动的线程要在下次实际启动进程时才会使用新策略。

需要完整宿主文件、SSH 和工具环境的常驻排查线程，可显式使用 `tp thread start <slug> --title TITLE --task-file FILE --unsandboxed`，记录为 `sandbox: "none"`。已有线程用 `tp thread restart <slug> <id> --unsandboxed` 切换，用 `--sandboxed` 切回 Safehouse；两个开关互斥。不传开关时保留原设置，含 `--fresh`。模式切换会重启实际进程，保留工作目录、分支和可恢复的会话；忙碌时先等待本轮结束或用 `thread stop`，需要立即切换可加 `--revoke`。`thread show` 的文本和 JSON 都展示沙箱模式，并为无沙箱线程标明 `unsandboxed`。无沙箱启动直接继承宿主环境，不创建 Safehouse 专用代理、授权路径或私有测试运行时，任务书会注明当前模式；普通线程的默认沙箱边界保持不变。

线程可以写入分配的工作目录、报告、Library 和 scratch。Safehouse 还允许使用 Agent 的本地状态、部分开发工具缓存和当前仓库的共享 Git 元数据。TP 额外保护了 `~/.config`、常用 shell 启动文件以及 Neovim 插件目录。可用 `tp doctor` 检查 Safehouse 安装。[Agent Safehouse](https://github.com/eugene1g/agent-safehouse)

需要 Docker 的任务在 `tp thread start` 加 `--docker`。线程只获得项目登记的一个 Colima 实例的 Docker socket，重启线程时保留授权。`schemaVersion: 2` 的项目需在 `PROJECT.md` 声明 `[[resources]]`，例如 `id = "build-docker"`、`kind = "colima-docker"` 和 `instance = "billing-build"` 各占一行。资源 `id` 必须唯一，旧项目沿用 `chipos-linux-x64`。实例需用 `colima start <实例名> --mount none` 启动，启动时会核验配置与实际挂载。工作目录里的文件可通过构建上下文或 `docker cp` 传入容器，数据可放在命名卷中。同一实例里的容器、镜像和卷由获准线程共享。

用 `tp set <slug> lark true` 和 `tp set <slug> browser true` 分别为项目持久启用飞书 CLI 和 Ego Lite。新启动的 Worker 和 Reviewer 自动继承，已有线程可在空闲时用 `tp thread restart <slug> <id>` 加载。也可在 `tp thread start` 或 `restart` 时用 `--lark`、`--browser` 为单个线程授权。飞书 CLI 使用本机已登录身份，能访问该身份授权的资源。浏览器线程运行 `ego-browser skill` 查看操作。用 `ego-browser viewport WIDTH HEIGHT [DPR]` 设置截图尺寸与像素比（默认 1，范围 0.5–4），用 `ego-browser select CSS_SELECTOR VALUE` 选择原生下拉框选项。打开本地应用后可用 `ego-browser wait SELECTOR` 等待应用就绪，并用 `ego-browser screenshot FILE.png` 保存截图。

文件输入控件使用 `ego-browser setFiles SELECTOR FILE [FILE ...]`。按钮打开的文件选择器使用 `ego-browser chooseFiles SELECTOR FILE [FILE ...]`。`setFiles` 在 Ego Lite 报 `requires a file input` 时会回退到选择器。请使用当前线程工作树、library、scratch 或本次启动私有 `$TMPDIR` 内普通文件的绝对路径。提交页面上的表单后，再运行 `ego-browser finish`。

项目持续需要访问 `internal-server` 时，运行 `tp set <slug> internal_server_ssh true`。新启动的 Worker 通过 `ssh internal-server`、`scp` 或 `sftp` 复用宿主 OpenSSH 建立的目标连接。宿主认证必须能在 `BatchMode=yes` 下非交互完成，连接空闲十分钟后可按需重建。项目设置保存在 `PROJECT.md`。关闭时将设置改为 `false`。已运行线程通过 `tp thread restart <slug> <id>` 在空闲时加载新权限，重启会按原任务书继续任务。

用 `tp set <slug> local_test_runtime true` 启用隔离测试。每次启动 Claude、Codex 或 Antigravity Worker 和 Reviewer 都会得到专属短路径 `$TMPDIR`。保留该变量，使 `tsx` 的 IPC 和其他测试 Unix socket 可在此监听和连接。Gateway 测试使用该目录下的独立 root，从 PATH 调用的 `ps -axo pid=,args=` 枚举沙盒可见进程。若宿主已安装 `~/.local/bin/codex`，测试线程可从 PATH 执行它，只读访问解析出的 standalone 版本包，并使用 `$TMPDIR` 内的 `CODEX_HOME`。原生 Codex Worker 的会话适配器使用其自身的登录和会话权限。

本地测试策略版本 2 支持 Tern 离屏截图。宿主的 `tern` 入口解析到 `/Applications/Tern.app/Contents/MacOS/tern` 时，测试线程可通过 PATH 调用它，只读访问应用包并使用 Metal 渲染。用 `tp thread restart <slug> <id>` 在空闲时加载新版策略。

在后台用 `TERN_CONFIG_DIR="$TMPDIR/tern-cfg" TERN_DAEMON_SOCKET="$TMPDIR/tern-d.sock" tern serve --control "$TMPDIR/tern-ctl.sock" --out "$TMPDIR/tern-out"` 启动无窗口会话。控制 socket 就绪后，通过 `tern ctl --control "$TMPDIR/tern-ctl.sock"` 依次发送 `size 800 450 2`、`ready`、`shot NAME` 和 `quit`。PNG 保存在 `$TMPDIR/tern-out/serve/<NAME>.png`，也可从 `tern ctl shot` 返回的 JSON `png` 字段读取路径。控制 socket 须直接放在本次启动的短 `$TMPDIR` 下，以满足 Unix socket 路径长度限制。宿主 Tern 的配置、daemon socket 与应用包写入仍受沙箱限制。

项目同时托管 ide-dsh 与 chipos-gateway 时，可用 `tp set <slug> ide_test_runtime true` 授权 IDE 实机验收。IDE Worker 用 `tp-ide-test scripts/dev-private.sh --current --skip-ssh WORKSPACE` 启动测试，并在同一次线程启动中用 `tp-ide-test scripts/dev-private-down.sh` 收尾。包装器在 `$TMPDIR/ide-test` 生成 Gateway checkout、Runtime 和私有 HOME，并在 Gateway 的 `RuntimeConfig/runtime.json` 写入两个空闲回环端口。IDE 通过相同的 `GW_DEV_DATA_PORT` 和 `GW_DEV_MGMT_PORT` 连接。可在首次调用时显式指定两个端口，或只指定其中一个，避开共享的 8080 和 28081。同一启动复用已分配的端口。IDE runtime 策略只读开放选定的 Apple C/C++ 工具链，并安全设置 `DEVELOPER_DIR`；支持标准 CommandLineTools、Xcode.app 和 Xcode-beta.app，拒绝越界或重定向路径，不授予工具链写权限。

原生 IDE 里的受管 Codex 会用自己的 `sandbox-exec` 配置启动 `codex app-server`，macOS 不允许在 Worker 的 Seatbelt 内再次应用沙箱，普通 `tp-ide-test` 下会以 exit 71 失败。项目同时开启 `ide_test_runtime` 与 `local_test_runtime` 时，IDE Worker 改用 `tp-ide-test --native-codex scripts/dev-private.sh --current --skip-ssh WORKSPACE` 启动，并用 `tp-ide-test --native-codex scripts/dev-private-down.sh` 收尾。该模式经 `tp-host-test` 的宿主测试运行时执行 TP 仓库自带的 `tp-ide-test`：IDE 运行时（工作树、Node、`DEVELOPER_DIR`、Gateway 对象与提交、实例 ID、受测 Codex）由宿主按授权计算，不采信 Worker 传入的路径；工作目录仍限于线程可写目录，变量仍按 `tp-host-test` 白名单（另可传 `GW_DEV_DATA_PORT`、`GW_DEV_MGMT_PORT`），并支持 `--timeout SECONDS`。夹具、私有 HOME、Codex/ChipOS 状态、Gateway 端口和实例与普通模式是同一份；IDE 的 `CODEX_BINARY` 与 `NATIVE_CODEX_BINARY` 直接指向 TP 确认的宿主 standalone Codex，受管 Codex 自行选择 `CODEX_HOME` 与 `TMPDIR` 并保留自身隔离，PATH 上的普通 `codex` 仍固定使用本次启动的私有 `CODEX_HOME`。Chromium 沙箱在该模式下不再关闭。原生模式使用 `$TMPDIR/native-tmux` 下独立的 tmux server，两种模式互不复用；仅当另一模式已在运行本 IDE 实例时拒绝再次执行 `dev-private.sh`，并提示用对应模式的 `dev-private-down.sh` 先停止，其余命令不受影响。线程启动结束时，若用过该模式，TP 停止本次启动的原生 tmux server（只认本用户的真实套接字，不跟随链接）。缺少 `local_test_runtime` 时命令直接报错，不提供任何宿主执行。

IDE runtime 策略版本为 6（新增上述原生模式）。升级 TP 后，`tp thread show <slug> <id> --json` 的 `grant_status` 会显示 `ideTest 5 -> 6`；空闲线程用 `tp thread restart <slug> <id>` 迁移，忙碌线程在下一次空闲重启时应用。

Worker 授权由项目登记与线程申请共同决定。`schemaVersion: 2` 的新项目在 `PROJECT.md` 中用 `[[repos]]` 的唯一 `id`、`[[resources]]`（`git-objects-read`、`git-checkout-read`、`colima-docker` 或 `colima-release`）和带 `capability`（`ide-test` 或 `release-packaging`）的 `[[workflows]]` 声明绑定；工作流只在其 `repo` 对应的线程中生效，仓库目录名不带来任何权限。未迁移的旧项目沿用原先按目录名绑定 `chipos-gateway` 与发布仓库的规则；登记了多个名为 `chipos-gateway` 的仓库时拒绝猜测，须为 Gateway 声明 `id` 和 `ide-test` 工作流。项目文件只能引用这些宿主已实现的类型，不能声明命令或沙箱规则。简报、Safehouse 启动和空闲重启使用同一份授权记录。`tp thread show <slug> <id> --json` 的 `grant_status` 显示当前启动的授权指纹及待生效差异，忙碌线程在下一次空闲重启时应用。需要立即撤销旧授权时用 `tp thread restart <slug> <id> --revoke`：TP 先结束当前启动，确认其已退出后才释放服务并按新授权重建；无法确认退出时保留原启动和待生效差异并报错。`--revoke` 控制何时结束旧启动。通过 `--lark`、`--browser` 保存的单线程授权会随重启保留。角色由 `--role` 记录，档位和项目授权各自独立。

联合离线打包（`release_packaging = true`）由项目自己的 `release-packaging` 工作流声明全部发布资源。工作流的 `repo` 是发布脚本仓库，只有该仓库的线程获得 `tp-release-pack`、`hdiutil` 代理和专用实例；`inputs` 列出一个或多个 `git-checkout-read` 输入（只读，按 `slot`（缺省为资源 `id`）导出为 `TP_RELEASE_<SLOT>_REPO`，第一个输入的 `.nvmrc` 固定 Node 版本）和恰好一个 `colima-release` 资源：

```toml
[[repos]]
id = "app"
path = "/work/app"

[[repos]]
id = "scripts"
path = "/work/packaging"

[[resources]]
id = "app-src"
kind = "git-checkout-read"
repo = "app"

[[resources]]
id = "release-vm"
kind = "colima-release"
instance = "acme-release"           # Colima 实例名
workspace = "/work/.acme-release"   # 发布工作区根，也是该实例唯一的宿主挂载

[[workflows]]
id = "pack"
capability = "release-packaging"
repo = "scripts"
inputs = ["app-src", "release-vm"]
```

工作区根须按真实路径登记（不能经符号链接或带结尾斜杠），不能是 HOME 或其祖先、`~/.ssh` 等受保护目录，也不能包含或位于任何发布输入、固定的 Node 目录、宿主构建缓存、项目目录、TP 运行文件或线程目录之中；这些检查都在创建任何目录、启动服务和生成 socket 规则之前完成。启动前同时核验实例的 `colima.yaml` 只挂载该根且写明 `writable: true`，以及实际 `findmnt` 只有该根并以 `rw` 挂载（可附 Rosetta）。随后为本次启动生成只放行该实例 socket 的 Seatbelt 规则。每次启动在工作区根下新建一个私有目录 `<线程 ID>-<随机后缀>`（0700），作为 `$TP_RELEASE_WORKSPACE`；重启、并行启动和其他项目都拿不到同一目录，Seatbelt 只允许写本次目录，`hdiutil` 只接受该启动可写目录内的 `create`/`verify`。单次启动退出后保留产物目录，供取回构建结果。线程结案后，该目录按下文的回收规则处理。任一校验失败即终止启动、释放服务，不退回宿主执行。线程自己的工作树属于某个发布输入仓库时，只读规则为它保留提交和推送本分支所需的写入：该工作树的 Git 目录、仓库对象库、`packed-refs.lock`、本分支引用及其 `origin` 跟踪引用（含各自的 reflog）；主检出、兄弟工作树、其他引用和仓库 `config` 仍只读。授权记录包含发布脚本仓库的身份（`script`），改换脚本仓库、输入或实例只改本项目登记，并作为授权差异在空闲重启时生效。若需要容器之间的隔离，各项目应登记各自的实例和工作区根。未迁移的旧项目沿用 `global_script`、`chipos-release-x64` 与 `ide-dsh` 旁的 `.tp-release-work`；若登记了多个同名发布仓库，则拒绝猜测，须声明 `repos.id` 与 `release-packaging` 工作流。

私有 HOME 的 PATH 包含已授权的 Codex CLI，Codex 状态和扩展控制文件均写入临时目录。IDE 构建从当前工作树的 `.build/builtInExtensions` 复用版本匹配的内置扩展。IDE 与 Gateway 可用 `ps` 和 `lsof` 核对进程和端口。ChipOS 渲染进程继承外层 Safehouse，主进程可在本次启动的 `/tmp/chipos-dev-<UUID>/user/` 监听 IPC。更新授权或安装新版 TP 后，可用 `tp thread restart <slug> <id>` 让空闲线程加载对应策略。

也可以从 CLI 派工。

```sh
printf '检查为何发票金额四舍五入错误，并在报告里记录如何验证。' |
  bin/tp thread start billing --title '发票舍入' \
    --repo "$HOME/dev/billing" --task-file - --request-id billing-rounding --frontend cli
bin/tp thread show billing t-0001
bin/tp thread prompt billing t-0001 --text '加上负数金额的覆盖。'
bin/tp thread resolve billing t-0001
```

要在 Tern 查看 CLI 启动的线程，在线程仍在运行时执行 `bin/tp thread attach billing t-0001 --frontend tern`，随后可用 `bin/tp thread focus billing t-0001 --frontend tern` 聚焦。用 `bin/tp help` 查命令，`bin/tp skill` 查协调员指引，`bin/tp list --all` 包含已归档项目。CLI、ticker 和 Tern ACP 共用 `bin/tp`，从仓库的 mise 配置选择 Node 并在调用者的原工作目录执行。源码由 Node 原生类型擦除直接执行，需要 Node 24 或更高版本。`mise.toml` 固定 26.14.0。旧版写入 Tern 设置的 `bin/acp-agent.mjs`、`bin/acp-attach.mjs`，以及已有 Worker 的 `TP_SSH_CONFIG` 引用的 `bin/ssh-tools/connect.mjs`，保留为同名 `.ts` 的兼容入口。

## Tern 项目看板

在 TP 仓库运行 `bin/tp dashboard install --frontend tern`。切到某个 TP 项目的 Tern 会话，从命令面板选择 **TP 项目看板**。概览显示协调员、未结案线程、PR、待处理 Inbox、可用操作、各端点的视图和问题归属。本端点已有对应视图时，单击协调员或线程编号可跳到相应标签。

可用 `bin/tp dashboard install chipos-fullstack` 设置默认项目，供在普通 Tern 会话中打开看板时使用。

概览的「治理告警」和 `tp doctor <slug>` 会读取本地项目登记、档位、任务及治理文档。告警旁的「发给协调者」可提交单条，顶部可一次提交全部。协调者离线时会先启动。修复后刷新即可看到告警消失。

`PROJECT.md` 顶层可以设置以下字节阈值。超过阈值时提示整理相应文件。

| 字段 | 默认字节数 | 文件 |
| --- | ---: | --- |
| `governance_memory_bytes` | 3072 | `MEMORY.md` |
| `governance_tasks_bytes` | 8192 | `TASKS.md` |
| `governance_rules_bytes` | 10240 | 单份活跃记忆、简报或 `scratch/arch-rootcause/common-rules.md` |

模型路由可通过显式配置 `provider/MODEL` 的档位核对。文档中的档位可用 `--profile NAME` 或 ``Profile `NAME` `` 明确标记。

Tern 标签侧边栏宽度由 Tern 管理。在 Tern **设置 › 外观** 开启「可调整宽度的侧边标签栏」后，拖动侧边栏右边缘调整，双击复位。

切到 **项目动态** 分页查看各线程的最新结论和待决定问题。单击仍有标签的线程编号或标题即可跳到该标签。点 **历史** 展开历次报告、协调者结论和决定，也可以打开原始报告或置顶该线程。置顶线程排在列表顶部，可以用线程编号、标题或关注的问题搜索。报告和决定保存在项目的 `activity/` 下，结案及移除 WorkTree 后仍可查看。

切到 **仓库** 查看当前项目可用于派工的本地 Git 仓库。可添加仓库、修改路径或移除登记。保存后，TP 会更新项目 `PROJECT.md` 中的 `[[repos]]`。

Ticker 每轮同步并整理普通报告。线程汇报 100% 且完工报告归档后，Ticker 会合并发送待提醒的线程编号。同一线程的同一份报告只提醒一次。未启用调度员时，协调者空闲后收到完成、阻塞等 Inbox 提醒。对话里可以请协调者汇总近况、记录决定或置顶一个问题，也可用 `tp activity list <slug>` 和 `tp activity show <slug> <id>` 查阅。

### 后台调度员

`tp dispatcher start <slug>` 为项目启用独立的后台调度会话。项目可在 `PROJECT.md` 设置 `dispatcher_profile` 或在启动时传 `--profile NAME`，首次启动缺省使用 `coordinator_profile`。后续启动沿用已保存的档位。会话沿用协调者的宿主机权限，按需从 Tern 概览点 **查看** 或运行 `tp dispatcher attach <slug>` 挂载。

启用后，Ticker 等调度员空闲再投递 Inbox 提醒。Tern「待我决策」的 **批准** 和 **打回** 由调度员执行，离线时先启动调度员。**进聊天细问** 会打开前台协调者的会话。`tp context <slug>` 显示调度员状态和待决闸门。

需求、架构和安全语义由前台协调者与用户决定。调度员只做机械编排与执行，不重审、否决或暂停已授权的变更。遇到 head 漂移、目标分支不符、复审未通过等超出授权范围的异常时，经 `decision` 闸门或项目动态交回用户或协调者。

派工和合并闸门可以用 `--behavior`、`--architecture`、`--risks` 分别记录改前改后、架构影响和风险/未闭环项。Tern 按项展示。省略 `--summary` 时，TP 从已填字段生成摘要。

用 `tp dispatcher status <slug>` 看状态，`tp dispatcher prompt <slug> --text TEXT` 提交后台消息。空闲时运行 `tp dispatcher restart <slug>` 续接会话，加 `--fresh` 开新会话。调度员意外退出后，`tp recover <slug>` 恢复会话和待投递提醒。`tp dispatcher stop <slug>` 停用调度员，后续 Inbox 提醒回到协调者。

项目出现新的待决策闸门时，TP 会提醒你。Tern 在后台时发系统通知，标题是项目名和「待派工」「待合并」或「待决策」，点击后打开该项目看板。Tern 在前台时改为窗内 Toast，聚焦在该项目看板上则不弹。闸门处理后，通知会自动撤回。插件启动或重载时已有的闸门不提醒，多个窗口只提醒一次。检测随看板数据每 30 秒一次。Tern 不提供"哪个窗口在前台"的信息，Toast 弹在主窗口，正在看快捷终端时可能看不到。

打开后每 30 秒读取一次 TP 状态，也可点击 **刷新** 或按 `r`。查看 Inbox 不会将消息标为已读。用 `--root PATH` 安装可指定看板的数据目录。移动 TP 仓库或从旧版迁移时，重新运行安装命令更新看板的启动入口。

**订阅额度**显示 Claude Code、Codex 和 Antigravity 当前登录账号的额度和重置时间。TP 分别读取 Anthropic 订阅用量、Codex `account/rateLimits/read` 和 `agy usage --json`。打开该页时读取额度，停留时约每两分钟更新一次。可点击 **刷新** 或运行 `tp quota --json`。

看板和命令面板的文案跟随 Tern 的界面语言，目前提供简体中文和英文，其他语言回退到英文。刷新时间、项目动态和线程历史按运行看板的宿主时区显示。看板顶部的刷新时间和线程历史会标出对应时刻的 UTC 偏移。

安装插件后，协调员标签为红色，`worker` 为蓝色，`reviewer` 为绿色，`researcher` 为紫色，`triager` 为黄色，中文界面显示「排查员」，英文显示 `Triager`。与协调员共享标签页时优先显示红色。标签每 30 秒更新，显示线程编号、最近进度及自己的 PR 或正在复审的 PR，例如 `t-0005 100% #95 Open`。自定义标签页名称（如 `Triager`、`Coordinator`）优先于动态标题；清空名称或改回线程编号后恢复动态标题。

## 选择 Agent

协调员和任务线程都支持 `codex`、`claude` 和 `antigravity`，默认使用 `codex`。TP 执行进程通过 ACP 直接启动 Provider 并读取状态。Tern 的 `tern acp` 用于显示已附着的会话。Codex 初始使用 **Workspace access**，由用户处理升级审批。Claude Code 初始使用 **Manual** 模式（ACP 的 `default`）。Antigravity 通过 `agy acp` 启动，复用本机 `agy` 的登录。

用 `TP_CODEX`、`TP_CLAUDE` 或 `TP_ANTIGRAVITY` 指定对应的 CLI 可执行文件。Agent 从本机登录配置和运行环境读取凭据。用 `TP_CODEX_ACP` 或 `TP_CLAUDE_ACP` 可指定兼容的 ACP 适配器。

```sh
bin/tp doctor --profile claude
bin/tp set billing coordinator_profile claude
bin/tp set billing thread_profile claude
bin/tp open billing --profile claude
```

创建时可用 `tp new <slug> --coordinator-profile claude --thread-profile claude` 设置默认值。`tp open` 会复用仍在运行的协调员。可用 `--profile` 切换协调员，或用 `--fresh` 以项目默认 profile 新开会话。单条任务可用 `tp thread start <slug> --profile claude …` 指定 Agent，也可用 `--from-task` 继承 `TASKS.md` 中的 `(claude)`。

在 Tern、Herdr、Paseo 等支持附着视图的前端，`tp open` 也会打开或复用活跃 open 线程的视图。用 `tp open <slug> --frontend ID --coordinator-only` 只附着协调员。单个线程的视图附着失败时，命令继续附着其余线程并汇总错误。支持聚焦的前端会在批量附着后切回协调员视图。

### 命名档位与配额

在 TP 数据根目录的 `config.json` 加入 `profiles` 和可选的 `defaults`。`provider` 可用 `AGENT` 或 `AGENT/MODEL`。`AGENT` 为 `codex`、`claude` 或 `antigravity`，`MODEL` 使用对应 ACP 服务的模型 ID。可用 `description` 描述任务用途。

```json
{
  "native": true,
  "profiles": {
    "worker-gpt": {
      "provider": "codex/gpt-6.2-sol",
      "thinking": "max",
      "description": "复杂实现"
    },
    "worker-claude": {
      "provider": "claude/claude-opus-5-5[1m]",
      "thinking": "high",
      "description": "复杂实现"
    },
    "worker-neon": {
      "provider": "antigravity/gemini-4-neon",
      "thinking": "high",
      "description": "复杂实现"
    }
  },
  "defaults": { "thread_profile": "worker-gpt" }
}
```

项目中的 `coordinator_profile` 和 `thread_profile` 优先于根目录默认值。`tp context` 显示可用档位。TP 将模型、可选 `thinking` 和可选 `mode` 传给 ACP 并核对结果。`mode` 可以使用 Codex 的 `agent-full-access` 或 Claude Code 的 `bypassPermissions`。

内置 `Triager` 档位沿用数据根 `defaults.thread_profile` 的设置，未配置时使用 `codex`。可以在 `config.json` 的 `profiles.Triager` 覆写 `provider`、`thinking` 和 `description`。如果项目设置了非空 `thread_profiles`，使用该档位前先将 `Triager` 加入列表。

根目录的 `defaults.modes` 可按 Agent 设置默认权限模式。内置档位和省略 `mode` 的命名档位继承这个映射。例如 `"modes": { "codex": "agent", "claude": "auto", "antigravity": "auto" }` 分别启用 Codex Auto Review、Claude Code Auto 和 Antigravity Auto。

要让使用原生登录的协调员和线程在下次启动时默认使用 Full Access，将以下设置合并进数据根目录的 `config.json`。

```json
{
  "defaults": {
    "modes": {
      "codex": "agent-full-access",
      "claude": "bypassPermissions",
      "antigravity": "full-access"
    }
  }
}
```

`"native": true` 让此数据根目录的 Codex、Claude Code 和 Antigravity 会话使用客户端的原生登录，并限制档位使用原生模型 ID。Codex 和 Claude Code 的网关覆盖在 TP 启动的 ACP 进程内清除。重开同一 Agent 的原生会话会重新应用当前档位的模型、effort 和权限。切换 Agent 时需要新会话。

Antigravity 档位使用 ACP 的模型 ID，例如 `antigravity/gemini-4-neon`，并用 `thinking` 选择 `high` 等思考等级。Orchestrator 档位可以使用 `antigravity/gemini-pro-orchestrator`，该档位省略 `thinking`。为 Antigravity 显式配置 `mode: "full-access"` 会通过 `--dangerously-skip-permissions` 启动 `agy acp`，自动批准工具请求。TP 在新建和恢复会话后应用档位的模型、思考等级和权限，再投递任务。

在 `PROJECT.md` 的 front matter 用 `start_threads = "auto"` 让协调员直接派发用户要求的工作。默认值 `propose` 会先等用户确认派工。`coordinator_profiles` 和 `thread_profiles` 可分别限制协调员与线程可启动的档位，例如 `coordinator_profiles = ["opus"]`。空列表允许所有已配置档位。也可用 `tp set <slug> start_threads auto` 或 `tp set <slug> coordinator_profiles opus` 修改。多个档位用逗号分隔。

协调员先按任务挑选候选档位。多个档位同样合适时，用 `tp profile choose <slug> <name> <name> ...` 比较原生订阅额度，再把返回的档位用于 `thread start --profile`。`quota_provider` 默认取 Agent 类型，`quota_model` 可指定匹配模型专属窗口的名称。TP 按共用窗口和该模型专属窗口中最紧的一项评分。额度可读且有余量的档位优先，其次考虑额度未知的档位，同分时优先项目默认档位。

由旧版 TP 在 Tern 窗格里启动的对话（启动记录 `ui: "acp"`）可以交接到独立执行进程：协调员用 `tp open <slug>`，线程用 `tp thread restart <slug> <id>`。兼容执行进程（`runtime.json` 声明 `close_if_idle`）空闲时，TP 请它在确认空闲后退出；发布版 c4df246 的执行进程收到任何关闭请求都会直接停止，所以这两条命令的自动交接从不向它发关闭请求，要在原窗格结束轮次并退出该 Agent 后再交接。显式操作不受这条保护：`tp thread restart … --revoke`（撤销授权或配合 `--fresh`）与 `tp thread resolve` 会发无条件关闭请求，正在进行或等待回答的轮次随之结束；`tp thread stop` 只中断当前轮次（对 c4df246 窗格发送 Escape），不结束执行进程。两种情况都要先核实原执行进程已释放启动锁，再在原目录用相同的 Profile 和 Provider 会话 ID 恢复对话（有 `session_config` 时一并带上）；工作中或等待审批的旧启动保持原样。详见「迁移旧项目」中的活跃旧启动交接。

## 线程工作流

- **派工简报**　`brief.md` 将任务正文放在最前面，附工作目录、报告、交付目录、临时目录和进度命令。通用规则和项目记忆提供文件引用，线程按任务查阅。
- **输入和审批**　在 Tern 原生审批卡片、Paseo 看板、共享 TUI 或 CLI 回答。结构化表单可用 Paseo 看板、共享 TUI 或 CLI 处理。各连接共用同一条决策记录。发送追问或转发 Next 时，只有声明支持 steer 的 Agent 能接收忙时插话。
- **工作副本**　`--base REF` 选起始提交。`--kind checkout` 明确使用共享 checkout。省略 `--repo` 会使用该线程的临时目录作为工作目录。创建 worktree 和 launch 都先落盘。若项目唯一登记了与直接子模块 URL 匹配的本地仓库，TP 会离线物化该子模块固定提交。来源缺失、URL 重复、固定提交缺失或已有非空目录时跳过。嵌套子模块按任务需要另行处理。重试相同的 `--request-id` 会找到原线程，同一个 ID 的输入须一致。
- **查看和交付**　在项目目录运行 `tp context`，可查看任务、记忆、线程、Next 和 Inbox。从其他目录运行 `tp context <slug>`。`tp board <slug> --json` 只读观察运行状态。完整报告同步到 `threads/<id>.md`，也能从 `tp thread show <slug> <id> --json` 或 `tp thread attach <slug> <id> --json` 的 `report` 字段读取。`thread ack` 确认当前报告，`thread next --line N` 可转发一项后续动作。
- **后台和 PR**　`tp open` 启动一份常驻 ticker。即使 Tern 窗口关闭或没有任何前端在线，ticker 仍会按运行记录和回执同步报告、轮询 PR、转发 PR 跟进、发送完工提醒、处理 Inbox 和例行任务，只在查看 Tern 启动的会话时才询问 Tern。已批准的例行命令在项目锁外执行，可以回调本项目的 `tp`。命令要启动长期运行的后台子进程时，须把子进程的 stdout 和 stderr 重定向到文件或 `/dev/null`（例如 `server >log 2>&1 &`），否则 ticker 会一直等待输出管道关闭直到超时。命令已发出但结果未及记账时，Inbox 显示一次 `uncertain` 待核对，`tp routine list` 的 `pending` 按 Inbox 中每条未处理的 `uncertain` 记录逐条列出（同一例行任务可有多条），即使该例行任务随后被停用或删除；`tp inbox done` 处理其中一条只移除对应项。“不会自动重跑”指同一次领取（同一计划时点）的命令不会再执行；下一个计划时点照常运行。命令留下的后台子进程不会阻挡后续计划。自有 PR 根据 head 分支及仓库校验。被审 PR 通过 `--reviews URL` 或报告首段的 `Reviewed-PR:` 独立跟踪。`tp ticker tick <slug>` 可强制执行一轮。
- **结案与回收**　Agent 退出、报告和 `library/` 归档后，手动结案和 ticker 都会回收符合条件的托管 Git worktree、`agent/scratch/threads/<id>`，以及发布工作区下名为 `<id>` 或 `<id>-*` 的子目录。正式报告、Library、发布工作区根和其他目录保留。分支及已提交内容保留。未提交改动、未跟踪和忽略文件随 worktree 移除，仅由 worktree 私有 Git 元数据引用的历史也会失去这些引用。需要保留现场时，在结案前按简报给出的路径写入 `cleanup.json`，内容为 `{"keep":[{"path":".","why":"保留原因"}]}`。
- **预览与重试**　`tp thread show <slug> <id> --json` 可查看工作树、`scratch` 和 `release_work` 的回收记录。`tp thread cleanup <slug> <id> --dry-run` 预览三个目标，去掉 `--dry-run` 执行。现场无需继续保留时，可显式加 `--ignore-keep` 跳过保留声明，其余检查照常执行。
- **回收条件与锁**　TP 核查数据根下所有已登记项目（含已归档项目，以及 `PROJECT.md` 缺失但 `.state/project.json` 仍在的项目）的仓库和线程引用。归档未完成、Agent 退出未经确认、路径或挂载点无法核实、存在依赖或保留声明时，回收项会显示阻塞原因。同一数据根内的项目若共用一个发布工作区且线程 ID 相同，TP 保留归属不明的子目录。普通项目记录只取该项目的 `.state/.project.lock`。新建项目、登记仓库、新建线程和最终回收先取数据根的 `.working-copy.lock`，再取项目锁。预览只使用已存在的锁文件。
- **项目巡检**　`tp gc <slug> --dry-run` 预览已结案线程的残留资源、线程索引中已无记录的 scratch 和可回收的旧运行目录。去掉 `--dry-run` 执行，加 `--json` 获取分类数量、路径、状态和估算字节数。超期历史 run 的对应视图记录也会进入 `views` 分类，遇到风险或视图锁时保留 run 以便重试。已被早期 GC 清掉的 run 如留有视图目录，确认无当前启动引用后也可回收。`--ignore-keep` 只跳过保留声明。历史启动须超过 14 天、归属已归档线程且确认退出才能回收。当前启动及协调员记录保留。
- **与旧版 TP 混用**　旧版只认根锁，且旧版 `tp new --repo` 完全不取锁。让旧版写同一数据根之前，先用新版运行 `tp legacy-writers on`。它在根锁内写入 `.legacy-writers`，再逐个排空在途的项目锁，返回后所有新版写入都先取根锁，与旧版串行。开启期间，资源回收与巡检都会报告阻塞原因。旧版 CLI、ticker 和可写前端全部升级或停止后，运行 `tp legacy-writers off` 恢复项目间并行和回收。
- **Library 归档**　结案产物保存在 `library/<用途>/<线程编号>/`。显式 `--role worker|reviewer|researcher|triager` 优先，未指定时从关联复审或档位推导。角色决定看板标签颜色与归档类别 `Work`、`Review`、`Research`、`Triage`。其余角色的报告首段可用 `Reviewed-PR:` 归入 `Review`。工作树已确认消失后，只要线程目录和报告仍能核实，仍可归档结案。用 `tp library organize <slug>` 整理旧归档。旧路径保留指向新目录的符号链接，历史报告里的引用仍可打开。

### 常驻排查线程

用 `tp thread start <slug> --profile Triager --role triager --title TITLE --task-file FILE` 启动常驻 Bug 排查。显式角色优先。省略角色时，关联复审 PR 优先判为 `reviewer`，随后按档位推导角色。`triage` 和 `triager` 档位前缀大小写均可，均推导为 `triager`。新建 Triager 默认静默，显式加 `--no-quiet` 可开启通知。Triager 不走报告复审，交付报告后在看板归入「空闲」，只有开着自己的 PR 时才进入待复审或待合并。Ticker 保留常驻线程，手动结案时归档到 `library/Triage/`。排查与建单流程见 [Triager 指引](skill/TRIAGER.md)。

空闲时用 `tp thread restart <slug> <id> --role triager` 迁移现有线程，并续接原会话。加 `--profile Triager` 可同时切换档位，同一客户端可以续接，跨客户端仍需 `--fresh`。重启沿用现有静默设置，可加 `--quiet` 启用静默。

### 手工会话与外部终端交接

用 `tp chat <slug> --repo PATH --frontend tern` 打开手工会话。指定仓库时创建隔离工作树和分支，省略时使用独立目录。会话从项目精简上下文开始，默认静默，可用 `--no-quiet` 恢复面向协调者或调度员的常规提醒。在 Tern 对话中可以切换模型和思考强度。项目使用 CLI 时，交互终端直接打开同一会话。

在外部 Claude、Codex 或 Antigravity 终端，可直接运行 `tp context <slug> --brief` 获取记忆路径、分支指针和当前占用。用 `tp claim <slug> --repo PATH_OR_ID --branch NAME --note TEXT` 登记，省略 `--branch` 表示占用整个仓库。用 `tp claims <slug>` 查看，用 `tp unclaim <slug> ID` 释放。

两种会话都可由用户在终端运行 `tp submit-pr <slug> PR_URL --author-family codex|claude|gemini`，把已开的 PR 交给复审流程。后台调度员启用时优先收到通知，停用时由前台协调者接手。合并按项目授权和闸门决定执行。

### 研究线程待复查

暂时不修的问题可以在 GitHub 保持开放。研究报告写完后，用 `thread defer` 关闭 Tern 窗格并保留线程编号、报告和 Worktree。首次暂挂提供 GitHub 链接和复现步骤。`--base` 记录已知会复现的提交，省略时使用当前 `HEAD`。看板显示待复查、最近验证的提交和 GitHub 链接。

```sh
tp thread defer chipos-fullstack t-0001 --github https://github.com/org/repo/issues/123 \
  --base AFFECTED_COMMIT --text-file reproduction.md
tp thread recheck chipos-fullstack t-0001 --ref BUMP_COMMIT
```

`--ref` 指向项目实际引入新版上游的提交。复查会在干净的托管 Worktree 中检出该提交，并保留原分支。使用共享 checkout 的线程需要先切到该提交。TP 优先恢复原 Agent 会话，也可以用 `--fresh` 从原报告和 GitHub 记录开始新的对话。项目动态保留每轮报告及对应的提交。仍复现或暂时无法确认时，再运行 `thread defer <slug> <id>`。

Ticker 和 `tp recover` 跳过待复查线程。已登记跟踪的线程由协调者确认后显式结案。

关闭 Tern 窗格、关闭窗口或退出 Tern 都只断开视图，协调员和 Worker 继续运行（见下文「Tern 前端：附着视图」）。执行进程本身意外退出后运行 `tp recover <slug>`，例如 `bin/tp recover chipos-fullstack`。TP 会重连已退出的协调员和未结案线程的原 Provider 会话，并接续排队消息。仍在运行的会话可以继续使用。命令报告各会话的启动状态，单个会话报错时继续恢复其他会话。仍在运行的旧 Tern 窗格留在原通道。已退出且留有可恢复会话 ID 的旧启动可以交接，步骤见「活跃旧启动交接」。

### Tern 前端：附着视图

协调员和 Worker 一律由独立执行进程承载（运行记录在 `.state/runs/<launchId>/`）。选择 Tern 前端时（`--frontend tern` 或根级偏好），`tp open`、`tp thread start` 和 `tp thread restart` 在启动确认后为它打开一个 Tern 原生聊天视图。视图窗格运行 `bin/acp-attach.ts`：重放并跟随该启动的会话记录（保留期轮转替换文件后从新文件重读并按序号去重；视图错过、已被裁掉的事件以一行提示标明断点）。原生输入、插话、审批和 Stop 与 `tp thread prompt`、`tp interaction answer`、`tp thread stop` 走同一个项目写入：先在项目写锁内核对项目格式不高于本版 TP、该启动仍是线程或协调员当前运行中的启动，否则拒绝且不写任何文件。Agent 支持插话时视图向 Tern 声明 `_meta.steering`，轮次进行中的原生输入以插话注入同一轮，并回复 Agent 给出的结果；原生审批与 CLI 审批竞争同一个决定，Stop 只中断当前轮次。一个请求在别处被决定后，视图会撤回它；迟到的原生答复不会送达 Agent。视图里取消或关掉请求只影响该视图，请求仍等待其他连接作答。视图里切换模型或模式会被拒绝，改用 `tp`。

关闭窗格或退出 Tern 只结束视图。之后用 `tp thread attach <slug> <id> --frontend cli` 或 `tp board <slug>` 观察，用 `tp interaction answer` 审批，用 `tp thread prompt` 追问。再次打开 Tern 后用 `tp thread attach <slug> <id> --frontend tern` 打开同一个 `launchId` 的视图并补读期间的输出。同一端点的附着按启动串行，并发附着共用一个窗格。附着失败时执行继续，命令以非零退出并打印重试命令。可用 `tp coordinator attach <slug> --frontend tern` 直接附着已有协调员。

独立执行状态来自 `.state/runs/`。CLI 派工、投递和 ticker 可在所有宿主离线时继续。带视图的读取按端点查询已登记的绑定，`tp board <slug> --frontend cli` 跳过独立视图查询。`tp dashboard <slug> --json` 还探测已登记端点，列出实时操作子集和错误归属。手动结案会尝试清理既有视图。

用 `tp frontend add NAME --adapter tern --settings '{"socket":"/absolute/path/daemon.sock","config_dir":"/absolute/path/config"}'` 登记 Tern 前端。每个连接字段依次取项目的 `.state/tern.json`、旧 `project.json`、所选前端设置和 Tern 默认值。不同 daemon 各有一条 `.state/views/tern/<launchId>/<endpointKey>/view.json`，指向同一 daemon 的别名共用一个视图。更新旧端点键时移除旧 `view.json`，保留正在使用的 `tern/settings.json` 与 `.view.lock`，随该历史 run 回收。macOS 默认配置目录为 `~/Library/Application Support/Tern`，Linux 使用 `$XDG_CONFIG_HOME/tern` 或 `~/.config/tern`。`tp board <slug>` 和 `tp thread show <slug> <id>` 的兼容 `block` 使用首选 Tern 端点，`tp dashboard <slug> --frontend TERN_ID --json` 可指定另一个 Tern 端点的 `block`，同时列出所有已绑定视图。

用 `tp view list <slug> [<id>|coordinator] [--frontend ID] [--json]` 查看当前启动的登记视图。指定 owner 和 `--launch-id ID` 可查看仍有运行记录的历史启动。Herdr 命名 session 离线时，显式查询会保留符合该前端登记的绑定并显示端点诊断。`tp view close <slug> <id|coordinator> [--frontend ID]` 关闭视图，执行进程继续运行。对 Tern，这也会关闭视图的分屏和画中画。省略 `--frontend` 时，关闭该启动在各登记端点的视图。

`tp thread focus <slug> <id> [--frontend ID]` 聚焦已有视图，省略前端时选择启用的首选 Tern 端点，Herdr 需显式指定前端 ID。Paseo 在宿主工作区的终端列表选择视图。显式结案或暂挂线程时，TP 关闭它的视图及该标签页内的分屏和画中画。Tern 未运行时跳过。Ticker 自动结案时结束执行、归档并检查工作树能否回收，之后仍可用 `tp thread resolve` 清理留在前端的视图。用 `tp dashboard install [<slug>] [--frontend ID]` 将看板安装到指定的前端，省略参数时沿用启用的首选 Tern 前端。

### Paseo 看板与交互终端

启动本机 Paseo（`>=0.13.2 <0.17.0` 的正式版本）后，登记连接并安装看板。探针按 daemon 权限和功能报告可用操作。Paseo 的插件开关（`pluginsEnabled`）控制看板何时加载。从 Paseo 侧栏打开 **TP Projects**，即可查看线程、活动、Inbox、额度和待决审批。已附着启动可发送消息、停止当前轮次，支持终端的端点可打开 TP 终端。

```sh
tp frontend add paseo-local --adapter paseo --settings '{"url":"http://localhost:6767"}'
tp dashboard install --frontend paseo-local
tp thread attach <slug> <id> --frontend paseo-local
tp coordinator attach <slug> --frontend paseo-local
```

将活动 workspace 的 ID 写入前端的 `workspace` 设置，可将 TP 终端统一放在该 workspace。用 `paseo workspace ls --json` 查看 ID，用 `tp frontend add ... --update` 更新配置。省略 `workspace` 时，Paseo 按启动的工作目录查找活动 workspace。设置支持回环 HTTP 或 WebSocket 地址，`server_url` 等同于 `url`，可选 `machine` 用于核对 daemon 的 server ID。带密码的本机 daemon 可使用匹配的 Paseo 本地凭据或环境变量 `PASEO_PASSWORD`。

看板打开终端后，可在相应 workspace 的终端列表选择对应 TP 终端。用 `tp view close <slug> <id|coordinator> --frontend paseo-local` 关闭该终端，独立 runner 继续工作。创建回执不明时，同一命令可清理待确认记录及名称匹配的终端。无法核对 daemon 实例时，TP 会在 60 秒后重新检查清单，并在对应终端仍缺失时允许重试。`tp board <slug> --json` 和 `tp context <slug> --json` 在各线程的 `live.views` 及 `coordinator.views` 中列出可见绑定，`viewErrors` 记录宿主诊断。`--frontend cli` 跳过独立启动的宿主位置查询。

重启或结案时，TP 也检查旧启动的待确认视图。若 daemon 当时离线或视图尚未出现在清单中，TP 会保留记录。用 `tp view close <slug> <id|coordinator> --frontend paseo-local --launch-id OLD_ID` 按原启动清理。如果原 daemon 确认该原生视图 agent 不存在，或返回身份匹配且已归档的 agent，也会清理该旧启动的待确认记录和桥接指针。

`tp view tui <slug> <id|coordinator>` 可直接在终端使用同一界面。普通输入发送消息，`/stop` 停止当前轮次，`/answer ID VALUE` 回答审批或表单，`/quit` 退出视图。`/cursor` 显示可传给 `--cursor` 的断点。游标过旧时，TUI 重绘快照并按顺序重播保留的事件。Paseo 终端通过 `--launch-id ID` 绑定已有启动，启动更换后显示提示并转为只读。直接运行未绑定的 TUI 时，它会跟随新启动。`tp coordinator attach` 和 `tp view tui` 只读取或附着已有启动。自行接入视图时，为 `prompt`、`stop` 和 `interaction answer` 传入快照中的 `--launch-id`，由项目锁内的核对拒绝旧视图的写入。

终端渲染 Markdown、代码块、表格和计划进度。工具行实时显示状态、耗时和结果摘要，`/tools` 切换参数、输出和 diff，`/thoughts` 切换思考内容。按 `Alt+↑` / `Alt+↓` 或 `PgUp` / `PgDn` 翻看对话，加按 `Shift` 翻看长审批，输入草稿始终独立。只有一个待决请求时，可用卡片所列的 `/1`、`/2` 等编号，也可在有对应选项时用 `/y` 同意（优先单次授权）、`/n` 拒绝。

交互视图默认在备用屏绘制，退出后恢复原终端画面。宿主占用翻页键时，可用 `/history up` / `/history down` 翻对话，或用 `/approvals up` / `/approvals down` 翻审批。运行 `TP_TUI_RENDERER=classic tp view tui <slug> <id|coordinator>` 可使用主屏滚动历史。管道输入或输出继续使用无 ANSI 的纯文本模式。

#### Paseo 原生聊天

原生聊天默认关闭。TP 为通过原生 ACP daemon 验证的 Paseo 0.13.2 和 0.16.2 开放显式启用。TP 核对回环端点、本地 `PASEO_HOME` 下的 daemon PID 回执和固定 `tp-view-acp` provider。标准 `thread attach`、`coordinator attach` 和看板的终端按钮继续打开交互终端。

```sh
tp frontend add paseo-local --adapter paseo --settings '{"url":"http://localhost:6767","native_chat":true}' --update
tp frontend install-native paseo-local
tp frontend list --json
tp view native <slug> <id|coordinator> --frontend paseo-local --json
paseo agent open <viewId> --host 127.0.0.1:6767
```

`install-native` 注册随 TP 发布的固定桥命令，遇到同名但配置不同的 provider 会拒绝使用。`view native` 只附着当前独立启动，使用 Paseo home 下独立的视图目录。`frontend list --json` 中的 `nativeChat` 列出此端点通过门禁的能力。原生门禁开放文本、保留历史重放与工具调用状态更新。若 Node 升级或 TP 仓库移动后报 `differs from TP's fixed configuration`，在所选 Paseo daemon 的自定义 provider 配置中删除 `providers.tp-view-acp`，保存并让 daemon 重新加载配置。再用新位置的 TP 执行 `tp frontend install-native paseo-local`，确认 `tp frontend list --json` 恢复 `nativeChat` 后重新附着。

关闭窗口、归档 Paseo 视图 agent 或停用 daemon 只影响视图。Paseo 的停止按钮和生命周期关闭使用同一种 ACP 取消消息，桥会拦截两者。TP 轮次继续运行时，Paseo 原生输入框会保持已有前台轮次并拒绝发送新消息。可在 **TP Projects**、共享终端或 CLI 继续操作。要立即停止该轮，使用 **TP Projects** 的停止按钮或 `tp thread stop <slug> <id> --launch-id ID --turn TURN`。

`tp-view-acp` 的 Auto Accept 初始值为关闭。即使 Paseo 在本地开启该选项，原生桥也不会发布审批或表单请求，宿主回复无法形成 TP 决策。审批、表单与活动轮次的追问由 **TP Projects**、交互终端或 TP CLI 处理。Tern 原生审批和这些入口共用 TP 的原子决策记录。

### Herdr 看板与交互终端

启动本机 Herdr 0.9.5（协议 22）的命名 session，登记端点并链接 TP 插件。安装复用已有链接，使用 TP 的 Node 运行时。安装完成后，从 Herdr 的 action menu 选择 **TP Projects**。看板支持切换项目、查看线程和活动、处理 Inbox、查询额度、回答审批和表单。支持 pane 管理的端点可打开相应启动的共享 TUI。TP 只聚焦或关闭自己登记并核对过的 pane。

已绑定的协调员和线程以 `agent: "tp"` 显示在 Herdr 原生 **Agents** 面板。Herdr 展示工作中、待回应和未读完成，并按其设置提醒。Tern、Paseo 和 Herdr 可以同时附着到同一个 TP 启动。

在看板中按 `Tab` 或 `1`–`5` 切换标签，按方向键或 `j` / `k` 选择，按 `PgUp` / `PgDn` 翻页，按 `p` 切换项目。在 Threads 中按 `Enter` 打开对话，按 `a` 回答待决请求，按 `s` 停止当前轮次。在 Threads 或 Activity 中按 `n` 发送消息或记笔记，在 Inbox 中按 `d` 标记已读。按 `?` 查看快捷键，按 `Esc` 先关闭浮层，或按 `q` 退出看板。

```sh
tp frontend add herdr-local --adapter herdr --settings '{"session":"default","workspace_mode":"project"}'
tp dashboard install --frontend herdr-local
tp set <slug> frontend herdr-local
tp thread attach <slug> <id> --frontend herdr-local
tp coordinator attach <slug> --frontend herdr-local
tp thread focus <slug> <id> --frontend herdr-local
```

用 `herdr session list --json` 查看 session 和 Unix socket。显式 `socket` 优先于 `session`。两者都省略时，TP 使用当前 Herdr 窗格的 socket 或默认 session。指向同一 socket 的前端 ID 共用视图。

`workspace_mode: "project"` 为每个 TP 项目使用独立的 Home Space，显示为 `项目名 [slug]`，初始 shell 位于项目目录。`tab` 线程共享 Home，`worktree` 和 `checkout` 线程各有一个以启动目录为根的 Space。共享模式（`"shared"` 或省略该设置）可用 `workspace` 固定新标签页的目标 ID，省略 `workspace` 时由 Herdr 选择当前 Workspace。项目模式与固定 ID 互斥。配置变动会在新开视图时生效。用 `herdr workspace list` 查看 Workspace ID。

协调员和线程视图使用各自启动的工作目录，标签分别为 `coordinator` 和 `t-xxxx · 标题`。TP 保留手动修改的名称。每个端点的看板使用最近一次安装所指定的数据根。打开时根据触发 **TP Projects** 的 Workspace 选择项目，未关联时显示提示，可按 `p` 切换。`tp dashboard install <slug> --frontend herdr-local` 为每次打开指定项目。弹窗内的手动选择在当次打开期间有效。

Herdr 的 **Agents** 面板按项目和紧急度排序。安装时加 `--configure-sidebar` 可启用 **Agents** 和 **Spaces** 的项目粗体头，以及 Agents 的状态副行。原配置会备份到 `config.toml.tp-backup`，更新后尝试重载。使用自定义配置路径的 Herdr 服务需在安装命令中设置对应的 `HERDR_CONFIG_PATH`。详见[前端接入说明](docs/frontends.md#herdr-workspace-和看板)。

每个启动在该端点上有独立的绑定 ID。手动关窗或 `tp view close <slug> <id|coordinator> --frontend herdr-local` 只分离视图。Workspace 的初始 shell 仍可使用，再次 attach 可接着处理同一启动。窗格创建回执丢失时，TP 用绑定标记恢复已出现的窗格。仍待确认时，可用同一条 `view close` 命令显式清理。清理旧启动时加 `--launch-id OLD_ID`。Herdr 重启后，TP 核对 socket 实例、终端实例和绑定标记，旧窗格 ID 即使被复用也可安全重新附着。用 `tp view list <slug> [<id>|coordinator] --frontend herdr-local --json` 查看视图，离线时仍可读取登记的绑定。

### 无 Tern 时用 CLI 派工

`tp open <slug> --frontend cli` 与 `tp thread start … --frontend cli` 使用独立的本地执行进程。运行记录位于 `projects/<slug>/.state/runs/<launchId>/`，包括启动意图、`runtime.json`、消息队列、`events.jsonl` 会话记录和 `runner.log`。发起命令的 CLI 退出后执行进程继续运行，macOS Worker 仍经 Safehouse 启动。

省略 `--frontend` 时先取项目 `frontend`，再取数据根 `config.json` 的 `defaults.frontend`。新数据根默认为 `cli`，含旧 Tern 项目的根默认为 `tern`。`tp set <slug> frontend default` 恢复继承。`tp open` 在偏好不可用时回退到 CLI 并报告原因。显式指定不可用的前端会在启动前报错。`thread start` 要求首选前端可用，需要脱离宿主派工时显式用 `--frontend cli`。

空闲时运行 `tp coordinator restart <slug> [--profile NAME] [--fresh] [--frontend ID] [--json]` 可以更换 runner 并恢复原会话。协调员正在执行或等待回应时，请在该轮结束后重试。`--fresh` 或更换 profile 会新开会话。

同一 `--request-id` 的重复或并发派工返回同一线程和启动；内容不同则报错。`tp thread show <slug> <id> --json` 与 `tp thread attach <slug> <id> --json` 提供真实运行状态与完整报告，`tp board <slug> --json` 提供状态和活动摘要，`tp recover <slug> --json` 对每个目标给出 `launchId`、状态与处理结果：`running`、`started`/`confirmed`（补起或确认未确认的启动）、`restarted`，或证据不足时的 `needs_reconcile`（保留并发名额，不会再派第二个 Worker）。

Codex、Claude Code 和 Antigravity 的执行进程在 `runtime.json` 记录会话 ID（`session`）及客户端回报的模型、模式与思考配置（`session_config`）。附着视图通过 `tp thread restart <slug> <id> --profile NAME` 应用新档位。`tp recover`、`tp open` 和 `tp thread restart` 恢复原会话后等待会话就绪（最长 15 秒；仍未打开时不结束该启动，也不另起执行进程，命令以非零退出码报出 `launchId` 和复查命令，`recover` 记为 `needs_reconcile`；之后再运行 `tp recover` 会继续等同一启动，打开了记为 `running`，仍未打开则再次记为 `needs_reconcile`；研究复查同样如此）：客户端返回其他会话 ID，或恢复的会话未保持原档位（本次启动显式设置的项除外；Antigravity 会重新应用 profile 档位），执行进程拒绝该会话并结束，命令以非零退出码报出原因和 `--fresh` 提示，不会另建会话；适配器提前崩溃时同样报出其退出码。原启动状态不明（`uncertain`/`unknown`）时 `restart` 拒绝并说明下一步；已结束却没有可恢复的会话时，`restart` 和 `tp open` 都要求加 `--fresh`（即使默认协调员 profile 已改变）。`thread restart --fresh` 对空闲线程直接关闭原启动并新开会话；轮次进行中时报错，可等本轮结束、先 `thread stop`，或加 `--revoke` 立即结束原启动。`tp open --fresh` 或换 profile 同样不打断进行中的轮次。按空闲关闭原启动时，由执行进程自己确认没有排队、已领取或进行中的消息才退出，否则拒绝并继续运行，命令报忙碌且不建新启动；命令等不到答复而撤回请求时，撤回与执行进程受理只有一方生效，撤回成功则执行进程照常处理之后的消息；执行进程已受理、正在退出时，`thread prompt` 等新消息一律拒绝（提示等它退出后重试或运行 `tp recover`），执行进程若改为拒绝关闭则恢复可投递。研究复查只在客户端确认原会话本身不存在或已过期（ACP `-32002`，带 `data.uri` 而无 `data.sessionId` 的文件等资源缺失除外；或明确指向该会话的“unknown session”“session not found”“session has expired”“session does not exist”“no such session”“Session is missing from storage”等，该说法须在句末、后接会话 ID 或说明查找位置；“Session is missing a required token”“Unknown session attribute”“No such session attribute”这类参数或属性错误不算，含糊错误一律保留原会话）时回退到新会话，回退的新会话未能打开而重试时仍记录原会话来源；临时服务错误等其他恢复失败以非零退出码报出原因，可对同一提交重试复查，或加 `--fresh`。`--fresh` 新开的会话在启动记录和线程的 `launch.fresh_from` 中保留来源启动与会话 ID；研究复查恢复失败时仍按原语义回退到新会话，并同样记录来源。

`tp thread prompt <slug> <id> --request-id ID --text TEXT --json` 返回该请求 ID 的投递记录；投递键属于线程，正常 `restart` 后沿用，重试相同内容返回原记录，同一 ID 配不同内容报错。`tp thread delivery <slug> <id> [--request-id ID] --json` 查询记录，状态为 `queued`（排队）、`delivering`（执行进程已领取并先落盘，正交给 ACP）、`accepted`（客户端已接收）、`uncertain`（执行进程在交付后、记账前退出且记录中找不到回复，待核对）或 `failed`（确定未送达）；整轮结束另记在 `completed`（`stopReason` 或 `error`）。执行进程退出后按 `events.jsonl` 中同一请求的回复对账：有回复即恢复为已接收及其结果。完整日志能确认未交给 ACP 时记为 `failed`。已发送但无回复，或者日志不足以判断时记为 `uncertain`，需人工核对。TP 不会自动重发。客户端声明支持插话时，轮次进行中的追问以 `_session/steering` 投递，代理确认注入才算接收；未被接收的插话在本轮结束后作为普通消息发送；不支持插话时 `tp thread prompt` 直接报错。

`tp thread events <slug> <id> [--cursor CURSOR] --json` 与 `tp thread attach … --cursor CURSOR` 按游标补读执行事件：游标为 `<launchId>:<seq>`，返回其后按序的事件和新游标。游标来自较早的启动（`reset.reason: "launch"`，先给出新的 `launchId`）或游标序号越过最新事件、早于保留范围（`reset.reason: "stale"`，`events.jsonl` 超过 8 MiB 时只保留较新的一半）时，返回完整快照（线程状态与报告）、当前启动保留的全部事件和新游标；旧启动的迟到事件不会混入新启动。

无前端附着时，Worker 的权限审批和结构化提问（ACP 表单 `elicitation/create`）保持待处理，记录在启动目录的 `interactions/` 下。启动处于 `blocked` 时，各入口会列出同一批仍可回答的请求，包括交互 ID、选项或表单约束。JSON 路径分别是 `tp board <slug> --json` 的 `threads[i].live.interactions` 与 `coordinator.interactions`，`tp thread show <slug> <id> --json` 的 `live.interactions`，以及 `tp thread attach <slug> <id> --json` 的 `thread.live.interactions`。协调员附着回执使用根级 `interactions`。运行已结束或失联时，这些路径不会再列出待决请求。用 `tp interaction answer <slug> <interaction-id> --option ID` 或 `--text TEXT`（单字段表单直接填值，多字段传 JSON 对象）作答。回答在项目写锁内提交，遵循旧根锁协议，并按请求给出的选项和 ACP v1 表单约束（类型、可选值、必填、`minimum`/`maximum`、长度、`pattern`、`format`（实际公历日期、RFC 3339 必带时区）、按十进制精确计算的 `multipleOf`、选项数量等）校验；只把选中的选项或校验后的字段交给 Agent，不扩大 Worker 的宿主文件或终端访问。第一个决定生效且不再改变，其他连接迟到的原生答复不会再送达 Agent；重复相同决定返回原结果，相反决定、已取消、已过期、其他启动及其他项目的交互 ID 返回明确错误。执行进程对 Agent 输入的写入成功完成后才记为 `answered`，写入失败（例如 Agent 已关闭输入，`EPIPE`）记为 `failed`；Agent 先撤回请求或该轮已被中断时记为 `withdrawn`；已停止轮次在途的新请求立即答复 cancelled，不再挂起；执行进程在交付前消失时，重试与 `tp interaction show <slug> <interaction-id>` 报告 `uncertain`。`tp thread stop <slug> <id> [--turn TURN]` 只中断当前活动轮次（或仅中断指定轮次，不匹配时不做任何事并报错）：受理时即把该轮未决请求记为已取消，执行进程先发 `session/cancel` 再答复 cancelled，绝不再向该轮发出批准；断开连接不会取消，下一条消息继续使用原会话。

恢复已核实的 worktree 时，detached HEAD 可以留在当前提交，工作区改动随原会话保留。单独恢复时仍可用 `tp open <slug>` 或 `tp thread restart <slug> <id>`。这两个命令的 `--fresh` 会新开对话。远程主机、OVNFS 和 Paseo 历史会话接管属于后续阶段。

### 迁移旧项目

旧版项目的 `.state/project.json` 只有 `backend: "tern"`，IDE、发布和 Docker 授权靠仓库目录名推断。迁移按数据根进行，建议先用复制出的隔离数据根演练：

- `tp migrate preview [<slug> ...] [--json]` 只读文件，不改数据、不启动进程。它列出外来目录、旧项目准备写入的 `repos.id`、`[[resources]]` 和 `[[workflows]]`、同名仓库等阻塞项、Tern 端点差异、线程 ID 与工作树/PR/报告/Library 路径、每个启动按 `queued`/`delivering`/`uncertain`/`failed`/`accepted` 统计的回执和不明文件，以及仍需原 Tern 桥承载的活跃启动与待决审批（留给活跃交接）。
- `tp migrate apply [<slug> ...] [--json]` 可以在 ticker 停止时执行。如果有常驻 ticker，其项目格式必须与当前版本一致。每个项目先核对旧规则与新声明给出的授权指纹完全一致，再在 `.state/migration/` 留存原文件快照和步骤记录，追加声明、把端点写入 `.state/tern.json`，最后写入 `owner`/`schemaVersion: 2` 并去掉 `backend`。旧版 TP 不再打开迁移后的项目。中断后重跑会接着完成，不会重复追加：登记尚未写成 v2 时，重跑先核对现场（见下条）；登记已写成 v2、只差账本收尾时（`migrate-after-registration`），重跑直接补完账本，期间新版写入的改动保留，之后的回滚仍会因这些改动而拒绝。历史启动目录 `.state/panes/` 原样保留，不会重新投递引导消息。有阻塞项的项目保持原样。若预览的 `frontend.planned` 有值，根 `config.json` 的 `defaults.frontend` 会先单独写入，即使后面的项目被阻塞。自动化读取 `projects[].outcome` 区分 `migrated`、`blocked`、`error` 等结果。逐项目结果只有 `error` 会使 CLI 返回非零。
- `tp migrate rollback <slug>` 校验快照后恢复原文件。迁移在写任何登记文件之前，就把每个文件的快照指纹和计划写入的内容及指纹记入 `.state/migration/record.json`；`apply` 重跑和 `rollback` 在改动任何文件前都核对现场：每个文件只能是原快照或迁移计划写入的内容，出现第三种内容（例如迁移中断后用 `tp set` 改过 `goal`）就拒绝并保留该改动。下列任一情况也拒绝回滚、登记逐字节不变，并列出待对账对象：迁移后新建了 `.state/runs/` 启动；任一启动（含旧窗格 `.state/panes/`）出现快照之后新增的排队、投递回执或交互记录（例如 `tp coordinator prompt` 排进旧启动的消息、旧窗格中兼容执行进程记下的待决审批）；仍有启动持有启动锁且处于 `starting`/`working`/`blocked`。回滚中途中断时可直接重跑：每个文件只要是迁移写入的内容或原快照即可继续。
- `apply` 拿到数据根锁后会再次检查 `.legacy-writers`，等锁期间有人运行 `tp legacy-writers on` 也不会迁移。`tp legacy-writers on|off` 可在尚未创建的数据根上直接运行。

#### 活跃旧启动交接

迁移项目登记时保留正在运行的旧启动。数据根的前端偏好按 `frontend.planned` 单独处理。`tp migrate preview` 的 `handoff` 列出协调员和未结案、未暂挂线程中仍由 Tern 窗格承载的旧启动（`ui: "acp"`）及其状态。按状态分批处理，任何一步都不会让同一会话出现两个执行者：

| 旧启动状态 | 做法 | 结果 |
|---|---|---|
| `working`（轮次进行中） | 等本轮结束，或 `tp thread stop <slug> <id>` 只中断当前轮次 | 仍走原通道，`thread restart` 不新建启动 |
| `blocked`（等待审批或提问） | 在 Tern 原卡片或 `tp interaction answer <slug> <interaction-id>` 作答 | 决定交给原执行进程；本轮结束后进入空闲 |
| `idle`，兼容执行进程（`handoff` 中 `executor: "compatible"`） | 线程运行 `tp thread restart <slug> <id>`，协调员运行 `tp open <slug>` | 原执行进程确认空闲后退出并释放启动锁，TP 关闭其窗格，再以原会话 ID 和 `session_config` 启动独立执行进程（`ui: "run"`），未投递消息随之迁移 |
| 仍在运行的 c4df246 执行进程（`executor: "older"`，任意状态） | 在原 Tern 窗格结束或回答本轮，退出该 Agent（或关闭窗格），确认进程退出后再运行同上命令 | 进程未退出前自动交接拒绝、不写关闭请求、不新建启动，原轮次不受影响。需要立即撤销授权时用 `tp thread restart <slug> <id> --revoke`：无论空闲、工作中还是等待回答，都直接结束原执行进程，确认退出后按新授权重建（进行中的轮次随之结束） |
| 已结束（窗格已关、进程已退出） | 同上 | 直接以原会话恢复为独立执行进程 |
| 不明（`uncertain`/`unknown`，或原执行进程未在时限内退出） | 检查该窗格进程，确认退出后重试 | 拒绝交接，报 `Agent stop could not be confirmed` 或 `could not confirm`，不另起执行进程 |

两类旧执行进程能交接的内容不同。兼容执行进程把审批和提问落盘在 `interactions/`，并在 `runtime.json` 记录 `session_config`，交接后均可查、可带上。发布版 c4df246 执行进程只记录 `session` 与 `startup_mode`，没有 `session_config`；它的审批和提问只在内存中、由 Tern 原卡片作答，不写 `interactions/`，`tp interaction show` 查不到，必须在原窗格回答。交接只保证原会话 ID，以及会话自身保存的配置；c4df246 没有记录的历史审批和档位不会出现在交接后的记录里，需要时在交接前于原窗格核对。`tp doctor <slug>` 对每个待交接的旧启动给出执行进程类型和下一步。

交接后的启动可从任一已登记前端接续：`tp thread attach <slug> <id> --frontend cli` 或 `--frontend tern`。原启动目录 `.state/panes/<id>/` 保留其回执、事件和交互记录，`tp interaction show <slug> <interaction-id>` 仍可查到旧请求及其决定。全部交接后 `preview` 的 `handoff` 为空。普通派工、投递、ticker 与回收仍按 TP 本机记录运行。看板可以探测当前宿主，附着和显式结案可以操作已登记视图。Paseo 与 Herdr 提供的是同一启动的附着视图，旧宿主会话仍按上表在原 Tern 窗格交接。

#### 回退手册

按数据状态回退，不要直接换回旧二进制：

1. **尚无新版启动、收据或交互，也无进行中的轮次**（相对于迁移快照没有新增 `.state/runs/` 启动、排队、回执或审批，登记文件未被改动）：停止该根的写入（`tp ticker stop`，关闭可写前端），运行 `tp migrate rollback <slug>`，再用旧版 TP 打开。回退恢复项目的 `PROJECT.md`、`.state/project.json` 和 `.state/tern.json` 快照。若需要恢复迁移前的根偏好，按备份单独核对 `config.json`。不满足回退条件时，`rollback` 会列出原因。
2. **已有新版启动或未决记录**：停止扩大切换范围，留在本版（能读写 `schemaVersion: 2` 的兼容版本）。若仍有旧版 TP 写同一数据根，先运行 `tp legacy-writers on`。用 `tp thread delivery`、`tp interaction show|answer` 和 `tp recover <slug>` 对账：处理待决审批、等投递 `completed` 或明确标记待核对，再结案或交接。全部处理完、旧版全部升级或停止后运行 `tp legacy-writers off`。
3. **旧二进制防覆盖**：c4df246 及更早的 TP 只打开 `backend: "tern"` 的项目，对迁移后的项目报 `belongs to another project backend` 并退出，不写任何文件。它对未迁移的旧项目仍可写，因此混用期间保持 `tp legacy-writers on`。回滚或恢复失败时两侧记录都保留，并给出可见错误。

### Agent 写入目录

新项目把 Agent 写入的项目文件集中在 `projects/<slug>/agent/`。

- `scratch/coordinator/` 和 `scratch/threads/<id>/` 存放草稿、下载、日志和临时测试工作区。文件与运行中的实例解除依赖后即可按任务或线程清理。
- `threads/<id>/` 存放进行中的报告、交付文件和现场保留声明。报告同步到项目 `threads/<id>.md`，交付文件归档到项目 `library/`。确认归档和工作树清理完成后，可以清理该线程的产物目录。
- `records/` 存放任务板 `TASKS.md`、记忆索引 `MEMORY.md` 和 `memory/`。协调员在 `tp context` 中看到实际写入路径。

代码改动使用线程简报指定的工作目录。已有项目可以继续使用原任务板和记忆路径，已有线程按原简报写入报告和交付文件。新派工采用项目的 `agent/` 路径。

## 验证

- `mise exec -- npm run typecheck` 以 `tsconfig.json` 的严格配置运行 `tsc --noEmit`（只允许可擦除的 TypeScript 语法）。
- Paseo UI 使用独立的锁文件。运行 `npm --prefix paseo-plugin ci` 和 `npm --prefix paseo-plugin run typecheck` 验证插件。
- `test/dashboard-contract.test.ts` 使用版本 1 样例检查 Paseo、Herdr、CLI 兼容字段与帮助。Tern 用实机 Luau 加载相同样例。`test/multi-frontend.test.ts` 用模拟宿主 RPC 验证独立版本规则和同一启动的并发与离线隔离。验证范围见[前端契约](docs/frontends.md#json-版本-1)。
- `mise exec -- npm test` 检查项目文件与 CLI 入口，其中 `test/active-handoff.test.ts` 在隔离数据根演练工作中、等待审批、空闲、已结束和未确认退出五类旧启动的交接；用 `git archive c4df246` 导出的真实旧执行进程演练交接竞争（`tp open` 期间原窗格开始新一轮提问也不被打断，退出后才交接）；已有新版启动时的回滚拒绝、`legacy-writers` 开关下的对账和 c4df246 旧二进制的防覆盖（含静止 `runs/` 在内全根逐文件哈希不变）；以及留有视图记录时 ticker 零 Tern 调用。缺少 c4df246 提交时这些用例跳过，导出或解包失败则判失败。`test/legacy-migration.test.ts` 覆盖迁移各阶段中断重跑与回滚，以及新 run、旧启动排队消息、旧窗格待决审批、进行中轮次四种回滚阻塞和早期中断后的改动保护。
- 宿主机一键复跑真实 Tern、Safehouse 与迁移回退验收：`mise exec -- env TP_REAL_TERN=1 node --test test/workflow.test.ts test/real-tern-attach.test.ts test/safehouse.test.ts test/worker-grants.test.ts test/active-handoff.test.ts test/legacy-migration.test.ts`（Safehouse 用例需 macOS 上已安装 `safehouse`，其他平台自动跳过）。
- `mise exec -- npm run test:tern` 用隔离的 Tern daemon（独立 `TERN_CONFIG_DIR`、socket 与数据根）、Tern 内置 Agent 界面和 ACP 模拟器验证：工作中和待审批时关闭窗格并退出 Tern 后 Worker 不中止，CLI 观察、追问并审批；重新附着后视图补齐输出且 `launchId` 不变，`tern new` 回复丢失时仍只记一个视图；原生输入与插话（进行中轮次内注入并完成）；原生审批与 CLI 竞争只生效一次，迟到原生答复被丢弃；四个并发附着只开一个窗格；结案关闭视图及其分屏和画中画，Tern 留下的分屏使结案失败、重试完成。另一例验证 #7 之前由 Tern 窗格承载的旧启动仍可观察、追问和结案。设 `TP_REAL_TERN_EVIDENCE=<file>` 记录各步启动 ID、审批结果与最终报告。
- 本机 Claude Code 与 Codex 的 ACP 会话均已通过初始化验证。
