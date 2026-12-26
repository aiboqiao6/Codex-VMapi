import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('bps_repair', ROOT/'scripts/host/repair-bps-permissions.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class BpsPermissionsTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='bps-permissions-fixture-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root/'package.json').write_text('{"name":"codex-vmapi"}')
        release = self.root/'share/bps-local/release'
        release.mkdir(parents=True)
        self.raw = b'offline fake binary'
        self.hash = hashlib.sha256(self.raw).hexdigest()
        (release/'release.json').write_text(json.dumps({'schema': 1, 'files': {'bps-linux-arm64': self.hash}}))
        self.base = self.root/'vms/vm-99/cli-home'
        self.version = self.base/'.kin/bps'/self.hash
        self.version.mkdir(parents=True)
        self.binary = self.version/'bps-gateway'
        self.binary.write_bytes(self.raw)
        for folder in [self.base, self.base/'.kin', self.version.parent, self.version]:
            folder.chmod(0o700)
        self.binary.chmod(0o700)
        self.credential = self.base/'.bps-local/oauth.json'
        self.credential.parent.mkdir(mode=0o700)
        self.credential.write_text('fake independent credential')
        self.credential.chmod(0o600)
        (self.root/'vms/vm-99.json').write_text('{"id":"vm-99"}')

    def test_only_verified_runtime_paths_change_and_repeat_is_noop(self):
        report = MODULE.repair(self.root, check=True)
        self.assertEqual(report['changed_paths'], 3)
        self.assertFalse(report['repaired'])
        self.assertEqual(self.version.stat().st_mode & 0o777, 0o700)
        self.assertTrue(MODULE.repair(self.root)['repaired'])
        for item in [self.version.parent, self.version, self.binary]:
            self.assertEqual(item.stat().st_mode & 0o777, 0o755)
        for item in [self.base, self.base/'.kin']:
            self.assertEqual(item.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.credential.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.credential.read_text(), 'fake independent credential')
        self.assertEqual(MODULE.repair(self.root)['changed_paths'], 0)

    def test_checksum_mismatch_does_not_change_permissions(self):
        self.binary.write_bytes(b'wrong binary')
        with self.assertRaisesRegex(RuntimeError, 'checksum'):
            MODULE.repair(self.root)
        self.assertEqual(self.version.parent.stat().st_mode & 0o777, 0o700)

    def test_symlink_binary_is_refused(self):
        self.binary.unlink()
        self.binary.symlink_to(self.credential)
        with self.assertRaisesRegex(RuntimeError, 'symlink'):
            MODULE.repair(self.root)
        self.assertEqual(self.credential.stat().st_mode & 0o777, 0o600)

    def test_partial_chmod_failure_rolls_back(self):
        original = MODULE.os.fchmod
        count = 0
        def fails_once(fd, mode):
            nonlocal count
            count += 1
            if count == 2:
                raise OSError('fixture chmod failure')
            original(fd, mode)
        with patch.object(MODULE.os, 'fchmod', fails_once):
            with self.assertRaises(OSError):
                MODULE.repair(self.root)
        self.assertEqual(self.version.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.binary.stat().st_mode & 0o777, 0o700)


if __name__ == '__main__':
    unittest.main()
