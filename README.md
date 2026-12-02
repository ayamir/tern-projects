# TP（Tern Project）

在 Stencil Tern 的内置 Agent 对话里运行项目协调员和各条任务线程。Tern 提供输入框、模型和模式选择、工具审批及停止按钮。`tp` 负责派工、Git worktree、消息队列、报告、Inbox、PR 跟进和结案。

这个独立 Node.js 项目沿用 [Paseo Projects](https://github.com/ayamir/paseo-projects) 的项目文件约定和本机 Git 工作流，也承继自 [herdr-projects](https://github.com/eliasstravik/herdr-projects)。默认数据目录是本目录的 `projects/`，也可以用 `--root` 或 `TP_ROOT` 指定一个独立根目录。

## 开始

需要运行中的 Stencil Tern、所选 Agent 的本机 CLI 及其登录凭据、Node.js 22 以上、Git、Perl 和 rsync。跟进 GitHub PR 时还需要已登录的 `gh`。`npm ci` 会安装 TP 使用的 ACP 适配器。Tern 的 **Settings › Terminal › Programs › Native program surfaces** 需保持开启。已在 Tern `0.9.41 (efce075)` 上验证。

```sh
npm ci
node bin/tp.mjs doctor
node bin/tp.mjs new billing --name 'Billing' --goal 'Ship invoices' --repo "$HOME/dev/billing"
node bin/tp.mjs open billing
```

在 Tern 的会话切换器中打开 `tp-billing-…`，选中 **Billing · coordinator** 标签页。在底部输入任务，按 Enter 发送，按 Shift+Enter 换行。协调员给出派工提案后，在同一对话里回复确认。每个线程在该会话里各有一个带任务标题的 Agent 标签页。

也可以从 CLI 派工。

```sh
printf '检查为何发票金额四舍五入错误，并在报告里记录如何验证。' |
  node bin/tp.mjs thread start billing --title '发票舍入' \
    --repo "$HOME/dev/billing" --task-file - --request-id billing-rounding
node bin/tp.mjs thread show billing t-0001
node bin/tp.mjs thread focus billing t-0001
node bin/tp.mjs thread prompt billing t-0001 --text '加上负数金额的覆盖。'
node bin/tp.mjs thread resolve billing t-0001
```

也可用 `npm run tp -- help` 查看命令。已有 TP 项目可继续使用原数据和 Tern 会话，旧指令中的 `bin/pp.mjs` 路径仍能运行。

## 选择 Agent

协调员和任务线程都支持 `codex` 与 `claude`，默认使用 `codex`。TP 用 `tern acp` 启动 Tern 内置 Agent，通过独立的启动配置接入 Provider，并从 ACP 连接读取会话和任务状态。模型和模式选项由 Provider 提供。Codex 初始使用 **Workspace access**，由用户处理升级审批。Claude Code 初始使用 **Manual** 模式（ACP 的 `default`）。

用 `TP_CODEX` 或 `TP_CLAUDE` 指定对应的 CLI 可执行文件。Agent 从本机登录配置和运行环境读取凭据。用 `TP_CODEX_ACP` 或 `TP_CLAUDE_ACP` 可指定兼容的 ACP 适配器。

```sh
node bin/tp.mjs doctor --profile claude
node bin/tp.mjs set billing coordinator_profile claude
node bin/tp.mjs set billing thread_profile claude
node bin/tp.mjs open billing --profile claude
```

创建时可用 `tp new <slug> --coordinator-profile claude --thread-profile claude` 设置默认值。`tp open` 会复用仍在运行的协调员。可用 `--profile` 切换协调员，或用 `--fresh` 以项目默认 profile 新开会话。单条任务可用 `tp thread start <slug> --profile claude …` 指定 Agent，也可用 `--from-task` 继承 `TASKS.md` 中的 `(claude)`。

由旧版 TP 启动的对话可以在空闲时升级。协调员用 `tp open <slug>`，线程用 `tp thread restart <slug> <id>`。TP 会在原目录用相同的 Profile 和 Provider 会话 ID 恢复对话。

## 线程工作流

- **输入和审批**　在 Tern 的审批弹窗中查看详情并选择允许或拒绝。点 **Stop** 中断当前轮。TP 排队的任务简报和后续消息会在会话空闲时通过 Tern 输入框提交。Tern `0.9.41` 中需要补充信息时可在对话里直接问答，结构化问答表单有待 Tern 支持。
- **工作副本**　`--base REF` 选起始提交。`--kind checkout` 明确使用共享 checkout。省略 `--repo` 会使用独立目录。仓库模式把生成的 `.paseo-project/` 加入 Git 本地排除列表。创建 worktree 和 launch 都先落盘。重试相同的 `--request-id` 会找到原线程，同一个 ID 的输入须一致。
- **查看和交付**　`tp context` 显示任务、记忆、线程、Next 和 Inbox。`tp board --json` 提供同一份只读数据。报告同步到 `threads/<id>.md`。`thread ack` 确认当前报告，`thread next --line N` 可转发一项后续动作。
- **后台和 PR**　`tp open` 启动一份常驻 ticker。即使 Tern 窗口关闭，ticker 仍会同步报告、轮询 PR、处理 Inbox 和例行任务。自有 PR 根据 head 分支及仓库校验。被审 PR 通过 `--reviews URL` 或报告首段的 `Reviewed-PR:` 独立跟踪。`tp ticker tick <slug>` 可强制执行一轮。
- **结案与回收**　Agent 退出、报告和 `library/` 归档后，TP 会尝试移除已核实的托管 Git worktree。分支及其提交保留。未提交改动、未跟踪和忽略文件随目录丢弃，仅由 worktree 私有 Git 元数据引用的历史也会失去这些引用。需要保留现场时，在结案前于线程目录的 `cleanup.json` 写入 `{"keep":[{"path":".","why":"保留原因"}]}`。`thread show` 查看清理结果，`thread cleanup --dry-run` 预览，`thread cleanup` 重试。

关闭 Tern 窗口时会话继续运行。完整重启 daemon 后，用 `tp open <slug>` 恢复协调员，用 `tp thread restart <slug> <id>` 恢复线程。TP 会恢复 Provider 会话及尚未提交的排队消息。`--fresh` 使用新对话。远程主机、OVNFS 和 Paseo 历史会话接管属于后续阶段。

## 验证

- `npm test` 检查项目文件与 CLI 入口。
- `npm run test:tern` 用隔离的 Tern daemon、Tern 内置 Agent 界面、ACP 模拟器和临时 Git 仓库验证输入、审批、中断、派工、恢复、PR 跟进和结案。
- 本机 Claude Code 与 Codex 的 ACP 会话均已通过初始化验证。
