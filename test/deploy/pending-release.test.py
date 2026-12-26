import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('pending_release', ROOT / 'scripts/host/apply-pending.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class PendingReleaseTest(unittest.TestCase):
    def fixture(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        pending = root / '.runtime/pending-update'
        pending.mkdir(parents=True)
        package = 'bin/official-codex/test/package'
        files = {'src/lib/new.mjs': b'new code', **{package + '/' + name: b'new executable'
                 for name in ['bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg',
                              'codex-resources/bwrap', 'codex-package.json']},
                 **{'src/lib/transport/' + filename: b'new bridge' for filename in MODULE.BRIDGE_FILES}}
        with tarfile.open(pending / 'release.tar', 'w') as archive:
            for name, data in files.items():
                item = tarfile.TarInfo(name)
                item.mode = 0o755
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))
        manifest = {'files': {name: hashlib.sha256(data).hexdigest() for name, data in files.items()},
                    'archive_sha256': hashlib.sha256((pending / 'release.tar').read_bytes()).hexdigest(),
                    'official_package': package, 'delete': ['src/lib/old.mjs']}
        (pending / 'release.json').write_text(json.dumps(manifest))
        (root / 'src/lib').mkdir(parents=True)
        (root / 'src/lib/old.mjs').write_text('old code')
        (root / 'vms').mkdir()
        (root / 'vms/vm-01.json').write_text(json.dumps({'id': 'vm-01', 'codex_backend': 'official_native',
                                                       'native_handoff_required': False}))
        (root / 'vms/vm-01/run').mkdir(parents=True)
        (root / 'vms/vm-01/codex-native-home').mkdir()
        (root / 'vms/vm-01/run/codex-installation-id').write_text('11111111-1111-4111-8111-111111111111\n')
        (root / 'vms/vm-01/codex-native-home/auth.json').write_text('official authoritative credentials')
        (root / 'vms/auth-marker').write_text('credentials remain owned by Codex')
        return root

    def test_live_controller_rejects_update_before_any_code_or_state_change(self):
        root = self.fixture()
        def running(_root):
            raise RuntimeError('running')
        with self.assertRaisesRegex(RuntimeError, 'running'):
            MODULE.apply_pending(root, ensure_stopped=running)
        self.assertTrue((root / 'src/lib/old.mjs').exists())
        self.assertFalse((root / 'src/lib/new.mjs').exists())

    def test_stopped_update_installs_client_and_removes_only_named_obsolete_code(self):
        root = self.fixture()
        self.assertTrue(MODULE.apply_pending(root, ensure_stopped=lambda _root: None))
        self.assertEqual((root / 'src/lib/new.mjs').read_text(), 'new code')
        self.assertFalse((root / 'src/lib/old.mjs').exists())
        self.assertEqual((root / 'vms/auth-marker').read_text(), 'credentials remain owned by Codex')
        release = json.loads((root / '.runtime/native-client-release.json').read_text())
        self.assertEqual(release['schema'], 2)
        directory = root / f'vms/vm-01/cli-home/.kin/official-codex/{release["id"]}'
        self.assertEqual((directory / 'package/bin/codex').read_bytes(), b'new executable')
        self.assertEqual((directory / 'package/codex-resources/bwrap').read_bytes(), b'new executable')
        self.assertEqual((directory / 'codex-app-server-host.mjs').read_bytes(), b'new bridge')
        self.assertEqual((root / 'vms/vm-01/codex-native-home/installation_id').read_text().strip(),
                         '11111111-1111-4111-8111-111111111111')
        self.assertEqual((root / 'vms/vm-01/codex-native-home/auth.json').read_text(), 'official authoritative credentials')
        self.assertFalse(MODULE.apply_pending(root, ensure_stopped=lambda _root: None))

    def test_invalid_archive_and_state_paths_are_rejected(self):
        self.assertFalse(MODULE.allowed('src/config/routing.json'))
        self.assertFalse(MODULE.allowed('vms/vm-01/auth.json'))
        self.assertFalse(MODULE.allowed('src/lib/../../data/kin.db'))

    def test_incomplete_package_is_rejected_before_code_changes(self):
        root = self.fixture()
        marker = root / '.runtime/pending-update/release.json'
        manifest = json.loads(marker.read_text())
        manifest['official_package'] = 'src/lib'
        marker.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(RuntimeError, 'Invalid official package'):
            MODULE.apply_pending(root, ensure_stopped=lambda _root: None)
        self.assertTrue((root / 'src/lib/old.mjs').exists())
        self.assertFalse((root / 'src/lib/new.mjs').exists())


if __name__ == '__main__':
    unittest.main()
