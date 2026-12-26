import runpy
from pathlib import Path
import unittest
from unittest.mock import Mock, patch


class DisplaySupervisorTest(unittest.TestCase):
    def test_open_recovers_a_dead_vnc_without_relaunching_a_healthy_browser(self):
        source = Path(__file__).resolve().parents[2] / 'scripts/browser-environment.py'
        with patch.object(Path, 'read_text', return_value='{"binary": "/opt/browser/chrome/chrome"}'):
            suite = runpy.run_path(str(source))
        open_browser = suite['open_browser']
        scope = open_browser.__globals__
        scope['network_ready'] = lambda: True
        scope['children'].update({
            'browser': Mock(**{'poll.return_value': None}),
            'wm': Mock(**{'poll.return_value': None}),
            'xvfb': Mock(**{'poll.return_value': None}),
            'vnc': Mock(**{'poll.return_value': 1}),
        })
        started = []

        def start(name, *args, **options):
            if name == 'vnc':
                started.append((name, args[0], options))
                scope['children']['vnc'] = Mock(**{'poll.return_value': None})
            elif scope['children'][name].poll() is not None:
                self.fail('attempted to relaunch an unrelated process')
            return scope['children'][name]

        scope['start'] = start
        self.assertFalse(suite['state']().get('display_running', False))
        with patch.object(Path, 'is_socket', return_value=True), patch.object(Path, 'unlink'):
            open_browser()
        self.assertEqual(len(started), 1)
        name, command, options = started[0]
        self.assertEqual(name, 'vnc')
        self.assertIn('-xdamage', command)
        self.assertEqual(command[command.index('-listen') + 1], '127.0.0.1')
        self.assertIn('-no6', command)
        self.assertEqual(command[command.index('-unixsock') + 1], '/run/kin/rfb.sock')
        self.assertEqual(options.get('umask'), 0o077)
        self.assertTrue(suite['state']()['display_running'])
        self.assertTrue(suite['state']()['browser_open'])


if __name__ == '__main__':
    unittest.main()
