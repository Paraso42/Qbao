#!/bin/bash
# Qbao 单点服务看门狗 —— 每分钟由 cron 调用，检查 Caddy(443) 与 PostgreSQL(5432) 是否真的在服务。
#
# 来历（2026-10-26 生产事故）：
#   caddy.service 来自 Caddy 官方 apt 包，单元里**没有 Restart=**（systemd 默认 no）；
#   postgresql@14-main.service 来自发行版包，同样没有 Restart=，且 ExecStart 带 `-` 前缀
#   （启动失败被忽略，systemd 不会判定失败、也不会重试）。
#   这台机器只有 890MB 内存，OOM killer 会隔三差五杀掉一个进程：2026-10-25 19:55 杀了
#   PostgreSQL（整站带库功能瘫了 22 小时），10-26 13:19 杀了 Caddy（整站 521 达 4 小时 45 分，
#   桌面端自动更新因此报 `521 ... /desktop/update/stable/latest.yml`）。
#   两个单元都没有任何自愈能力，所以「一次 OOM」等于「一次长时间停机」。
#
# 本脚本做两件事（都只做「不在就拉起」，不改配置）：
#   1) 443/tcp 必须处于 LISTEN —— Caddy 单元是 active 但没监听（证书/配置/端口被占）时也能兜住；
#   2) pg_isready 通过 —— PG 的 forking 启动失败会被忽略，只有真正问一句才知道它在不在。
#
# 手动暂停（维护窗口）：touch /etc/qbao-watchdog.disabled ；恢复：rm 掉该文件。
# 日志：/var/log/qbao-watchdog.log（>1MB 自动截断保留末 256KB）

set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
LOG=/var/log/qbao-watchdog.log
LOCK=/etc/qbao-watchdog.disabled

[ -e "$LOCK" ] && exit 0

ts() { date '+%Y-%m-%d %H:%M:%S'; }
log() { echo "$(ts) $*" >>"$LOG"; }

# 日志无界增长保护
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 1048576 ]; then
    tail -c 262144 "$LOG" >"$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi

# —— 1) Caddy：看端口，不看 systemd 状态 ——
if ! ss -lntH 2>/dev/null | grep -q ':443 '; then
    log "caddy: 443/tcp 未监听（unit=$(systemctl is-active caddy 2>/dev/null)）→ 重启"
    systemctl reset-failed caddy >/dev/null 2>&1
    systemctl restart caddy >/dev/null 2>&1
    ok=0
    for _ in 1 2 3 4 5; do
        sleep 2
        if ss -lntH 2>/dev/null | grep -q ':443 '; then ok=1; break; fi
    done
    if [ "$ok" = 1 ]; then
        log "caddy: 已恢复监听 443"
    else
        log "caddy: 重启后仍未监听，需人工介入（caddy validate --config /etc/caddy/Caddyfile）"
    fi
fi

# —— 2) PostgreSQL：问一句 pg_isready ——
if ! pg_isready -q -h 127.0.0.1 -p 5432 2>/dev/null; then
    log "postgres: 5432 未就绪 → 尝试拉起 cluster 14/main"
    systemctl reset-failed postgresql@14-main >/dev/null 2>&1
    pg_ctlcluster 14 main start >>"$LOG" 2>&1
    if pg_isready -q -h 127.0.0.1 -p 5432 2>/dev/null; then
        log "postgres: 已恢复"
    else
        log "postgres: 拉起失败，需人工介入（tail /var/log/postgresql/postgresql-14-main.log）"
    fi
fi

exit 0
