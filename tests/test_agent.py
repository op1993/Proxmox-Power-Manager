import importlib.util
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'agent'))
spec = importlib.util.spec_from_file_location('ppm',ROOT/'agent/power_manager.py')
ppm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ppm)

class AgentTests(unittest.TestCase):
    def test_dns_before_stop_waits_after_verified_backup(self):
        import json
        from types import SimpleNamespace
        import router_dns_sync as dns

        settings = {'enabled': True, 'switch_timing': 'before_stop',
                    'normal_primary': '192.168.0.2', 'backup_primary': '1.1.1.1'}
        applied = []

        def run(args, **kwargs):
            if args[1] == 'status':
                return SimpleNamespace(returncode=0, stdout='status: running')
            if 'python3' in args:
                return SimpleNamespace(returncode=0, stdout=json.dumps(settings))
            applied.append(args[-1])
            return SimpleNamespace(returncode=0, stdout='')

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest = root / 'installation.json'
            manifest.write_text('{"web_ctid":112}')
            with patch.object(dns,'MANIFEST',manifest), patch.object(dns,'STATE',root/'dns.json'), \
                 patch.object(dns.subprocess,'run',side_effect=run), patch.object(dns,'log_event'), \
                 patch('telegram_notify.send'), patch.object(dns.time,'time',return_value=1000) as now:
                self.assertTrue(dns.sync(False))
                self.assertFalse(dns.sync(False,before_stop=True))
                self.assertEqual(applied,['normal','backup'])
                now.return_value = 1299
                self.assertFalse(dns.sync(False,before_stop=True))
                now.return_value = 1300
                self.assertTrue(dns.sync(False,before_stop=True))
                self.assertEqual(applied,['normal','backup'])


    def test_manual_sleep_test_runs_once_and_records_recovery(self):
        cfg = ppm.validate({})
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(ppm, 'TELEMETRY', Path(directory) / 'telemetry.sqlite3'), \
             patch.object(ppm, 'STATE', Path(directory) / 'state.json'), \
             patch.object(ppm, 'load_config', return_value=cfg), \
             patch.object(ppm, 'ac_online', return_value=True), \
             patch.object(ppm, 'read_int', return_value=80), \
             patch('router_dns_sync.sync', return_value=True) as dns_sync, \
             patch.object(ppm, 'stop_guests', side_effect=lambda *a, **k: ppm.STATE.touch() or True) as stop, \
             patch.object(ppm, 'restore_guests', side_effect=lambda *a, **k: ppm.STATE.unlink()) as restore, \
             patch.object(ppm, 'suspend_and_measure', return_value={'woke':True,'suspended_seconds':120}) as suspend, \
             patch.object(ppm.time, 'time', return_value=1000) as current_time:
            self.assertEqual(ppm.queue_sleep_test()['phase'], 'queued')
            with self.assertRaises(ValueError):
                ppm.queue_sleep_test()
            self.assertFalse(ppm.process_sleep_test(cfg))
            current_time.return_value = 1011
            self.assertTrue(ppm.process_sleep_test(cfg))
            self.assertFalse(ppm.process_sleep_test(cfg))
            dns_sync.assert_called_once_with(True, before_stop=True)
            stop.assert_called_once_with(cfg, force=False)
            suspend.assert_called_once_with(cfg, 2, 'Ручной тест RTC')
            restore.assert_called_once()
            report = ppm.sleep_test_status()
            self.assertEqual(report['phase'], 'finished')
            self.assertTrue(report['recovered'])


    def test_latest_outage_and_profile_power_use_battery_samples(self):
        from contextlib import closing

        with tempfile.TemporaryDirectory() as directory, \
             patch.object(ppm, 'TELEMETRY', Path(directory) / 'telemetry.sqlite3'):
            with closing(ppm.telemetry_db()) as db, db:
                db.executemany('INSERT INTO samples VALUES (?,?,?,?)', [
                    (100, 80, 20, 1), (160, 79, 8, 0), (220, 78, 8, 0),
                    (280, 77, 12, 0), (340, 76, 12, 0), (400, 76, 20, 1)])
                db.executemany('INSERT INTO cpu_modes VALUES (?,?)', [
                    (160,'powersave'),(220,'powersave'),(280,'schedutil'),(340,'schedutil')])
                summary = ppm.latest_outage(db, 500)
                self.assertEqual((summary['start_ms'], summary['end_ms']), (160000, 400000))
                self.assertEqual((summary['start_percent'], summary['end_percent']), (79, 76))
                self.assertFalse(summary['ongoing'])
                profiles = ppm.battery_usage(db, 100, 500, compare_modes=True)['profiles']
                self.assertEqual(profiles['powersave']['seconds'], 60)
                self.assertAlmostEqual(profiles['powersave']['wh'], 8/60)
                self.assertAlmostEqual(profiles['schedutil']['wh'], 12/60)


    def test_telemetry_aligns_cpu_and_measures_energy_between_sleep_cycles(self):
        from contextlib import closing

        with tempfile.TemporaryDirectory() as directory, \
             patch.object(ppm, 'TELEMETRY', Path(directory) / 'telemetry.sqlite3'), \
             patch.object(ppm.time, 'time', return_value=1000):
            with closing(ppm.telemetry_db()) as db, db:
                db.executemany('INSERT INTO sleep_cycles VALUES (?,?,?,?,?,?,?,?,?)', [
                    (100, 700, 10, 80, 80, 20, 20, 0, 600),
                    (800, 900, 2, 75, 73, 18.5, 18, 0, 100)])
                db.execute('INSERT INTO sleep_wake_samples VALUES (100, 708, 77, 19)')
                db.execute('INSERT INTO samples VALUES (715, 77, 8, 0)')
                db.execute('INSERT INTO cpu_frequency VALUES (715, 800)')
                db.execute("INSERT INTO cpu_modes VALUES (715, 'powersave')")
            telemetry = ppm.read_telemetry(1)
            self.assertEqual(telemetry['samples'][0]['cpu_mhz'], 800)
            self.assertEqual(telemetry['samples'][0]['cpu_mode'], 'powersave')
            self.assertAlmostEqual(telemetry['sleep_cycles'][1]['between_wh'], 0.5)
            with closing(ppm.telemetry_db()) as db, db:
                db.execute('INSERT INTO samples VALUES (750, 76, 0, 1)')
            self.assertNotIn('between_wh', ppm.read_telemetry(1)['sleep_cycles'][1])


    def test_smart_poll_uses_persisted_daily_interval(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(ppm, 'TELEMETRY', Path(directory) / 'telemetry.sqlite3'), \
             patch.object(ppm.shutil, 'which', return_value='/usr/sbin/smartctl'), \
             patch.object(ppm.time, 'time', side_effect=[100000, 100300, 186399, 186400]), \
             patch.object(ppm, 'run') as run:
            run.return_value.stdout = '{"blockdevices": []}'
            for _ in range(3):
                ppm.collect_smart()
            run.assert_called_once()
            ppm.collect_smart()
            self.assertEqual(run.call_count, 2)


    def test_cpu_frequency_prefers_scaling_and_falls_back_to_hardware(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(ppm, 'CPU_POLICIES', root):
                self.assertIsNone(ppm.read_cpu_frequency())
                for name in ('policy0', 'policy1', 'policy2'):
                    (root / name).mkdir()
                (root / 'policy0/cpuinfo_cur_freq').write_text('800000\n')
                (root / 'policy0/scaling_cur_freq').write_text('1600000\n')
                (root / 'policy1/cpuinfo_cur_freq').write_text('2000000\n')
                (root / 'policy2/scaling_cur_freq').write_text('0\n')
                self.assertEqual(ppm.read_cpu_frequency(), {
                    'average_mhz': 1800, 'min_mhz': 1600, 'max_mhz': 2000})


    def test_smart_indicators_preserve_zero_and_omit_unavailable_values(self):
        import json

        details = {
            'ata_smart_attributes': {'table': [
                {'id': 5, 'raw': {'value': 0}}, {'id': 197, 'raw': {'value': 3}},
                {'id': 198, 'raw': {}}, {'id': 200, 'raw': {'value': 21}}]},
            'nvme_smart_health_information_log': {
                'percentage_used': 4, 'media_errors': 0, 'critical_warning': 0},
        }
        self.assertEqual(ppm.smart_indicators(json.dumps(details)), {
            'reallocated': 0, 'pending': 3, 'percentage_used': 4,
            'media_errors': 0, 'critical_warning': 0})
        self.assertEqual(ppm.smart_indicators('invalid'), {})


    def test_cpu_power_mode_changes_supported_policies(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, governors in [('policy0', 'performance schedutil powersave'), ('policy1', 'performance')]:
                policy = root / name
                policy.mkdir()
                (policy / 'scaling_available_governors').write_text(governors)
                (policy / 'scaling_governor').write_text('performance\n')
            with patch.object(ppm, 'CPU_POLICIES', root):
                ppm.apply_cpu_power_mode('powersave')
                self.assertEqual(ppm.read_cpu_governors(), {'policy0': 'powersave', 'policy1': 'performance'})
                self.assertEqual((root / 'policy0/scaling_governor').read_text().strip(), 'powersave')
                self.assertEqual((root / 'policy1/scaling_governor').read_text().strip(), 'performance')
                ppm.apply_cpu_power_mode('schedutil')
                self.assertEqual((root / 'policy0/scaling_governor').read_text().strip(), 'schedutil')


    def test_critical_battery_rechecks_before_poweroff(self):
        cfg = ppm.validate({'enabled': True, 'critical_threshold': 10})
        for readings, should_poweroff in [([40], False), ([9, 40], False), ([9, 8], True)]:
            with self.subTest(readings=readings), patch.object(ppm.time, 'sleep'), \
                 patch.object(ppm, 'ac_online', return_value=False), \
                 patch.object(ppm, 'read_int', side_effect=readings), \
                 patch.object(ppm, 'stop_guests', return_value=True) as stop, \
                 patch.object(ppm, 'run') as run:
                ppm.critical(cfg, 10)
                self.assertEqual(stop.called, len(readings) > 1)
                if should_poweroff:
                    run.assert_called_once_with('systemctl', 'poweroff', '--no-block', timeout=15)
                else:
                    run.assert_not_called()


    def test_battery_usage_excludes_sleep_and_grid_transitions(self):
        from contextlib import closing
        import sqlite3

        with closing(sqlite3.connect(':memory:')) as db:
            db.execute('CREATE TABLE samples (t, ac, w)')
            db.execute('CREATE TABLE sleep_cycles (t, wake, before_wh, after_wh, ac)')
            db.execute('CREATE TABLE sleep_wake_samples (t, wh)')
            db.executemany('INSERT INTO samples VALUES (?, ?, ?)', [
                (10, 0, 12), (70, 0, 12), (130, 0, 12), (200, 0, 12),
                (260, 1, 12), (500, 0, 12), (800, 0, 12)])
            db.execute('INSERT INTO sleep_cycles VALUES (130, 200, 20, 19.5, 0)')
            usage = ppm.battery_usage(db, 0)
            self.assertAlmostEqual(usage['awake_wh'], 0.4)
            self.assertEqual(usage['awake_seconds'], 120)
            self.assertAlmostEqual(usage['asleep_wh'], 0.5)
            self.assertEqual(usage['asleep_seconds'], 70)
            db.execute('INSERT INTO sleep_wake_samples VALUES (130, 19.25)')
            self.assertAlmostEqual(ppm.battery_usage(db, 0)['asleep_wh'], 0.75)
            empty = ppm.battery_usage(db, 801)
            self.assertIsNone(empty['awake_wh'])
            self.assertIsNone(empty['asleep_wh'])


    def test_force_stop_policy_defaults_safe(self):
        self.assertFalse(ppm.validate({})['force_stop_sleep'])
        self.assertFalse(ppm.validate({})['force_stop_low'])
        with self.assertRaises(ValueError): ppm.validate({'force_stop_low':'yes'})

    def test_force_stop_after_graceful_timeout(self):
        cfg=ppm.validate({})
        with tempfile.TemporaryDirectory() as d:
            with patch.object(ppm,'STATE',Path(d)/'state.json'), patch.object(ppm,'running_cts',side_effect=[[101],[]]), \
                 patch.object(ppm,'running_vms',return_value=[]), patch.object(ppm,'ct_running',side_effect=[True,True,False]), \
                 patch.object(ppm,'ac_online',return_value=False), patch.object(ppm,'run') as runner:
                self.assertTrue(ppm.stop_guests(cfg,force=True))
                self.assertTrue(any(call.args[:2]==('pct','stop') for call in runner.call_args_list))

    def test_defaults_disabled(self):
        self.assertFalse(ppm.validate({})['enabled'])
    def test_threshold_order(self):
        with self.assertRaises(ValueError): ppm.validate({'low_threshold':35})
    def test_invalid_action(self):
        with self.assertRaises(ValueError): ppm.validate({'critical_action':'rm -rf /'})
    def test_atomic_state(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'state.json'
            ppm.atomic_json(p,{'containers':[101],'vms':[201]})
            self.assertEqual(p.stat().st_mode & 0o777,0o600)
    def test_ac_return_restores(self):
        cfg=ppm.validate({})
        status = {'ac_online':True,'battery_percent':50,'enabled':True,'saved_state':None,
                  'battery_info':{'status':'Charging'},'charge_control':{'mode':0}}
        with patch.object(ppm,'status',return_value=status), patch('power_events.observe') as observe, \
             patch('router_dns_sync.sync',return_value=True), patch.object(ppm,'restore_guests') as restore, \
             patch('charge_control.tick'), patch('telegram_notify.weekly_report'), \
             patch.object(ppm,'record_telemetry'), patch.object(ppm,'collect_smart'):
            ppm.cycle(cfg)
            restore.assert_called_once()
            observe.assert_called_once()
    def test_rtc_wake_requests_immediate_recheck(self):
        cfg=ppm.validate({'enabled':True})
        st={'ac_online':False,'battery_percent':20,'enabled':True,'saved_state':None,
            'battery_info':{'status':'Discharging'},'charge_control':{'mode':0}}
        for duration, expected, event in [(900, True, 'SERVER_WOKE'), (0, False, 'SLEEP_FAILED')]:
            with self.subTest(duration=duration), tempfile.TemporaryDirectory() as directory, \
                 patch.object(ppm, 'status', return_value=st), patch('power_events.observe'), \
                 patch('charge_control.tick'), patch('battery_info.snapshot', return_value={'capacity_percent':20}), \
                 patch.object(ppm,'TELEMETRY',Path(directory)/'telemetry.sqlite3'), \
                 patch('power_events.emit') as emit, patch.object(ppm, 'record_telemetry'), \
                 patch.object(ppm, 'stop_guests', return_value=True), \
                 patch.object(ppm, 'ac_online', return_value=False), \
                 patch.object(ppm, 'read_int', return_value=20), \
                 patch('router_dns_sync.sync', return_value=True), \
                 patch.object(ppm.time, 'clock_gettime', side_effect=[1000, 1000 + duration]), \
                 patch.object(ppm.time, 'monotonic', return_value=10), \
                 patch.object(ppm, 'settled_wake_sample', return_value=None), \
                 patch.object(ppm, 'run') as runner:
                self.assertIs(ppm.cycle(cfg), expected)
                runner.assert_called_once_with('rtcwake', '-m', 'mem', '-s', '900', timeout=1200)
                self.assertEqual(emit.call_args.args[0], event)


    def test_dry_run_never_suspends(self):
        cfg=ppm.validate({'enabled':True})
        with patch.object(ppm,'status',return_value={'ac_online':False,'battery_percent':20,'enabled':True,'saved_state':None}),patch.object(ppm,'stop_guests') as stop:
            ppm.cycle(cfg,dry_run=True)
            stop.assert_not_called()

if __name__=='__main__': unittest.main()
