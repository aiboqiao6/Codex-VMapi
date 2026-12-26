import importlib.util
import io
from pathlib import Path
import subprocess
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('host_manage', ROOT / 'scripts/host/manage.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class HostManagerTest(unittest.TestCase):
    def test_dynamic_cold_start_retains_disk_preflight(self):
        vm = {'name': MODULE.VM_NAME, 'status': 'Stopped', 'vmType': 'vz', 'memory': 16*MODULE.GIB,
              'disk': 192*MODULE.GIB, 'dir': str(ROOT)}
        sample = dict(free=MODULE.GIB, missing=0, available=10*MODULE.GIB, oom=0)
        healthy = {'status': 'ok', 'capabilities': {'host_platform': 'linux', 'controller': 'host',
                                                    'deployment_id': 'codex-vmapi'}}
        with patch.object(MODULE, 'instance', side_effect=[vm, vm]), \
             patch.object(MODULE, 'start_guest') as boot, \
             patch.object(MODULE, 'capacity_sample', return_value=sample), \
             patch.object(MODULE, 'grow_stopped') as grow, \
             patch.object(MODULE.sys, 'platform', 'darwin'), \
             patch.object(MODULE.shutil, 'disk_usage', return_value=type('Disk', (), {'free': 200*MODULE.GIB})), \
             patch.object(MODULE, 'run', return_value=subprocess.CompletedProcess([], 0, str(32*MODULE.GIB))), \
             patch.object(MODULE.subprocess, 'run', side_effect=[subprocess.CompletedProcess([], 1),
                                                               subprocess.CompletedProcess([], 0)]), \
             patch.object(MODULE, 'get_health', side_effect=[(0, {}), (200, healthy), (200, {})]), \
             redirect_stdout(io.StringIO()):
            MODULE.start({'namespace': 'codex-vmapi'}, follow=False)
        grow.assert_called_once_with(sample)
        self.assertEqual(boot.call_count, 2)

    def test_status_reports_real_returned_pages_not_configured_limit(self):
        vm = {'status': 'Running', 'hostAgentPID': 1234, 'memory': 24*MODULE.GIB}
        sample = 'balloon_inflate 1048576\nballoon_deflate 262144\nMemAvailable: 4194304 kB'
        output = io.StringIO()
        with patch.object(MODULE, 'instance', return_value=vm), \
             patch.object(MODULE, 'run', side_effect=[subprocess.CompletedProcess([], 0, str(MODULE.AGENT)),
                                                     subprocess.CompletedProcess([], 0, sample)]), \
             redirect_stdout(output):
            MODULE.print_memory_status()
        self.assertIn('气球回收 3.00 GiB', output.getvalue())
        self.assertIn('可用 4.00 GiB', output.getvalue())

    def test_private_agent_is_scoped_to_stopped_vz_only(self):
        vm = {'name': MODULE.VM_NAME, 'status': 'Stopped', 'vmType': 'vz', 'memory': 16*MODULE.GIB}
        with patch.object(MODULE, 'elastic_agent', return_value='/private/limactl'), \
             patch.object(MODULE, 'run') as run:
            run.return_value.stdout = str(32 * MODULE.GIB)
            MODULE.start_guest(vm)
            self.assertIn(['limactl', 'edit', '--tty=false', '--memory=24', MODULE.VM_NAME],
                          [call.args[0] for call in run.call_args_list])
            run.assert_called_with(['/private/limactl', 'start', '--tty=false', MODULE.VM_NAME], timeout=600)
            run.reset_mock()
            MODULE.start_guest(dict(vm, status='Running'))
            run.assert_not_called()

    def test_elastic_failure_restores_previous_limit_only_if_stopped(self):
        vm = {'name': MODULE.VM_NAME, 'status': 'Stopped', 'vmType': 'vz', 'memory': 16*MODULE.GIB}
        def fail_private(args, **kwargs):
            if args[0] == '/private/limactl':
                raise subprocess.CalledProcessError(1, args)
            return subprocess.CompletedProcess(args, 0, str(32 * MODULE.GIB))
        with patch.object(MODULE, 'elastic_agent', return_value='/private/limactl'), \
             patch.object(MODULE, 'instance', return_value=vm) as read, \
             patch.object(MODULE, 'run', side_effect=fail_private) as run:
            MODULE.start_guest(vm)
            self.assertEqual(run.call_args_list[-2].args[0][3], '--memory=16')
            run.assert_called_with(['limactl', 'start', '--tty=false', MODULE.VM_NAME], timeout=600)
            read.return_value = dict(vm, status='Running')
            with self.assertRaises(subprocess.CalledProcessError):
                MODULE.start_guest(vm)
            self.assertEqual(run.call_args.args[0][0], '/private/limactl')

    def test_capacity_grows_in_bounded_steps_only_while_stopped(self):
        gib = 1024 ** 3
        vm = {'name': MODULE.VM_NAME, 'status': 'Stopped', 'disk': 192*gib, 'memory': 16*gib}
        low = {'free': 261*1024**2, 'available': gib, 'oom': 0, 'missing': 6}
        def plan(target=vm, sample=low, disk=200):
            return MODULE.growth_flags(target, sample, disk*gib, 32*gib)
        self.assertEqual(plan(), ['--disk=224', '--memory=20'])
        self.assertEqual(plan(dict(vm, status='Running')), [])
        self.assertEqual(plan(dict(vm, name='unrelated')), [])
        self.assertEqual(plan(dict(vm, memory=24*gib), disk=35), [])
        self.assertEqual(plan(sample=dict(low, free=42*gib, available=5*gib)), [])
        self.assertEqual(plan(sample=dict(low, free=42*gib, available=5*gib, oom=1)), ['--memory=20'])
        self.assertEqual(plan(sample=dict(low, free=14*gib, available=5*gib, missing=28)), ['--disk=224'])
        self.assertEqual(plan(sample=dict(low, free=-1)), [])
        self.assertEqual(plan(sample=None), [])

    def test_start_waits_for_slow_sequential_account_restore(self):
        profile = {'namespace': 'codex-vmapi'}
        vm = subprocess.CompletedProcess([], 0, '{"name":"codex-vmapi","status":"Running"}')
        ok = {'status': 'ok', 'capabilities': {'host_platform': 'linux', 'controller': 'host',
                                               'deployment_id': profile['namespace']}}
        with patch.object(MODULE, 'run', return_value=vm), \
             patch.object(MODULE.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)), \
             patch.object(MODULE, 'get_health', side_effect=[(0, {}), (0, {}), (200, ok), (200, {})]), \
             patch.object(MODULE.time, 'monotonic', side_effect=[0, 1, 191]), \
             patch.object(MODULE.time, 'sleep'), redirect_stdout(io.StringIO()):
            MODULE.start(profile, follow=False)

    def test_growth_rechecks_live_instance_before_editing(self):
        gib = MODULE.GIB
        vm = {'name': MODULE.VM_NAME, 'status': 'Stopped', 'dir': str(ROOT),
              'disk': 192*gib, 'memory': 16*gib}
        sample = dict(free=gib, missing=6, available=7*gib, oom=0)
        with patch.object(MODULE, 'instance', side_effect=[dict(vm, status='Running'), vm]), \
             patch.object(MODULE.sys, 'platform', 'darwin'), \
             patch.object(MODULE.shutil, 'disk_usage', return_value=type('Disk', (), {'free': 200*gib})), \
             patch.object(MODULE, 'run', return_value=subprocess.CompletedProcess([], 0, str(32*gib))) as run, \
             redirect_stdout(io.StringIO()):
            MODULE.grow_stopped(sample)
            self.assertFalse(any(c.args[0][0] == 'limactl' for c in run.call_args_list))
            MODULE.grow_stopped(sample)
            run.assert_called_with(['limactl', 'edit', '--tty=false', '--disk=224', MODULE.VM_NAME])

    def test_cold_start_will_not_cycle_an_occupied_guest(self):
        vm = {'name': MODULE.VM_NAME, 'status': 'Stopped'}
        profile = {'namespace': 'codex-vmapi'}
        ok = {'status': 'ok', 'capabilities': {'host_platform': 'linux', 'controller': 'host',
                                               'deployment_id': profile['namespace']}}
        with patch.object(MODULE, 'instance', return_value=vm), \
             patch.object(MODULE, 'capacity_sample', return_value={'free': 0}), \
             patch.object(MODULE, 'capacity_flags', return_value=['--disk=224']), \
             patch.object(MODULE, 'run') as run, \
             patch.object(MODULE.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)), \
             patch.object(MODULE, 'get_health', side_effect=[(0, {}), (200, ok), (200, {})]), \
             redirect_stdout(io.StringIO()):
            MODULE.start(profile, follow=False)
        self.assertFalse(any(c.args[0][1] in {'stop', 'edit'} for c in run.call_args_list))

    def test_all_mutations_are_scoped_to_the_new_linux_host_and_service(self):
        for action in ['start', 'stop', 'status', 'logs']:
            plan = MODULE.service_command(action)
            self.assertEqual(plan[:4], ['limactl', 'shell', 'codex-vmapi', 'sudo'])
            self.assertIn('codex-vmapi.service', plan)
            self.assertNotIn('docker', plan)
            self.assertNotIn('vm2api', plan)

    def test_ready_check_cannot_mistake_the_old_macos_preview_for_linux(self):
        good = {'status': 'ok', 'capabilities': {'host_platform': 'linux', 'controller': 'host', 'deployment_id': 'codex-vmapi'}}
        self.assertTrue(MODULE.is_our_health(good, 'codex-vmapi'))
        bad = {**good, 'capabilities': {**good['capabilities'], 'host_platform': 'darwin'}}
        self.assertFalse(MODULE.is_our_health(bad, 'codex-vmapi'))
        self.assertFalse(MODULE.is_our_health(good, 'unrelated'))

    def test_start_reports_pending_accounts_when_the_controller_is_already_online(self):
        profile = {'namespace': 'codex-vmapi', 'port': 9876}
        health = {'status': 'ok', 'capabilities': {
            'host_platform': 'linux', 'controller': 'host', 'deployment_id': 'codex-vmapi',
        }}
        readiness = {'status': 'starting', 'accounts': [{'ready': True}, {'ready': False}]}
        vm = subprocess.CompletedProcess([], 0, '{"name":"codex-vmapi","status":"Running"}')
        output = io.StringIO()
        with patch.object(MODULE, 'run', return_value=vm), \
             patch.object(MODULE.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)), \
             patch.object(MODULE, 'get_health', side_effect=[(200, health), (200, health), (503, readiness)]) as check, \
             patch.object(MODULE.time, 'sleep', side_effect=AssertionError('controller is already online')), \
             redirect_stdout(output):
            MODULE.start(profile, follow=False)
        self.assertEqual(check.call_count, 3)
        self.assertIn('http://127.0.0.1:9876/console', output.getvalue())
        self.assertIn('1/2', output.getvalue())

    def test_unit_does_not_run_the_control_plane_inside_docker(self):
        unit = (ROOT / 'deploy/codex-vmapi.service').read_text()
        self.assertIn('/bin/node /opt/codex-vmapi/scripts/start-host.mjs', unit)
        self.assertNotIn('docker run', unit)
        self.assertNotIn('docker.sock', unit)
        self.assertIn('stop-host-accounts.mjs', unit)


if __name__ == '__main__':
    unittest.main()
