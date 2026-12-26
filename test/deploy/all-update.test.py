import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('all_update', ROOT/'scripts/host/apply-all-update.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class AllUpdateTest(unittest.TestCase):
    def fixture(self, extra=None):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        bundle = root/'bundle'
        bundle.mkdir()
        files = {'src/lib/new.mjs': b'new backend', 'web/dist/index.html': b'new page',
                 'web/dist/assets/new.js': b'new asset', **(extra or {})}
        with tarfile.open(bundle/'release.tar', 'w') as archive:
            for name, data in files.items():
                info = tarfile.TarInfo(name); info.size = len(data); info.mode = 0o644
                archive.addfile(info, io.BytesIO(data))
        manifest = {'schema': 3, 'files': {n: hashlib.sha256(v).hexdigest() for n,v in files.items()},
                    'sha256': hashlib.sha256((bundle/'release.tar').read_bytes()).hexdigest()}
        (bundle/'release.json').write_text(json.dumps(manifest))
        (root/'web/dist').mkdir(parents=True)
        (root/'web/dist/index.html').write_bytes(b'old page')
        (root/'web/dist/assets').mkdir()
        (root/'web/dist/assets/old.js').write_bytes(b'old asset')
        (root/'vms').mkdir(); (root/'vms/account').write_bytes(b'keep account')
        (root/'data').mkdir(); (root/'data/kin.db').write_bytes(b'keep database')
        return root, bundle

    def runtime(self, state='active'):
        return {'state': state, 'pid': '123' if state=='active' else '0',
                'started': 'unchanged', 'containers': [{'id':'existing','status':'running'}]}

    def test_active_default_refuses_before_any_live_write_or_service_command(self):
        root,bundle = self.fixture()
        with patch.object(MODULE, 'snapshot', return_value=self.runtime()), \
             patch.object(MODULE, 'prerequisites'), patch.object(MODULE, 'service') as service:
            with self.assertRaisesRegex(RuntimeError, 'restart-gateway'):
                MODULE.apply(root,bundle)
            service.assert_not_called()
        self.assertEqual((root/'web/dist/index.html').read_bytes(), b'old page')
        self.assertFalse((root/'src/lib/new.mjs').exists())

    def test_stopped_full_apply_preserves_accounts_database_and_old_assets(self):
        root,bundle = self.fixture()
        with patch.object(MODULE, 'snapshot', return_value=self.runtime('inactive')), \
             patch.object(MODULE, 'prerequisites'), patch.object(MODULE, 'service') as service:
            MODULE.apply(root,bundle)
            service.assert_not_called()
        self.assertEqual((root/'src/lib/new.mjs').read_bytes(), b'new backend')
        self.assertEqual((root/'web/dist/index.html').read_bytes(), b'new page')
        self.assertEqual((root/'web/dist/assets/old.js').read_bytes(), b'old asset')
        self.assertEqual((root/'vms/account').read_bytes(), b'keep account')
        self.assertEqual((root/'data/kin.db').read_bytes(), b'keep database')

    def test_explicit_restart_only_controls_gateway(self):
        root,bundle = self.fixture()
        with patch.object(MODULE,'snapshot',side_effect=[self.runtime(), self.runtime('inactive'), self.runtime()]), \
             patch.object(MODULE,'prerequisites'), patch.object(MODULE,'verify_http'), \
             patch.object(MODULE,'service') as service:
            MODULE.apply(root,bundle,restart_gateway=True)
        self.assertEqual([c.args for c in service.call_args_list],[('stop',),('start',)])

    def test_bad_hash_account_paths_and_symlink_parents_fail_before_writes(self):
        for name in ['vms/account','data/kin.db','src/lib/../../vms/account']:
            root,bundle = self.fixture({name:b'bad'})
            with self.assertRaisesRegex(RuntimeError,'path'):
                MODULE.validate(bundle,root)
        root,bundle = self.fixture()
        with (bundle/'release.tar').open('ab') as stream: stream.write(b'corrupt')
        with self.assertRaisesRegex(RuntimeError,'checksum'):
            MODULE.validate(bundle,root)
        root,bundle = self.fixture()
        (root/'outside').mkdir(); (root/'src').symlink_to(root/'outside',target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError,'symlink'):
            MODULE.validate(bundle,root)

    def test_failed_apply_rolls_back_code_and_html(self):
        root,bundle = self.fixture()
        replace=MODULE.os.replace
        def fail_once(source,target):
            if Path(source).parts[-3:]==('web','dist','index.html') and 'stage' in Path(source).parts:
                raise OSError('injected disk failure')
            return replace(source,target)
        with patch.object(MODULE,'snapshot',return_value=self.runtime('inactive')), \
             patch.object(MODULE,'prerequisites'), patch.object(MODULE.os,'replace',side_effect=fail_once):
            with self.assertRaisesRegex(OSError,'injected'):
                MODULE.apply(root,bundle)
        self.assertEqual((root/'web/dist/index.html').read_bytes(), b'old page')
        self.assertFalse((root/'src/lib/new.mjs').exists())

    def test_online_verification_failure_rolls_back_before_restarting_old_gateway(self):
        root,bundle = self.fixture()
        with patch.object(MODULE,'snapshot',side_effect=[self.runtime(),self.runtime('inactive')]), \
             patch.object(MODULE,'prerequisites'), patch.object(MODULE,'service') as service, \
             patch.object(MODULE,'verify_http',side_effect=RuntimeError('old page still served')):
            with self.assertRaisesRegex(RuntimeError,'old page'):
                MODULE.apply(root,bundle,restart_gateway=True)
        self.assertEqual([c.args for c in service.call_args_list],[('stop',),('start',),('stop',),('start',)])
        self.assertEqual((root/'web/dist/index.html').read_bytes(),b'old page')
        self.assertFalse((root/'src/lib/new.mjs').exists())

    def test_missing_prerequisite_fails_before_stopping_gateway(self):
        root,bundle = self.fixture()
        with patch.object(MODULE,'snapshot',return_value=self.runtime()), \
             patch.object(MODULE,'prerequisites',side_effect=RuntimeError('missing image')), \
             patch.object(MODULE,'service') as service:
            with self.assertRaisesRegex(RuntimeError,'missing image'):
                MODULE.apply(root,bundle,restart_gateway=True)
            service.assert_not_called()
        self.assertEqual((root/'web/dist/index.html').read_bytes(),b'old page')


if __name__ == '__main__':
    unittest.main()
