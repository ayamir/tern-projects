#!/bin/bash
# 复制为 SwiftBar 插件（如 tp.1m.sh），设置 SLUG，确保 PATH 中有 tp 和 jq。
# 非默认数据根可设置 TP_ROOT。菜单中的命令仅供复制。
set -o pipefail
export LC_ALL=C
if [[ ! $SLUG =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]]; then
  printf '请设置监护项目名 SLUG\n'
  exit 0
fi

summary=$(tp watcher status --project "$SLUG" --json 2>/dev/null | jq -er --arg slug "$SLUG" '
  def count: type == "number" and . >= 0 and floor == .;
  def heartbeat: .heartbeat_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;
  if .project != null and .project != $slug then "请核对监护项目名"
  elif .status == "paused" or .project_status == "paused" then "监护已暂停"
  elif .status == "not_running" then "监护未运行"
  elif .status == "stale" or (.heartbeat_at != null and now - heartbeat > 120) then "监护数据已过期"
  elif .status != "healthy" then "暂时无法确认监护状态"
  else
    (.pending // .inbox.unseen) as $n |
    (.oldest_minutes // (if (.inbox.oldest_unseen | count) then
        ((now - .inbox.oldest_unseen / 1000) / 60 | floor) else null end)) as $age |
    if ($n | count | not) then "监护运行中，待核数量暂不可用"
    elif $n == 0 then "待核 0 项"
    elif ($age | count) then "待核 \($n) 项，最久 \($age) 分钟"
    else "待核 \($n) 项，等待时间暂不可用" end
  end
' 2>/dev/null) || summary='无法读取监护状态，请检查 tp 和 jq'
printf '%s\n---\n建议在终端查看  tp watcher status --project %s\n' "$summary" "$SLUG"
