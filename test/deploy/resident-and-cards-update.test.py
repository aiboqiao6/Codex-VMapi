import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ResidentAndCardsUpdateTest(unittest.TestCase):
    def test_one_release_keeps_both_features_and_preserves_live_data(self):
        builder = load('prepare_resident_update', ROOT / 'scripts/host/prepare-resident-update.py')
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            baseline = workspace / 'baseline'
            baseline.mkdir()
            native_binary = b'fixture native client'
            checksum = hashlib.sha256(native_binary).hexdigest()
            record = json.dumps({'schema': 2, 'sha256': checksum, 'package_files': {'bin/codex': checksum}}).encode()
            with tarfile.open(baseline / 'release.tar', 'w') as archive:
                member = tarfile.TarInfo(builder.RECORD)
                member.size = len(record)
                archive.addfile(member, io.BytesIO(record))

            dist = workspace / 'dist'
            (dist / 'assets').mkdir(parents=True)
            (dist / 'index.html').write_text('<script type="module" src="/assets/combined.js"></script>')
            (dist / 'assets/combined.js').write_text('new asset')
            bundle = workspace / 'bundle'
            with contextlib.redirect_stdout(io.StringIO()):
                builder.build(dist, baseline, bundle)
            manifest = json.loads((bundle / 'release.json').read_text())
            expected = {
                'src/lib/admin/account-card-format.mjs',
                'src/lib/admin/account-cards-routes.mjs',
                'src/lib/admin/panel-acl.mjs',
                'src/lib/admin/panel-routes.mjs',
                'src/lib/admin/panel-reports.mjs',
                'src/lib/admin/backup-service.mjs',
                'src/lib/oauth/claude-docker-login.mjs',
                'src/lib/admin/resident-account-monitor.mjs',
                'src/lib/browser/browser-display.mjs',
                'src/lib/browser/docker-browser.mjs',
                'src/lib/db/repos/account-cards-repo.mjs',
                'src/lib/transport/codex-app-server-host.mjs',
                'scripts/browser-environment.py',
                'scripts/stop-host-accounts.mjs',
                'web/dist/index.html',
                'web/dist/assets/combined.js',
            }
            self.assertEqual(expected - manifest['files'].keys(), set())
            native_path = f'bin/official-codex/{checksum}/package/bin/codex'
            self.assertEqual(manifest['required_files'], {native_path: checksum})
            self.assertNotIn(native_path, manifest['files'])
            self.assertFalse(any(name.startswith(('data/', 'vms/')) for name in manifest['files']))

            target = workspace / 'target'
            originals = {
                'package.json': b'{"name":"codex-vmapi"}',
                'src/server.mjs': b'old backend',
                'web/dist/index.html': b'old page',
                'web/dist/assets/old.js': b'old asset for open tabs',
                'data/account-cards/cards.sqlite': b'card data',
                'data/account-cards/cards.key': b'card key',
                'vms/account.json': b'account data',
                native_path: native_binary,
            }
            for name, content in originals.items():
                file = target / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(content)

            installer = load('resident_files_only_installer', bundle / 'replace-files.py')
            self.assertFalse(installer.replace(target, bundle, check=True)['replaced'])
            self.assertEqual((target / 'web/dist/index.html').read_bytes(), originals['web/dist/index.html'])
            report = installer.replace(target, bundle)
            self.assertTrue(report['replaced'])
            self.assertFalse(report['service_commands_executed'])
            self.assertFalse(report['container_operations_executed'])
            self.assertEqual(installer.replace(target, bundle, check=True)['changed_files'], 0)
            for name in originals.keys() - manifest['files'].keys():
                self.assertEqual((target / name).read_bytes(), originals[name])

            patch = workspace / 'stream-cache'
            with contextlib.redirect_stdout(io.StringIO()):
                builder.build(None, bundle, patch, stream_cache_only=True)
            delta = json.loads((patch / 'release.json').read_text())
            self.assertEqual(set(delta['files']), {
                builder.RECORD, builder.INSTALLER, 'src/lib/protocol/handle-codex.mjs',
                *(f'src/lib/transport/{name}' for name in builder.BRIDGE),
            })
            self.assertEqual(delta['required_files'], manifest['required_files'])
            self.assertEqual(delta['base_files'], {n: manifest['files'][n] for n in delta['files']})
            self.assertFalse(installer.replace(target, patch, check=True)['replaced'])
            self.assertEqual(installer.replace(target, patch)['changed_files'], 0)


if __name__ == '__main__':
    unittest.main()
