import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
SPEC=importlib.util.spec_from_file_location('file_launcher',ROOT/'scripts/host/update-all.py')
MODULE=importlib.util.module_from_spec(SPEC);SPEC.loader.exec_module(MODULE)


class FileLauncherTest(unittest.TestCase):
    def fixture(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        bundle=Path(temp.name);(bundle/'release.tar').write_bytes(b'archive')
        (bundle/'replace-files.py').write_bytes(b'replacement')
        manifest={'schema':3,'sha256':MODULE.checksum(bundle/'release.tar'),
                  'files':{'scripts/host/replace-all-files.py':MODULE.checksum(bundle/'replace-files.py')}}
        (bundle/'release.json').write_text(json.dumps(manifest))
        return bundle

    def test_lima_file_check_never_requests_service_or_container_actions(self):
        bundle=self.fixture()
        outputs=[json.dumps({'name':'codex-vmapi','status':'Running'}),'/tmp/vm2api-files-ABCDEFGHIJ','','checked']
        responses=[subprocess.CompletedProcess([],0,out,'') for out in outputs]
        with patch.object(sys,'argv',['updater','--bundle',str(bundle),'--check']), \
             patch.object(sys,'platform','darwin'),patch.object(MODULE.shutil,'which',return_value='/mock/limactl'), \
             patch.object(MODULE.subprocess,'run',side_effect=responses) as run:
            MODULE.main()
        commands=[c.args[0] for c in run.call_args_list]
        self.assertEqual(len(commands),4)
        self.assertIn('copy',commands[2]);self.assertIn('--check',commands[3])
        for command in commands:
            self.assertFalse(any(arg in {'ssh','scp','systemctl','docker','start','stop','restart','--restart-gateway'} for arg in command))

    def test_connection_error_includes_stderr_and_is_not_replayed(self):
        failure=subprocess.CompletedProcess([],255,'','Connection refused')
        with patch.object(MODULE.subprocess,'run',return_value=failure) as run:
            with self.assertRaisesRegex(RuntimeError,'255.*Connection refused'):
                MODULE.checked(['limactl','copy'],'复制文件包')
            self.assertEqual(run.call_count,1)

    def test_stopped_host_is_not_automatically_started(self):
        bundle=self.fixture()
        response=subprocess.CompletedProcess([],0,json.dumps({'name':'codex-vmapi','status':'Stopped'}),'')
        with patch.object(sys,'argv',['updater','--bundle',str(bundle)]),patch.object(sys,'platform','darwin'), \
             patch.object(MODULE.shutil,'which',return_value='/mock/limactl'), \
             patch.object(MODULE.subprocess,'run',return_value=response) as run:
            with self.assertRaisesRegex(RuntimeError,'不会自动启动'):
                MODULE.main()
            self.assertEqual(run.call_count,1)


if __name__=='__main__':unittest.main()
