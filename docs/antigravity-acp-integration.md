# ChipOS Fullstack 的 Antigravity Harness

TP 的独立执行进程用 `agy acp` 启动 Google Antigravity，复用本机 `agy` 的登录。Tern 是可选的对话视图。TP 负责派工、Worktree、进度、报告和结案。可用 `TP_ANTIGRAVITY` 指定 `agy` 的路径。 [Google ACP 文档](https://antigravity.google/docs/ide/extensions/acp/) · [TP 的执行入口](../bin/acp-agent.ts) · [前端与执行关系](frontends.md)

## 派工档位

以下档位已列入本机 ChipOS 项目的 `thread_profiles`。协调者通过 `--profile` 显式选档。

| 用途 | TP 档位 | 模型 |
| --- | --- | --- |
| L2 实施 | `worker-l2-antigravity` | Gemini 4 Neon High |
| L1 实施 | `worker-l1-antigravity` | Gemini 4 Hydrogen Medium |
| 调研 | `research-antigravity` | Gemini 4 Carbon Medium |
| 独立复审 | `reviewer-antigravity` | Gemini 4 Carbon High |
| 实施与会话内规划 | `worker-antigravity-orchestrator` | Orchestrator (Carbon) |

Orchestrator 档位使用 `gemini-pro-orchestrator`。该模型在会话内安排 planner 和 executor，ACP 对该模型提供 `model` 和 `mode` 两项设置。TP 将整条会话管理为一条 Work 线程，可另外派独立 Review。 [Google 模型文档](https://antigravity.google/docs/models) · [Google ACP 模型选项](https://antigravity.google/docs/ide/extensions/acp/#models-and-thinking-level)

## 会话和验证

- TP 新建、恢复会话后按顺序应用并核对模型、档位指定的思考等级和权限。恢复时复用原会话 ID，并重设模型，因为 `agy` 可能为恢复后的会话选用账户默认模型。ChipOS 的五个档位都使用 `full-access`，由 `agy acp --dangerously-skip-permissions` 自动批准工具请求，会话权限选项设为 `default`。 [TP 的 ACP 转发](../bin/acp-agent.ts)（`configureSession()`） · [Google ACP 权限](https://antigravity.google/docs/ide/extensions/acp/#permissions)
- TP 给工作中线程发 Steer 时，在同一 ACP 会话里追加 `session/prompt`。Antigravity 会在接管时结束前一个 ACP 请求。TP 确认引导送达，并跟踪原轮次直到接管后的请求结束。原轮已经结束时，TP 执行进程会从队列投递普通消息。附着视图跟随事件流。提供方拒绝时保留未送达记录。 [TP 的 ACP 转发](../bin/acp-agent.ts)
- 在隔离项目用 Tern `0.9.41` 和 `agy 1.5.22` 验证了 Hydrogen Medium 派工、全权限 shell、工作中 Steer、完成报告、Ticker 通知、原会话恢复和 Worktree 回收。Orchestrator (Carbon) 已在真实 ACP 会话完成文件修改，并验证了重设模型后恢复原对话。五个档位均通过 `tp doctor --profile`，Neon 和两个 Carbon 档位的验证范围为配置和启动入口检查。

## 配额查询

- **终端**用 `agy usage --json` 输出结构化配额。也可在交互式 `agy` 里输入 `/usage`（别名 `/quota`），查看账户各模型组的剩余配额。 [Google CLI 发布说明](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.22) · [Google `/usage` 文档](https://antigravity.google/docs/cli/commands/usage)
- **桌面端**在 Antigravity 的 Settings → Models 查看基础额度。已购买的 AI Credits 余额可用 `/credits` 单独查询。 [Google Settings 文档](https://antigravity.google/docs/settings) · [Google `/credits` 文档](https://antigravity.google/docs/slash-commands#account-and-updates)
- **本机状态栏**可通过交互式 `agy` 的 `statusLine` 脚本接收 `quota` JSON。数据按配额组提供余额和重置时间。该脚本只在交互式 CLI 会话运行。Google Antigravity 维护者建议脚本被动读取状态栏，在用户主动刷新时调用 CLI 配额查询。 [Google Status Line 文档](https://antigravity.google/docs/cli/statusline/) · [项目维护者说明](https://github.com/google-antigravity/antigravity-cli/issues/2053)

2026 年 12 月 4 日，本机用 `agy 1.5.23` 成功读取了结构化配额。TP 看板显示各模型组的剩余比例和重置时间。`tp profile choose` 为 Neon、Hydrogen、Carbon 和 Orchestrator 读取同一个 Gemini 配额池。其他候选使用所配置的 `quota_provider` 与 `quota_model`。内置额度来源为 Antigravity、Claude Code 和 Codex，未匹配的候选额度为未知。 [TP 配额选择](../orchestrator/quota.ts)
