# 变更记录

## 未发布

### v2：通用编排层（不兼容 v1）

TP 重构为面向任何项目的编排层。旧项目用 `node scripts/migrate-v1.ts <旧根>/<slug>` 复制到新数据根，源目录不变。说明见 [docs/v2-architecture.md](docs/v2-architecture.md)。

**行为变化**

- Agent 直接以各客户端的 Auto Mode 运行，不再经过沙箱。`--unsandboxed`、`--sandboxed`、`--docker`、`--lark`、`--browser` 和对应的项目授权已移除。
- 默认数据根从仓库内的 `projects/` 改为 `~/tp-projects`，仍可用 `--root` 或 `TP_ROOT` 指定。
- 项目配置从 `PROJECT.md` 拆为 `project.toml` 和 `INSTRUCTIONS.md`。`tp new` 改为 `tp init`，首次使用数据根时还会创建 `config.json`。
- 记忆移到 `memory/`，线程任务书、报告和证据移到 `threads/<id>/`，scratch 移到 `.state/scratch/`。线程的 `library/` 直接永久保留，不再复制到项目 `library/`，`tp library organize` 已移除。
- 复审者和排查员只给 `--repo` 时使用独立空目录。需要 worktree 时加 `--base` 或 `--kind worktree`。
- 前端保留 CLI 和 Tern，其他终端前端、内置 TUI 和对应插件已移除。
- `tp watcher`、telemetry 和 `tp migrate` 已移除。自检保留在 `tp doctor` 和看板中，不再为未指定模型的档位告警。

**新增**

- 专题前置批次合入或标记完成后，节拍器会提醒协调者接续已解锁的 `--after` 批次。阶段就绪通知也会直达已有会话的协调者，两类通知送达后自动归档。更新 TP 后重启 ticker。
- 无 PR 的调研或 PM 线程完工时，节拍器直接把报告路径、摘要和 `Next` 原文交给协调者，送达后结清通知并保留线程。外部 `tp activity ask` 也会直接唤醒协调者，协调者自己记录的问题只写入动态。更新 TP 后重启 ticker。
- 调度员累计完成 40 次投递后，在空闲且没有待处理通知时自动开启新会话。用 `tp set <slug> dispatcher_fresh_after_turns <次数>` 调整阈值，设为 `0` 关闭。更新 TP 后重启 ticker。
- 专题批次支持用 `tp track batch --stages-file` 声明有序阶段，使用 `tp track stage` 更新阶段或立即检查进度。线程结案后可接续下一阶段，配置了闸门的阶段获批后才会发出就绪通知。通过 `tp thread start --track TRACK/BATCH/STAGE` 显式启动，全部阶段完成或跳过后计为一个完成批次。`tp context`、`tp track list` 和 Tern 看板显示当前阶段，旧专题无需迁移。更新 TP 后重启 ticker，并重新安装和加载 Tern 插件。
- `[notify] command`：出现新闸门或新自检告警时运行本地命令，从标准输入传入 JSON。
- `[workflow] policy_id`：给项目打策略标签，账本记录自动带上 `policyId`，不再依赖各进程的 `TP_POLICY_ID`（仍设置时以环境变量为准）。用 `tp set <slug> policy_id <id>` 设置，空串清除。更新 TP 后重启 ticker；已在运行的协调者、调度员和线程重启后，轮次记录才带标签。
- `ledger.jsonl`：追加记录派工、轮次用量、返工、闸门决定和结案，供外部工具分析。
- 账本的线程事件带 `launchId`，可以找到对应的 `events.jsonl`；派工和结案事件带 `reviews`，结案事件带 `pr`，用来配对同一 PR 的执行者和复审者。旧记录不受影响。更新 TP 后，已在运行的线程重启后才会在轮次记录里带上 `launchId`。
- `node scripts/ledger-summary.ts <slug>`：只读汇总账本，按策略、档位和仓库比较合并率、首次复审通过率、返工、token、费用和闸门等待，并列出值得查看的线程。`--json` 供脚本使用。
- 账本新增 `review.verdict`：复审者结束一轮后，自动从报告的结论行记下判词、轮次、评分、P0–P3 计数和受审 head，没有明确判词就不记。漏记时用 `tp review record <slug> <id>` 补，同一报告和轮次不重复写入。更新 TP 后重启 ticker 生效。
- `tp thread prompt --reason review-block|rebase|stall|user|sync|quota`：把续派原因写入账本的 `thread.reworked`，不传仍记 `prompt`。更新 TP 后重启协调者和调度员以读取新指引。
- 续派空闲的复审者之前，自动把当前 `report.md` 另存为同目录的 `report-r<n>.md`，后续轮次不再覆盖首轮报告。
- `ledger-summary.ts` 新增「真实 R1」列和「续派原因分布」表，原「首次复审通过率」保留作对照，旧账本没有判词时显示「—」。
- `tp context [<slug>] --active`：把已结案线程折叠为一行数量和查询命令，其余栏目与全量输出一致，供协调者和调度员每轮刷新，两者的启动提示和节拍器的唤醒消息也改用它。新项目生成的 `AGENTS.md` 同样用它刷新；已有项目的 `AGENTS.md` 不会被改写，需要时在其中的 `context` 命令后加 `--active`。默认输出、`--brief` 和 `--json` 不变，`--active` 不能与后两者同用。更新 TP 后，重启 ticker、协调者和调度员以加载新的刷新命令。
- 专题（`tp track add|batch|shelve|resume|list`）：把分几批做、或先搁置以后再看的事记成一条专题，保存在 `tracks/k-0001.json`。批次的进度、复审、闸门和合入结果自动得出，全部完成后自动收官。`tp thread start` 和 `tp gate add` 可加 `--track k-0001/A` 归到批次。`tp context --active` 在有未收官专题时多一段「专题」，没有专题的项目和其他输出不变；看板快照新增 `tracks` 字段。更新 TP 后重启协调者和调度员以读取新指引。
- Tern 看板新增「专题」页签，排在概览之后：等你拍板的置顶并显示已等多久，推进中的显示完成数和当前批次，搁置的写明何时重评。有事等你时页签带数量。可从这里去审批、进聊天答复、看线程、看报告和原型；审批仍只在概览页进行。更新 TP 后重新加载 TP 看板插件生效。
- Tern 看板「专题」批次表的「线程」移至第 3 列，与批次、状态一起优先保留，窄窗下也可点击跳转；更新后重新加载 TP 看板插件生效。
- Tern 看板概览页的「未结案线程」改为默认按最近更新时间倒序，并新增「更新时间」列；点击「线程」「状态」「更新时间」列头切换排序，选择随看板面板保存。更新 TP 后重新加载 TP 看板插件生效。
- 手机端可从 Tern 命令面板打开 TP 项目看板，离开项目目录时自动选择项目；项目会话在后台添加看板标签页，关闭后可用命令重新打开。窄窗下看板页签会换行。更新 TP 后在宿主重新加载看板插件生效。
- 线程记录和看板快照保存 PR 的合入提交和 GitHub 给出的合入时间，结案后仍可查。已结案的旧线程不改写，绑定到专题时补查一次。更新 TP 后重启 ticker 生效。
- `worktree_root` 指定 worktree 的父目录，`[[repos]] default_branch` 指定新 worktree 的起点。
- 团队可提交共享的 `project.toml`，在加入 `.gitignore` 的 `project.local.toml` 里设置本机路径、档位和通知等覆写。`tp set <slug> branch_owner <owner>` 把新线程分支的个人前缀写入本机文件，传入 `""` 可在本机停用共享配置里的前缀。
- 看板快照下发 `roles` 角色表，Tern 插件据此着色。更新后重新加载看板插件生效。
- 六个角色的通用提示词位于 `prompts/`。

### 其他

- Tern 视图休眠后，打开、聚焦线程或点击看板会自动重建视图并续接原会话，待审批交互和运行中的 Agent 不受影响。Agent 已结束但窗格仍在时，看板仍可聚焦原窗格查看现场；主窗口也可在缺少项目标识时直接聚焦。更新 TP 后重新加载看板插件生效，无需重启线程。

- 等后台任务的线程不再被立即误报停摆：进程仍在、空闲且没有新报告时，`stopped without report` 改为等 `[workflow] idle_grace_seconds`（默认 45 秒，已有项目同样生效，`tp set <slug> idle_grace_seconds 0` 恢复立即提醒）后再写；进程已退出仍立即提醒。线程可在进度命令上加 `--waiting`（默认 900 秒，`--waiting-seconds` 最长 3600）声明正在等待后台任务，到期仍无报告时提醒并注明超时。更新 TP 后重启 ticker 生效；已在运行的线程读的是旧提示词，重启后才按新约定使用 `--waiting`。

- 调度员不再漏掉向协调者的转交：节拍器唤醒调度员时附一行可直接执行的 `coordinator prompt` 命令（发给协调者的消息不变）；调度员指引要求所有交回事项都用它主动唤醒协调者，并写明无 PR 线程完工、复审 `PASS` 但不能合并、复审 `BLOCK` 有分歧或超限时的处理。更新 TP 后重启 ticker，并在调度员空闲时运行 `tp dispatcher restart <slug>` 读取新指引。

- 账本不再把刚合并的 PR 记成未合并：`tp thread resolve` 结案前向 GitHub 查一次（最多等 10 秒），已合并时记 `prMerged: true`；查不到时记 `null`，不阻塞结案。`scripts/ledger-summary.ts` 按派工时的策略归组，后来的标签不再改变线程归属。已写入的账本不会改写。

- 清理 Inbox 噪音与自动归档机制：`followOwnPr` 不再为自身账号评论或纯 `PR opened`/`PR updated` 写入 Inbox；手动 `resolve` 不再写入静默 `resolved` 条目并自动归档该线程名下的非待办项；`ticker` 自动将静默项及已读的非唤醒信息项移入 `inbox/done/`，防止堆积占用调度员上下文。更新 TP 后重启 ticker 生效。

- `ticker` 在非静默普通线程由 `working`/`starting` 进入 `idle`/`exited` 时统一唤醒调度员：已产出新 `report.md` 时不再卡死 `progress.percent === 100`，直接发完工提醒；未产出新报告（含已带旧报告/PR 处于 `ready-for-review` 且旧完工提醒已处理的返修线程中途停机）也发停机提醒并按状态序号去重。更新 TP 后重启 ticker 生效。

- ACP 限额提示和回合报错会在 `tp thread show`、看板与 Inbox 显示原因。普通线程中途停止且未交付报告时，Inbox 提醒调度员。更新 TP 后重启 ticker，已运行的线程和调度员可在空闲时重启以加载新识别逻辑和处置指引。

- Tern 中出现新的待决策闸门时主动提醒：Tern 在后台时发系统通知（项目名加「待派工」「待合并」或「待决策」），点击打开该项目看板；在前台且未聚焦该看板时弹 Toast；闸门处理后撤回通知。插件启动或重载时已有的闸门不提醒，多个窗口只提醒一次，随看板数据每 30 秒检测一次。快捷终端窗口现在也每 30 秒读取一次看板数据。更新 TP 后重新加载 TP 看板插件生效。

- TP 看板插件不再固定 Tern 侧边栏宽度，移除命令面板中的 **TP 侧边栏宽度**。默认宽度回到 Tern 的默认值（侧边标签 236px，Rail 布局 212px），原先用该命令保存的宽度不再生效，Rail 布局下无法拖动侧边栏的问题随之解决。要调整宽度，在 Tern **设置 › 外观** 开启「可调整宽度的侧边标签栏」后拖动右边缘，双击复位。更新后重新加载 TP 看板插件生效，无需重建线程。

- 常驻 Triager 交付报告后在各看板（Tern、CLI）归入「空闲」，不再一直停在「待复审」；它开着自己的 PR 时仍按常规进入待复审或待合并，关闭静默的 Triager 照常发完工提醒。中文界面的角色徽章显示「排查员」。更新 TP 后重启 ticker 并重新加载 TP 看板插件生效，无需重建线程。

- Tern 中通过 TP 挂载的协调者、Triager 和线程会话支持粘贴图片。支持图片的 Agent 可接收纯图片、图文混排和带图插话，重连时可查看保留的图片消息。更新 TP 后，已运行的会话可在空闲时通过对应的 TP 重启命令续接原会话并启用图片。

- 后台调度员的指引明确了职责边界：只做机械编排与执行，需求、架构和安全语义由前台协调者与用户决定。指引禁止它单方面重审、否决或暂停已授权的变更，超出授权范围的流程异常交回用户或协调者。更新后在调度员空闲时运行 `tp dispatcher restart <slug>`，让它读取新指引。

- Tern 线程标签页保留用户自定义名称及共享标签页的已有名称（如 `Triager`、`Coordinator`）；空名称和默认线程编号仍显示进度与 PR 动态标题。更新后重新加载 TP 看板插件生效，无需重建线程。

- CLI 支持常驻 `Triager` 档位与角色，新线程默认静默，Tern 看板与标签页用黄色标识，可用 `tp thread restart <slug> <id> --role triager` 续接旧线程的原会话。
