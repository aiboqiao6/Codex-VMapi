"""LAN forwarding tests; no real launchd, SSH or VM is modified."""
import importlib.util
import io
import json
import os
import plistlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/macos/lan.py'
spec = importlib.util.spec_from_file_location('vm2api_lan', SCRIPT)
lan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lan)


class LanTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        for name, value in [('STATE', Path(temporary.name)),
                            ('PLIST', Path(temporary.name) / 'lan.plist'),
                            ('LOG', Path(temporary.name) / 'logs/lan.log')]:
            replacement = patch.object(lan, name, value)
            replacement.start()
            self.addCleanup(replacement.stop)

    def test_job_uses_dedicated_ssh_connection_and_recovers(self):
        config = lan.launchd_config()
        args = config['ProgramArguments']
        self.assertEqual(config['Label'], 'com.vm2api.macos.lan')
        self.assertTrue(config['KeepAlive'])
        self.assertIn('0.0.0.0:18787:127.0.0.1:8787', args)
        for option in ['ControlMaster=no', 'ControlPersist=no', 'BatchMode=yes',
                       'ExitOnForwardFailure=yes', 'ServerAliveInterval=15',
                       'ServerAliveCountMax=3']:
            self.assertIn(option, args)
        self.assertEqual(args[args.index('-S') + 1], 'none')

    def test_running_forward_is_reused_without_reloading_job(self):
        with patch.object(lan, 'loaded', return_value=True), \
                patch.object(lan, 'ready', return_value=True), \
                patch.object(lan, 'addresses', return_value=['192.168.0.159']), \
                patch.object(lan, 'command') as command:
            lan.start()
        command.assert_not_called()

    def test_start_installs_job_then_checks_backend_health(self):
        with patch.object(lan, 'loaded', return_value=False), \
                patch.object(lan, 'ready', return_value=True), \
                patch.object(lan, 'addresses', return_value=[]), \
                patch.object(lan, 'port_free', return_value=True), \
                patch.object(lan, 'command') as command:
            lan.start()
        with lan.PLIST.open('rb') as source:
            self.assertEqual(plistlib.load(source)['Label'], lan.LABEL)
        self.assertEqual(command.call_args.args[0],
                         ['/bin/launchctl', 'bootstrap', lan.DOMAIN, str(lan.PLIST)])

    def test_occupied_port_does_not_replace_other_listener(self):
        with patch.object(lan, 'loaded', return_value=False), \
                patch.object(lan, 'port_free', return_value=False), \
                patch.object(lan, 'command') as command:
            with self.assertRaisesRegex(RuntimeError, '18787'):
                lan.start()
        command.assert_not_called()

    def test_stop_unloads_only_lan_job(self):
        with patch.object(lan, 'loaded', return_value=True), \
                patch.object(lan, 'command') as command:
            lan.stop()
        self.assertEqual(command.call_args.args[0],
                         ['/bin/launchctl', 'bootout', lan.JOB])

    def test_health_checks_identity_and_bypasses_system_proxy(self):
        for service, expected in [('vm2api', True), ('other', False)]:
            response = io.BytesIO(json.dumps({'status': 'ok', 'service': service}).encode())
            response.status = 200
            opener = Mock()
            opener.open.return_value = response
            with patch.object(lan.urllib.request, 'build_opener', return_value=opener):
                self.assertEqual(lan.ready(), expected)
            self.assertEqual(opener.open.call_args.args[0], 'http://127.0.0.1:18787/health')

    def test_unready_start_reports_error_without_restarting_application(self):
        with patch.object(lan, 'loaded', return_value=True), \
                patch.object(lan, 'ready', return_value=False), \
                patch.object(lan.time, 'sleep'), \
                patch.object(lan, 'command') as command:
            with self.assertRaisesRegex(RuntimeError, 'lan.log'):
                lan.start()
        command.assert_not_called()

    def test_shell_scripts_manage_lan_before_public_tunnel_and_vm_stop(self):
        root = SCRIPT.parents[2]
        start = (root / 'start.command').read_text()
        stop = (root / 'stop.command').read_text()
        status = (root / 'status.command').read_text()
        self.assertLess(start.index('manage.py'), start.index('lan.py'))
        self.assertLess(start.index('lan.py'), start.index('tunnel.py'))
        self.assertLess(stop.index('lan.py'), stop.index('manage.py'))
        self.assertIn('lan.py', status)

    def test_lan_failure_does_not_skip_independent_public_tunnel_start(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            executable = root / 'python3'
            executable.write_text(
                '#!/bin/sh\n'
                'printf "%s\\n" "$*" >> "$LAN_TEST_CALLS"\n'
                'case "$1" in */lan.py) exit 1;; esac\n'
                'exit 0\n'
            )
            executable.chmod(0o755)
            calls = root / 'calls.log'
            env = {**os.environ, 'PATH': str(root) + ':' + os.environ['PATH'],
                   'LAN_TEST_CALLS': str(calls)}
            result = subprocess.run(['/bin/bash', str(SCRIPT.parents[2] / 'start.command')],
                                    capture_output=True, text=True, timeout=5, env=env)
            self.assertEqual(result.returncode, 1)
            invoked = calls.read_text().splitlines()
            self.assertEqual(len(invoked), 3)
            self.assertIn('manage.py start', invoked[0])
            self.assertIn('lan.py start', invoked[1])
            self.assertIn('tunnel.py start', invoked[2])


if __name__ == '__main__':
    unittest.main()
