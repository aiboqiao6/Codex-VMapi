"""Exercise the resident login lifecycle using a fake official process and a temporary auth home."""
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


class ResidentBrowserTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        source = Path(__file__).resolve().parents[2] / 'scripts/browser-environment.py'
        spec = importlib.util.spec_from_file_location('resident_browser_fixture', source)
        self.browser = importlib.util.module_from_spec(spec)
        with patch.object(Path, 'read_text', return_value='{"binary":"/opt/browser/firefox/firefox"}'):
            spec.loader.exec_module(self.browser)
        self.browser.RUN = self.directory
        self.browser.AUTH = self.directory / 'auth.json'
        self.browser.AUTH.write_text('original')
        self.browser.BROWSER_OPEN = self.directory / 'browser-open'
        self.browser.LOGIN_RECEIPT = self.directory / 'codex-login-completed'
        self.browser.ACCOUNT_SNAPSHOT = self.directory / 'codex-client-quota.json'
        self.browser.ACCOUNT_SNAPSHOT.write_text('previous quota')
        (self.directory / 'codex-kernel.json').write_text('{"native_binary":"/official/bin/codex"}')
        self.browser.open_browser = Mock()
        self.child = Mock()
        self.child.poll.return_value = None
        self.browser.start = Mock(return_value=self.child)
        self.browser.stop = Mock()

    def test_login_uses_the_regular_codex_home_and_leaves_browser_open(self):
        b = self.browser
        b.open_login()
        _, argv, env = b.start.call_args.args
        self.assertEqual(argv[:2], ['/official/bin/codex', 'login'])
        self.assertEqual(env['DISPLAY'], ':99')
        self.assertEqual(b.AUTH.read_text(), 'original')
        b.stop.assert_called_once_with('codex')
        self.assertEqual(env['CODEX_HOME'], str(b.AUTH.parent))
        self.assertFalse(b.ACCOUNT_SNAPSHOT.exists())
        self.assertTrue(b.BROWSER_OPEN.is_file())
        self.assertEqual(b.login['status'], 'pending')
        b.open_login()
        b.start.assert_called_once()
        Path(env['CODEX_HOME'], 'auth.json').write_text(json.dumps({
            'tokens': {'access_token': 'access-placeholder', 'refresh_token': 'refresh-placeholder', 'id_token': 'id-placeholder'},
        }))
        self.child.poll.return_value = 0
        b.poll_login()
        self.assertEqual(b.login['status'], 'completed')
        self.assertTrue(b.LOGIN_RECEIPT.is_file())
        self.assertIn('id-placeholder', b.AUTH.read_text())
        self.assertTrue(b.BROWSER_OPEN.is_file())
        self.assertIn(('codex',), [call.args for call in b.stop.call_args_list])

    def test_cancel_only_stops_official_login_and_leaves_browser_open(self):
        b = self.browser
        b.open_login()
        b.cancel_login()
        self.assertEqual(b.AUTH.read_text(), 'original')
        self.assertEqual(b.login['status'], 'cancelled')
        self.assertTrue(b.BROWSER_OPEN.is_file())
        self.assertEqual([call.args for call in b.stop.call_args_list], [('codex',), ('login',)])


    def test_old_open_marker_does_not_start_a_desktop_with_inference(self):
        b = self.browser
        b.BROWSER_OPEN.touch()
        (b.RUN / 'codex-enabled').touch()
        b.CONFIG['bridge'] = 'bridge'
        with patch.object(b, 'network_ready', return_value=True), \
             patch.object(b.time, 'sleep', side_effect=StopIteration), self.assertRaises(StopIteration):
            b.bridge_loop()
        b.open_browser.assert_not_called()
        self.assertEqual(b.start.call_args.args[0], 'codex')

    def test_idle_freezes_browser_only_and_viewer_resumes_same_process(self):
        b = self.browser
        self.child.pid = 123
        b.children.update(browser=self.child, codex=Mock(), proxy=Mock())
        with patch.object(b.os, 'killpg') as send, patch.object(b, 'viewer_connected', return_value=False) as connected:
            b.manage_browser_idle(100)
            b.manage_browser_idle(100 + b.IDLE_SECONDS - 1)
            send.assert_not_called()
            b.manage_browser_idle(100 + b.IDLE_SECONDS)
            send.assert_called_once_with(123, b.signal.SIGSTOP)
            connected.return_value = True
            b.manage_browser_idle(110 + b.IDLE_SECONDS)
            send.assert_called_with(123, b.signal.SIGCONT)
            self.assertEqual(send.call_count, 2)
            self.assertIs(b.children['browser'], self.child)
            b.start.assert_not_called()

    def test_pending_login_never_freezes(self):
        b = self.browser
        b.children['browser'] = self.child
        b.login_job = (self.child, 10000)
        with patch.object(b.os, 'killpg') as send, patch.object(b, 'viewer_connected', return_value=False):
            b.manage_browser_idle(10)
            b.manage_browser_idle(500)
            send.assert_not_called()

    def test_viewer_detection_ignores_listener_and_recognizes_both_transports(self):
        b = self.browser
        for unix, tcp, expected in [
            ('01 /run/kin/rfb.sock', '0A', False),
            ('03 /run/kin/rfb.sock', '0A', True),
            ('01 /run/kin/rfb.sock', '01', True),
        ]:
            rows = ['0: 02 0 0 0001 ' + unix.split()[0] + ' 333 /run/kin/rfb.sock',
                    '0: 0100007F:170C 0100007F:EEEE ' + tcp, '']
            with patch.object(Path, 'read_text', side_effect=rows):
                self.assertEqual(b.viewer_connected(), expected)
        with patch.object(Path, 'read_text', side_effect=PermissionError):
            self.assertTrue(b.viewer_connected())

    def test_host_namespace_viewer_keeps_browser_running_and_resumes_after_idle(self):
        b = self.browser
        self.child.pid = 123
        b.children.update(browser=self.child, vnc=Mock(pid=456))
        b.children['vnc'].poll.return_value = None
        # The accepted socket is visible only in the connecting host's /proc/net/unix.
        tables = {
            'unix': '0: 02 0 0 0001 01 333 /run/kin/rfb.sock\n0: 02 0 0 0001 03 444',
            'tcp': '0: 0100007F:170C 00000000:0000 0A 0 0 0 10001 0 555',
            'tcp6': '0: 0000:170C 0000:0000 0A 0 0 0 10001 0 666',
        }
        sockets = ['socket:[333]', 'socket:[444]', 'socket:[555]', 'socket:[666]', '/dev/null']
        with patch.object(Path, 'read_text', lambda path: tables[path.name]), \
             patch.object(Path, 'iterdir', lambda path: iter(sockets)), \
             patch.object(b.os, 'readlink', side_effect=lambda fd: fd), \
             patch.object(b.os, 'killpg') as send:
            b.manage_browser_idle(0)
            sockets.append('socket:[777]')
            b.manage_browser_idle(120)
            b.manage_browser_idle(300)
            send.assert_not_called()
            sockets.pop()
            b.manage_browser_idle(301)
            b.manage_browser_idle(420)
            send.assert_not_called()
            b.manage_browser_idle(421)
            send.assert_called_once_with(123, b.signal.SIGSTOP)
            sockets.append('socket:[888]')
            b.manage_browser_idle(422)
            send.assert_called_with(123, b.signal.SIGCONT)
            self.assertFalse(b.frozen)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('unshare'), 'requires Linux namespaces')
    def test_real_unix_viewer_from_another_network_namespace(self):
        if subprocess.run(['unshare', '--net', 'true'], capture_output=True, timeout=5).returncode:
            self.skipTest('network namespace creation not permitted')
        b = self.browser
        b.DISPLAY_SOCKET = self.directory / 'rfb.sock'
        server = """
import socket, sys
with socket.socket(socket.AF_UNIX) as listener:
    listener.bind(sys.argv[1])
    listener.listen(1)
    listener.settimeout(5)
    print('ready', flush=True)
    accepted, _ = listener.accept()
    with accepted:
        accepted.settimeout(5)
        accepted.sendall(b'1')
        accepted.recv(1)
    print('idle', flush=True)
    sys.stdin.readline()
"""
        client = ('import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(5); '
                  's.connect(sys.argv[1]); print(s.recv(1).decode(),flush=True); sys.stdin.readline()')
        with subprocess.Popen([sys.executable, '-c', server, str(b.DISPLAY_SOCKET)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as peer:
            b.children['vnc'] = peer
            self.assertEqual(peer.stdout.readline(), 'ready\n')
            self.assertFalse(b.viewer_connected())
            with subprocess.Popen(['unshare', '--net', sys.executable, '-c', client, str(b.DISPLAY_SOCKET)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as gateway:
                self.assertEqual(gateway.stdout.readline(), '1\n')
                self.assertTrue(b.viewer_connected())
            self.assertEqual(gateway.returncode, 0)
            self.assertEqual(peer.stdout.readline(), 'idle\n')
            self.assertFalse(b.viewer_connected())
        self.assertEqual(peer.returncode, 0)

    def test_unexpected_bridge_exit_reports_failure_to_container_supervisor(self):
        b = self.browser
        self.child.poll.return_value = 17
        self.child.returncode = 17
        b.children['codex'] = self.child
        with patch.object(b.os, 'kill') as signal_process:
            b.bridge_loop()
        signal_process.assert_called_once_with(b.os.getpid(), b.signal.SIGUSR1)


if __name__ == '__main__':
    unittest.main()
