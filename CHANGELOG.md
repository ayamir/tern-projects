# 变更记录

## 未发布

- 开启 `release_packaging` 后，工作树属于发布输入仓库的线程可以在自己的工作树里 `git add`、`git commit`、推送自己的分支，不再报 `Operation not permitted`。主检出、兄弟工作树、其他分支引用和仓库 `config` 仍然只读：推送用 `git push origin <分支>`，不带 `-u`；`git fetch` 更新不了其他分支的跟踪引用，变基可用 `FETCH_HEAD`。更新 TP 后，空闲线程运行 `tp thread restart <slug> <id>` 加载新策略（`grant_status` 显示 `releasePackaging 1 -> 2`）。

- 常驻 Triager 交付报告后在各看板（Tern、CLI、Herdr、Paseo）归入「空闲」，不再一直停在「待复审」；它开着自己的 PR 时仍按常规进入待复审或待合并，关闭静默的 Triager 照常发完工提醒。中文界面的角色徽章显示「排查员」。更新 TP 后重启 ticker 并重新加载 TP 看板插件生效，无需重建线程。

- Tern 中通过 TP 挂载的协调者、Triager 和线程会话支持粘贴图片。支持图片的 Agent 可接收纯图片、图文混排和带图插话，重连时可查看保留的图片消息。更新 TP 后，已运行的会话可在空闲时通过对应的 TP 重启命令续接原会话并启用图片。

- 后台调度员的指引明确了职责边界：只做机械编排与执行，需求、架构和安全语义由前台协调者与用户决定。指引禁止它单方面重审、否决或暂停已授权的变更，超出授权范围的流程异常交回用户或协调者。更新后在调度员空闲时运行 `tp dispatcher restart <slug>`，让它读取新指引。

- Tern 线程标签页保留用户自定义名称及共享标签页的已有名称（如 `Triager`、`Coordinator`）；空名称和默认线程编号仍显示进度与 PR 动态标题。更新后重新加载 TP 看板插件生效，无需重建线程。

- CLI 支持常驻 `Triager` 档位与角色，新线程默认静默，Tern 看板与标签页用黄色标识，手动结案时归档到 `Triage`。可用 `tp thread restart <slug> <id> --role triager` 续接旧线程的原会话。
