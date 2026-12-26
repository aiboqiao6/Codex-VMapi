import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('online', Path(__file__).resolve().parents[2] / 'scripts/host/online-update.py')
online = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(online)


class UpdateTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        base = Path(work.name)
        self.root, self.source, self.repo = base/'target', base/'new', base/'private'
        for root, version in [(self.root, '1.2.9'), (self.source, '1.2.10')]:
            for name in online.REQUIRED:
                file = root/name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('fixture')
            (root/'VERSION').write_text(version+'\n')
            (root/'package.json').write_text('{"name":"codex-vmapi"}')
            (root/'package-lock.json').write_text('{}')
            (root/'src/server.mjs').write_text('// ' + version)
            (root/'.runtime').mkdir()
            (root/'.runtime/host-secrets.json').write_text('local')
        for folder in (self.root, self.source):
            for name in online.BRIDGES:
                bridge = folder/'src/lib/transport'/name
                bridge.parent.mkdir(parents=True, exist_ok=True)
                bridge.write_text('// ' + (folder/'VERSION').read_text())
        online.pack(self.source, self.repo)
        self.git('init', '-q')
        self.commit('1.2.10')
        self.git('tag', online.PREFIX + '1.2.8')
        self.git('tag', 'v100.0.0')
        (self.root/'.runtime/update-repo').write_text(self.repo.as_uri())

    def git(self, *args):
        subprocess.run(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                        '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', *args],
                       cwd=self.repo, check=True, capture_output=True)

    def commit(self, version):
        self.git('add', 'release.tar', 'release.json')
        self.git('commit', '-qm', 'test')
        self.git('tag', online.PREFIX + version)

    def test_upgrade(self):
        status = online.check(self.root)
        self.assertEqual(status['latest'], '1.2.10')
        with self.assertRaises(RuntimeError):
            online.install(self.root, '1.2.10', '0'*40)
        self.assertEqual((self.root/'VERSION').read_text().strip(), '1.2.9')
        online.install(self.root, status['latest'], status['revision'])
        self.assertFalse(online.check(self.root)['update_available'])
        self.assertEqual((self.root/'src/server.mjs').read_text(), '// 1.2.10')
        self.assertEqual((self.root/'.runtime/host-secrets.json').read_text(), 'local')
        self.assertTrue(list((self.root/'.runtime/file-update-backups').glob('*/files/VERSION')))
        with self.assertRaises(RuntimeError):
            online.install(self.root, status['latest'], status['revision'])

    def test_adapter_record_stays_in_sync(self):
        record = self.root/'.runtime/native-client-release.json'
        package = {'bin/codex': 'a'*64}
        sums = {name: online.installer.digest(self.root/'src/lib/transport'/name) for name in online.BRIDGES}
        record.write_text(json.dumps(dict(schema=2, bridge_files=sums, package_files=package, id='b'*64)))
        status = online.check(self.root)
        online.install(self.root, status['latest'], status['revision'])
        result = json.loads(record.read_text())
        self.assertEqual(result['package_files'], package)
        self.assertNotEqual(result['id'], 'b'*64)
        for name in online.BRIDGES:
            self.assertEqual(result['bridge_files'][name], online.installer.digest(self.root/'src/lib/transport'/name))

    def test_modified_lockfile(self):
        (self.root/'package-lock.json').write_text('changed')
        status = online.check(self.root)
        with self.assertRaises(RuntimeError):
            online.install(self.root, status['latest'], status['revision'])
        self.assertEqual((self.root/'VERSION').read_text().strip(), '1.2.9')

    def test_invalid_release(self):
        (self.repo/'release.tar').write_bytes(b'corrupt')
        manifest = json.loads((self.repo/'release.json').read_text())
        manifest['version'] = '1.2.11'
        manifest['files']['VERSION'] = online.hashlib.sha256(b'1.2.11\n').hexdigest()
        (self.repo/'release.json').write_text(json.dumps(manifest))
        self.commit('1.2.11')
        status = online.check(self.root)
        with self.assertRaises(RuntimeError):
            online.install(self.root, status['latest'], status['revision'])
        self.assertEqual((self.root/'VERSION').read_text().strip(), '1.2.9')

    def test_reject_untrusted_sources(self):
        for url in ['http://example.org/repo', 'ext::bad', 'https://github.com/dofastted/vm2api.git']:
            (self.root/'.runtime/update-repo').write_text(url)
            with self.assertRaises(ValueError):
                online.check(self.root)


if __name__ == '__main__':
    unittest.main()
