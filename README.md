# TP（Tern Project）

TP 让多个 Coding Agent 在同一个项目里并行工作。你和协调者对话，协调者把工作派给独立线程；每个线程有自己的分支、报告和证据。需要你决定的事会变成闸门，其余进展可以随时查看。

支持 Claude Code、Codex 和 Google Antigravity，适用于任何软件、研究或文档项目。

## 安装

需要 [mise](https://mise.jdx.dev)、Git、Perl，以及至少一个已登录的 Agent 客户端。跟进 GitHub PR 还需要已登录的 `gh`。

```sh
mise install
mise exec -- npm ci
ln -s "$PWD/bin/tp" ~/.local/bin/tp
tp doctor
```

## 新建项目

```sh
tp init demo-app --goal '发布 1.0' --repo ~/dev/demo-app
```

项目创建在 `~/tp-projects/demo-app`。数据根可以用 `--root` 或 `TP_ROOT` 更换。

1. 在 `INSTRUCTIONS.md` 写下给 Agent 的规则，例如验证方式和发布要求。
2. 按需调整 `project.toml`，并在 `~/tp-projects/config.json` 添加模型档位。
3. 启动协调者：

```sh
tp open demo-app
```

`tp open` 使用默认前端，同时启动节拍器。第一次使用数据根时，如果 Tern 正在运行，默认前端是 Tern，否则是 CLI。使用 CLI 时，用命令和协调者对话：

```sh
tp coordinator prompt demo-app --text '找出登录变慢的原因，提出修复方案。'
tp board demo-app
```

安装 Tern 看板：

```sh
tp dashboard install demo-app --frontend tern
```

手机连接宿主后，可在命令面板搜索「TP 项目看板」。从工作树或主目录打开时，依次选择当前活跃项目、安装时指定的项目或唯一登记的项目。

运行看板窗口插件的 Tern 会话进入 TP 项目时会在后台添加看板标签页。手机连接同一宿主会话后可以直接切过去。手动关闭后可用「在当前会话打开 TP 看板」恢复，桌面浮窗入口是「TP 项目看板（浮窗）」。

> [!WARNING]
> Agent 默认以各客户端的 Auto Mode 运行，拥有你的文件和网络权限。线程使用独立 worktree，这能避免互相干扰，但不是沙箱。

## 日常使用

| 目的 | 命令 |
| --- | --- |
| 查看项目 | `tp board <slug>` |
| 派出任务 | `tp thread start <slug> --title TITLE --repo PATH --task-file FILE` |
| 指定角色 | 加 `--role worker\|reviewer\|researcher\|triager` |
| 查看线程和报告 | `tp thread show <slug> <id>` |
| 追加要求 | `tp thread prompt <slug> <id> --text TEXT` |
| 处理待决事项 | `tp gate list <slug>`、`tp gate resolve <slug> <id> --action approve` |
| 让调度员处理通知和复审 | `tp dispatcher start <slug>` |
| 打开手工会话 | `tp chat <slug> --repo PATH` |
| 结束线程 | `tp thread resolve <slug> <id>` |
| 检查配置和文档 | `tp doctor <slug>` |
| 预览可清理的内容 | `tp gc <slug> --dry-run` |

`tp help` 列出全部命令。

## 从 v1 迁移

旧项目用 `node scripts/migrate-v1.ts <旧根>/<slug>` 复制到新数据根，源目录不变。步骤见[架构文档](docs/v2-architecture.md#从-v1-迁移)。

## 开发

```sh
npm run typecheck && npm test
npm run test:tern   # 需要正在运行的 Tern
```

[架构与配置](docs/v2-architecture.md) · [修改约定](AGENTS.md) · [变更记录](CHANGELOG.md)
