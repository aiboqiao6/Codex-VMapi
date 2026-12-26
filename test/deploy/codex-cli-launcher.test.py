import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('cli_launcher', ROOT / 'scripts/host/update-codex-cli.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class CliLauncherTest(unittest.TestCase):
    def test_stable_asset_requires_official_source_and_digest(self):
        asset = {'name': MODULE.ASSET, 'size': 100, 'digest': 'sha256:' + 'a' * 64,
                 'browser_download_url': 'https://github.com/openai/codex/releases/download/rust-v1.2.3/' + MODULE.ASSET}
        data = {'tag_name': 'rust-v1.2.3', 'assets': [asset]}
        self.assertEqual(MODULE.stable_asset(data)[0], '1.2.3')
        for invalid in [dict(data, prerelease=True), dict(data, assets=[dict(asset, digest=None)]),
                        dict(data, assets=[dict(asset, browser_download_url='https://example.org/')])]:
            with self.assertRaises(ValueError):
                MODULE.stable_asset(invalid)

    def fixture(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        bundle = Path(temporary.name)
        (bundle / 'release.tar').write_bytes(b'fixture archive')
        (bundle / 'replace-files.py').write_text(MODULE.PREPARE.INSTALLER)
        shutil.copy2(ROOT / 'scripts/host/replace-all-files.py', bundle / 'file-installer.py')
        (bundle / 'release.json').write_text(json.dumps({
            'schema': 3, 'upstream_version': MODULE.PREPARE.VERSION,
            'official_package_sha256': MODULE.PREPARE.PACKAGE_SHA256,
            'installation_mode': 'files_only', 'sha256': MODULE.HELPERS.checksum(bundle / 'release.tar')}))
        return bundle

    def test_mac_launcher_copies_both_installers_and_never_restarts_services(self):
        bundle = self.fixture()
        outputs = [json.dumps({'name': MODULE.INSTANCE, 'status': 'Running'}),
                   '/tmp/vm2api-codex-cli-ABCDEFGHIJ', '', '{"changed_files":0}']
        replies = [subprocess.CompletedProcess([], 0, value, '') for value in outputs]
        with patch.object(sys, 'argv', ['updater', '--bundle', str(bundle), '--check']), \
             patch.object(sys, 'platform', 'darwin'), \
             patch.object(MODULE.shutil, 'which', return_value='/mock/limactl'), \
             patch.object(MODULE.HELPERS.subprocess, 'run', side_effect=replies) as run:
            MODULE.main()
        commands = [call.args[0] for call in run.call_args_list]
        self.assertEqual(len(commands), 4)
        self.assertTrue(any(value.endswith('/file-installer.py') for value in commands[2]))
        self.assertIn('--check', commands[3])
        for command in commands:
            self.assertFalse(any(arg in {'docker', 'systemctl', 'start', 'stop', 'restart'} for arg in command))

    def test_stopped_host_and_tampered_installer_cannot_apply(self):
        bundle = self.fixture()
        stopped = subprocess.CompletedProcess([], 0, json.dumps({'name': MODULE.INSTANCE, 'status': 'Stopped'}), '')
        with patch.object(sys, 'argv', ['updater', '--bundle', str(bundle)]), \
             patch.object(sys, 'platform', 'darwin'), \
             patch.object(MODULE.shutil, 'which', return_value='/mock/limactl'), \
             patch.object(MODULE.HELPERS.subprocess, 'run', return_value=stopped) as run:
            with self.assertRaisesRegex(RuntimeError, '不会自动启动'):
                MODULE.main()
            self.assertEqual(run.call_count, 1)
        (bundle / 'replace-files.py').write_text('changed')
        with self.assertRaisesRegex(RuntimeError, '安装入口校验失败'):
            MODULE.validate(bundle)


if __name__ == '__main__':
    unittest.main()
