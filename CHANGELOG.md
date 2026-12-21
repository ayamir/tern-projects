# 变更记录

## 未发布

- Tern 线程标签页保留用户自定义名称及共享标签页的已有名称（如 `Triager`、`Coordinator`）；空名称和默认线程编号仍显示进度与 PR 动态标题。更新后重新加载 TP 看板插件生效，无需重建线程。

- CLI 支持常驻 `Triager` 档位与角色，新线程默认静默，Tern 看板与标签页用黄色标识，手动结案时归档到 `Triage`。可用 `tp thread restart <slug> <id> --role triager` 续接旧线程的原会话。
