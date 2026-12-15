# TP 监护一期运维指南

监护默认关闭。普通 `tp open` 保留原有 ticker 行为。先用只读命令确认数据根，再决定是否开单轮或常驻。下文的 `ROOT` 是含多个项目的目录，`example` 是其中已登记的项目名。

## 两条边界

1. **只有 TP 能执行工作。** 监护读取已提交的记录，生成证据和提醒。它不连接工作线程，不派发任务、答复、重试、改档、合并、清理或回收。授权后的收件箱提醒一律静默，不能驱动原有 nudge。
2. **监护失效不影响 TP。** 默认没有监护进程、提示端点、监护写入和外发。宿主提示可丢弃，业务命令不等待回执。监护只在自己的运行目录记录健康和缺口，数据不足时保留未知状态。

```mermaid
flowchart LR
  TP["TP 运行记录与归档"] -->|只读| D["独立监护进程"]
  H["可选宿主提示"] -.->|单向标量| D
  I["授权的本地快照和签名回执"] --> P["项目采样与规则评估"]
  D -->|核对归属| P
  P --> L["单写事件账本"]
  L --> C["规则水位与健康"]
  C --> N["通知队列"]
  N -.->|逐项授权| B["静默收件箱或飞书"]
  TP --> F["历史预览与冻结发布"]
  F --> A["只读历史基线"]
  L --> R["事件查询"]
  C --> S["状态查询与菜单"]
```

## 选择运行方式

安装仓库约定的 mise 和 Node 运行环境。示例假设 `bin` 在 PATH 中。先将下列路径替换为目标根的绝对路径。

```sh
ROOT=/absolute/path/to/projects
tp --root "$ROOT" watcher status --json
tp --root "$ROOT" watcher run --once --json
tp --root "$ROOT" watcher status --project example
tp --root "$ROOT" watcher events example --event watcher.alert --limit 20 --json
```

| 命令，前缀均为 `tp --root "$ROOT" watcher` | 用途 |
| --- | --- |
| `start [--json]` | 启动独立后台进程。父进程核对锁、登记的实例号和本次子进程 PID。 |
| `run [--once] [--interval-ms N] [--json]` | 前台常驻，或持相同锁只跑一轮。间隔为正整数毫秒，默认 30000，最长按 60000 调度。 |
| `stop [--json]` | 将当前根的实例号写入停止请求，无需按 PID 终止进程。若返回 `requested`，稍后再查状态。 |
| `status [--project SLUG] [--json]` | 只读根或项目健康。关注 `heartbeat_at`、`last_ok`、`gaps`、`bad_lines` 和 `dropped_known`。 |
| `events SLUG [--event NAME] [--thread ID] [--limit N] [--json]` | 只读在线账本，按事件编号去重后取最近 N 条，默认 100。部分行损坏时检查 `partial` 和 `bad_lines`。 |
| `backfill SLUG [--through THREAD] [--as-of ISO] [--dry-run \| --publish --expect-input DIGEST] [--json]` | 默认只预览。截止线程默认覆盖所有合法编号，截止时间默认当前 UTC。发布时复用预览返回的明确边界。 |

每个规范化根只开一个实例，启动时列举已登记项目。新增项目后重启服务以纳入监护。项目暂停显示 `paused`，归档后停止在线采集，恢复时重新核对归属。心跳超过 120 秒显示 `stale`。未启动或正常停止显示 `not_running`。无法核实或存储受限时看 `unknown` 的中文提示。单轮结束后的新鲜心跳代表最近一次检查，不能据此断言有常驻进程。

退出码 0 表示请求完成，存在告警也可成功。2 表示参数或项目标识有误，3 表示没有可用项目、账本或版本不受支持，4 表示实例或历史发布冲突，5 表示采样、读写或登记失败。错误写到标准错误。禁止由监护退出码触发业务重试。

## 文件与容量

| 路径 | 内容 |
| --- | --- |
| `ROOT/.watcher/daemon.lock`、`daemon.json`、`stop.json` | 独占锁、登记与根心跳、精确停止请求。残留文件不等于持锁。 |
| `ROOT/.watcher/config.json` | 可选的本机私有配置，每轮按项目读取。 |
| `ROOT/.watcher/SLUG/key.json`、`alerts.json` | 路径编号的私域密钥、收件水位、热点、残留、配额窗口与规则检查点。需成套保留。 |
| `ROOT/.watcher/SLUG/health.json`、`notifications.json` | 最近一次项目健康、卡片和发送结果。根目录下的 `notify-rate.json` 记录跨项目限频。 |
| `ROOT/SLUG/telemetry/events.jsonl`、`segments.json` | 活动事件段及可读范围。按 UTC 换月或 32 MiB 轮转，最多保留 90 天、512 MiB。 |
| `ROOT/SLUG/telemetry/baseline/DATASET_ID/` | 已发布的只读历史分片与 `manifest.json`，项目历史另限 256 MiB。 |

项目私有目录、事件段索引和通知队列合计上限 32 MiB，预留原子替换时新旧文件共存的空间。每轮重建可派生索引并合并同目标通知，仍不足则暂停写入并在根心跳报告。不能手删正常态的第零期记录，它可能仍携带 60 分钟冷却。单根预算 4 GiB。可用空间低于 1 GiB 暂停账本写入，运行中的实例等到至少 2 GiB 再试。优先恢复空间与文件权限，核对最后成功时间和数据缺口。保留损坏文件供排查，禁止清空检查点重发或删除 TP 档案腾空间。

## 输入与授权

私有目录归运行用户所有，权限为 `0700`。配置及引用文件须为该用户所有的普通文件，单链接、权限 `0600`，使用绝对路径，拒绝符号链接。使用同目录临时文件完成写入并改名。项目文档、报告和提示均不能授予权限。无配置即可使用单轮或常驻。

下面是关闭全部可选来源和通道的最小配置。只为已授权的项目添加对应字段。

```json
{
  "version": 1,
  "projects": {
    "example": {
      "inbox": false,
      "hotspots": false,
      "estimate": false
    }
  }
}
```

- **宿主提示**。仅在监护和获准的 TP 宿主进程中设置同一个 `TP_WATCHER_SOCKET`。使用私有目录中短且规范的绝对路径，最多 103 字节。先启动监护再启用宿主提示。未配置时依靠扫描补采。端点不会传给 ACP 适配器或工作线程的工具，端点不可用时丢弃提示。
- **W05 热点**。仅在获准时设置 `hotspots: true`，只读已核对的托管工作树文件清单。也可用 `changesFile` 提供 `{at, changes}`，每条含 `thread_id, launch_id, repo, files, method, origin`。实测为 `measured/inventory`，计划范围为 `planned/assignment` 或 `planned/ci`。路径用项目私钥计算 HMAC。实测刷新间隔须小于 90 秒，超时重新累计，5 分钟未刷新失效。
- **W07 残留**。优先读取已提交清理结果。`gcFile` 可指向本项目已有的非预览 GC 报告。获准设置 `estimate: true` 才会分批估算目录大小。主动保留单列，缺少大小按未知处理。
- **W08 配额**。`quotaFile` 指向私有的 `QuotaSnapshot`，兼容已取得的 `tp quota --json` 快照。不同项目可引用同一份本地文件。额外读取配额需要单独授权，交由独立本机采集任务按根和提供方合并，每 5 分钟至多一次，15 秒截止。监护进程不主动访问配额服务。超过 10 分钟或已重置的窗口不作当前读数，无读数不等于耗尽。
- **签名凭证**。`policyFile` 指向冻结的 `PolicyInputs`。可选 `receipts` 数组的每项提供 `file`、`issuer`、Ed25519 公钥 PEM `publicKey`、允许的 `kinds`、`bindings`、独立固定的 `checkpoint: {count, head}` 及可选 `revoked` 摘要列表。来源文件是完整的签名回执数组，格式见 [验签实现](../../orchestrator/telemetry/receipts.ts)。私钥留在独立签发端。校验失败记缺口，撤销后重算。
- **W03 与 W04**。复审须绑定同仓 PR、H 和提交时间。签发方以复审事件编号作 `target_id`，以 `[thread_id, ts, round, family, payload]` 的规范 JSON 的 SHA-256 作 `payload_digest`，另核对独立合并证据。仅解析到“通过”不能解除告警。调研授权的 `target_id` 为 `[SLUG, THREAD]` 规范 JSON 的 SHA-256，仓库须与线程匹配，PR、H 和合并号为空。账本保留签名仓库，仅在规则侧投影为线程授权。

### 通知逐项开启

静默收件箱需显式设置 `inbox: true`。仅在项目活跃、可提醒、非旧写者模式下投递。协调者卡住时不向其投递，监护项不会形成积压提醒循环。飞书需在获准项目项内单独添加如下字段。

```json
{
  "lark": {
    "group": "ops",
    "file": "/absolute/private/path/example.webhook"
  }
}
```

Webhook 文件必须为 `0600`，只含一行获准的飞书或 Lark 机器人 HTTPS 地址。禁止在配置、日志、命令行、报告和截图中粘贴地址。回环 HTTP 仅供隔离测试。移除 `lark` 或将 `inbox` 设为 `false` 即撤销对应授权。项目静音、暂停或维护时禁止外发。明确拒收后分别等待 1、5 分钟重试，5 秒超时按送达未知处理，避免重复发送。只有已送达同一群的紧急项才跟发恢复。

## 冻结与发布历史

先停止改动待回填的历史输入，固定截止线程和 UTC 时间，在线监护可继续运行。预览不写文件。核对来源、候选数、覆盖率、冲突、缺口和输入摘要后再单独授权发布。

```sh
THROUGH=t-0042
AS_OF=2026-12-15T00:00:00.000Z
PREVIEW=$(tp --root "$ROOT" watcher backfill example --through "$THROUGH" --as-of "$AS_OF" --dry-run --json)
printf '%s\n' "$PREVIEW" | jq .
DIGEST=$(printf '%s\n' "$PREVIEW" | jq -er .input_digest)
```

确认同一份输入后执行发布。若摘要不再匹配，重新预览并核对变化。重复发布同一数据集新增 0 条。读取历史时显式选定数据集和在线水位，历史数据不参加在线告警。

```sh
tp --root "$ROOT" watcher backfill example --through "$THROUGH" --as-of "$AS_OF" \
  --publish --expect-input "$DIGEST" --json
```

## 菜单、守护和回退

将 [swiftbar.sh](swiftbar.sh) 复制为 SwiftBar 插件目录内的 `tp.1m.sh`，赋执行权限，设置 `SLUG`、`TP_ROOT` 和含 `tp`、`jq` 的 PATH。菜单只读状态，当前 JSON 未提供待核数量时显示数量暂不可用。

需要登录后自动启动时，复制 [launchagent.plist](launchagent.plist) 到用户的 `~/Library/LaunchAgents/`，替换仓库路径、根、项目名和唯一 Label。模板通过 `bin/tp --node` 运行同一个守护入口，可重复 `--project` 限定项目。也可用前台 `tp --root ROOT watcher run` 覆盖根内所有已登记项目。同一根只选一种托管方式。检查 `plutil -lint` 后按授权使用 `launchctl bootstrap gui/$(id -u) 文件路径`。

**一键停用**。手动启动时执行 `tp --root "$ROOT" watcher stop`。如由 LaunchAgent 托管，先用 `launchctl bootout gui/$(id -u) 文件路径` 卸载，避免再次登录时启动。撤掉宿主环境中的提示变量和配置中的两项通知授权，停用可选采集任务及菜单。核对 `status` 显示未运行，保留只读证据和原密钥。旧 TP 命令无需迁移。

## 72 小时影子试点

1. 先在一次性根通过 T1–T8，记录失败和跳过项。取得单个试点项目授权，使用限定项目的守护入口。全程关闭飞书与收件箱桥。
2. 连续观察 72 小时。比对 TP 原始确认启动、归档和报告，分别记录可验证数、来源总数、缺口和覆盖率。三类覆盖各须达到 99%。
3. 核查全部紧急项及至少 20 项普通判断，记录误报、漏报与原因。普通项不足时全查并延长观察。无法测量时先补证据。
4. 监护引发的业务故障、越权动作和泄密均须为 0。发现影响主流程的异常立即停用。试点达标后，任何外发仍需另行逐通道授权。
