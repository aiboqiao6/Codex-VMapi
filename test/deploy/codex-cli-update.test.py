import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('cli_update', ROOT / 'scripts/host/prepare-codex-cli-update.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
REPLACE_SPEC = importlib.util.spec_from_file_location('replace_cli', ROOT / 'scripts/host/replace-all-files.py')
REPLACE = importlib.util.module_from_spec(REPLACE_SPEC)
REPLACE_SPEC.loader.exec_module(REPLACE)
LAUNCHER_SPEC = importlib.util.spec_from_file_location('launch_cli', ROOT / 'scripts/host/update-codex-cli.py')
LAUNCHER = importlib.util.module_from_spec(LAUNCHER_SPEC)
LAUNCHER_SPEC.loader.exec_module(LAUNCHER)


class CliUpdateTest(unittest.TestCase):
    def fixture(self, omit=None, extra=None):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name)
        root = base / 'project'
        for directory in ['src/lib/transport', 'src/lib/protocol', 'scripts/host', '.runtime']:
            (root / directory).mkdir(parents=True, exist_ok=True)
        for name in MODULE.BRIDGE:
            shutil.copy2(ROOT / 'src/lib/transport' / name, root / 'src/lib/transport' / name)
        for name in ['replace-all-files.py', 'prepare-codex-cli-update.py']:
            shutil.copy2(ROOT / 'scripts/host' / name, root / 'scripts/host' / name)
        shutil.copy2(ROOT / 'src/lib/protocol/codex-models.mjs', root / 'src/lib/protocol/codex-models.mjs')
        (root / 'package.json').write_text('{"name":"codex-vmapi"}')
        (root / 'src/server.mjs').write_text('running controller')
        (root / '.runtime/native-client-release.json').write_text(json.dumps({
            'schema': 2, 'id': 'old', 'upstream_version': 'old',
            'bridge_files': {name: MODULE.digest(root / 'src/lib/transport' / name) for name in MODULE.BRIDGE}}))
        files = {name: ('fixture ' + name).encode() for name in MODULE.REQUIRED if name != omit}
        files.update(extra or {})
        archive = base / 'official.tar'
        with tarfile.open(archive, 'w') as output:
            for name, data in files.items():
                info = tarfile.TarInfo(name)
                info.size, info.mode = len(data), 0o755 if name.startswith('bin/') else 0o644
                output.addfile(info, io.BytesIO(data))
        return root, archive, base / 'bundle'

    def test_launcher_requires_the_pinned_official_package(self):
        root, archive, bundle = self.fixture()
        package_sha = MODULE.digest(archive)
        MODULE.prepare(root, archive, bundle, expected=package_sha)
        with patch.object(LAUNCHER.PREPARE, 'PACKAGE_SHA256', package_sha):
            LAUNCHER.validate(bundle)
        with self.assertRaisesRegex(RuntimeError, '官方 CLI 更新包校验失败'):
            LAUNCHER.validate(bundle)

    def test_complete_package_install_keeps_old_open_files_and_is_idempotent(self):
        root, archive, bundle = self.fixture()
        record = root / '.runtime/native-client-release.json'
        with record.open() as running_record:
            result = MODULE.prepare(root, archive, bundle, expected=MODULE.digest(archive))
            self.assertEqual(json.loads(record.read_text())['upstream_version'], 'old')
            report = REPLACE.replace(root, bundle)
            self.assertEqual(json.loads(running_record.read())['upstream_version'], 'old')
        release = json.loads(record.read_text())
        self.assertEqual(release['upstream_version'], MODULE.VERSION)
        self.assertFalse(report['service_commands_executed'])
        self.assertFalse(report['container_operations_executed'])
        for name, sha in release['package_files'].items():
            self.assertEqual(MODULE.digest(root / 'bin/official-codex' / result['binary_sha256'] / 'package' / name), sha)
        manifest = json.loads((bundle / 'release.json').read_text())
        self.assertFalse(any(name.startswith(('vms/', 'data/')) for name in manifest['files']))
        self.assertFalse(any(name.startswith('src/') for name in manifest['files']))
        self.assertEqual((root / 'src/server.mjs').read_text(), 'running controller')
        self.assertEqual(REPLACE.replace(root, bundle)['changed_files'], 0)
        self.assertEqual(json.loads((Path(report['backup']) / 'files/.runtime/native-client-release.json').read_text())['upstream_version'], 'old')

    def test_bad_digest_incomplete_package_and_path_escape_do_not_publish(self):
        for omit, extra, expected, message in [
                (None, None, '0' * 64, 'checksum'),
                ('bin/codex-code-mode-host', None, None, 'complete package'),
                (None, {'../escaped': b'bad'}, None, 'Invalid official package entry')]:
            root, archive, bundle = self.fixture(omit, extra)
            with self.assertRaisesRegex(RuntimeError, message):
                MODULE.prepare(root, archive, bundle, expected=expected or MODULE.digest(archive))
            self.assertFalse(bundle.exists())
            self.assertFalse((root.parent / 'escaped').exists())
            self.assertEqual(json.loads((root / '.runtime/native-client-release.json').read_text())['upstream_version'], 'old')

    def test_custom_bridge_is_preserved_and_changed_source_is_rejected(self):
        root, archive, bundle = self.fixture()
        rpc = root / 'src/lib/transport/codex-app-server-rpc.mjs'
        rpc.write_text(rpc.read_text() + '\n// concurrent custom edit\n')
        with self.assertRaisesRegex(RuntimeError, 'bridge checksum'):
            MODULE.prepare(root, archive, bundle, expected=MODULE.digest(archive))
        self.assertFalse(bundle.exists())

    def test_installer_refuses_stale_bridge_and_preserves_running_release(self):
        root, archive, bundle = self.fixture()
        MODULE.prepare(root, archive, bundle, expected=MODULE.digest(archive))
        command = [sys.executable, str(bundle / 'replace-files.py'), '--target', str(root)]
        checked = subprocess.run([*command, '--check'], capture_output=True, text=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertFalse(json.loads(checked.stdout)['replaced'])
        rpc = root / 'src/lib/transport/codex-app-server-rpc.mjs'
        old = rpc.read_text()
        rpc.write_text(old + '\n// concurrent custom edit\n')
        failed = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(failed.returncode, 1)
        self.assertIn('bridge changed', failed.stderr)
        self.assertEqual(json.loads((root / '.runtime/native-client-release.json').read_text())['upstream_version'], 'old')
        rpc.write_text(old)
        installed = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(installed.returncode, 0, installed.stderr)
        self.assertTrue(json.loads(installed.stdout)['custom_bridge_preserved'])
        self.assertFalse(json.loads(installed.stdout)['live_clients_switched'])


if __name__ == '__main__':
    unittest.main()
