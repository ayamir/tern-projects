# TP v2 架构

TP 是架在 Claude Code、Codex、Antigravity 等 Coding Agent 之上的编排层。它让多个 Agent 并行工作，把需要人处理的事收拢成少量决定。它面向任何软件、研究或文档项目，自身不含具体项目的规则。

吞吐量来自并行线程和角色分工。注意力由五个机制保护：

- **调度员**处理通知、复审派工等机械步骤。
- **闸门**把派工、合并和其他取舍整理成结构化的决定。
- **专题**记录一件大事分几批、为什么停；进度和合入结果从线程、闸门和 PR 自动得出。
- **Inbox** 归并 PR、CI、完工和阻塞事件。
- **动态与 `library/`** 保存结论和证据，随时可查。

TP 不提供系统级沙箱、项目专用的测试或发布环境，也不做合规审计。

## 四层结构

```mermaid
flowchart LR
    CLI["src/cli<br/>命令入口"] --> Runtime["src/runtime<br/>Agent 进程与节拍器"]
    CLI --> Frontends["src/frontends<br/>CLI 与 Tern"]
    Frontends --> Runtime
    Runtime --> Core["src/core<br/>数据与规则"]
    Frontends --> Core
    Plugin["tern-plugin<br/>看板"] -. 读取 JSON 快照 .-> CLI
```

| 目录 | 职责 |
| --- | --- |
| `src/core/` | 项目、角色、线程、worktree、闸门、专题、Inbox、动态、额度、自检和账本 |
| `src/runtime/` | ACP 会话、独立执行进程、消息队列、协调者、调度员、节拍器、例行任务和通知命令 |
| `src/frontends/` | `FrontendAdapter` 契约、CLI 与 Tern 适配器、看板快照 |
| `src/cli/` | `tp` 命令、执行进程入口、Tern 挂载入口 |
| `prompts/` | 六个角色的通用提示词 |
| `tern-plugin/` | Tern 看板和标签页着色，只读取 CLI 输出的 JSON |

`test/architecture.test.ts` 检查依赖方向、零业务耦合、文件行数和 `class` 白名单。

## 角色

角色只在 `src/core/roles.ts` 定义。看板快照的 `roles` 字段下发这张表，Tern 插件用它给标签页和徽章着色。

| 角色 | 颜色 | 共享标签优先级 | 默认工作区 | 默认静默 |
| --- | --- | ---: | --- | --- |
| 协调者 `coordinator` | 红 | 6 | 项目目录 | 否 |
| 调度员 `dispatcher` | 青 | 5 | 项目目录 | 否 |
| 复审者 `reviewer` | 绿 | 4 | 独立空目录 | 否 |
| 研究者 `researcher` | 紫 | 3 | 有仓库时用 worktree，否则独立目录 | 否 |
| 排查员 `triager` | 黄 | 2 | 独立空目录 | 是 |
| 执行者 `worker` | 蓝 | 1 | Git worktree | 否 |

`--kind` 和 `--base` 可以覆盖默认工作区，`--quiet` 和 `--no-quiet` 可以覆盖静默设置。

## 执行与隔离

Agent 以各客户端自己的 Auto Mode 运行：Claude Code 用 `bypassPermissions`，Codex 用 `agent-full-access`，Antigravity 用 `full-access`。`config.json` 的 `defaults.modes` 或单个档位的 `mode` 可以改。

Auto Mode 意味着 Agent 拥有当前用户的文件和网络权限。TP 用以下方式避免线程互相干扰，它们不是安全边界：

- 每个线程有自己的 worktree 和分支，或独立目录。
- 每次启动有自己的短 `$TMPDIR`，结束时删除。
- 每次启动是独立的执行进程，关闭终端或 Tern 标签不影响它。
- 线程结案时关闭执行进程和视图，再回收 worktree 和 scratch。`cleanup.json` 可以声明保留；仍被其他线程或项目引用的目录不会回收。

启动记录在 `.state/runs/<launchId>/`：启动参数、运行状态、消息队列、事件记录和日志。

## 数据根与项目目录

数据根依次取 `--root`、`TP_ROOT`、`~/tp-projects`。

```text
~/tp-projects/
├── config.json          # 档位、默认模式、默认前端，所有项目共用
└── <slug>/
    ├── project.toml     # 项目配置，可提交到团队仓库
    ├── project.local.toml # 可选的本机覆写，加入 .gitignore
    ├── INSTRUCTIONS.md  # 写给 Agent 的规则
    ├── AGENTS.md        # 告诉在此目录手工打开的 Agent 从哪里开始
    ├── TASKS.md         # 任务板
    ├── memory/          # MEMORY.md 索引和专题
    ├── scripts/         # 项目自己的脚本
    ├── routines/        # 定时提示和经批准的命令
    ├── threads/         # 线程记录；threads/<id>/ 下是任务书、报告和 library/ 证据
    ├── activity/        # 结论、提问和决定
    ├── gates/           # 闸门
    ├── tracks/          # 专题：分批推进的事，首次登记时创建
    ├── inbox/           # 事件，处理后移入 inbox/done/
    ├── uploads/         # 用户提供的只读资料
    ├── ledger.jsonl     # 账本，首次记录时创建
    └── .state/          # 锁、启动记录、视图和 scratch
```

`threads/<id>/` 永久保留，结案不会清理它。复审者空闲时被 `tp thread prompt` 续派，TP 先把当前 `report.md` 复制为同目录的 `report-r<n>.md`，内容相同的不重复保存。

### project.toml

```toml
schema_version = 2
name = "Demo App"
goal = "发布 1.0"
# frontend = "tern"               # 默认取 config.json 的 defaults.frontend
# worktree_root = "/path/to/dir"  # worktree 的父目录，默认建在主仓旁

[profiles]
coordinator = "codex"
# dispatcher = "codex"            # 默认与 coordinator 相同
default_thread = "codex"
allowed_coordinators = []         # 空列表表示不限制
allowed_threads = []

[workflow]
start_threads = "propose"         # propose 先征得同意，auto 直接派工
max_parallel_threads = 10
auto_resolve_days = 7             # 0 表示不自动结案
idle_grace_seconds = 45           # 空闲且无新报告时，多久后提醒停摆；0 表示立即
dispatcher_fresh_after_turns = 40 # 调度员达到此投递次数后在空闲且无积压时换新会话；0 关闭
max_pending_gates = 3             # 看板上待决闸门的提醒阈值
nudge = true                      # 有新事件时唤醒协调者或调度员
mute = false                      # 停发 [notify] 通知
pr_checks = true
# policy_id = "baseline"          # 账本记录上的策略标签：最多 64 个字母、数字、点、下划线或连字符
# branch_owner = "alice"          # 新线程分支的个人前缀，tp set 写入本机文件

[doctor]
memory_max_bytes = 3072
tasks_max_bytes = 8192
rules_max_bytes = 10240           # INSTRUCTIONS.md 和 memory/ 下的专题

[notify]
# command = ["bash", "./scripts/notify.sh"]

[[repos]]
id = "app"                        # 省略时取目录名
path = "/path/to/app"
default_branch = "main"           # 新 worktree 的起点，省略时取主仓当前提交
```

把 `project.local.toml` 加入项目的 `.gitignore`。它可覆写顶层 `worktree_root`、`frontend`，以及 `[profiles]`、`[workflow]`、`[notify]` 的单个键。未写的键沿用共享配置，数组按整个值替换。`schema_version`、`name`、`goal` 和 `[doctor]` 写在共享文件。

本机 `[[repos]]` 替换共享的整个仓库列表。可将仓库全部登记在本机文件，或用顶层 `repos = []` 覆写为空列表。`tp doctor` 会报告本机文件的语法及字段错误。

`branch_owner` 可用 1–32 个小写字母、数字、`-` 或 `_`，首字符须为字母或数字。`tp set <slug> branch_owner alice` 创建或更新本机文件的 `[workflow]`，新分支格式为 `tp-alice-<项目>-t-xxxx[-标题]`。

`tp set <slug> branch_owner ""` 在本机写入空串，覆盖共享文件中已有的前缀，恢复 `tp-<项目>-t-xxxx[-标题]`。从本机文件删除这个键后，重新继承共享值。两个文件都省略此键时，同样使用原分支格式。

其余 `tp set <slug> KEY VALUE` 命令修改当前提供该键的文件。`repos.*` 修改当前提供列表的文件。没有本机覆写的键或列表写入 `project.toml`。键名如下，`[notify]` 直接编辑文件。

| 位置 | `tp set` 键名 |
| --- | --- |
| 顶层 | `name`、`goal`、`frontend`、`worktree_root` |
| `[profiles]` | `coordinator_profile`、`dispatcher_profile`、`thread_profile`、`coordinator_profiles`、`thread_profiles` |
| `[workflow]`、`[doctor]` | 与文件中的键名相同 |
| `[[repos]]` | `repos.add PATH`、`repos.remove PATH`、`repos.replace OLD NEW` |

### config.json

```json
{
  "profiles": {
    "worker": { "provider": "claude/claude-opus-5-6[1m]", "thinking": "high", "description": "复杂任务" },
    "reviewer": { "provider": "codex/gpt-6.3-astra", "thinking": "high" }
  },
  "defaults": { "frontend": "tern", "thread_profile": "worker" }
}
```

`codex`、`claude` 和 `antigravity` 三个内建档位始终可用，模型取客户端自己的默认值。`tp init` 首次使用一个数据根时创建此文件，Tern 可用就设为默认前端，否则用 CLI。

## 事件与通知

`tp ticker start` 启动节拍器。它约每 15 秒检查一次各项目，同步报告，每两分钟查询一次 PR，把变化写入 Inbox，并在协调者或调度员空闲时唤醒它们。

启用 `nudge` 时，无 PR 的调研完工及外部通过 `tp activity ask` 写入的新问题等协调者空闲时直达协调者。调研报告送达后会确认该版本并结清对应的 Inbox 通知，线程继续保留。

推进中的专题里，带 `--after` 的普通批次在全部前置批次完成并且自己可启动时，节拍器写入 `batch-ready`。通知包含专题、后继批次和前置批次的合入链接，按批次与前置完成记录去重。协调者已有会话时，`batch-ready` 和 `stage-ready` 都等协调者空闲后直接送达，收到投递回执后归档。协调者按项目规则安排后续启动。

调度员启用时接收其余 Inbox 通知。`dispatcher_fresh_after_turns` 按当前会话已完成的非启动投递计数，调度员空闲且没有积压时才开启新会话。

非静默线程停下却没有新报告时，节拍器写 `stopped without report`。进程已退出时立即写；进程仍在、只是空闲时，先等 `idle_grace_seconds`，期间开始新一轮或交付报告则不提醒。需要结束本轮、等后台任务回调的线程，用 `tp report --waiting [--waiting-seconds N]` 声明等待（默认 900 秒，最长 3600），到期仍无报告才提醒。声明只对当前 launch 有效，之后不带 `--waiting` 的上报或新一轮会撤销它。

`[notify] command` 在出现新闸门或新自检告警时执行，工作目录是项目目录，标准输入是一行 JSON：

```json
{ "v": 1, "ts": "…", "project": "demo", "name": "Demo App", "gates": [], "alerts": [] }
```

`gates` 是新的待决闸门，`alerts` 是 `tp doctor` 的新告警。每条只通知一次，问题解决后再次出现会重新通知。命令须在 10 秒内结束；失败后至少隔 5 分钟重试。该命令随项目配置执行，不经过例行命令的批准步骤。

`tp doctor <slug>` 检查仓库目录、档位与额度池、任务关联的线程、文档链接和文档大小，不调用模型，也不改文件。

## 账本与外部观察者

内核把客观事实追加到 `<project>/ledger.jsonl`，每行一条：

```json
{ "v": 1, "ts": "…", "project": "demo", "event": "turn.completed", "threadId": "t-0001", "launchId": "…", "policyId": "…", "data": {} }
```

| 事件 | `data` |
| --- | --- |
| `thread.started` | `role`、`profile`、`agent`、`model`、`repo`、`title`、`base`、`reviews` |
| `turn.completed` | `profile`、`agent`、`model`、`durationMs`、`stopReason`、`error`、`usage`（`inputTokens`、`outputTokens`、`cachedTokens`、`costUsd`） |
| `thread.reworked` | `round`、`profile`、`model`、`reason` |
| `review.verdict` | `thread`、`pr`、`round`、`verdict`（`PASS` 或 `BLOCK`）、`score`、`counts`（`p0`、`p1`、`p2`、`p3`）、`head`、`reportHash` |
| `gate.resolved` | `gateId`、`kind`、`decision`、`waitMs` |
| `thread.resolved` | `role`、`profile`、`model`、`totalDurationMs`、`reworkCount`、`prMerged`、`pr`、`reviews` |

线程事件和协调者、调度员的 `turn.completed` 带 `launchId`，对应的完整记录是 `.state/runs/<launchId>/events.jsonl`。它至少保留 14 天，之后 `tp gc` 可能清理已结案线程的旧记录。

- `base` 是 worktree 起点的提交。
- `pr` 是线程自己的 PR，节拍器还没跟进时取自报告首行。
- `prMerged` 是结案时的合并状态。缓存里的 PR 还没到合并或关闭时，`tp thread resolve` 先向 GitHub 查一次，查到后同步写回线程记录；PR 的分支和仓库须与线程一致。查不到就记 `null`。
- `reviews` 是线程复审的 PR。派工时没给 `--reviews` 的，在 `thread.resolved` 里取自报告的 `Reviewed-PR:` 行。Worker 的 `pr` 等于 Reviewer 的 `reviews`，两者由此配对。

- `reason` 是续派原因。`tp thread prompt --reason` 可取 `review-block`、`rebase`、`stall`、`user`、`sync`、`quota`，不传时记 `prompt`。重启和复查记 `restart`、`recheck`。
- `review.verdict` 在复审者结束一轮后写入，由节拍器、下一次续派或结案触发，内容取自 `report.md` 开头的结论行，`APPROVE` 记为 `PASS`。没有明确判词就不写。结论没写 `R<n>` 时，先用这份报告已登记的轮次，再按已有的 `report-r<n>.md` 推算。报告没给出的分数、计数和 head 记 `null`。引用、表格、代码块和进度描述不算判词，分行重复列出历轮结论时取最新一轮，同一行并列多轮判词或仍有冲突就不写。引用、代码块和写明属于其他轮次的 head 也不采用。
- 同一线程、轮次和报告（`reportHash`，SHA-256）只记一次，去重依据存在线程记录里。同一轮的报告改过后会再记一条，以最后一条为准。账本写入失败时不留去重标记，下次触发会重试。漏记时用 `tp review record` 补，写入失败会报错。补记的轮次找不到对应报告时，须给出 `--verdict`，`reportHash` 记空文本的 SHA-256。

这些字段和事件是后来增加的，仍是 `v: 1`。较早的记录没有它们，读取时按缺省处理。

上游没有提供的数值记为 `null`，例如 Codex 不上报费用。会话费用是累计值，某一轮没有上报时，它的费用计入下一次上报的那一轮。`meta` 是可选的附加字段。

三方各司其职：

1. **内核记账。** 只追加写入。写入失败不影响任何操作。内核不读取账本，不分析，也不推荐。
2. **带外观察者只读。** 统计脚本、离线评估或决策模型读取账本，按自己的节奏运行，不进入内核进程。
3. **策略经闸门回流。** 观察者用 `tp gate add` 提出选档、派工或规则调整，由用户决定。采纳后通过 `tp set`、`config.json` 或 `INSTRUCTIONS.md` 生效。

实验某个策略时，用 `tp set <slug> policy_id <id>` 给项目打标签（设为空串即清除），此后写入的记录带上 `policyId`，供事后比较不同策略。环境变量 `TP_POLICY_ID` 优先于项目设置。

### 汇总脚本

`scripts/ledger-summary.ts` 是一个现成的带外观察者。它只读项目目录，不写任何文件：

```sh
node scripts/ledger-summary.ts <slug> [--root DIR] [--policy ID] [--since ISO] [--json]
```

`<slug>` 也可以换成项目目录的路径。默认输出 Markdown，`--json` 供 Agent 和脚本使用。内容包括：

- 执行者的合并率、首次复审通过率、真实 R1、返工、平均 token 和耗时，按策略、档位和仓库分组。
- 续派原因分布。
- 各角色、档位和模型的 token、缓存命中率和费用，没有上报的单独计数。
- 闸门的决定和等待时长。
- 返工、报错、token 或耗时偏高的线程，以及它们的任务书、报告和仍保留的 `events.jsonl`。

「真实 R1」取第一位给出第 1 轮判词的复审者，按 `review.verdict` 计算，空复审不计入，旧账本没有这类记录时显示「—」。「首次复审通过率」保留作对照，由事实推算：PR 已合并，且第一个复审线程启动后没有再续派执行者。`--policy` 和 `--since` 按派工时的策略和时间选取整个线程，派工时没有标签的线程归为「未标记」。

## 前端

TP 自带 `cli` 和 `tern` 两个前端。选择顺序是 `--frontend`、项目的 `frontend`、`config.json` 的 `defaults.frontend`、`cli`。

- 显式指定的前端不可用时，命令在派工前失败。
- `tp open`、重启和附着命令在默认前端不可用时退回 CLI。
- 视图和执行相互独立。同一次启动可以同时在 CLI 和 Tern 查看，先提交的审批或回答生效。

新增前端时实现 `src/frontends/types.ts` 的 `FrontendAdapter`，声明支持的操作，并在 `src/cli/views.ts` 登记。

### 看板快照

`tp dashboard [<slug>] --json` 输出 Tern 插件使用的快照，`tp board <slug> --json` 输出完整项目视图。两者都带 `snapshotVersion`，当前为 1。同一版本只增加字段，不改变已有字段的含义。样例见 `test/fixtures/dashboard/`。

## 从 v1 迁移

```sh
node scripts/migrate-v1.ts /path/to/v1/projects/<slug> --root ~/tp-projects
```

脚本只读源目录，把结果写到新的数据根：

- `PROJECT.md` 拆成 `project.toml` 和 `INSTRUCTIONS.md`，退场字段逐项列出。
- `agent/records/`、`agent/threads/` 和 `library/` 归入 `memory/`、`TASKS.md` 和 `threads/`。
- 仍在使用的文档和脚本改用新路径。报告、动态和证据保持原样。
- 每个文件用 SHA-256 核对，结果写入 `migration-report.md`。

迁移后的项目处于归档状态，运行 `tp unarchive <slug>` 之前不会执行任务或清理。正式切换前先停止 v1 的节拍器和 Agent，再重新迁移一次：同一个 worktree 只能由一个数据根管理。
