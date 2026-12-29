<div align="center">

[English](README.md) | 简体中文

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-zh-dark.svg">
  <img src="docs/assets/banner-zh-light.svg" width="900" alt="TP · Tern Project，Coding Agent 的并行编排层">
</picture>

![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity-8250df?style=flat-square)
![Frontends](https://img.shields.io/badge/Frontends-Tern%20Dashboard%20%C2%B7%20CLI-0e7490?style=flat-square)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2024-1a7f37?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-0969da?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-59636e?style=flat-square)](LICENSE)

**最大化并发度，最小化注意力损耗。**

TP 让多个 Coding Agent 在同一个项目里并行工作：你和协调者对话，它把任务派给各自独立的线程。<br>
需要你决定的事会变成闸门，其余进展自动汇总到看板，适用于任何软件、研究或文档项目。

[快速上手](#3-分钟快速上手) · [工作方式](#工作方式) · [核心能力](#核心能力) · [命令速查](#命令速查) · [架构文档](docs/v2-architecture.md)

</div>

## 60 秒核心演示

https://github.com/user-attachments/assets/f58d43e2-66fa-4484-9046-9f36be198439

<p align="center"><sub>动画演示，内容为虚构项目，1080p，无声</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-overview-zh-dark.png">
  <img src="docs/assets/board-overview-zh-light.png" alt="Tern 看板概览页：两张待我决策的闸门卡，下方是按更新时间倒序的未结案线程表">
</picture>

<p align="center"><sub><b>概览</b>：先看待你决策的闸门，再看每条线程的角色、状态、进度和 PR</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tracks-zh-dark.png">
  <img src="docs/assets/board-tracks-zh-light.png" alt="Tern 看板专题页：等你拍板、推进中、已搁置和已收官的专题，以及批次表">
</picture>

<p align="center"><sub><b>专题</b>：一件大事分几批、做到哪、在等什么（图中为虚构的演示项目）</sub></p>

## 工作方式

```mermaid
flowchart TB
    You(["你"]) <-->|"对话"| Coordinator["Coordinator<br/>协调者"]
    You <-->|"拍板"| Gates{{"Gates<br/>闸门"}}
    Coordinator -->|"提请决定"| Gates
    Coordinator -->|"派工"| Threads
    subgraph Threads["并行线程"]
        direction LR
        Worker["Worker<br/>执行者"] ~~~ Reviewer["Reviewer<br/>复审者"] ~~~ Researcher["Researcher<br/>研究者"] ~~~ Triager["Triager<br/>排查员"]
    end
    Dispatcher["Dispatcher<br/>调度员"] -->|"提请合并"| Gates
    Dispatcher -->|"复审与返工"| Threads
    Threads -->|"报告与 PR"| Ticker["Ticker<br/>节拍器"]
    Ticker -->|"唤醒"| Dispatcher
    Threads -.->|"进度"| Tracks[("Tracks<br/>专题")]
    Threads -.->|"事实"| Ledger[("Ledger<br/>账本")]
```

闸门的状态和决定也会进入专题与账本。调度员遇到规格分歧时转交协调者。

| 角色 | 标签颜色 | 职责 | 默认工作区 |
| --- | --- | --- | --- |
| 协调者 `coordinator` | 红 | 和你对话，拆任务、派工、汇报 | 项目目录 |
| 调度员 `dispatcher` | 青 | 在后台处理通知、派复审、续派返工 | 项目目录 |
| 执行者 `worker` | 蓝 | 完成任务，交付报告和 PR | 指定仓库时默认使用独立 worktree 和分支 |
| 复审者 `reviewer` | 绿 | 独立复审 PR | 独立空目录 |
| 研究者 `researcher` | 紫 | 调研、设计和原型 | 指定仓库时默认使用独立 worktree 和分支 |
| 排查员 `triager` | 黄 | 常驻排查问题，默认静默 | 独立空目录 |

调度员可选。不启动时，节拍器直接唤醒协调者。

## 核心能力

### 多模型并行，按额度选档

- 指定仓库时，执行者和研究者默认使用独立 worktree 和分支，多项任务可以同时推进。
- Claude Code、Codex 和 Antigravity 可以在一个项目里混用。档位（profile）决定客户端、模型和思考强度。
- `tp quota --json` 读取各订阅的剩余额度，`tp profile choose` 从你给出的候选档位里选额度更充裕的一个。

### 注意力只花在决定上

- **闸门**把派工、合并和其他取舍整理成卡片，写明行为变化、架构影响和风险。
- **专题**跟踪分多批推进的事。批次进度、复审、闸门和合入结果自动得出，不用手工更新。
- 看板「专题」页把等你拍板的排在最前，可以直接打开原型和报告，或跳到对应线程。

### Tern 看板与 CLI 双前端

- 线程表默认按更新时间倒序，点击「线程」「状态」「更新时间」列头可切换排序。
- 角色徽章与 Tern 标签页同色，点击线程即可跳到它的会话。
- 没有 Tern 也能完成全部流程：对话、派工、审批和查看进展都有对应命令。
- 线程独立于界面运行，关闭终端或标签页不会中断。

### 后台静默调度

- 节拍器跟踪报告和 PR，有新事件时唤醒调度员或协调者。
- 调度员为 PR 安排不同模型家族的独立复审。复审未通过且问题在原任务范围内时，续派原线程返工。
- 空闲线程有宽限期（默认 45 秒）。等后台任务的线程用 `tp report --waiting` 声明，避免被误报停摆。

### 精简上下文，持续复盘

- `tp context --active` 把已结案线程折叠成一行，减少每轮刷新占用的上下文。
- `ledger.jsonl` 记录派工、用量、返工、闸门决定和结案。内核只写入，不分析。
- 用 `policy_id` 给不同策略打标签，再用 `scripts/ledger-summary.ts` 比较合并率、返工、token 和耗时。
- `routines/` 按计划触发提示或经你批准的命令，可用来定期复盘。

## 安装

需要 [mise](https://mise.jdx.dev)、Git、Perl、`gh`，以及至少一个已登录的 Agent 客户端。跟进 GitHub PR 时 `gh` 也要登录。

下面的示例默认使用 Codex。只用 Claude 时，把最后一行换成 `tp doctor --profile claude`；只用 Antigravity 时，换成 `tp doctor --profile antigravity`。

```sh
git clone https://github.com/ayamir/tern-projects.git
cd tern-projects
mise install
mise exec -- npm ci
ln -s "$PWD/bin/tp" ~/.local/bin/tp
tp doctor
```

> [!WARNING]
> **TP 不是沙箱。** Agent 默认以各客户端的 Auto Mode 运行，拥有你的文件和网络权限。独立 worktree 只能避免线程互相干扰，不能限制 Agent 访问其他文件。请只在你信任的仓库和机器上使用。

## 3 分钟快速上手

**1. 新建项目**

```sh
tp init demo-app --goal '发布 1.0' --repo ~/dev/demo-app
```

项目创建在 `~/tp-projects/demo-app`，数据根可以用 `--root` 或 `TP_ROOT` 更换。

上面的命令让协调者和执行线程默认使用 Codex。只用 Claude 时改用下面这条，只用 Antigravity 时再把两处 `claude` 换成 `antigravity`：

```sh
tp init demo-app --goal '发布 1.0' --repo ~/dev/demo-app --coordinator-profile claude --thread-profile claude
```

在 `INSTRUCTIONS.md` 写下给 Agent 的规则，例如验证方式和发布要求。模型档位写在 `~/tp-projects/config.json`，不写就用客户端的默认模型。

**2. 安装 Tern 看板**（只用 CLI 时跳过）

```sh
tp dashboard install demo-app --frontend tern
```

- **手机端**：连接宿主后，在命令面板搜索「TP 项目看板」。从工作树或主目录打开时，依次选择当前活跃项目、安装时指定的项目或唯一登记的项目。
- **项目会话**：运行看板窗口插件的 Tern 会话进入 TP 项目时，会在后台添加看板标签页，不抢焦点。手机连接同一宿主会话后可以直接切过去。手动关闭后，可用「在当前会话打开 TP 看板」恢复。
- **桌面端**：浮窗入口保留，名称是「TP 项目看板（浮窗）」。

**3. 启动协调者**

```sh
tp open demo-app
```

它同时启动节拍器。首次使用数据根时，如果 Tern 正在运行，默认前端是 Tern，否则是 CLI。在 Tern 里直接和协调者对话，从命令面板打开「TP 项目看板」；使用 CLI 时用命令发送消息：

```sh
tp coordinator prompt demo-app --text '找出登录变慢的原因，提出修复方案。'
```

**4. 派工与审批**

新项目默认先征得你同意再派工。协调者提出闸门后，在看板上点「批准」，或者用命令处理：

```sh
tp gate list demo-app
tp gate resolve demo-app g-0001 --action approve
tp board demo-app
```

用命令处理后，告诉协调者继续。想让复审和返工自动流转，再启动调度员：`tp dispatcher start demo-app`。

## 命令速查

`<slug>` 是项目名，`<id>` 是线程编号，例如 `t-0001`。`tp help` 列出全部命令和参数。

**查看进展**

| 目的 | 命令 |
| --- | --- |
| 查看项目看板 | `tp board <slug>` |
| 刷新上下文，折叠已结案线程 | `tp context <slug> --active` |
| 查看线程和报告 | `tp thread show <slug> <id>` |
| 查看结论和提问 | `tp activity list <slug>` |

**派工与跟进**

| 目的 | 命令 |
| --- | --- |
| 派出任务 | `tp thread start <slug> --title TITLE --repo PATH --task-file FILE` |
| 指定角色 | 加 `--role worker\|reviewer\|researcher\|triager` |
| 追加要求 | `tp thread prompt <slug> <id> --text TEXT` |
| 换档并新开会话 | `tp thread restart <slug> <id> --profile NAME --fresh` |
| 打开手工会话 | `tp chat <slug> --repo PATH` |
| 结束线程 | `tp thread resolve <slug> <id>` |

**决定与专题**

| 目的 | 命令 |
| --- | --- |
| 查看待决闸门 | `tp gate list <slug>` |
| 批准、打回或暂缓 | `tp gate resolve <slug> <gate> --action approve\|reject\|defer` |
| 新建专题 | `tp track add <slug> --title TITLE --goal TEXT` |
| 添加批次并绑定线程 | `tp track batch <slug> k-0001/A --title TITLE --thread <id>` |
| 搁置专题 | `tp track shelve <slug> k-0001 --reason TEXT --revisit TEXT` |
| 查看专题 | `tp track list <slug> --all` |

**额度与后台**

| 目的 | 命令 |
| --- | --- |
| 查看订阅额度 | `tp quota --json` |
| 从候选档位里选一个 | `tp profile choose <slug> <name> <name>` |
| 管理调度员 | `tp dispatcher start\|status\|restart\|stop <slug>` |
| 管理节拍器 | `tp ticker start\|status\|stop` |
| 线程声明正在等后台任务 | `tp report --thread <slug>/<id> --percent N --activity TEXT --waiting` |

**维护与复盘**

| 目的 | 命令 |
| --- | --- |
| 检查配置和文档 | `tp doctor <slug>` |
| 预览可清理的内容 | `tp gc <slug> --dry-run` |
| 给当前策略打标签 | `tp set <slug> policy_id baseline` |
| 汇总账本（在本仓库目录运行） | `node scripts/ledger-summary.ts <slug>` |
| 查看和批准例行任务 | `tp routine list <slug>`、`tp routine approve <slug> <name>` |

<details>
<summary><b>目录结构与数据文件</b></summary>

项目数据：

```text
~/tp-projects/
├── config.json          # 模型档位和默认前端，所有项目共用
└── demo-app/
    ├── project.toml     # 项目配置
    ├── INSTRUCTIONS.md  # 写给 Agent 的规则
    ├── TASKS.md         # 任务板
    ├── memory/          # 长期事实和偏好
    ├── routines/        # 例行任务
    ├── threads/         # 线程记录、任务书、报告和证据
    ├── activity/        # 结论、提问和决定
    ├── gates/           # 闸门
    ├── tracks/          # 专题
    ├── inbox/           # 待处理事件
    ├── uploads/         # 你提供的只读资料
    ├── ledger.jsonl     # 账本
    └── .state/          # 运行状态和临时文件
```

本仓库：

```text
src/core/        数据与规则
src/runtime/     Agent 进程、调度员和节拍器
src/frontends/   CLI 与 Tern 适配器
src/cli/         tp 命令
tern-plugin/     Tern 看板插件
prompts/         六个角色的提示词
scripts/         账本汇总与 v1 迁移
```

配置项和字段说明见[架构文档](docs/v2-architecture.md#数据根与项目目录)。

将团队的 `project.toml` 提交到 Git，并在项目的 `.gitignore` 中添加 `/project.local.toml`。
可选的本机文件覆写 `frontend`、`worktree_root` 以及 `[profiles]`、`[workflow]`、`[notify]` 中的单个键。
本机的 `[[repos]]` 整表替换共享仓库列表。用顶层 `repos = []` 清空列表。
`tp set <slug> branch_owner alice` 创建或更新 `project.local.toml`，新分支使用 `tp-alice-<项目>-t-xxxx`。
用 `tp set <slug> branch_owner ""` 恢复原分支格式，即使共享文件已设置个人前缀。
其余 `tp set` 命令编辑当前提供该键或仓库列表的文件。尚未设置的键和列表写入 `project.toml`。

</details>

## 从 v1 迁移

旧项目用下面的命令复制到新数据根，源目录不变。步骤见[架构文档](docs/v2-architecture.md#从-v1-迁移)。

```sh
node scripts/migrate-v1.ts <旧根>/<slug>
```

## 开发

```sh
npm run typecheck && npm test
npm run test:tern   # 需要正在运行的 Tern
```

[架构与配置](docs/v2-architecture.md) · [修改约定](AGENTS.md) · [变更记录](CHANGELOG.md) · [MIT 许可](LICENSE)
