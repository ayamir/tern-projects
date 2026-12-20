# 前端接入与看板契约

TP 用数据根、项目、owner 和 `launchId` 标识一个启动。owner 是线程 ID、`coordinator` 或 Tern 调度员的 `dispatcher`。独立启动的执行进程持有 Provider 的 ACP 会话，启动记录和 `events.jsonl` 在 `.state/runs/<launchId>/`。各宿主的显示绑定在 `.state/views/<adapter>/<launchId>/<endpointKey>/`。线程和协调员可同时接 CLI、Tern 原生对话、Paseo 终端及原生 ACP、Herdr 受管 pane。调度员通过 `tp dispatcher attach` 挂载到 Tern。每次审批或表单都经过 TP 的项目写锁，互相冲突的决定只有一个可以生效。

## 选择端点

`tp open`、线程启动和重启、协调员重启以及附着命令依次使用 `--frontend ID`、项目 `PROJECT.md` 的 `frontend`、根 `config.json` 的 `defaults.frontend`。用 `tp set billing frontend herdr-local` 选择已登记且启用的前端，用 `tp set billing frontend default` 或传入空字符串恢复继承。新根默认使用 `cli`，有旧 Tern 项目的根延续 Tern 偏好。

`tp open`、重启和附着命令在隐式偏好不可用时可回退到 CLI。`tp thread start` 要求首选前端可用。显式前端不可用时，命令会在派工前失败。启动后开视图失败时，命令会打印重试入口，执行继续。

`tp open <slug> --frontend ID` 先附着协调员，再依次附着由独立 runner 管辖且仍在运行的 open 线程。用 `--coordinator-only` 跳过线程。有 `focus` 能力的前端会在批量附着后返回协调员视图。`--json` 的 `threads` 数组包含每次尝试的 `id`、`launchId`、`state`，以及 `view` 或 `viewError`。单个线程的附着错误会随结果返回，其他线程继续附着。

| 前端 | 版本和端点 | 安装及实际操作 |
| --- | --- | --- |
| CLI | TP 自带，适用于无宿主环境 | `tp open billing --frontend cli`。CLI 可管理启动和审批。`tp view tui billing t-0001` 在当前终端打开共享交互视图。 |
| Tern | 所选 `tern` 可执行文件能通过 `inspect --json` 读取 daemon 的 pane 和 session 清单即通过探测。`version` 来自 `tern --version`。原生对话分别在 `0.9.41` 和 `0.9.54` 上验收。 | `tp dashboard install billing --frontend tern`。常规附着开原生对话，可聚焦、关闭、发消息、插话、审批和 Stop。切换档位通过 TP CLI。结构化表单可在 CLI 或共享 TUI 回答。 |
| Paseo 终端和看板 | 本机 loopback daemon 的正式版本 `>=0.13.2 <0.17.0`。终端和插件能力还取决于 daemon 通告的功能、权限及插件开关。 | `tp dashboard install billing --frontend paseo-local`。看板有 Inbox、活动、额度、审批/表单、输入和 Stop。常规附着开共享 TUI，在 Paseo workspace 的终端列表选中。 |
| Paseo 原生 ACP | 精确版本 `0.13.2` 与 `0.16.2`，并通过 `native_chat`、本机 daemon PID 回执和固定 provider 配置核验。 | `tp frontend install-native paseo-local` 后运行 `tp view native billing t-0001 --frontend paseo-local`。开放文本、历史重放和工具更新。审批、表单、插话和指定轮次 Stop 使用 TP 的看板、TUI 或 CLI。 |
| Herdr | daemon `0.9.5`、协议 `22`，按命名 session 或绝对本机 socket 连接。 | `tp dashboard install billing --frontend herdr-local`。从动作菜单打开 **TP Projects**。可用操作按插件管理和 pane 清单探测决定。受管终端可输入、回答表单、停止轮次、聚焦和分离。 |

Paseo 与 Herdr 的登记示例见 [README](../README.md)。Tern 按字段依次读取项目 `.state/tern.json`、旧 `.state/project.json`、所选前端设置与平台默认值。登记多个 Tern 实例时，可给每个实例指定 `socket` 和 `config_dir`。一次 `tp dashboard --json` 共享同一登记端点的探测结果，Tern 的项目专属端点照常独立探测。`tp frontend list --json` 的 `operations` 记录探测通过的操作，`nativeChat` 细分通过门禁的原生子能力。不可用的端点返回空操作列表和 `reason`，Paseo 终端可用而原生门禁关闭时另有 `nativeChatError`。

## 对同一次启动操作

```sh
tp thread attach billing t-0001 --frontend tern
tp thread attach billing t-0001 --frontend paseo-local
tp view native billing t-0001 --frontend paseo-local
tp thread attach billing t-0001 --frontend herdr-local
tp view list billing t-0001 --json
```

协调员使用 `tp coordinator attach billing --frontend ID`。要核对启动，请从 `tp thread show billing t-0001 --frontend cli --json` 取 `launch.id`。关闭其中一个端点的视图可以用 `tp view close billing t-0001 --frontend ID --launch-id ID`。离线的 Herdr 命名 session 仍能返回按 frontend ID 与已记 session 匹配的登记绑定。`view close` 需要宿主在线确认关闭。全部宿主离线时，用 CLI 观察、追问或处理审批，ticker 继续同步报告、Inbox、PR 跟进和例行工作。旧版 Tern 窗格内仍在执行的启动需先完成[旧启动交接](../README.md#活跃旧启动交接)。

`tp coordinator restart billing [--profile NAME] [--fresh] [--frontend ID] [--json]` 由旧 runner 最后确认空闲并退出，再用独立 runner 恢复原 ACP 会话及配置，随后附着所选前端。轮次执行中或等待回应时，命令会拒绝重启。传入 `--fresh` 或改用另一个允许的 profile 会新开会话。

### 共享对话 TUI

`tp view tui billing t-0001` 可在当前终端打开与 Herdr、Paseo 终端共用的界面。`/tools` 展开或折叠当前视图中的工具详情，`/thoughts` 切换思考内容。计划随会话更新。输入区和待决审批独立于对话。按 `Alt+↑` / `Alt+↓` 或 `PgUp` / `PgDn` 翻看历史，加按 `Shift` 翻看长审批。若翻页键被宿主占用，可分别通过 `/history up|down` 和 `/approvals up|down` 翻页。`/cursor` 显示续读游标，超出保留范围时会提示并重放保留的事件。

TTY 默认使用支持同步输出的备用屏。通过环境变量 `TP_TUI_RENDERER=classic` 启用主屏渲染，可用宿主的终端滚动历史。非 TTY 使用无 ANSI 的纯文本。`/quit`、空输入上的 Ctrl+D 和 Ctrl+C 分离当前视图。只有显式 `/stop` 请求中断所观察到的轮次。

### Herdr Workspace 和看板

Herdr 前端接受命名 `session` 或绝对本机 `socket`。`workspace_mode` 可设为 `"project"` 或 `"shared"`。`"shared"` 与省略该字段的行为一致。设置 `workspace` 时固定新标签页的 Workspace ID，否则使用 Herdr 当前 Workspace。`"project"` 与显式 `workspace` 互斥。

项目模式为协调员使用以项目目录为根的 Home Space，`tab` 线程在这里各自使用标签页。`worktree` 和 `checkout` 线程各有一个 Space，Herdr 从启动的工作目录显示分支和 Git 状态。Spaces 按项目 slug 排列，每块先显示 Home，再按线程 ID 显示活跃线程，其他 Space 按原顺序跟在后面。Home 默认名称带标记 `U+2800`，供 Herdr 卡片规则识别。线程 Space 使用截短的 `t-xxxx · 标题`。TP 保留用户设置的名称和已有视图，关闭原视图后重新附着时按当前项目模式选取 Space。

TP 确认视图挂载后，最多等待约 1.5 秒，让本次新建且未经操作的初始 shell 完成启动。核实空闲后关闭该初始窗格。关闭 TP 视图后，TP 在归属校验通过且 Space 为空或只剩可验证的初始空闲 shell 时回收线程 Space。有额外窗格、前台或后台任务、Agent，或无法核实现场时保留 Space。线程结案和 `tp gc` 会检查已分离视图留下的映射。GC 的 `herdr_workspaces` 项列出预览、回收或保留结果。

Home 映射记录在 `.state/herdr-workspaces/<endpointKey>.json`，线程映射记录在同目录的 `<endpointKey>.<threadId>.json`。旧 Home 的映射和初始 shell 目录可继续使用。复用前会核对服务实例、Workspace 元数据和归属。Herdr 重启后，TP 会为再次附着创建新 Space，恢复出来的旧 Space 由用户按需关闭。

Workspace 创建回执丢失时，TP 用持久化 nonce 核对临时标签。宽限期内保留创建意图。30 秒后重新 attach，只有成功取得清单且找不到候选时才会换 nonce 重建。多个候选或清单查询失败时继续保留原意图，错误提示会列出临时标签和映射文件路径。

**TP Projects** 在最近一次安装指定的数据根内匹配项目。打开时优先采用触发动作的 Workspace，再检查弹窗上下文，最后查看当前 Herdr 服务的焦点。无匹配或查询失败时显示默认项目，并分别提示原因。安装时指定的项目及弹窗内按 `p` 选定的项目优先。审批、输入和其他浮层或命令执行期间，弹窗保持原项目，提交沿用打开操作时的启动和请求标识。

Herdr 原生 **Agents** 面板按项目排列，项目显示名位于每组首行，后面是按紧急度排列的 `t-xxxx · 标题`。状态来自 TP 的执行记录。Herdr 的 `done` 表示窗格在轮次结束后进入未读空闲，聚焦后显示 `idle`。手动中断或出错的轮次如果回到空闲，也会显示为 `done`。待回应和完成提醒沿用 Herdr 的 `ui.toast` 和 `ui.sound` 设置。关闭窗格会移除面板条目，TP 执行进程与其他前端视图可以继续运行。

运行 `tp dashboard install --frontend herdr-local --configure-sidebar` 可为 **Spaces** 与 **Agents** 的项目头启用粗体，并为 Agents 显示 `review · PR #42` 等状态副行。TP 验证配置，备份原文件到 `.tp-backup` 后原子更新，再请选中的 Herdr 服务重载。普通安装保留原有配置。Herdr 0.9.5 的命名 session 共用所在配置目录的 `config.toml`。若服务由 `HERDR_CONFIG_PATH` 启动，或通过自定义 socket 运行在另一配置目录，请在安装命令环境中指定服务实际使用的绝对配置路径。

`--launch-id` 把 `prompt`、`stop` 和 `interaction answer` 限定在已观察到的启动。特定轮次的中断另带 `--turn TURN`。`tp view close` 分离视图，`tp thread stop` 中断轮次，`tp thread resolve` 结束整个线程并归档。项目级 `tp gc billing --dry-run --json` 预览历史 run 和视图目录的回收。GC 根据归档归属、14 天保留期、退出证据、锁、挂载与引用检查历史 run。早期 GC 留下的视图目录在确认没有 run 或当前启动引用并通过路径与锁检查后也可回收。Tern 端点键更新时移除旧 `view.json`，供原窗格使用的 `.view.lock` 和 `tern/settings.json` 随 run 到期后回收。宿主窗格由 `view close` 或宿主操作处理。

## JSON 版本 1

| 读取命令 | 兼容字段与取值路径 |
| --- | --- |
| `tp board billing --json` | 根级 `snapshotVersion`、`settings`、`status`、`activity`、`inbox`。线程审批位于 `threads[i].live.interactions`，协调员审批位于 `coordinator.interactions`。视图位于同级 `views`，Tern 历史字段为 `block`。有视图错误时返回 `viewErrors`，Tern 旧兼容入口为 `ternError`。 |
| `tp context billing --json` | 同一组项目字段及可选的 `pendingGates`。未启用调度员时，上下文为非完成通知记录已读回执。 |
| `tp thread show billing t-0001 --json` | `live.interactions`、`report`、`grant_status`。 |
| `tp thread attach billing t-0001 --frontend cli --json` | `thread.live.interactions` 和根级 `report`。`tp coordinator attach billing --frontend cli --json` 的待决请求在根级 `interactions`。 |
| `tp dashboard billing --json` | 三端共用的 `{ snapshotVersion, project, updated }`。省略项目时返回 `projects` 列表。已登记的调度员在可选的 `project.dispatcher` 中提供 `enabled`、`profile`、`state` 和选定 Tern 端点的 `block`。 |
| `tp quota --json` | 三端按需读取 `{ snapshotVersion, sources, updated }`。`sources[].subscriptions[].windows` 包含剩余百分比、重置时间或不限量标记。Provider 读取失败时保留对应来源的 `error`。 |

看板保留 `project.threads` 的未结案列表。`resolvedThreads` 提供既有的结案线程浏览。概览的待决审批是 `project.threads[i].interactions` 和 `project.coordinator.interactions`，用于识别请求。回答前读取当前启动的详情。`views` 列出 `adapter`、`frontendId`、`endpointKey`、`viewId` 和 `kind`（`terminal` 或 `native-chat`）。`project.frontends` 报告逐端点探测结果，`project.viewErrors` 用 `adapter`、可解析的 `frontendId`/`endpointKey` 和 `message` 标记视图查询故障。`warning` 保留旧插件使用的 Tern 或协调员诊断。`dashboard --frontend TERN_ID` 只选择兼容 `block` 所属的端点，跨端视图和探测状态仍可读。

`snapshotVersion` 约束公共 JSON 的语义。版本 1 允许增加字段，历史未标版本的看板与额度包按版本 1 解析。项目登记用独立的 `schemaVersion`。新增或修改字段时，用同一份 [JSON 样例](../test/fixtures/dashboard/v1.json) 跑 Paseo RPC、Herdr 终端投影和 Tern 的 Luau 解析。配置探测与视图观察应容忍单端不可达。执行模块继续只依赖启动和投递记录。

`npm test` 中的三宿主用例使用模拟宿主 RPC 与真实 TP runner、桥接和共享 TUI。`npm run test:tern` 另外运行本机 Tern daemon、原生 ACP 界面和 Luau 插件。Provider 由测试模拟器驱动。
