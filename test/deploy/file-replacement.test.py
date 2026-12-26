import importlib.util
from pathlib import Path
import hashlib
import io
import json
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
SPEC=importlib.util.spec_from_file_location('replacement',ROOT/'scripts/host/replace-all-files.py')
MODULE=importlib.util.module_from_spec(SPEC);SPEC.loader.exec_module(MODULE)


class ReplacementTest(unittest.TestCase):
    def fixture(self,extra=None):
        temporary=tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        root=(Path(temporary.name)/'project').resolve();root.mkdir()
        (root/'package.json').write_text('{"name":"codex-vmapi"}')
        (root/'src').mkdir();(root/'src/server.mjs').write_text('old server')
        (root/'web/dist/assets').mkdir(parents=True)
        (root/'web/dist/index.html').write_text('old page')
        (root/'web/dist/assets/old.js').write_text('old asset')
        (root/'vms').mkdir();(root/'vms/account').write_text('keep account')
        (root/'data').mkdir();(root/'data/kin.db').write_text('keep database')
        bundle=root.parent/'bundle';bundle.mkdir()
        files={'src/server.mjs':b'new server','web/dist/index.html':b'new page','web/dist/assets/new.js':b'new asset',**(extra or {})}
        with tarfile.open(bundle/'release.tar','w') as archive:
            for name,data in files.items():
                info=tarfile.TarInfo(name);info.size=len(data);info.mode=0o644
                archive.addfile(info,io.BytesIO(data))
        manifest={'schema':3,'sha256':MODULE.digest(bundle/'release.tar'),
                  'files':{n:hashlib.sha256(d).hexdigest() for n,d in files.items()}}
        (bundle/'release.json').write_text(json.dumps(manifest))
        return root,bundle

    def test_replace_while_files_are_open_preserves_accounts_database_and_old_assets(self):
        root,bundle=self.fixture()
        with (root/'src/server.mjs').open() as old:
            report=MODULE.replace(root,bundle)
            self.assertEqual(old.read(),'old server')
        self.assertEqual((root/'src/server.mjs').read_text(),'new server')
        self.assertEqual((root/'web/dist/index.html').read_text(),'new page')
        self.assertEqual((root/'web/dist/assets/old.js').read_text(),'old asset')
        self.assertEqual((root/'vms/account').read_text(),'keep account')
        self.assertEqual((root/'data/kin.db').read_text(),'keep database')
        self.assertEqual((Path(report['backup'])/'files/src/server.mjs').read_text(),'old server')
        self.assertTrue(report['backend_reload_required'])

    def test_incremental_update_accepts_only_expected_or_already_installed_files(self):
        root,bundle=self.fixture()
        file=root/'src/server.mjs'
        manifest=json.loads((bundle/'release.json').read_text())
        manifest['base_files']={'src/server.mjs':MODULE.digest(file)}
        (bundle/'release.json').write_text(json.dumps(manifest))
        file.write_text('unrelated newer release')
        for check in [True,False]:
            with self.assertRaisesRegex(RuntimeError,'基线'):
                MODULE.replace(root,bundle,check=check)
        self.assertEqual(file.read_text(),'unrelated newer release')
        file.write_text('old server')
        self.assertTrue(MODULE.replace(root,bundle)['replaced'])
        self.assertFalse(MODULE.replace(root,bundle)['replaced'])

    def test_check_is_read_only(self):
        root,bundle=self.fixture()
        report=MODULE.replace(root,bundle,check=True)
        self.assertEqual(report['changed_files'],3)
        self.assertFalse((root/'.runtime').exists())
        self.assertEqual((root/'web/dist/index.html').read_text(),'old page')

    def test_bad_archive_and_account_paths_are_rejected_before_any_changes(self):
        for name in ['vms/account','data/kin.db','src/../vms/account']:
            root,bundle=self.fixture({name:b'bad'})
            with self.assertRaisesRegex(RuntimeError,'path'):
                MODULE.replace(root,bundle)
            self.assertEqual((root/'src/server.mjs').read_text(),'old server')
        root,bundle=self.fixture()
        with (bundle/'release.tar').open('ab') as stream:stream.write(b'corrupt')
        with self.assertRaisesRegex(RuntimeError,'checksum'):
            MODULE.replace(root,bundle)

    def test_failed_copy_rolls_back_files_and_retains_backup(self):
        root,bundle=self.fixture()
        original=MODULE.os.replace
        def fail(source,target):
            if Path(target)==root/'web/dist/index.html' and 'stage' in Path(source).parts:
                raise OSError('injected disk failure')
            return original(source,target)
        with patch.object(MODULE.os,'replace',side_effect=fail):
            with self.assertRaisesRegex(OSError,'injected'):
                MODULE.replace(root,bundle)
        self.assertEqual((root/'src/server.mjs').read_text(),'old server')
        self.assertEqual((root/'web/dist/index.html').read_text(),'old page')
        self.assertFalse((root/'web/dist/assets/new.js').exists())

    def test_second_run_changes_nothing(self):
        root,bundle=self.fixture()
        MODULE.replace(root,bundle)
        report=MODULE.replace(root,bundle)
        self.assertEqual(report['changed_files'],0)

    def test_native_release_record_is_published_after_bridge_modules(self):
        record='.runtime/native-client-release.json'
        bridge='src/lib/transport/codex-app-server-host.mjs'
        root,bundle=self.fixture({record:b'new release',bridge:b'new bridge'})
        original=MODULE.os.replace
        published=[]
        def observe(source,target):
            original(source,target)
            published.append(str(Path(target).relative_to(root)))
            if published[-1]==record:
                self.assertEqual((root/bridge).read_bytes(),b'new bridge')
        with patch.object(MODULE.os,'replace',side_effect=observe):
            MODULE.replace(root,bundle)
        self.assertEqual(published[-2:],[record,'web/dist/index.html'])


if __name__=='__main__':unittest.main()
