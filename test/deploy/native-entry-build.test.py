"""Research preparation must refuse unrelated workspaces and preserve dependency pins."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('native_build', ROOT / 'scripts/build-codex-exec-native-research.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class NativePreparationTest(unittest.TestCase):
    def test_dirty_source_is_refused_without_reset_or_patch(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            calls = []
            def run(*args, **_kwargs):
                calls.append(args)
                class Result:
                    stdout = 'pinned\n' if args[1:3] == ('rev-parse', 'HEAD') else ' M existing.rs\n'
                return Result()
            with patch.object(MODULE, 'command', run):
                with self.assertRaisesRegex(RuntimeError, 'clean'):
                    MODULE.prepare_source(source, {'commit': 'pinned'})
            self.assertEqual([c[1] for c in calls], ['rev-parse', 'status'])

    def test_lock_normalization_changes_only_source_free_workspace_entries(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary); (source / 'codex-rs').mkdir()
            lock = source / 'codex-rs/Cargo.lock'
            third_party = '[[package]]\nname = "external"\nversion = "0.0.0"\nsource = "registry+example"\n'
            lock.write_text('[[package]]\nname = "workspace"\nversion = "0.0.0"\ndependencies = []\n' + third_party)
            def run(*args, **_kwargs):
                class Result:
                    stdout = 'pinned\n' if args[1:3] == ('rev-parse', 'HEAD') else ''
                return Result()
            with patch.object(MODULE, 'command', run):
                self.assertEqual(MODULE.prepare_source(source, {'commit': 'pinned', 'patches': {}}), 1)
            self.assertIn('name = "workspace"\nversion = "0.160.0"', lock.read_text())
            self.assertTrue(lock.read_text().endswith(third_party))

    def test_published_research_patch_checksum_is_verified(self):
        manifest = json.loads((MODULE.PATCH_DIR / 'manifest.json').read_text())
        for filename, expected in manifest['patches'].items():
            self.assertEqual(MODULE.digest(MODULE.PATCH_DIR / filename), expected)

    def test_all_patch_checksums_are_checked_before_applying_the_first_patch(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            first = source / 'first.patch'; first.write_text('first patch')
            second = source / 'second.patch'; second.write_text('corrupt patch')
            calls = []
            def run(*args, **_kwargs):
                calls.append(args)
                class Result:
                    stdout = 'pinned\n' if args[1:3] == ('rev-parse', 'HEAD') else ''
                return Result()
            manifest = {'commit': 'pinned', 'patches': {
                'first.patch': MODULE.digest(first), 'second.patch': 'invalid-checksum'}}
            with patch.object(MODULE, 'command', run), patch.object(MODULE, 'PATCH_DIR', source):
                with self.assertRaisesRegex(RuntimeError, 'checksum'):
                    MODULE.prepare_source(source, manifest)
            self.assertFalse(any(args[1] == 'apply' for args in calls), 'source was partly patched')


if __name__ == '__main__':
    unittest.main()
