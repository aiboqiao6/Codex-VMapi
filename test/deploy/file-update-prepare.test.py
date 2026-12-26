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
SPEC = importlib.util.spec_from_file_location('prepare_files', ROOT / 'scripts/host/prepare-file-update.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class PreparePermissionsReleaseTest(unittest.TestCase):
    def fixture(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / 'src/lib/transport').mkdir(parents=True)
        (root / 'src/server.mjs').write_text('server')
        (root / 'package.json').write_text('{"name":"codex-vmapi"}')
        (root / 'scripts/host').mkdir(parents=True)
        for name in ['replace-all-files.py', 'update-all.py', 'install-browser-release.py']:
            (root / 'scripts/host' / name).write_bytes((ROOT / 'scripts/host' / name).read_bytes())
        digest = lambda data: hashlib.sha256(data).hexdigest()
        names = ['codex-native-server.mjs', 'codex-app-server-rpc.mjs',
                 'codex-app-server-host.mjs', 'codex-app-server-contract.mjs']
        bridges = {name: digest(name.encode()) for name in names}
        package = {'bin/codex': digest(b'official'), 'resources/helper': digest(b'helper')}
        release_id = digest(json.dumps([package, bridges], sort_keys=True).encode())
        native = {'schema': 2, 'id': release_id, 'sha256': package['bin/codex'],
                  'package_files': package, 'bridge_files': bridges, 'upstream_version': '0.160.0'}
        files = {'src/lib/transport/' + name: name.encode() for name in names}
        files.update({'bin/official-codex/' + native['sha256'] + '/package/' + name: data
                      for name, data in [('bin/codex', b'official'), ('resources/helper', b'helper')]})
        files['.runtime/native-client-release.json'] = json.dumps(native).encode()
        source = root / 'source'
        source.mkdir()
        with tarfile.open(source / 'release.tar', 'w') as archive:
            for name, data in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        (source / 'release.json').write_text(json.dumps({'schema': 3,
            'sha256': MODULE.MODULE.digest(source / 'release.tar'),
            'files': {name: digest(data) for name, data in files.items()}}))
        return root, source, native

    def test_bridge_overlay_publishes_consistent_new_release_without_account_files(self):
        root, source, old = self.fixture()
        name = 'src/lib/transport/codex-app-server-host.mjs'
        (root / name).write_text('fixed external executor permissions')
        destination = root / 'result'
        with patch.object(MODULE, 'ROOT', root):
            MODULE.prepare(source, destination, [name])
        manifest = MODULE.MODULE.validate(root, destination)
        with tarfile.open(destination / 'release.tar') as archive:
            native = json.load(archive.extractfile('.runtime/native-client-release.json'))
        self.assertNotEqual(native['id'], old['id'])
        self.assertEqual(native['bridge_files']['codex-app-server-host.mjs'], manifest['files'][name])
        self.assertEqual(native['package_files'], old['package_files'])
        self.assertEqual(native['sha256'], old['sha256'])
        self.assertEqual(native['id'], hashlib.sha256(json.dumps(
            [native['package_files'], native['bridge_files']], sort_keys=True).encode()).hexdigest())
        self.assertFalse(manifest['service_restart'])
        self.assertFalse(manifest['account_files_included'])
        self.assertFalse(any(name.startswith(('vms/', 'data/')) for name in manifest['files']))


if __name__ == '__main__':
    unittest.main()
