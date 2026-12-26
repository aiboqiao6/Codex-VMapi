import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('claude_install', ROOT / 'scripts/host/install-claude-environment.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ClaudeInstallerTest(unittest.TestCase):
    def fixture(self, base):
        root, bundle = base / 'target', base / 'bundle'
        (root / '.runtime').mkdir(parents=True); bundle.mkdir()
        old = {'id': 'existing-browser', 'image': 'sha256:' + 'b' * 64}
        (root / '.runtime/browser-images.json').write_text(json.dumps({'schema': 1, 'images': [old]}))
        (bundle / 'image.tar.gz').write_bytes(b'test-archive')
        arch = {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'amd64'}[MODULE.platform.machine()]
        entry = {'id': 'browser-claude-12345678', 'name': 'Test Claude', 'version': '1', 'arch': 'arm64' if arch == 'arm64' else 'x64', 'network_policy': 2,
                 'image': 'sha256:' + 'a' * 64, 'binary': '/opt/browser/standard/chrome', 'claude_runtime': 'original-cli-v1'}
        record = {'schema': 1, 'arch': arch, 'image': entry['image'], 'sha256': hashlib.sha256(b'test-archive').hexdigest(), 'browsers': [entry]}
        (bundle / 'release.json').write_text(json.dumps(record))
        return root, bundle, old, record

    def test_invalid_archive_fails_before_docker(self):
        with tempfile.TemporaryDirectory() as name:
            root, bundle, _, _ = self.fixture(Path(name))
            (bundle / 'image.tar.gz').write_bytes(b'corrupt')
            with patch.object(MODULE.subprocess, 'run') as docker:
                with self.assertRaisesRegex(ValueError, 'checksum'):
                    MODULE.install(root, bundle)
                docker.assert_not_called()

    def test_check_never_loads_image_or_writes_catalog(self):
        with tempfile.TemporaryDirectory() as name:
            root, bundle, _, _ = self.fixture(Path(name))
            before = (root / '.runtime/browser-images.json').read_bytes()
            result = MODULE.subprocess.CompletedProcess([], 1, '', 'Error: No such image')
            with patch.object(MODULE.subprocess, 'run', return_value=result) as docker:
                self.assertEqual(MODULE.install(root, bundle, True)['catalog_additions'], 1)
                self.assertEqual(docker.call_count, 1)
                self.assertEqual(docker.call_args.args[0][1:3], ['image', 'inspect'])
            self.assertEqual((root / '.runtime/browser-images.json').read_bytes(), before)

    def test_install_only_loads_image_and_appends_choices_idempotently(self):
        with tempfile.TemporaryDirectory() as name:
            root, bundle, old, record = self.fixture(Path(name))
            info = json.dumps([{'Id': record['image'], 'Config': {'Labels': {'vm2api.claude.runtime': 'original-cli-v1'}}}])
            installed = False; commands = []
            def docker(command, **_):
                nonlocal installed
                commands.append(command)
                if command[1] == 'load':
                    installed = True
                    return MODULE.subprocess.CompletedProcess(command, 0, 'Loaded', '')
                return MODULE.subprocess.CompletedProcess(command, 0 if installed else 1, info if installed else '', '' if installed else 'No such image')
            with patch.object(MODULE.subprocess, 'run', side_effect=docker):
                self.assertEqual(MODULE.install(root, bundle)['catalog_additions'], 1)
                self.assertEqual(MODULE.install(root, bundle)['catalog_additions'], 0)
            self.assertTrue(all(c[:2] in [['docker', 'load'], ['docker', 'image']] for c in commands))
            catalog = json.loads((root / '.runtime/browser-images.json').read_text())
            self.assertEqual(catalog['images'], [old, *record['browsers']])
            self.assertEqual(sum(c[1] == 'load' for c in commands), 1)


if __name__ == '__main__':
    unittest.main()
