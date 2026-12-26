import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock

SOURCE = Path(__file__).resolve().parents[2] / 'scripts/host/reclaim-cli-cache.py'
SPEC = importlib.util.spec_from_file_location('cli_cache', SOURCE)
cache = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cache)


class ReclaimTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.record = self.root / '.runtime/native-client-release.json'
        self.record.parent.mkdir()
        self.release = 'c' * 64
        self.record.write_text(json.dumps({'schema': 2, 'id': self.release, 'package_files': {
            'bin/codex': 'a' * 64, 'bin/not-a-cli': 'b' * 64,
        }}))
        self.base = self.root / 'vms/vm-01/cli-home/.kin/official-codex'
        self.binary = self.base / self.release / 'package/bin/codex'
        self.binary.parent.mkdir(parents=True)
        self.binary.write_bytes(b'example')
        self.now = time.time() + 600
        self.advise = Mock()

    def run_scan(self):
        return cache.reclaim(self.root, self.now, self.advise)

    def test_only_current_official_resources_and_no_file_changes(self):
        self.binary.with_name('not-a-cli').touch()
        old = self.base / ('d' * 64) / 'package/bin/codex'
        old.parent.mkdir(parents=True)
        old.touch()
        self.assertEqual(self.run_scan(), 1)
        self.advise.assert_called_once()
        self.assertEqual(self.binary.read_bytes(), b'example')
        self.assertTrue(old.exists())

    def test_skip_recent_files_and_hard_links(self):
        self.assertEqual(cache.reclaim(self.root, time.time(), self.advise), 0)
        os.link(self.binary, self.root / 'another')
        self.assertEqual(self.run_scan(), 0)
        self.advise.assert_not_called()

    def test_never_follow_account_symlinks(self):
        other = self.root / 'vms/vm-02'
        other.mkdir()
        (other / 'cli-home').symlink_to(self.base.parents[1])
        self.assertEqual(self.run_scan(), 1)
        self.advise.reset_mock()
        target = self.root / 'outside'
        self.binary.rename(target)
        self.binary.symlink_to(target)
        self.assertEqual(self.run_scan(), 0)
        self.advise.assert_not_called()

    def test_refuse_invalid_release(self):
        self.record.write_text('{"schema":2,"id":"../other","package_files":{}}')
        with self.assertRaises(ValueError):
            self.run_scan()

    def test_only_when_cold_cache_is_large_and_free_ram_low(self):
        gib = 1024 ** 3
        self.assertTrue(cache.should_reclaim(16*gib, gib, 8*gib))
        self.assertFalse(cache.should_reclaim(16*gib, 9*gib, 4*gib))
        self.assertFalse(cache.should_reclaim(16*gib, gib, 100*1024**2))


if __name__ == '__main__':
    unittest.main()
