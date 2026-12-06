#!/usr/bin/env bash
# Update an installed Proxmox Power Manager, including its managed web LXC.
set -Eeuo pipefail
[[ $EUID -eq 0 ]] || { echo 'Run as root on Proxmox' >&2; exit 1; }
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
started_at=$SECONDS
step=0
log_step() {
  step=$((step + 1))
  printf '\n[%s] [Step %02d] %s (elapsed %ss)\n' "$(date '+%H:%M:%S')" "$step" "$*" "$((SECONDS - started_at))"
}
exec 9>/run/proxmox-power-manager-update.lock
flock -n 9 || { echo 'Another PPM update is running' >&2; exit 1; }
BASE=/opt/proxmox-power-manager
CFG=/etc/proxmox-power-manager
[[ -f "$BASE/agent/power_manager.py" ]] || { echo 'Host agent not installed' >&2; exit 1; }
command -v pct >/dev/null || { echo 'Proxmox pct command required' >&2; exit 1; }
log_step "Checking Python syntax and running tests"
python3 -m py_compile "$ROOT"/agent/{power_manager,control,api,charge_control,battery_info,power_events,event_history,router_dns_sync,router_dns_history,telegram_notify}.py "$ROOT"/web/{server,auth,oidc,oidc_discovery}.py "$ROOT"/scripts/{cleanup_watch,cleanup_plan}.py
if [[ -d "$ROOT/tests" ]]; then
  python3 -m unittest discover -s "$ROOT/tests" -v
fi
if command -v node >/dev/null; then node --check "$ROOT/web/app.js"; node --check "$ROOT/web/router_worker.js"; fi
log_step "Checking configuration and guest recovery state"
python3 - <<'PY'
import json,pathlib
cfg=json.loads(pathlib.Path('/etc/proxmox-power-manager/config.json').read_text())
if pathlib.Path('/var/lib/proxmox-power-manager/state.json').exists():
    raise SystemExit('Pending guest recovery: refusing update')
PY
ctid=""
if [[ -f "$CFG/installation.json" ]]; then
  ctid="$(python3 - <<'PY'
import json
d=json.load(open('/etc/proxmox-power-manager/installation.json'))
v=d.get('web_ctid')
if type(v) is not int or not 100 <= v <= 999999:
    raise SystemExit('Invalid web CTID in installation manifest')
print(v)
PY
)"
fi
if [[ -z "$ctid" && -f "$CFG/web.env" ]]; then
  echo 'Web configuration exists but managed CTID is unknown; refusing partial update.' >&2
  exit 1
fi
if [[ -n "$ctid" ]]; then
  pct status "$ctid" | grep -q 'running' || { echo "Web CT $ctid must be running" >&2; exit 1; }
  pct exec "$ctid" -- test -f /etc/proxmox-power-manager/auth.json || {
    echo 'Web auth config missing; refusing update' >&2; exit 1;
  }
fi
log_step "Creating backups"
stamp="$(date +%Y%m%d%H%M%S)"
backup="/var/backups/proxmox-power-manager/$stamp"
mkdir -p "$backup/agent" "$backup/systemd" "$backup/cleanup"
if [[ -d "$BASE/cleanup" ]]; then cp -a "$BASE/cleanup/." "$backup/cleanup/"; fi
cp -a "$BASE/agent/." "$backup/agent/"
for unit in proxmox-power-manager.service proxmox-power-manager-api.service; do
  [[ ! -f "/etc/systemd/system/$unit" ]] || cp -a "/etc/systemd/system/$unit" "$backup/systemd/"
done
web_backup="/opt/proxmox-power-manager/web-backup-$stamp"
if [[ -n "$ctid" ]]; then
  pct exec "$ctid" -- cp -a /opt/proxmox-power-manager/web "$web_backup"
  pct exec "$ctid" -- cp -a /etc/systemd/system/proxmox-power-manager-web.service "$web_backup.service"
fi
rollback() {
  echo 'Update failed; rolling back application files' >&2
  cp -a "$backup/agent/." "$BASE/agent/"
  if [[ -d "$BASE/cleanup" ]]; then cp -a "$backup/cleanup/." "$BASE/cleanup/"; fi
  cp -a "$backup/systemd/." /etc/systemd/system/
  systemctl daemon-reload
  systemctl restart proxmox-power-manager.service || true
  if systemctl is-enabled --quiet proxmox-power-manager-api.service 2>/dev/null; then
    systemctl restart proxmox-power-manager-api.service || true
  fi
  if [[ -n "$ctid" ]]; then
    pct exec "$ctid" -- cp -a "$web_backup/." /opt/proxmox-power-manager/web/ || true
    pct exec "$ctid" -- cp -a "$web_backup.service" /etc/systemd/system/proxmox-power-manager-web.service || true
    pct exec "$ctid" -- systemctl daemon-reload || true
    pct exec "$ctid" -- systemctl restart proxmox-power-manager-web.service || true
  fi
}
trap rollback ERR
install -d -m 0755 /etc/systemd/journald@ppm.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=50M\nRuntimeMaxUse=50M\nSystemMaxFileSize=5M\nRuntimeMaxFileSize=5M\nMaxRetentionSec=30day\nMaxFileSec=1day\n' > /etc/systemd/journald@ppm.conf.d/90-ppm-retention.conf
if systemctl is-active --quiet systemd-journald@ppm.service; then systemctl restart systemd-journald@ppm.service; fi
log_step "Deploying and restarting host agent"
for f in power_manager.py control.py api.py simulator.py charge_control.py battery_info.py power_events.py event_history.py router_dns_sync.py router_dns_history.py telegram_notify.py; do
  install -m 0755 "$ROOT/agent/$f" "$BASE/agent/$f"
done
for unit in proxmox-power-manager.service proxmox-power-manager-api.service proxmox-power-manager-cleanup.service proxmox-power-manager-cleanup.timer; do
  if [[ -f "/etc/systemd/system/$unit" ]]; then
    install -m 0644 "$ROOT/systemd/$unit" "/etc/systemd/system/$unit"
  fi
done
if [[ -f "$CFG/installation.json" ]]; then
  install -d -m 0755 "$BASE/cleanup"
  install -m 0755 "$ROOT/scripts/cleanup_watch.py" "$BASE/cleanup/cleanup_watch.py"
  install -m 0755 "$ROOT/scripts/cleanup_plan.py" "$BASE/cleanup/cleanup_plan.py"
fi
systemctl daemon-reload
systemctl restart proxmox-power-manager.service
systemctl is-active --quiet proxmox-power-manager.service
if systemctl is-enabled --quiet proxmox-power-manager-api.service 2>/dev/null; then
  systemctl restart proxmox-power-manager-api.service
  systemctl is-active --quiet proxmox-power-manager-api.service
fi
if [[ -n "$ctid" ]]; then
  log_step "Copying web files into LXC $ctid"
  for f in server.py auth.py oidc.py oidc_discovery.py router_settings.py index.html app.js; do
    pct push "$ctid" "$ROOT/web/$f" "/opt/proxmox-power-manager/web/$f"
  done
  for f in package.json router_dns.js router_worker.js; do pct push "$ctid" "$ROOT/web/$f" "/opt/proxmox-power-manager/web/$f"; done
  pct push "$ctid" "$ROOT/scripts/install_router_dependencies.sh" /tmp/ppm-install-router-deps.sh
  log_step "Installing Node.js, Playwright and Chromium in LXC $ctid (may take several minutes)"
  pct exec "$ctid" -- bash /tmp/ppm-install-router-deps.sh
  log_step "Restarting and checking web UI"
  pct exec "$ctid" -- rm -f /tmp/ppm-install-router-deps.sh
  pct push "$ctid" "$ROOT/systemd/proxmox-power-manager-web.service" /etc/systemd/system/proxmox-power-manager-web.service
  pct exec "$ctid" -- systemctl daemon-reload
  pct exec "$ctid" -- systemctl restart proxmox-power-manager-web.service
  pct exec "$ctid" -- systemctl is-active --quiet proxmox-power-manager-web.service
fi
install -m 0755 "$ROOT/scripts/ppm" /usr/local/bin/ppm
trap - ERR
# Retention is best-effort and must never trigger application rollback.
log_step "Pruning old PPM update backups (keep 3)"
prune_code="$(cat <<'PY'
import pathlib, re, shutil, sys
root = pathlib.Path(sys.argv[1])
prefix = sys.argv[2]
current = sys.argv[3]
pattern = re.compile(re.escape(prefix) + r'[0-9]{14}')
if not root.is_dir() or root.is_symlink():
    raise SystemExit('Backup directory unavailable')
candidates = sorted(
    (p for p in root.iterdir() if pattern.fullmatch(p.name)
     and p.is_dir() and not p.is_symlink()),
    key=lambda p: p.name, reverse=True)
# Always retain the backup from this update, even if the clock moved.
keep = {current}
for p in candidates:
    if len(keep) >= 3:
        break
    keep.add(p.name)
removed = 0
bytes_removed = 0
for p in candidates:
    if p.name in keep:
        continue
    size = sum(f.lstat().st_blocks * 512 for f in p.rglob('*')
               if f.is_file() and not f.is_symlink())
    shutil.rmtree(p)
    if prefix:
        unit = p.with_name(p.name + '.service')
        if unit.is_file() and not unit.is_symlink():
            size += unit.stat().st_blocks * 512
            unit.unlink()
    removed += 1
    bytes_removed += size
print(f'Removed {removed} old backups; approximately {bytes_removed / 1048576:.1f} MiB reclaimed')
PY
)"
if ! python3 -c "$prune_code" /var/backups/proxmox-power-manager "" "$stamp"; then
  echo 'Warning: host backup cleanup incomplete' >&2
fi
if [[ -n "$ctid" ]]; then
  if ! pct exec "$ctid" -- python3 -c "$prune_code" "$BASE" web-backup- "web-backup-$stamp"; then
    echo 'Warning: web backup cleanup incomplete' >&2
  fi
fi
log_step "Update finished"
echo "Update successful. Host backup: $backup"
if [[ -n "$ctid" ]]; then
  echo "Web LXC $ctid updated. Web backup: $web_backup"
fi
echo 'Configuration, authentication, API tokens and recovery state were not modified.'
