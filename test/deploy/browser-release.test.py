import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('browser_release', ROOT/'scripts/host/apply-browser-release.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class BrowserReleaseTest(unittest.TestCase):
    def fixture(self, unsafe=False):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        pending = root/'.runtime/pending-browser-update'
        pending.mkdir(parents=True)
        (root/'vms').mkdir()
        (root/'vms/account-marker').write_text('untouched')
        files = {'src/lib/browser/new.mjs': b'new code', '.runtime/browser-images.json': b'{"images":[]}'}
        if unsafe:
            files['vms/account-marker'] = b'must never deploy'
        with tarfile.open(pending/'release.tar', 'w') as archive:
            for name, value in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(value)
                archive.addfile(info, io.BytesIO(value))
        (pending/'release.json').write_text(json.dumps({'sha256': MODULE.digest(pending/'release.tar'),
            'files': {name: hashlib.sha256(value).hexdigest() for name, value in files.items()}}))
        return root

    def test_live_controller_refuses_before_any_write(self):
        root = self.fixture()
        def live():
            raise RuntimeError('running')
        with self.assertRaisesRegex(RuntimeError, 'running'):
            MODULE.apply(root, ensure_stopped=live)
        self.assertFalse((root/'src/lib/browser/new.mjs').exists())

    def test_installs_only_code_and_catalog(self):
        root = self.fixture()
        MODULE.apply(root, ensure_stopped=lambda: None)
        self.assertEqual((root/'src/lib/browser/new.mjs').read_text(), 'new code')
        self.assertEqual((root/'vms/account-marker').read_text(), 'untouched')

    def test_rejects_account_file_before_any_write(self):
        root = self.fixture(unsafe=True)
        with self.assertRaisesRegex(RuntimeError, 'Invalid browser release path'):
            MODULE.apply(root, ensure_stopped=lambda: None)
        self.assertEqual((root/'vms/account-marker').read_text(), 'untouched')
        self.assertFalse((root/'src/lib/browser/new.mjs').exists())


if __name__ == '__main__':
    unittest.main()
