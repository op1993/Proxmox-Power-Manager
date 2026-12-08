#!/usr/bin/env python3
"""Proxmox host power manager. No third-party Python dependencies."""
import argparse
import fcntl
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import time
import shutil

CONFIG = Path('/etc/proxmox-power-manager/config.json')
STATE = Path('/var/lib/proxmox-power-manager/state.json')
LOCK = Path('/run/proxmox-power-manager.lock')
HDD_STATE = Path('/var/lib/proxmox-power-manager/hdd-state.json')
CPU_GOVERNORS = ('powersave', 'schedutil', 'performance')
DEFAULTS = dict(enabled=False, sleep_threshold=30, low_threshold=15,
                critical_threshold=8, normal_wake_minutes=15, low_wake_minutes=60,
                check_seconds=60, shutdown_timeout=120, force_stop_sleep=False, force_stop_low=False,
                ac_path='/sys/class/power_supply/ADP0/online',
                battery_path='/sys/class/power_supply/BAT0/capacity',
                manage_vms=True, critical_action='poweroff',
                minimum_restore_percent=0, charge_control_enabled=False, cpu_power_mode_enabled=False,
                cpu_governor_battery='powersave', cpu_governor_ac='schedutil',
                charge_upper_percent=80,
                hdd_spindown_enabled=False, hdd_disks=[])
logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s', stream=sys.stdout)
log = logging.getLogger('ppm')


def atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix('.tmp')
    with open(tmp, 'w') as f:
        json.dump(data, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    directory = os.open(path.parent, os.O_RDONLY)
    try: os.fsync(directory)
    finally: os.close(directory)


def validate(cfg):
    cfg = {**DEFAULTS, **cfg}
    for k in ('sleep_threshold','low_threshold','critical_threshold','normal_wake_minutes',
              'low_wake_minutes','check_seconds','shutdown_timeout','minimum_restore_percent'):
        if type(cfg[k]) is not int: raise ValueError(f'{k} must be integer')
    for key in ('cpu_governor_battery', 'cpu_governor_ac'):
        if cfg[key] not in CPU_GOVERNORS:
            raise ValueError(f'Invalid CPU governor: {key}')
    if type(cfg['cpu_power_mode_enabled']) is not bool: raise ValueError('cpu_power_mode_enabled must be boolean')
    if type(cfg['charge_control_enabled']) is not bool: raise ValueError('charge_control_enabled must be boolean')
    if type(cfg['charge_upper_percent']) is not int or not 1 <= cfg['charge_upper_percent'] <= 100:
        raise ValueError('Invalid charge upper threshold')
    if type(cfg['enabled']) is not bool or type(cfg['manage_vms']) is not bool:
        raise ValueError('enabled/manage_vms must be boolean')
    if not (0 < cfg['critical_threshold'] < cfg['low_threshold'] < cfg['sleep_threshold'] <= 100):
        raise ValueError('Thresholds must satisfy critical < low < sleep <= 100')
    for k in ('normal_wake_minutes','low_wake_minutes'):
        if not 1 <= cfg[k] <= 1440: raise ValueError(f'Invalid {k}')
    if not 10 <= cfg['check_seconds'] <= 3600: raise ValueError('Invalid check_seconds')
    if not 30 <= cfg['shutdown_timeout'] <= 3600: raise ValueError('Invalid shutdown_timeout')
    if not 0 <= cfg['minimum_restore_percent'] <= 100: raise ValueError('Invalid minimum_restore_percent')
    for key in ('force_stop_sleep','force_stop_low'):
        if type(cfg[key]) is not bool: raise ValueError(f'{key} must be boolean')
    if type(cfg['hdd_spindown_enabled']) is not bool: raise ValueError('hdd_spindown_enabled must be boolean')
    if type(cfg['hdd_disks']) is not list or len(cfg['hdd_disks']) > 16:
        raise ValueError('Invalid HDD selection')
    for disk in cfg['hdd_disks']:
        if type(disk) is not dict or set(disk) != {'device', 'mountpoint'}:
            raise ValueError('Invalid HDD entry')
        if not isinstance(disk['device'], str) or not disk['device'].startswith('/dev/disk/by-id/'):
            raise ValueError('HDD requires stable by-id path')
        if not isinstance(disk['mountpoint'], str) or not disk['mountpoint'].startswith('/') or disk['mountpoint'] == '/':
            raise ValueError('Invalid HDD mountpoint')
    if len({x['device'] for x in cfg['hdd_disks']}) != len(cfg['hdd_disks']):
        raise ValueError('Duplicate HDD')
    if cfg['hdd_spindown_enabled'] and not cfg['hdd_disks']:
        raise ValueError('Select at least one HDD')
    if cfg['critical_action'] not in ('poweroff','warn'): raise ValueError('Invalid critical_action')
    priorities = cfg.get('guest_priorities', {})
    if not isinstance(priorities, dict) or any(not isinstance(k,str) or not k.startswith(('ct:','vm:')) or not k.split(':',1)[1].isdigit() or type(v) is not int or not 0<=v<=100 for k,v in priorities.items()):
        raise ValueError('Invalid guest priorities')
    return cfg


def guest_order(cfg, kind, guests, stopping=False):
    priorities = cfg.get('guest_priorities', {})
    return sorted(guests, key=lambda g: priorities.get(f'{kind}:{g}',50), reverse=stopping)


def load_config():
    return validate(json.loads(CONFIG.read_text()) if CONFIG.exists() else {})


def read_int(path):
    return int(Path(path).read_text().strip())


def run(*args, timeout=180, check=True):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=check)


def running_cts():
    return [int(p[0]) for line in run('pct','list').stdout.splitlines()[1:]
            if (p := line.split()) and len(p) > 1 and p[1] == 'running']


def running_vms():
    output = run('qm','list').stdout.splitlines()[1:]
    return [int(p[0]) for line in output if (p := line.split()) and 'running' in p[1:]]


def ct_running(ct):
    return run('pct','status',str(ct),check=False).stdout.strip() == 'status: running'


def vm_running(vm):
    return run('qm','status',str(vm),check=False).stdout.strip() == 'status: running'


def state():
    if not STATE.exists(): return None
    data = json.loads(STATE.read_text())
    if 'vms' not in data: data['vms'] = []  # upgrade v0.2 state
    return data


def ac_online(cfg): return read_int(cfg['ac_path']) == 1


def stop_guests(cfg, force=False):
    saved = state()
    if saved is None:
        saved = dict(containers=running_cts(), vms=running_vms() if cfg['manage_vms'] else [],
                     created_at=int(time.time()))
        atomic_json(STATE, saved)  # write-ahead recovery record
    timeout = cfg['shutdown_timeout']
    for ct in guest_order(cfg,'ct',saved['containers'],stopping=True):
        if ct_running(ct):
            log.info('Gracefully shutting down LXC %s', ct)
            try: run('pct','shutdown',str(ct),'--timeout',str(timeout),timeout=timeout+30)
            except (OSError,subprocess.SubprocessError) as e:
                log.error('LXC %s shutdown failed: %s',ct,e)
        if ct_running(ct):
            if not force or ac_online(cfg):
                log.error('LXC %s remains running; suspend aborted',ct)
                return False
            log.critical('Force stopping LXC %s after graceful timeout',ct)
            try: run('pct','stop',str(ct),'--timeout','30',timeout=45)
            except (OSError,subprocess.SubprocessError) as e: log.error('LXC %s force stop failed: %s',ct,e)
            if ct_running(ct): return False
    for vm in guest_order(cfg,'vm',saved['vms'],stopping=True):
        if vm_running(vm):
            log.info('Gracefully shutting down VM %s',vm)
            try:
                run('qm','shutdown',str(vm),'--timeout',str(timeout),timeout=timeout+30)
            except (OSError,subprocess.SubprocessError) as e:
                log.error('VM %s shutdown failed: %s',vm,e)
        if vm_running(vm):
            if not force or ac_online(cfg):
                log.error('VM %s remains running; suspend aborted',vm)
                return False
            log.critical('Force stopping VM %s after graceful timeout',vm)
            try: run('qm','stop',str(vm),'--timeout','30',timeout=45)
            except (OSError,subprocess.SubprocessError) as e: log.error('VM %s force stop failed: %s',vm,e)
            if vm_running(vm): return False
    # Never suspend with unexpected running guests, including untracked VMs.
    if running_cts() or running_vms():
        log.error('Unstopped guests remain: CT=%s VM=%s',running_cts(),running_vms())
        return False
    return True



def discover_hdds():
    """Return only mounted non-system rotational disks with stable identifiers."""
    import stat
    ls = json.loads(run('lsblk', '-J', '-b', '-o', 'NAME,PATH,TYPE,ROTA,SIZE,MODEL,MOUNTPOINTS').stdout)
    result = []
    for entry in ls['blockdevices']:
        if entry.get('type') != 'disk' or entry.get('rota') is not True:
            continue
        real = os.path.realpath(entry['path'])
        aliases = sorted(str(p) for p in Path('/dev/disk/by-id').glob('*')
                         if '-part' not in p.name and os.path.realpath(p) == real)
        if not aliases:
            continue
        for part in entry.get('children') or []:
            if part.get('type') != 'part':
                continue
            for mountpoint in part.get('mountpoints') or []:
                if not mountpoint or mountpoint == '/' or mountpoint.startswith(('/boot', '/etc/pve', '/var/lib/vz')):
                    continue
                if not Path(mountpoint).is_dir():
                    continue
                result.append(dict(device=aliases[0], mountpoint=mountpoint,
                                   model=(entry.get('model') or '').strip(), size=entry.get('size')))
    return result


def selected_disks(cfg):
    available = {(x['device'], x['mountpoint']): x for x in discover_hdds()}
    selected = []
    for disk in cfg['hdd_disks']:
        key = (disk['device'], disk['mountpoint'])
        if key not in available:
            raise RuntimeError('Selected HDD is missing or not safely mounted: ' + disk['device'])
        selected.append(disk)
    return selected


def mount_source(mountpoint):
    r = run('findmnt', '-n', '-o', 'SOURCE', '--mountpoint', mountpoint, check=False)
    return r.stdout.strip() if r.returncode == 0 else None


def hdd_state():
    """Persist HDD preparation intent and completed stops."""
    if not HDD_STATE.exists():
        return {}
    data = json.loads(HDD_STATE.read_text())
    if not isinstance(data, dict):
        raise RuntimeError('Invalid HDD recovery state')
    return data


def disk_identity(device):
    """Reject a missing or changed physical device, even with a saved marker."""
    path = Path(device)
    if not path.exists() or not path.is_symlink():
        raise RuntimeError('Selected HDD missing: ' + device)
    real = os.path.realpath(device)
    if not real.startswith('/dev/') or not Path(real).exists():
        raise RuntimeError('Selected HDD unavailable: ' + device)
    return real


def verify_hdd_idle(device):
    """Refuse to stop a disk with mounted filesystems or active block holders."""
    real = disk_identity(device)
    entries = json.loads(run('lsblk', '-J', '--tree', '-o', 'PATH,TYPE,ROTA,MOUNTPOINTS', real).stdout)['blockdevices']
    if len(entries) != 1 or entries[0]['type'] != 'disk' or entries[0]['rota'] is not True:
        raise RuntimeError('Not a rotational disk: ' + device)
    def check(entry):
        if any(entry.get('mountpoints') or []):
            raise RuntimeError('HDD has active mounts or swap: ' + device)
        if entry['type'] not in ('disk', 'part'):
            raise RuntimeError('HDD has active block consumers: ' + device)
        holders = Path('/sys/class/block') / Path(entry['path']).name / 'holders'
        if not holders.is_dir() or any(holders.iterdir()):
            raise RuntimeError('HDD has active or unknown block holders: ' + device)
        for child in entry.get('children') or []:
            check(child)
    check(entries[0])


def hdd_stop(cfg):
    prepared = hdd_state()
    if not shutil.which('sg_start'):
        raise RuntimeError('Install sg3-utils on the Proxmox host')
    for disk in cfg['hdd_disks']:
        device, mountpoint = disk['device'], disk['mountpoint']
        disk_identity(device)
        source = mount_source(mountpoint)
        previous = prepared.get(device)
        if previous is not None:
            if not isinstance(previous, dict) or previous.get('mountpoint') != mountpoint:
                raise RuntimeError('HDD identity or mountpoint changed: ' + device)
            if previous.get('phase', 'stopped') not in ('preparing', 'stopped'):
                raise RuntimeError('Unknown HDD preparation phase: ' + device)
            if not source and previous.get('phase', 'stopped') == 'stopped':
                verify_hdd_idle(device)
                log.info('HDD already prepared for sleep: %s', device)
                continue
        if source:
            selected_disks({**cfg, 'hdd_disks': [disk]})
            run('sync', timeout=60)
            # Persist recovery intent BEFORE unmount, including across crashes.
            prepared[device] = {'mountpoint': mountpoint, 'phase': 'preparing'}
            atomic_json(HDD_STATE, prepared)
            run('umount', mountpoint, timeout=60)
        elif previous is None:
            # A guest shutdown or external service may have released the mount.
            # Remount through fstab and validate the selected physical disk
            # before allowing the normal preparation path on the next attempt.
            run('mount', mountpoint, timeout=45)
            selected_disks({**cfg, 'hdd_disks': [disk]})
            run('sync', timeout=60)
            prepared[device] = {'mountpoint': mountpoint, 'phase': 'preparing'}
            atomic_json(HDD_STATE, prepared)
            run('umount', mountpoint, timeout=60)
        if mount_source(mountpoint):
            raise RuntimeError('HDD still mounted: ' + mountpoint)
        verify_hdd_idle(device)
        try:
            run('sg_start', '--readonly', '--stop', device, timeout=45)
        except (OSError, subprocess.SubprocessError) as exc:
            # Spindown is optional for system suspend. Only fall back when
            # the disk is still present and verified idle, with recovery intent.
            if mount_source(mountpoint):
                raise RuntimeError('HDD remounted during spindown: ' + mountpoint) from exc
            verify_hdd_idle(device)
            log.warning('HDD spindown failed; retaining recovery intent for retry: %s', exc)
            raise
        prepared[device] = {'mountpoint': mountpoint, 'phase': 'stopped'}
        atomic_json(HDD_STATE, prepared)
        log.info('HDD safely stopped: %s (%s)', device, mountpoint)
    return {'ok': True, 'stopped': len(cfg['hdd_disks'])}


def hdd_start(cfg):
    if not shutil.which('sg_start'):
        raise RuntimeError('Install sg3-utils on the Proxmox host')
    prepared = hdd_state()
    for disk in cfg['hdd_disks']:
        device, mountpoint = disk['device'], disk['mountpoint']
        disk_identity(device)
        previous = prepared.get(device)
        if previous is not None and (not isinstance(previous, dict) or previous.get('mountpoint') != mountpoint):
            raise RuntimeError('HDD identity or mountpoint changed: ' + device)
        if mount_source(mountpoint):
            # A mounted filesystem is not proof that the configured disk is
            # the source. Refuse to clear the recovery marker in that case.
            selected_disks({**cfg, 'hdd_disks': [disk]})
        else:
            if previous is not None:
                run('sg_start', '--readonly', '--start', device, timeout=45)
            # Without a marker, use the administrator's fstab mapping; never
            # start guests until discovery confirms the configured disk.
            run('mount', mountpoint, timeout=45)
            if not mount_source(mountpoint):
                raise RuntimeError('Failed to mount: ' + mountpoint)
            selected_disks({**cfg, 'hdd_disks': [disk]})
        if previous is not None:
            del prepared[device]
            atomic_json(HDD_STATE, prepared)
        log.info('HDD ready and mounted: %s (%s)', device, mountpoint)
    return {'ok': True, 'started': len(cfg['hdd_disks'])}


def record_restore(kind, guest, started, success):
    try:
        from contextlib import closing
        with closing(telemetry_db()) as db, db:
            db.execute('INSERT INTO recovery (t,kind,guest,seconds,success) VALUES (?,?,?,?,?)',
                       (int(time.time()),kind,str(guest),time.monotonic()-started,int(success)))
    except Exception:
        log.warning('Recovery telemetry unavailable', exc_info=True)

def check_restored_services():
    """Check TCP endpoints configured by the Proxmox administrator."""
    from ipaddress import ip_address
    from socket import create_connection
    from power_events import emit

    path = CONFIG.with_name('service-checks.json')
    if not path.exists():
        return []
    targets = json.loads(path.read_text())
    if not isinstance(targets, list) or len(targets) > 12:
        raise ValueError('Expected up to 12 service checks')
    endpoints = []
    for target in targets:
        if not isinstance(target, dict) or set(target) != {'name', 'address', 'port'}:
            raise ValueError('Expected name, address and port')
        name, address, port = (target[key] for key in ('name', 'address', 'port'))
        if not isinstance(name, str) or not name.isprintable() or not 1 <= len(name) <= 80:
            raise ValueError('Invalid service name')
        if not isinstance(address, str) or type(port) is not int or not 1 <= port <= 65535:
            raise ValueError('Invalid service endpoint')
        endpoints.append((name, str(ip_address(address)), port))

    unavailable = []
    for name, address, port in endpoints:
        try:
            with create_connection((address, port), timeout=1):
                pass
        except OSError:
            unavailable.append(name)
            emit('SERVICE_UNAVAILABLE', reason=f'TCP недоступен: {name}')
        else:
            emit('SERVICE_AVAILABLE', reason=f'TCP доступен: {name}')
    return unavailable



def restore_guests(cfg, allow_test_battery=False):
    saved = state()
    if saved is None: return
    if not ac_online(cfg) and not allow_test_battery: return
    if read_int(cfg['battery_path']) < cfg['minimum_restore_percent']:
        log.info('AC available; waiting for minimum battery charge before restore')
        return
    if cfg['hdd_spindown_enabled'] or saved.get('hdd_sleep_preparation') or hdd_state():
        try: hdd_start(cfg)
        except (OSError, subprocess.SubprocessError, ValueError, RuntimeError) as exc:
            log.error('HDD restore failed; guests will not start: %s', exc)
            __import__('power_events').emit('HDD_ERROR', reason='Восстановление HDD не удалось: ' + str(exc))
            return
    failed=[]
    for ct in guest_order(cfg,'ct',saved['containers']):
        if not ct_running(ct):
            started=time.monotonic()
            try: run('pct','start',str(ct))
            except (OSError,subprocess.SubprocessError) as e:
                log.error('LXC %s restore failed: %s',ct,e); failed.append(f'ct:{ct}')
            finally:
                try: record_restore('ct',ct,started,ct_running(ct))
                except Exception: log.warning('Cannot record CT recovery',exc_info=True)
    for vm in guest_order(cfg,'vm',saved['vms']):
        if not vm_running(vm):
            started=time.monotonic()
            try: run('qm','start',str(vm))
            except (OSError,subprocess.SubprocessError) as e:
                log.error('VM %s restore failed: %s',vm,e); failed.append(f'vm:{vm}')
            finally:
                try: record_restore('vm',vm,started,vm_running(vm))
                except Exception: log.warning('Cannot record VM recovery',exc_info=True)
    if not failed and all(ct_running(c) for c in saved['containers']) and all(vm_running(v) for v in saved['vms']):
        STATE.unlink(missing_ok=True)
        log.info('All recorded guests restored; state cleared')
        __import__('power_events').emit('GUESTS_RESTORED', reason='Электросеть восстановлена')
        from telegram_notify import send
        message = 'Proxmox Power Manager: все ранее остановленные LXC и VM запущены.'
        try:
            unavailable = check_restored_services()
            if unavailable:
                message += ' TCP недоступен: ' + ', '.join(unavailable)
        except (OSError, ValueError):
            log.warning('Cannot check restored services', exc_info=True)
            message += ' Проверка доступности сервисов завершилась ошибкой.'
        send(message, 'fully_restored')
    else: log.error('Restore incomplete; state retained: %s',failed)


def list_guests():
    guests = []
    for kind, command in (('ct', 'pct'), ('vm', 'qm')):
        result = run(command, 'list', timeout=10, check=False)
        if result.returncode:
            raise RuntimeError(f'Unable to list {kind} guests')
        for line in result.stdout.splitlines()[1:]:
            columns = line.split(maxsplit=3)
            if len(columns) >= 3 and columns[0].isascii() and columns[0].isdigit():
                name = columns[3] if kind == 'ct' and len(columns) > 3 else columns[1] if kind == 'vm' else ''
                guests.append({'key': f'{kind}:{columns[0]}', 'name': name})
    return guests



def status(cfg):
    frequency = read_cpu_frequency()
    try:
        sleep_test = sleep_test_status()
    except (OSError,ValueError,__import__('sqlite3').Error):
        sleep_test = {'phase':'unavailable'}
    return dict(ac_online=ac_online(cfg), battery_percent=read_int(cfg['battery_path']),
                enabled=cfg['enabled'], saved_state=state(),
                running_containers=running_cts(), running_vms=running_vms(),
                cpu_governors=read_cpu_governors(),
                cpu_frequency=frequency,
                sleep_test=sleep_test,
                charge_control=__import__('charge_control').report(cfg),
                battery_info=__import__('battery_info').snapshot(cfg['battery_path'],
                    cfg['charge_upper_percent'] if cfg['charge_control_enabled'] else 100))


def critical(cfg, observed_percent, dry_run=False):
    threshold = cfg['critical_threshold']
    log.warning('Critical battery reading: %s%% (threshold %s%%)', observed_percent, threshold)
    if dry_run or not cfg['enabled']:
        return
    time.sleep(2)
    if ac_online(cfg):
        restore_guests(cfg)
        return
    confirmed = read_int(cfg['battery_path'])
    if confirmed > threshold:
        log.warning('Critical reading not confirmed: %s%% -> %s%% (threshold %s%%)',
                    observed_percent, confirmed, threshold)
        return
    __import__('power_events').emit('BATTERY_CRITICAL', battery_percent=confirmed, reason=f'Порог {threshold}%')
    log.warning('Critical battery confirmed: %s%% -> %s%% (threshold %s%%)',
                observed_percent, confirmed, threshold)
    if not stop_guests(cfg):
        log.error('Guests did not shut down during critical battery handling')
    if ac_online(cfg):
        restore_guests(cfg)
        return
    if cfg['critical_action'] == 'poweroff':
        latest = read_int(cfg['battery_path'])
        if latest > threshold:
            log.warning('Poweroff cancelled: battery now %s%% (threshold %s%%)', latest, threshold)
            return
        __import__('power_events').emit('HOST_POWEROFF', battery_percent=latest, reason='Критический заряд')
        log.critical('Powering off at %s%% (threshold %s%%); restart on AC is not guaranteed',
                     latest, threshold)
        run('systemctl','poweroff','--no-block',timeout=15)



TELEMETRY = STATE.parent / 'telemetry.sqlite3'

_previous_cpu = None
_previous_cores = {}

def host_metrics():
    global _previous_cpu, _previous_cores
    from pathlib import Path
    temperatures = []
    for p in Path('/sys/class/thermal').glob('thermal_zone*'):
        try:
            kind = (p/'type').read_text().strip()
            if kind in ('x86_pkg_temp','cpu-thermal','acpitz'):
                temperatures.append(float((p/'temp').read_text())/1000)
        except (OSError, ValueError):
            pass
    mem = {}
    try:
        for line in Path('/proc/meminfo').read_text().splitlines():
            key, value = line.split(':',1)
            if key in ('MemTotal','MemAvailable'):
                mem[key] = int(value.split()[0])
    except (OSError, ValueError):
        pass
    cpu = None
    try:
        ticks = [int(x) for x in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
        total, idle = sum(ticks), ticks[3]+ticks[4]
        if _previous_cpu is not None:
            dt, di = total-_previous_cpu[0], idle-_previous_cpu[1]
            if dt>0 and 0<=di<=dt: cpu=100*(dt-di)/dt
        _previous_cpu=(total,idle)
    except (OSError, ValueError, IndexError):
        pass
    cores, current = {}, {}
    try:
        for line in Path('/proc/stat').read_text().splitlines():
            parts=line.split()
            if not parts or not parts[0].startswith('cpu') or not parts[0][3:].isdigit():
                continue
            ticks=[int(x) for x in parts[1:9]]
            name=parts[0]
            total,idle=sum(ticks),ticks[3]+ticks[4]
            current[name]=(total,idle)
            if name in _previous_cores:
                dt,di=total-_previous_cores[name][0],idle-_previous_cores[name][1]
                if dt>0 and 0<=di<=dt: cores[name]=100*(dt-di)/dt
        _previous_cores=current
    except (OSError, ValueError, IndexError):
        pass
    fans=[]
    for p in sorted(Path('/sys/class/hwmon').glob('hwmon*/fan*_input')):
        try:
            rpm=int(p.read_text())
            if rpm>=0: fans.append(rpm)
        except (OSError, ValueError):
            pass
    return {'cores':cores,'cpu_percent':cpu,'fan_rpm':max(fans,default=None),
            'temperature':max(temperatures,default=None),
            'ram_percent':100*(1-mem['MemAvailable']/mem['MemTotal']) if mem.get('MemTotal') and 'MemAvailable' in mem else None,
            'load1':os.getloadavg()[0]}

SMART_INTERVAL_SECONDS = 24 * 60 * 60


def collect_smart():
    """Read SMART at most once a day, including across agent restarts."""
    from contextlib import closing

    if not shutil.which('smartctl'):
        return
    now = int(time.time())
    with closing(telemetry_db()) as db, db:
        claimed = db.execute(
            'INSERT INTO smart_poll (id, t) VALUES (1, ?) '
            'ON CONFLICT(id) DO UPDATE SET t = excluded.t WHERE smart_poll.t <= ?',
            (now, now - SMART_INTERVAL_SECONDS)).rowcount
    if not claimed:
        return
    devices=json.loads(run('lsblk','-J','-o','PATH,TYPE,ROTA').stdout)
    with closing(telemetry_db()) as db, db:
        for disk in devices.get('blockdevices',[]):
            if disk.get('type')!='disk': continue
            device=disk['path']
            try:
                args=['smartctl','-j','-a']
                if disk.get('rota'): args+=['-n','standby']
                result=run(*args,device,timeout=15,check=False)
                data=json.loads(result.stdout)
                if result.returncode & 7: continue
                identity=data.get('serial_number') or device
                health=data.get('smart_status',{}).get('passed')
                temp=data.get('temperature',{}).get('current')
                db.execute('INSERT OR REPLACE INTO smart_history VALUES (?,?,?,?,?,?)',(now,identity,device,None if health is None else int(health),temp,json.dumps(data)))
            except (OSError,ValueError,subprocess.SubprocessError):
                log.warning('SMART unavailable for %s',device)

def telemetry_db():
    import sqlite3
    TELEMETRY.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(TELEMETRY, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    db = sqlite3.connect(TELEMETRY, timeout=5)
    db.execute('CREATE TABLE IF NOT EXISTS samples (t INTEGER PRIMARY KEY, p REAL, w REAL, ac INTEGER)')
    db.execute('CREATE TABLE IF NOT EXISTS estimates (t INTEGER PRIMARY KEY, remaining REAL, sleep REAL, low REAL, critical REAL, draw REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS sleep_cycles (t INTEGER PRIMARY KEY, wake INTEGER, planned INTEGER, before_p REAL, after_p REAL, before_wh REAL, after_wh REAL, ac INTEGER, elapsed REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS sleep_test (id INTEGER PRIMARY KEY CHECK(id=1), phase TEXT, report TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS sleep_wake_samples (t INTEGER PRIMARY KEY, sampled INTEGER, percent REAL, wh REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS health (t INTEGER PRIMARY KEY, health REAL, full REAL, temperature REAL, ram REAL, load1 REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS recovery (t INTEGER, kind TEXT, guest TEXT, seconds REAL, success INTEGER)')
    db.execute('CREATE TABLE IF NOT EXISTS hardware (t INTEGER PRIMARY KEY, cpu REAL, fan REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS cpu_modes (t INTEGER PRIMARY KEY, governor TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS cpu_frequency (t INTEGER PRIMARY KEY, mhz REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS cpu_cores (t INTEGER, core TEXT, usage REAL, PRIMARY KEY(t,core))')
    db.execute('CREATE TABLE IF NOT EXISTS battery_temperature (t INTEGER PRIMARY KEY, temperature REAL)')
    db.execute('CREATE TABLE IF NOT EXISTS smart_poll (id INTEGER PRIMARY KEY CHECK(id = 1), t INTEGER NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS smart_history (t INTEGER, identity TEXT, device TEXT, passed INTEGER, temperature REAL, details TEXT, PRIMARY KEY(t,identity))')
    return db

def record_telemetry(st, cfg):
    from contextlib import closing
    now = int(time.time())
    b = st['battery_info']
    ac = int(st['ac_online'])
    power = b.get('power_w')
    with closing(telemetry_db()) as db, db:
        db.execute('INSERT OR IGNORE INTO samples VALUES (?,?,?,?)', (now, st['battery_percent'], power, ac))
        m = host_metrics()
        try:
            battery_temp = float((Path(cfg['battery_path']).parent/'temp').read_text())/10
        except (OSError, ValueError):
            battery_temp = None
        db.execute('INSERT OR REPLACE INTO battery_temperature VALUES (?,?)',(now,battery_temp))
        db.executemany('INSERT OR REPLACE INTO cpu_cores VALUES (?,?,?)',[(now,k,v) for k,v in m['cores'].items()])
        db.execute('INSERT OR REPLACE INTO hardware VALUES (?,?,?)',(now,m['cpu_percent'],m['fan_rpm']))
        governors = sorted({value for value in st.get('cpu_governors', {}).values() if value})
        if governors:
            db.execute('INSERT OR REPLACE INTO cpu_modes VALUES (?,?)', (now, '/'.join(governors)))
        frequency = st.get('cpu_frequency')
        if frequency is not None:
            db.execute('INSERT OR REPLACE INTO cpu_frequency VALUES (?,?)', (now, frequency['average_mhz']))
        db.execute('INSERT OR REPLACE INTO health VALUES (?,?,?,?,?,?)',(now,b.get('health_percent'),b.get('energy_full_wh'),m['temperature'],m['ram_percent'],m['load1']))
        remaining = sleep = low = critical = draw = None
        if not ac and b.get('status') == 'Discharging':
            last_ac = db.execute('SELECT MAX(t) FROM samples WHERE ac=1 AND t>=?', (now-600,)).fetchone()[0]
            rates = db.execute('SELECT w FROM samples WHERE ac=0 AND w>0 AND t>? AND t<=?', (max(now-600,last_ac or 0),now)).fetchall()
            if power is not None and power>0 and rates:
                draw = sum(x[0] for x in rates)/len(rates)
                energy, full = b.get('energy_now_wh'), b.get('energy_full_wh')
                if energy is not None and full is not None and full>0:
                    remaining = energy/draw*60
                    if cfg['enabled']:
                        sleep, low, critical = [max(0,energy-full*cfg[k]/100)/draw*60 for k in ('sleep_threshold','low_threshold','critical_threshold')]
                elif b.get('time_remaining_minutes') is not None:
                    remaining = b['time_remaining_minutes']
                    p = st['battery_percent']
                    if cfg['enabled'] and p>0:
                        sleep, low, critical = [remaining*max(0,p-cfg[k])/p for k in ('sleep_threshold','low_threshold','critical_threshold')]
        db.execute('INSERT OR REPLACE INTO estimates VALUES (?,?,?,?,?,?)',(now,remaining,sleep,low,critical,draw))
        for table in ('samples','estimates','sleep_cycles','sleep_wake_samples','health','recovery','hardware','cpu_cores','cpu_frequency','cpu_modes','battery_temperature','smart_history'):
            db.execute('DELETE FROM '+table+' WHERE t < ?', (now - 31*86400,))

def battery_usage(db, since, until=None, compare_modes=False):
    """Integrate observed battery power and measured losses during offline sleep."""
    from math import isfinite
    until = int(time.time()) if until is None else until
    rows = db.execute('SELECT t, ac, w FROM samples WHERE t BETWEEN ? AND ? ORDER BY t', (since, until)).fetchall()
    modes = dict(db.execute('SELECT t, governor FROM cpu_modes WHERE t BETWEEN ? AND ?', (since, until))) if compare_modes else {}
    profile_usage = {}
    sleep = db.execute(
        'SELECT c.t,c.wake,c.before_wh,COALESCE(p.wh,c.after_wh),c.ac '
        'FROM sleep_cycles c LEFT JOIN sleep_wake_samples p ON p.t=c.t '
        'WHERE c.wake BETWEEN ? AND ? ORDER BY c.t', (since, until)).fetchall()
    awake_wh = asleep_wh = 0.0
    awake_seconds = asleep_seconds = 0
    sleep_index = 0
    for (start, ac, watts), (end, next_ac, next_watts) in zip(rows, rows[1:]):
        while sleep_index < len(sleep) and sleep[sleep_index][1] <= start:
            sleep_index += 1
        if sleep_index < len(sleep) and sleep[sleep_index][0] < end:
            continue
        seconds = end - start
        if ac == next_ac == 0 and 0 < seconds <= 180 and all(
                value is not None and isfinite(value) and value >= 0 for value in (watts, next_watts)):
            energy = (watts + next_watts) * seconds / 7200
            awake_wh += energy
            awake_seconds += seconds
            mode = modes.get(start)
            if mode in ('powersave', 'schedutil') and mode == modes.get(end):
                total = profile_usage.setdefault(mode, {'wh': 0.0, 'seconds': 0})
                total['wh'] += energy
                total['seconds'] += seconds
    for start, wake, before, after, ac in sleep:
        if start >= since and wake > start and ac == 0 and before is not None and after is not None and 0 <= after <= before:
            asleep_wh += before - after
            asleep_seconds += wake - start
    return {'awake_wh': awake_wh if awake_seconds else None,
            'asleep_wh': asleep_wh if asleep_seconds else None,
            'awake_seconds': awake_seconds, 'asleep_seconds': asleep_seconds, 'profiles': profile_usage}



def latest_outage(db, now, before=None):
    last_battery = db.execute(
        'SELECT t,p FROM samples WHERE ac=0 AND t<? ORDER BY t DESC LIMIT 1',
        (before if before is not None else now+1,)).fetchone()
    if last_battery is None:
        return None
    last_time, end_percent = last_battery
    previous_ac = db.execute('SELECT MAX(t) FROM samples WHERE ac=1 AND t<?', (last_time,)).fetchone()[0]
    start, start_percent = db.execute(
        'SELECT t,p FROM samples WHERE ac=0 AND t>? AND t<=? ORDER BY t LIMIT 1',
        (previous_ac or 0,last_time)).fetchone()
    restored = db.execute(
        'SELECT MIN(t) FROM samples WHERE ac=1 AND t>?', (last_time,)).fetchone()[0]
    end = restored if restored is not None else last_time
    usage = battery_usage(db,start,end)
    events = [{'timestamp_ms': start*1000, 'type': 'AC_LOST', 'battery_percent': start_percent}]
    if restored is not None:
        events.append({'timestamp_ms': restored*1000, 'type': 'AC_RESTORED'})
    recoveries = db.execute(
        'SELECT t,kind,guest,success FROM recovery WHERE t BETWEEN ? AND ? ORDER BY t LIMIT 100',
        (restored, min(before if before is not None else now,restored+900))).fetchall() if restored is not None else []
    for t, kind, guest, success in recoveries:
        events.append({'timestamp_ms': t*1000,'type': 'GUEST_START',
                       'reason': f'{kind.upper()} {guest}', 'success': success})
    sleep = db.execute(
        'SELECT t,wake,before_p,after_p FROM sleep_cycles WHERE t>=? AND wake<=? AND elapsed>=60 ORDER BY t',
        (start,end)).fetchall()
    for t,wake,before,after in sleep:
        events.extend(({'timestamp_ms': t*1000,'type': 'SLEEP_STARTED','battery_percent': before},
                       {'timestamp_ms': wake*1000,'type': 'SERVER_WOKE','battery_percent': after}))
    return {'start_ms': start*1000, 'end_ms': end*1000, 'ongoing': restored is None,
            'start_percent': start_percent,'end_percent': end_percent,
            'start_observed': previous_ac is not None,
            'last_battery_ms': last_time*1000, 'usage': usage,'events': events,
            'guest_attempts':len(recoveries), 'guest_successes':sum(bool(row[3]) for row in recoveries)}



def smart_indicators(raw_details):
    """Extract supported health counters from a stored smartctl JSON sample."""
    try:
        details = json.loads(raw_details)
    except (TypeError, ValueError):
        return {}
    if not isinstance(details, dict):
        return {}
    indicators = {}
    ata_ids = {5: 'reallocated', 197: 'pending', 198: 'uncorrectable', 199: 'crc_errors'}
    for attribute in details.get('ata_smart_attributes', {}).get('table', []):
        key = ata_ids.get(attribute.get('id'))
        value = attribute.get('raw', {}).get('value')
        if key and type(value) is int and value >= 0:
            indicators[key] = value
    nvme = details.get('nvme_smart_health_information_log', {})
    for key in ('percentage_used', 'available_spare', 'media_errors', 'critical_warning'):
        value = nvme.get(key)
        if type(value) is int and value >= 0:
            indicators[key] = value
    return indicators



def read_telemetry(days):
    from contextlib import closing
    if type(days) is not int or days not in (1,7,30):
        raise ValueError('Invalid telemetry range')
    bucket = {1:60,7:600,30:3600}[days]
    with closing(telemetry_db()) as db:
        rows = db.execute('SELECT MAX(s.t), AVG(s.p), AVG(s.w), MIN(s.ac), CASE WHEN MAX(s.ac)=0 THEN AVG(e.remaining) END, CASE WHEN MAX(s.ac)=0 THEN AVG(e.sleep) END, CASE WHEN MAX(s.ac)=0 THEN AVG(e.low) END, CASE WHEN MAX(s.ac)=0 THEN AVG(e.critical) END, CASE WHEN MAX(s.ac)=0 THEN AVG(e.draw) END, AVG(f.mhz), GROUP_CONCAT(DISTINCT m.governor) FROM samples s LEFT JOIN estimates e ON e.t=s.t LEFT JOIN cpu_frequency f ON f.t=s.t LEFT JOIN cpu_modes m ON m.t=s.t WHERE s.t >= ? GROUP BY s.t / ? ORDER BY MAX(s.t)', (int(time.time())-days*86400,bucket)).fetchall()
        power_rows = db.execute('SELECT t, ac FROM samples WHERE t >= ? ORDER BY t', (int(time.time())-days*86400,)).fetchall()
        now = int(time.time())
        usage = battery_usage(db, now-days*86400, now, compare_modes=True)
        outage = latest_outage(db, now)
        outages = []
        previous = outage
        for _ in range(10):
            if previous is None:
                break
            outages.append({key:value for key,value in previous.items() if key != 'events'})
            previous = latest_outage(db,now,before=previous['start_ms']//1000)
    intervals = []
    for (t, ac), (next_t, next_ac) in zip(power_rows, power_rows[1:]):
        # Do not infer grid state across sleep, missing samples or transitions.
        state = ac if next_t-t <= 180 and ac == next_ac else None
        if intervals and intervals[-1][2] == state and intervals[-1][1] == t*1000:
            intervals[-1][1] = next_t*1000
        else:
            intervals.append([t*1000,next_t*1000,state])
    with closing(telemetry_db()) as db:
        since = int(time.time()) - days * 86400
        smart = [dict(zip(('t','identity','device','passed','temperature'),row)) for row in db.execute('SELECT t,identity,device,passed,temperature FROM smart_history WHERE t>=? ORDER BY t DESC',(since,))]
        smart_latest = db.execute(
            'SELECT history.identity, history.t, history.device, history.passed, history.temperature, history.details '
            'FROM smart_history AS history JOIN (SELECT identity, MAX(t) AS t FROM smart_history GROUP BY identity) '
            'AS latest ON history.identity = latest.identity AND history.t = latest.t').fetchall()
        samples_by_key = {(sample['identity'], sample['t']): sample for sample in smart}
        for identity, timestamp, device, passed, temperature, details in smart_latest:
            sample = samples_by_key.get((identity, timestamp))
            if sample is None:
                sample = {'identity': identity, 't': timestamp, 'device': device,
                          'passed': passed, 'temperature': temperature, 'outside_range': True}
                smart.append(sample)
            sample['indicators'] = smart_indicators(details)
        cores = [dict(zip(('t','core','usage'),(row[0]*1000,*row[1:]))) for row in db.execute('SELECT MAX(t),core,AVG(usage) FROM cpu_cores WHERE t>=? GROUP BY t / ?,core ORDER BY MAX(t),core',(int(time.time())-days*86400,bucket))]
        recovery = [dict(zip(('t','kind','guest','seconds','success'),row)) for row in db.execute('SELECT t,kind,guest,seconds,success FROM recovery WHERE t>=? ORDER BY t DESC LIMIT 500',(int(time.time())-days*86400,))]
        health = [dict(zip(('t','health','full','temperature','ram','load1','cpu','fan','battery_temp','cpu_mhz'),(row[0]*1000,*row[1:]))) for row in db.execute('SELECT MAX(h.t),AVG(h.health),AVG(h.full),AVG(h.temperature),AVG(h.ram),AVG(h.load1),AVG(x.cpu),AVG(x.fan),AVG(b.temperature),AVG(f.mhz) FROM health h LEFT JOIN hardware x ON x.t=h.t LEFT JOIN battery_temperature b ON b.t=h.t LEFT JOIN cpu_frequency f ON f.t=h.t WHERE h.t>=? GROUP BY h.t / ? ORDER BY MAX(h.t)',(int(time.time())-days*86400,bucket))]
        cycles = []
        for row in db.execute(
                'SELECT c.*,p.sampled,p.percent,p.wh FROM sleep_cycles c '
                'LEFT JOIN sleep_wake_samples p ON p.t=c.t WHERE c.t>=? ORDER BY c.t', (since,)):
            cycle = dict(zip(('t','wake','planned','before_p','immediate_p','before_wh',
                              'immediate_wh','ac','elapsed','settled_at','settled_p','settled_wh'), row))
            cycle['after_p'] = cycle['settled_p'] if cycle['settled_p'] is not None else cycle['immediate_p']
            cycle['after_wh'] = cycle['settled_wh'] if cycle['settled_wh'] is not None else cycle['immediate_wh']
            cycles.append(cycle)
        for previous, current in zip(cycles, cycles[1:]):
            start = previous['settled_at']
            after = previous['settled_wh']
            before = current['before_wh']
            if (start is None or after is None or before is None
                    or previous['ac'] != 0 or current['ac'] != 0
                    or previous['elapsed'] < 60 or current['elapsed'] < 60
                    or start >= current['t'] or before > after):
                continue
            observed, on_ac = db.execute(
                'SELECT COUNT(*), MAX(ac) FROM samples WHERE t BETWEEN ? AND ?',
                (start, current['t'])).fetchone()
            if observed and on_ac == 0:
                current['between_wh'] = after - before
        if outage is not None:
            between = [c['between_wh'] for previous,c in zip(cycles,cycles[1:])
                       if 'between_wh' in c and previous['wake']*1000>=outage['start_ms']
                       and c['t']*1000<=outage['end_ms']]
            outage['between_wh'] = sum(between) if between else None
    if outage is not None:
        from event_history import power_period
        event_end = outage['end_ms'] if outage['ongoing'] else min(now*1000,outage['end_ms']+900000)
        try:
            recorded = power_period(outage['start_ms'],event_end)
        except (OSError, subprocess.SubprocessError):
            recorded = []
        observed_types = {event['type'] for event in recorded}
        outage['events'] = sorted(
            recorded + [event for event in outage['events'] if event['type'] not in observed_types],
            key=lambda event: event['timestamp_ms'])
    return {'outage': outage, 'outages': outages, 'battery_usage': usage, 'smart': smart, 'smartctl_available': shutil.which('smartctl') is not None, 'cores': cores, 'recovery': recovery, 'health': health, 'sleep_cycles': cycles, 'grid_intervals': intervals, 'grid_transitions': sum(1 for (t,a),(u,b) in zip(power_rows,power_rows[1:]) if u-t<=180 and a==1 and b==0), 'samples':[dict(zip(('t','p','w','ac','remaining','sleep','low','critical','draw','cpu_mhz','cpu_mode'),(row[0]*1000,*row[1:]))) for row in rows]}

CPU_POLICIES = Path('/sys/devices/system/cpu/cpufreq')


def read_cpu_frequency():
    frequencies = []
    for policy in sorted(CPU_POLICIES.glob('policy*')):
        for attribute in ('scaling_cur_freq', 'cpuinfo_cur_freq'):
            try:
                khz = read_int(policy / attribute)
            except (OSError, ValueError):
                continue
            if khz > 0:
                frequencies.append(khz / 1000)
                break
    if not frequencies:
        return None
    return {'average_mhz': sum(frequencies) / len(frequencies),
            'min_mhz': min(frequencies), 'max_mhz': max(frequencies)}



def read_cpu_governors():
    governors = {}
    for policy in sorted(CPU_POLICIES.glob('policy*')):
        try:
            governors[policy.name] = (policy / 'scaling_governor').read_text().strip()
        except OSError:
            governors[policy.name] = None
    return governors


def apply_cpu_power_mode(target):
    for policy in sorted(CPU_POLICIES.glob('policy*')):
        governor = policy / 'scaling_governor'
        try:
            available = (policy / 'scaling_available_governors').read_text().split()
            if target in available and governor.read_text().strip() != target:
                governor.write_text(target + '\n')
                log.info('CPU %s governor set to %s', policy.name, target)
        except OSError as exc:
            log.warning('CPU governor unchanged for %s: %s', policy.name, exc)



WAKE_SAMPLE_DELAY = 8


def settled_wake_sample(cfg, immediate, elapsed, on_ac):
    percent = immediate.get('capacity_percent')
    if on_ac or elapsed < 60 or percent is None or percent <= cfg['critical_threshold']:
        return None
    deadline = time.monotonic() + WAKE_SAMPLE_DELAY
    while time.monotonic() < deadline:
        time.sleep(max(0, min(1, deadline - time.monotonic())))
        if ac_online(cfg) or read_int(cfg['battery_path']) <= cfg['critical_threshold']:
            return None
    result = __import__('battery_info').snapshot(cfg['battery_path'])
    if ac_online(cfg):
        return None
    return int(time.time()), result.get('capacity_percent'), result.get('energy_now_wh')



def cycle(cfg, dry_run=False):
    if not dry_run and cfg.get('cpu_power_mode_enabled'):
        key = 'cpu_governor_ac' if ac_online(cfg) else 'cpu_governor_battery'
        apply_cpu_power_mode(cfg[key])
    if not dry_run:
        __import__('charge_control').tick(cfg)
    st = status(cfg)
    if not dry_run:
        try: record_telemetry(st, cfg)
        except Exception: log.warning('Telemetry unavailable', exc_info=True)
    if not dry_run:
        try:
            from power_events import observe
            observe(st['ac_online'], st['battery_percent'], st['battery_info'].get('status'), st['charge_control'].get('mode'), cfg)
        except (OSError, ValueError) as exc:
            log.warning('Event monitoring unavailable: %s', exc)
    if not dry_run and st['ac_online'] and not st['saved_state']:
        try: collect_smart()
        except Exception: log.warning('SMART collection failed',exc_info=True)
    router_ready = True
    if not dry_run:
        before_stop = not st['ac_online'] and cfg['enabled'] and (
            st['saved_state'] is not None or st['battery_percent'] <= cfg['sleep_threshold'])
        router_ready = __import__('router_dns_sync').sync(st['ac_online'],before_stop=before_stop)
    log.info('AC=%s battery=%s%% enabled=%s',st['ac_online'],st['battery_percent'],cfg['enabled'])
    if st['ac_online']:
        if not dry_run:
            restore_guests(cfg)
            try:
                from telegram_notify import weekly_report
                weekly_report()
            except Exception:
                log.warning('Weekly report unavailable', exc_info=True)
        return
    if not cfg['enabled']:
        if st['saved_state'] is not None:
            log.warning('Recovery state exists while automation is disabled; waiting for AC')
        return
    if st['saved_state'] is None and st['battery_percent'] > cfg['sleep_threshold']: return
    if not router_ready:
        log.warning('Router DNS backup or grace period pending; guests and host remain running')
        return
    if st['battery_percent'] <= cfg['critical_threshold']:
        critical(cfg, st['battery_percent'], dry_run); return
    minutes = cfg['low_wake_minutes'] if st['battery_percent'] <= cfg['low_threshold'] else cfg['normal_wake_minutes']
    if dry_run or not cfg['enabled']:
        log.info('Would stop guests and suspend for %s minutes',minutes); return
    current_percent = read_int(cfg['battery_path'])
    allow_force = (cfg['force_stop_low'] if current_percent <= cfg['low_threshold']
                   else cfg['force_stop_sleep'])
    if not stop_guests(cfg, force=allow_force): return
    if ac_online(cfg):
        log.info('AC returned before suspend'); restore_guests(cfg); return
    if cfg['hdd_spindown_enabled']:
        saved = state()
        if saved is None:
            raise RuntimeError('Missing guest recovery state before HDD preparation')
        if saved.get('hdd_sleep_preparation') in ('stopped', 'fallback'):
            log.info('HDD preparation already completed for this outage; skipping disk access')
        else:
            outcome = 'fallback'
            for attempt in range(1, 4):
                if ac_online(cfg):
                    restore_guests(cfg); return
                if read_int(cfg['battery_path']) <= cfg['critical_threshold']:
                    critical(cfg, read_int(cfg['battery_path'])); return
                try:
                    hdd_stop(cfg)
                    outcome = 'stopped'
                    break
                except (OSError, subprocess.SubprocessError, ValueError, RuntimeError) as exc:
                    log.warning('HDD preparation attempt %s/3 failed: %s', attempt, exc)
                    try:
                        __import__('power_events').emit('HDD_ERROR', reason=f'HDD preparation {attempt}/3: {exc}')
                    except Exception:
                        log.exception('Cannot record HDD error')
                    if attempt < 3:
                        time.sleep(10)
                    else:
                        log.warning('HDD retries exhausted; falling back to ordinary suspend')
                        run('sync', timeout=60)
            saved['hdd_sleep_preparation'] = outcome
            atomic_json(STATE, saved)
        if running_cts() or running_vms():
            log.error('Guests restarted during HDD preparation; suspend aborted')
            return
    if ac_online(cfg):
        restore_guests(cfg); return
    current_percent = read_int(cfg['battery_path'])
    if current_percent <= cfg['critical_threshold']:
        critical(cfg, current_percent); return
    return suspend_and_measure(cfg, minutes, 'Достигнут порог автоматического сна')['woke']


def suspend_and_measure(cfg, minutes, reason):
    # Not all systems support deep sleep. Let rtcwake select the available mode.
    __import__('power_events').emit('SLEEP_STARTED', battery_percent=read_int(cfg['battery_path']), duration_minutes=minutes, reason=reason)
    log.info('Requesting RTC suspend for %s minutes',minutes)
    report = {}
    before = None
    try:
        before = __import__('battery_info').snapshot(cfg['battery_path'])
    except Exception:
        log.warning('Sleep telemetry snapshot unavailable')
    sleep_start = int(time.time())
    sleep_clock = time.clock_gettime(time.CLOCK_BOOTTIME)
    awake_clock = time.monotonic()
    try:
        run('rtcwake','-m','mem','-s',str(minutes*60),timeout=minutes*60+300)
    except (OSError,subprocess.SubprocessError) as e:
        log.error('Suspend/wake failed: %s',e)
        failure = (getattr(e, 'stderr', '') or '').strip()
        __import__('power_events').emit('SLEEP_FAILED', reason=failure[:250] or 'Ошибка команды rtcwake')
        return {'woke':False,'reason':'Ошибка rtcwake'}
    wake = int(time.time())
    elapsed = time.clock_gettime(time.CLOCK_BOOTTIME) - sleep_clock
    suspended = elapsed - (time.monotonic() - awake_clock)
    if suspended < 1:
        log.warning('rtcwake returned without a measurable suspend')
        __import__('power_events').emit('SLEEP_FAILED', reason='rtcwake завершилась без подтверждённого сна')
        return {'woke':False,'reason':'Команда завершилась без подтверждённого сна'}
    report = {'woke':True,'elapsed':round(elapsed),'suspended_seconds':round(suspended),
              'before':before.get('capacity_percent') if before else None}
    try:
        from contextlib import closing
        after = __import__('battery_info').snapshot(cfg['battery_path'])
        on_ac = ac_online(cfg)
        report['after'] = after.get('capacity_percent')
        report['on_ac'] = on_ac
        if before is not None:
            settled = None
            try:
                settled = settled_wake_sample(cfg, after, elapsed, on_ac)
            except (OSError, ValueError):
                log.warning('Follow-up battery reading unavailable', exc_info=True)
            with closing(telemetry_db()) as db, db:
                db.execute('INSERT OR REPLACE INTO sleep_cycles VALUES (?,?,?,?,?,?,?,?,?)',
                           (sleep_start,wake,minutes,before.get('capacity_percent'),
                            after.get('capacity_percent'),before.get('energy_now_wh'),
                            after.get('energy_now_wh'),int(on_ac),elapsed))
                if settled is not None:
                    report['settled'] = settled[1]
                    db.execute('INSERT OR REPLACE INTO sleep_wake_samples VALUES (?,?,?,?)',
                               (sleep_start, *settled))
    except Exception:
        log.warning('Sleep telemetry recording unavailable', exc_info=True)
    __import__('power_events').emit('SERVER_WOKE', battery_percent=read_int(cfg['battery_path']), reason='Возврат из rtcwake')
    # A successful RTC wake requests an immediate full cycle, including AC and battery checks.
    # Do not recurse: the main loop reloads configuration and rechecks guest recovery state.
    return report


def sleep_test_status():
    from contextlib import closing
    with closing(telemetry_db()) as db:
        row = db.execute('SELECT phase,report FROM sleep_test WHERE id=1').fetchone()
    return {**json.loads(row[1]), 'phase': row[0]} if row else {'phase':'idle'}


def queue_sleep_test():
    from contextlib import closing
    cfg = load_config()
    if STATE.exists():
        raise ValueError('Сначала завершите текущее восстановление гостей')
    if not ac_online(cfg) and read_int(cfg['battery_path']) <= max(cfg['sleep_threshold'],cfg['minimum_restore_percent']):
        raise ValueError('Для теста от батареи нужен заряд выше порога сна и восстановления')
    report = {'requested':int(time.time()),'minutes':2}
    with closing(telemetry_db()) as db, db:
        changed = db.execute(
            "INSERT INTO sleep_test VALUES(1,'queued',?) ON CONFLICT(id) DO UPDATE SET "
            "phase=excluded.phase,report=excluded.report WHERE sleep_test.phase NOT IN ('queued','running')",
            (json.dumps(report),)).rowcount
    if not changed:
        raise ValueError('Тест уже запланирован или выполняется')
    return {'phase':'queued', **report}


def save_sleep_test(phase, report):
    from contextlib import closing
    with closing(telemetry_db()) as db, db:
        db.execute('UPDATE sleep_test SET phase=?,report=? WHERE id=1', (phase,json.dumps(report)))


def process_sleep_test(cfg):
    job = sleep_test_status()
    if job['phase'] == 'waiting_recovery' and not STATE.exists():
        job.update(recovered=True)
        save_sleep_test('finished', job)
        return False
    if job['phase'] != 'queued' or time.time() - job['requested'] < 10:
        return False
    if time.time() < job.get('not_before', 0):
        return True
    report = {key:job[key] for key in ('requested','minutes')}
    save_sleep_test('running', report)
    if time.time() - job['requested'] > max(600,cfg['check_seconds']+60) or STATE.exists():
        report['reason'] = 'Заявка устарела или уже идёт восстановление гостей'
        save_sleep_test('finished', report)
        return True

    try:
        on_ac = ac_online(cfg)
        floor = max(cfg['sleep_threshold'],cfg['minimum_restore_percent'])
        if not on_ac and read_int(cfg['battery_path']) <= floor:
            report['reason'] = 'Заряд недостаточен для теста от батареи'
        elif not __import__('router_dns_sync').sync(on_ac,before_stop=True):
            wait = __import__('router_dns_sync').backup_wait_remaining()
            if wait:
                report.update(not_before=int(time.time())+wait,reason='Резервный DNS применён; ждём перед остановкой гостей')
                save_sleep_test('queued',report)
                return True
            report['reason'] = 'Резервный DNS не подтверждён'
        elif not stop_guests(cfg, force=False):
            report['reason'] = 'Часть гостей не удалось штатно остановить'
        else:
            report['power_before'] = 'ac' if ac_online(cfg) else 'battery'
            if report['power_before'] == 'battery' and read_int(cfg['battery_path']) <= floor:
                report['reason'] = 'Заряд снизился до порога сна перед тестом'
            else:
                if cfg['hdd_spindown_enabled']:
                    hdd_stop(cfg)
                if ac_online(cfg) != on_ac:
                    report['reason'] = 'Источник питания изменился во время подготовки'
                elif not on_ac and read_int(cfg['battery_path']) <= floor:
                    report['reason'] = 'Заряд снизился до порога сна перед тестом'
                else:
                    report.update(suspend_and_measure(cfg, 2, 'Ручной тест RTC'))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        log.exception('Manual RTC test failed')
        report['reason'] = 'Ошибка подготовки или выполнения теста; подробности в журнале PPM'
    pending_recovery = STATE.exists()
    if pending_recovery:
        try:
            restore_guests(cfg, allow_test_battery=read_int(cfg['battery_path']) > floor)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            log.exception('Guest recovery after RTC test failed')
    if pending_recovery:
        report['recovered'] = not STATE.exists()
    report['finished'] = int(time.time())
    save_sleep_test('waiting_recovery' if STATE.exists() else 'finished', report)
    return True



def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('command',choices=['status','once','dry-run','run','restore'])
    args=parser.parse_args()
    cfg=load_config()
    if args.command=='status':
        print(json.dumps(status(cfg),indent=2)); return
    with open(LOCK,'w') as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit('Manager already running')
        if args.command=='restore': restore_guests(cfg); return
        if args.command in ('once','dry-run'):
            cycle(cfg,dry_run=args.command=='dry-run'); return
        try:
            job = sleep_test_status()
            if job['phase'] == 'running':
                job['reason'] = 'Агент перезапустился во время теста'
                save_sleep_test('waiting_recovery' if STATE.exists() else 'finished', job)
        except (OSError,ValueError,__import__('sqlite3').Error):
            log.warning('Manual RTC test state unavailable', exc_info=True)
        while True:
            woke = False
            try:
                cfg = load_config()
                try:
                    handled = process_sleep_test(cfg)
                except (OSError,ValueError,__import__('sqlite3').Error):
                    log.warning('Manual RTC test state unavailable', exc_info=True)
                    handled = False
                if not handled:
                    woke = cycle(cfg) is True
            except Exception: log.exception('Cycle failed')
            if woke:
                log.info('RTC wake completed; checking AC and battery immediately')
                continue
            time.sleep(load_config()['check_seconds'])

if __name__=='__main__': main()
