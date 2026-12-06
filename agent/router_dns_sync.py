"""Host-side router DNS transition hook. Uses managed LXC, no router secrets on host."""
import json
import logging
import subprocess
import time
from pathlib import Path

LOG=logging.getLogger('ppm.router')
MANIFEST=Path('/etc/proxmox-power-manager/installation.json')
STATE=Path('/var/lib/proxmox-power-manager/router-dns-state.json')
from router_dns_history import record as record_event

def log_event(mode, status, reason, previous=None, current=None, error=None):
    try: record_event(mode, status, reason, previous, current, error)
    except (OSError, ValueError) as exc: LOG.warning('Router DNS history unavailable: %s', exc)

def save_state(state):
    STATE.parent.mkdir(parents=True,exist_ok=True)
    tmp=STATE.with_suffix('.tmp')
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)


DNS_GRACE_SECONDS = 300


def backup_wait_remaining(previous=None):
    if previous is None:
        try:
            previous = json.loads(STATE.read_text())
        except (OSError, ValueError):
            return 0
    since = previous.get('backup_since')
    return max(0, int(since) + DNS_GRACE_SECONDS - int(time.time())) if type(since) is int else 0


def backup_ready(state, before_stop):
    if not before_stop or state.get('mode') != 'backup':
        return not before_stop
    if type(state.get('backup_since')) is not int:
        state['backup_since'] = int(time.time())
        save_state(state)
    remaining = backup_wait_remaining(state)
    if remaining:
        LOG.info('DNS backup confirmed; waiting %ss before stopping guests', remaining)
    return remaining == 0


def sync(ac_online, *, before_stop=False):
    """Return False if enabled automation failed to apply requested profile."""
    if not MANIFEST.exists(): return True
    try:
        manifest=json.loads(MANIFEST.read_text())
        ctid=manifest.get('web_ctid')
        if type(ctid) is not int: return True
        previous = json.loads(STATE.read_text()) if STATE.exists() else {}
        if subprocess.run(['pct','status',str(ctid)],capture_output=True,text=True,timeout=12).stdout.strip()!='status: running':
            LOG.warning('Router DNS Web LXC %s is not running',ctid)
            return previous.get('enabled') is False or backup_ready(previous, before_stop)
        path = '/etc/proxmox-power-manager/router.json'
        read_config = (
            'import pathlib,sys\n'
            'try: print(pathlib.Path(sys.argv[1]).read_text())\n'
            'except FileNotFoundError: print("{}")'
        )
        raw=subprocess.run(['pct','exec',str(ctid),'--','python3','-c',read_config,path],
                           capture_output=True,text=True,timeout=15,check=True)
        config=json.loads(raw.stdout)
        if config.get('enabled') is not True:
            save_state({'enabled': False})
            return True
        timing = config.get('switch_timing','power_loss')
        if timing not in ('power_loss','before_stop'):
            raise ValueError('Invalid DNS switching timing')
        mode = 'backup' if before_stop or (not ac_online and (timing == 'power_loss' or previous.get('mode') == 'backup')) else 'normal'
        dns_config = {k:config.get(k) for k in ('url','normal_primary','normal_secondary','backup_primary','backup_secondary')}
        if previous.get('mode') == mode and previous.get('config') == dns_config:
            return backup_ready(previous, before_stop)
        previous_mode = previous.get('mode')
        save_state({'enabled':True})
        proc=subprocess.run(['pct','exec',str(ctid),'--','node','/opt/proxmox-power-manager/web/router_worker.js',mode],capture_output=True,text=True,timeout=110)
        if proc.returncode:
            LOG.error('Router DNS %s failed: %s',mode,(proc.stderr or proc.stdout)[-300:])
            log_event(mode, 'error', 'Before stopping guests' if before_stop else ('AC restored' if ac_online else 'AC lost'), previous_mode, mode, (proc.stderr or proc.stdout)[-250:])
            return False
        new_state = {'enabled':True,'mode':mode,'config':dns_config}
        if mode == 'backup':
            new_state['backup_since'] = int(time.time())
        save_state(new_state)
        LOG.info('Router DNS profile applied: %s',mode)
        log_event(mode, 'success', 'Before stopping guests' if before_stop else ('AC restored' if ac_online else 'AC lost'), previous_mode, mode)
        from telegram_notify import send
        send(('DNS restored: normal' if mode=='normal' else 'DNS switched: backup'),'dns')
        return backup_ready(new_state, before_stop)
    except (OSError,ValueError,subprocess.SubprocessError) as exc:
        LOG.error('Router DNS synchronization failed: %s',exc)
        log_event('backup' if before_stop or not ac_online else 'normal', 'error', 'Synchronization failure', error=exc)
        return False
