"""Tunnel lifecycle tests: synthetic config, no launchd, frp server or accounts."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock,patch

PATH=Path(__file__).resolve().parents[2]/'scripts/macos/tunnel.py'
spec=importlib.util.spec_from_file_location('vm2api_tunnel',PATH)
tunnel=importlib.util.module_from_spec(spec)
spec.loader.exec_module(tunnel)

class TunnelTests(unittest.TestCase):
    def test_config_is_optional_for_other_installations(self):
        with tempfile.TemporaryDirectory() as d,patch.object(tunnel,'RUNTIME',Path(d)):
            self.assertFalse(tunnel.configured())

    def test_supervision_restarts_exited_child(self):
        child=Mock();child.poll.return_value=1
        replacement=Mock();replacement.poll.return_value=None
        with patch.object(tunnel,'spawn_child',return_value=replacement) as spawn:
            result=tunnel.ensure_child('api',child,['synthetic'],Mock())
        self.assertIs(result,replacement);spawn.assert_called_once()

    def test_live_child_is_not_restarted(self):
        child=Mock();child.poll.return_value=None
        with patch.object(tunnel,'spawn_child') as spawn:
            self.assertIs(tunnel.ensure_child('api',child,['synthetic'],Mock()),child)
        spawn.assert_not_called()

    def test_launchd_job_is_scoped_to_tunnel_and_recoverable(self):
        config=tunnel.launchd_config()
        self.assertEqual(config['Label'],'com.vm2api.macos.tunnel')
        self.assertTrue(config['KeepAlive'])
        self.assertNotIn('Documents',config['ProgramArguments'][1])

    def test_start_script_returns_without_following_logs_forever(self):
        root=PATH.parents[2]
        text=(root/'start.command').read_text()
        self.assertIn('tunnel.py',text)
        self.assertNotIn('exec python3 "$ROOT/scripts/macos/manage.py" logs',text)
        stop=(root/'stop.command').read_text()
        self.assertLess(stop.index('tunnel.py'),stop.index('manage.py'))

    def test_stop_unloads_only_the_independent_tunnel_job(self):
        with patch.object(tunnel,'loaded',return_value=True),patch.object(tunnel,'command') as command:
            tunnel.stop()
        self.assertEqual(command.call_args.args[0],['/bin/launchctl','bootout',tunnel.JOB])

    def test_three_failed_listener_checks_recover_only_the_api_child(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);child=Mock();child.pid=321;child.poll.return_value=None
            stopping=Mock();stopping.is_set.side_effect=[False,False,False,True]
            with patch.object(tunnel,'RUNTIME',root),patch.object(tunnel,'LOG',root/'tunnel.log'), \
                    patch.object(tunnel,'STOP',stopping),patch.object(tunnel,'settings',return_value={'node_bin':'/synthetic/node','domain':'synthetic.invalid'}), \
                    patch.object(tunnel,'ensure_child',return_value=child),patch.object(tunnel,'probe_gate',return_value=(False,False)), \
                    patch.object(tunnel,'registered',return_value=False),patch.object(tunnel,'terminate') as terminate, \
                    patch.object(tunnel.signal,'signal'),patch.object(tunnel.logging,'getLogger',return_value=Mock()), \
                    patch.object(tunnel,'RotatingFileHandler',return_value=Mock()):
                tunnel.monitor()
            terminate.assert_any_call(child)
            state=json.loads((root/'status.json').read_text())
            self.assertFalse(state['listener'])

if __name__=='__main__':unittest.main()
