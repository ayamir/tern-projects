# 修改本仓库的约定

`tern-projects` 是架在 Coding Agent 之上的通用编排层，面向任何项目，不含任何具体项目、机器或团队的假设。架构说明见 [docs/v2-architecture.md](docs/v2-architecture.md)。

## 目录边界

| 目录 | 职责 | 可以 import |
| --- | --- | --- |
| `src/core/` | 数据、规则和记录：项目、角色、线程、闸门、Inbox、账本、额度、自检 | `core` |
| `src/runtime/` | 启动和管理 Agent 进程、ACP、协调者、调度员、节拍器 | `core` |
| `src/frontends/` | `FrontendAdapter`（CLI、Tern）和看板快照 | `core`、`runtime` |
| `src/cli/` | 命令入口，只做参数解析、调用和输出 | 全部 |

`tern-plugin/` 只通过 CLI 的 JSON 快照与内核交互。`prompts/` 是六个角色的通用提示词。

核心需要运行层能力时，由调用方传入函数，例如 `gc.collect(project, cleanup, …)`。

## 写法

- **纯核心，薄副作用壳**：判断、路由、编解码和校验写成接收数据、返回数据的函数，优先 `readonly`。文件锁、进程、ACP 和 Tern 的读写留在外层，用直白的 `async/await`。
- 不新增业务 `class`。`Error` 子类除外，`Project` 是唯一的例外。核心里不放模块级可变状态。
- 不引入 `fp-ts`、`Effect` 等函数式框架。先用标准库和已有函数，再考虑新依赖。
- 单个源文件不超过 500 行，超过时按职责拆分。
- 注释只写代码看不出来的原因。

## 唯一真相源

- **角色**只在 `src/core/roles.ts` 定义：标签、颜色、优先级、默认工作区、是否静默、提示词。看板快照会下发这张表，插件里的内建值仅作兜底。
- **账本**是 `<project>/ledger.jsonl`，由 `src/core/ledger.ts` 追加写入。内核只记录事实，写入失败不影响主流程，不读取、不分析、不推荐。新增事件要补 `LedgerEvents` 类型和单测。已有字段只增不改。
- **项目配置**是 `project.toml`，给 Agent 的规则是 `INSTRUCTIONS.md`。两者不混写，也不为旧格式增加兼容分支。

## 提交前

```sh
npm run typecheck && npm test
```

`npm test` 包含 `test/architecture.test.ts`，它检查依赖方向、零业务耦合、文件行数和 `class` 白名单。规则确需调整时，在同一个 PR 里修改测试并说明原因。涉及 Tern 时再跑 `npm run test:tern`。

用户可见的变化写进 `CHANGELOG.md` 的「未发布」。提交信息使用 Conventional Commits。
