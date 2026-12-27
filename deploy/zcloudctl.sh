#!/usr/bin/env bash
# zcloudctl.sh —— 云端 zcloud 运维脚本：信令 + 媒体服务启停、状态查看、历史录像清理。
#
# 部署布局（/opt/zcloud）：
#   zcloud（Go 信令 + 页面 + REST）是 systemd 主进程，zmedia-fusion 媒体引擎作为它的
#   子进程由 zcloud 拉起/守护（systemd KillMode=control-group，停主进程会连带停引擎）。
#   所以「信令服务 + 媒体服务」在启停上是同一个 systemd 单元，本脚本统一管理并校验两者状态。
#
# 用法：
#   zcloudctl.sh start  [--wait N]         启动（systemd start，等待 /api/health 就绪，默认 15s）
#   zcloudctl.sh stop                      停止（连带媒体引擎）
#   zcloudctl.sh restart [--wait N]        重启
#   zcloudctl.sh status                    查看状态：服务/进程/健康/录像占用/录制任务
#   zcloudctl.sh clean [--days N] [--channel CH] [--dry-run] [--yes]
#                                          清理 N 天前的历史录像（默认取配置 retention_days）
#   zcloudctl.sh help
#
# 环境变量：ZCLOUD_ROOT（默认 /opt/zcloud）、ZCLOUD_SERVICE（默认 zcloud）、HEALTH_URL。
# 需要 root 执行（读 conf、调 systemd、清理录像）。
set -euo pipefail

ROOT="${ZCLOUD_ROOT:-/opt/zcloud}"
SERVICE="${ZCLOUD_SERVICE:-zcloud}"
CONF="$ROOT/conf/zcloud.toml"
MEDIA_CONF="$ROOT/conf/runtime_zms.ini"

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

die() { echo "zcloudctl: $*" >&2; exit 1; }

need_root() {
  [ "$(id -u)" = "0" ] || die "需要 root 执行（读 $ROOT/conf 并操作 systemd/录像文件）"
}

# ini_get <file> <section> <key>：读 ini 指定节里的键值（去引号与行尾注释）。
ini_get() {
  local file="$1" section="$2" key="$3"
  [ -r "$file" ] || return 0
  awk -v want_sec="$section" -v want_key="$key" '
    /^[[:space:]]*[#;]/ { next }
    /^[[:space:]]*\[/ {
      line=$0; sub(/^[[:space:]]*\[/, "", line); sub(/\].*$/, "", line)
      sec=line; next
    }
    sec==want_sec {
      line=$0; sub(/[[:space:]]*[#;].*$/, "", line)
      eq=index(line, "=")
      if (eq > 0) {
        k=substr(line, 1, eq-1); v=substr(line, eq+1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", k)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", v)
        gsub(/^"|"$/, "", v)
        if (k == want_key) { print v; exit }
      }
    }' "$file"
}

health_url() {
  if [ -n "${HEALTH_URL:-}" ]; then
    echo "$HEALTH_URL"
    return
  fi
  local listen hp
  listen=$(ini_get "$CONF" server listen)
  hp="${listen##*:}"
  [ -n "$hp" ] || hp=8089
  echo "http://127.0.0.1:${hp}/api/health"
}

health_check() {
  local body
  body=$(curl -fsS --max-time 2 "$(health_url)" 2>/dev/null || true)
  [ -n "$body" ] && echo "$body" | grep -q '"ok":true'
}

# 媒体引擎本地 HTTP 地址与密钥（runtime_zms.ini [server] bind / [ports] http / [api] secret）。
media_addr() {
  local bind port host
  port=$(ini_get "$MEDIA_CONF" ports http)
  [ -n "$port" ] || return 0
  bind=$(ini_get "$MEDIA_CONF" server bind)
  host="${bind%%:*}"
  case "$host" in
    ""|"0.0.0.0"|"::"|"*") host=127.0.0.1 ;;
  esac
  echo "http://${host}:${port}"
}

record_dir() {
  local d
  d=$(ini_get "$MEDIA_CONF" storage dir)
  [ -n "$d" ] || d=$(ini_get "$CONF" record dir)
  [ -n "$d" ] || d="./data/record"
  case "$d" in
    /*) echo "$d" ;;
    *) echo "$ROOT/${d#./}" ;;
  esac
}

wait_ready() {
  local wait="${1:-15}" i
  for ((i = 0; i < wait; i++)); do
    if health_check; then
      return 0
    fi
    sleep 1
  done
  return 1
}

svc_pids() {
  pgrep -f "$ROOT/bin/zcloud serve" 2>/dev/null | tr '\n' ' ' | sed 's/ *$//' || true
}

media_pids() {
  pgrep -f "$ROOT/media/bin/zmedia-fusion" 2>/dev/null | tr '\n' ' ' | sed 's/ *$//' || true
}

print_media_status() {
  local addr secret body
  addr=$(media_addr)
  if [ -z "$addr" ]; then
    echo "  媒体引擎接口: 未配置（$MEDIA_CONF 不可读）"
    return
  fi
  secret=$(ini_get "$MEDIA_CONF" api secret)
  body=$(curl -fsS --max-time 2 -G \
    --data-urlencode "secret=${secret}" \
    "${addr}/index/api/zcs_server/node/status" 2>/dev/null || true)
  if [ -z "$body" ]; then
    echo "  媒体引擎接口: $addr 无响应"
    return
  fi
  BODY="$body" python3 -c '
import json, os, sys
try:
    d = json.loads(os.environ["BODY"]).get("data") or {}
except Exception:
    sys.exit(0)
print("  媒体引擎接口: ok  (录制任务 %s)" % d.get("recordingTasks", "?"))
'
}

print_record_status() {
  local dir days cap
  dir=$(record_dir)
  days=$(ini_get "$MEDIA_CONF" storage retention_days)
  cap=$(ini_get "$MEDIA_CONF" storage capacity_gb)
  echo "  录像目录: $dir"
  if [ -d "$dir" ]; then
    echo "  磁盘占用: $(du -sh "$dir" 2>/dev/null | awk '{print $1}')"
  else
    echo "  磁盘占用: 目录不存在"
  fi
  echo "  保留策略: retention_days=${days:-?} 天, capacity_gb=${cap:-?} GB（引擎自动回收，clean 为手动兜底）"
}

cmd_status() {
  local state pids mpids
  state=$(systemctl is-active "$SERVICE" 2>/dev/null || true)
  pids=$(svc_pids)
  mpids=$(media_pids)
  echo "== 服务 ($SERVICE) =="
  echo "  systemd: ${state:-unknown}"
  echo "  信令进程(zcloud): ${pids:-未运行}"
  echo "  媒体进程(zmedia-fusion): ${mpids:-未运行}"
  if health_check; then
    echo "  健康检查: ok  $(health_url)"
  else
    echo "  健康检查: 失败 ($(health_url))"
  fi
  echo "== 录像 =="
  print_media_status
  print_record_status
}

cmd_start() {
  local wait=15
  while [ $# -gt 0 ]; do
    case "$1" in
      --wait) wait="${2:?--wait 需要秒数}"; shift 2 ;;
      *) die "start: 未知参数 $1" ;;
    esac
  done
  need_root
  if ! systemctl list-unit-files "$SERVICE.service" >/dev/null 2>&1 ||
    ! systemctl cat "$SERVICE" >/dev/null 2>&1; then
    die "找不到 systemd 单元 $SERVICE（请确认已通过 deploy/remote-install.sh 安装）"
  fi
  echo "[start] systemctl start $SERVICE（信令 + 媒体引擎）"
  systemctl start "$SERVICE"
  if wait_ready "$wait"; then
    echo "[start] 已就绪（等待 ${wait}s 内 /api/health 通过）"
  else
    echo "[start] 警告: ${wait}s 内健康检查未通过，查看日志: $ROOT/logs/zcloud.log $ROOT/logs/zmedia-fusion.log" >&2
  fi
  cmd_status
}

cmd_stop() {
  need_root
  echo "[stop] systemctl stop $SERVICE（连带停止媒体引擎）"
  systemctl stop "$SERVICE"
  local i pids mpids
  for ((i = 0; i < 10; i++)); do
    pids=$(svc_pids)
    mpids=$(media_pids)
    if [ -z "$pids" ] && [ -z "$mpids" ]; then
      echo "[stop] 已停止"
      return 0
    fi
    sleep 1
  done
  echo "[stop] 警告: 仍有残留进程: zcloud=[$pids] zmedia-fusion=[$mpids]" >&2
  return 1
}

cmd_restart() {
  need_root
  echo "[restart] systemctl restart $SERVICE"
  systemctl restart "$SERVICE"
  local wait=15
  if [ "${1:-}" = "--wait" ]; then
    wait="${2:?--wait 需要秒数}"
  fi
  if wait_ready "$wait"; then
    echo "[restart] 已就绪"
  else
    echo "[restart] 警告: ${wait}s 内健康检查未通过，查看日志: $ROOT/logs/zcloud.log $ROOT/logs/zmedia-fusion.log" >&2
  fi
  cmd_status
}

# cmd_clean：通过媒体引擎 HTTP 接口（record/query + record/delete）清理历史录像，
# 走存储模块统一路径（删文件 + 删 DB 对象 + 清理该时段事件），不直接动目录。
cmd_clean() {
  local days="" channel="" dry=0 yes=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --days) days="${2:?--days 需要天数}"; shift 2 ;;
      --channel) channel="${2:?--channel 需要通道名}"; shift 2 ;;
      --dry-run) dry=1; shift ;;
      --yes|-y) yes=1; shift ;;
      *) die "clean: 未知参数 $1" ;;
    esac
  done
  need_root
  if [ -z "$days" ]; then
    days=$(ini_get "$MEDIA_CONF" storage retention_days)
  fi
  [ -n "$days" ] || die "clean: 无法确定保留天数，请显式传 --days N"
  case "$days" in
    ''|*[!0-9]*) die "clean: --days 必须是非负整数" ;;
  esac
  local addr secret
  addr=$(media_addr)
  [ -n "$addr" ] || die "clean: 读不到媒体引擎地址（$MEDIA_CONF）"
  secret=$(ini_get "$MEDIA_CONF" api secret)
  echo "[clean] 媒体引擎: $addr，通道: ${channel:-全部}，清理 ${days} 天前的已封口录像$([ "$dry" = 1 ] && echo '（dry-run）')"
  ZC_ADDR="$addr" ZC_SECRET="$secret" ZC_DAYS="$days" ZC_CHANNEL="$channel" \
    ZC_DRY="$dry" ZC_YES="$yes" python3 - <<'PY'
import json
import os
import sys
import time
from urllib.parse import urlencode
from urllib.request import urlopen

addr = os.environ["ZC_ADDR"].rstrip("/")
secret = os.environ.get("ZC_SECRET", "")
days = int(os.environ["ZC_DAYS"])
channel = os.environ.get("ZC_CHANNEL", "")
dry = os.environ.get("ZC_DRY", "0") == "1"
yes = os.environ.get("ZC_YES", "0") == "1"

cutoff = int(time.time() * 1000) - days * 86400 * 1000


def api(path, params):
    q = dict(params)
    if secret:
        q["secret"] = secret
    if channel:
        q["channel"] = channel
    url = addr + path + "?" + urlencode(q)
    with urlopen(url, timeout=15) as r:
        body = json.load(r)
    if body.get("code") != 0:
        raise SystemExit("引擎接口错误 %s: code=%s msg=%s" %
                         (path, body.get("code"), body.get("msg")))
    return body.get("data") or {}


def fmt_ms(ms):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ms / 1000))


def mb(n):
    return "%.1fMB" % (n / 1024.0 / 1024.0)


def is_old(s):
    end = int(s.get("end") or 0)
    return end > 0 and end <= cutoff


def print_seg(s, tag=""):
    print("  %s #%s %-8s %s ~ %s  %s" % (
        tag, s.get("object"), s.get("channel"),
        fmt_ms(int(s.get("start") or 0)), fmt_ms(int(s.get("end") or 0)),
        mb(int(s.get("size") or 0))))


# 按页拉取全部「已封口且早于 cutoff」的录像对象（query 单次最多 256 条）。
def collect_all():
    found = {}
    frm = 0
    for _ in range(100000):
        segs = api("/index/api/storage/record/query",
                   {"start": frm, "end": cutoff}).get("segments") or []
        new = 0
        for s in segs:
            oid = int(s["object"])
            if oid in found or not is_old(s):
                continue
            found[oid] = s
            new += 1
        if len(segs) < 256:
            break
        last_start = max(int(s["start"]) for s in segs)
        # 同一 start 可能有多个通道：有新增则原地重查去重，否则前移时间游标。
        frm = last_start if new > 0 else last_start + 1
        if frm > cutoff:
            break
    return [found[k] for k in sorted(found, key=lambda i: (int(found[i]["start"]), i))]


if dry:
    cands = collect_all()
    if not cands:
        print("[clean] 没有早于阈值的录像（cutoff=%s）" % fmt_ms(cutoff))
        sys.exit(0)
    total = sum(int(s.get("size") or 0) for s in cands)
    print("[clean] 待清理 %d 个对象，共 %s（cutoff=%s）:" %
          (len(cands), mb(total), fmt_ms(cutoff)))
    for s in cands:
        print_seg(s)
    if days == 0:
        print("[clean] 注意: --days 0 = 删除所有已结束录像（含当前录制段之前全部）")
    print("[clean] dry-run 结束，未删除任何文件")
    sys.exit(0)

if not yes:
    if not sys.stdin.isatty():
        raise SystemExit("[clean] 非交互环境请加 --yes 确认删除（或先用 --dry-run 预览）")
    cands = collect_all()
    if not cands:
        print("[clean] 没有早于阈值的录像（cutoff=%s）" % fmt_ms(cutoff))
        sys.exit(0)
    total = sum(int(s.get("size") or 0) for s in cands)
    print("[clean] 将清理 %d 个对象，共 %s（cutoff=%s）" %
          (len(cands), mb(total), fmt_ms(cutoff)))
    ans = input("[clean] 确认删除? [y/N] ").strip().lower()
    if ans not in ("y", "yes"):
        print("[clean] 已取消")
        sys.exit(0)

deleted_total = 0
freed = 0
failed = set()
stalled = 0
while True:
    segs = api("/index/api/storage/record/query", {"start": 0, "end": cutoff}).get("segments") or []
    cands = [s for s in segs if is_old(s) and int(s["object"]) not in failed][:200]
    if not cands:
        break
    ids = [str(int(s["object"])) for s in cands]
    try:
        d = api("/index/api/storage/record/delete", {"objects": ",".join(ids)})
    except SystemExit as e:
        print("[clean] 删除失败: %s" % e)
        break
    deleted = int(d.get("deleted") or 0)
    for s in cands:
        print_seg(s, "del")
    if deleted > 0:
        deleted_total += deleted
        freed += sum(int(s.get("size") or 0) for s in cands[:deleted])
        stalled = 0
    if deleted == 0:
        stalled += 1
        for s in cands:
            failed.add(int(s["object"]))
        if stalled > 3:
            print("[clean] 连续删除失败，保留 %d 个对象未删" % len(failed))
            break
    if deleted < len(cands):
        # 有对象未删（可能在用/失败）：下次重查时跳过已失败项，避免死循环。
        pass

print("[clean] 完成：删除 %d 个对象，释放约 %s" % (deleted_total, mb(freed)))
if failed:
    sys.exit(1)
PY
}

main() {
  local cmd="${1:-help}"
  shift || true
  case "$cmd" in
    start) cmd_start "$@" ;;
    stop) cmd_stop "$@" ;;
    restart) cmd_restart "$@" ;;
    status) cmd_status "$@" ;;
    clean) cmd_clean "$@" ;;
    help|-h|--help) usage ;;
    *) echo "zcloudctl: 未知命令 $cmd" >&2; usage; exit 2 ;;
  esac
}

main "$@"
