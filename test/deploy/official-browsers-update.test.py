"""Future-container-only release invariants; Docker is always mocked."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class OfficialBrowsersUpdateTest(unittest.TestCase):
    def fixture(self, folder):
        updater = load('official_update', 'scripts/host/update-official-browsers.py')
        root, bundle = folder / 'target', folder / 'bundle'
        (root / '.runtime').mkdir(parents=True)
        (root / 'src').mkdir()
        (root / 'src/server.mjs').write_text('existing server')
        (root / 'package.json').write_text('{"name":"codex-vmapi"}')
        (root / 'vms').mkdir()
        (root / 'vms/account.json').write_text('existing account')
        catalog = root / '.runtime/browser-images.json'
        catalog.write_text(json.dumps({'schema': 1, 'custom': 'keep', 'images': [
            {'id': 'firefox-existing', 'binary': '/opt/browser/firefox/firefox'},
            {'id': 'legacy', 'binary': '/opt/browser/standard/chrome'}]}))
        bundle.mkdir()
        (bundle / 'image.tar').write_bytes(b'offline archive')
        record = {'schema': 1, 'image': 'sha256:' + 'a' * 64, 'arch': 'amd64',
                  'sha256': updater.checksum(bundle / 'image.tar'),
                  'claude_runtime': 'original-cli-v1',
                  'versions': {'chrome': '157.0.8103.78-1', 'edge': '155.0.4283.62-1'},
                  'browser_arches': {'chrome': 'amd64', 'edge': 'amd64'}}
        (bundle / 'release.json').write_text(json.dumps(record))
        labels = {'vm2api.browser.family': 'official-chrome-edge',
                  'vm2api.passkeys': 'keepassxc', 'vm2api.adblock': 'ublock-origin-lite',
                  'vm2api.browser.original': 'vendor-deb',
                  'vm2api.claude.runtime': 'original-cli-v1'}
        for family in ['chrome', 'edge']:
            labels['vm2api.' + family + '.version'] = record['versions'][family]
            labels['vm2api.' + family + '.arch'] = record['browser_arches'][family]
        info = {'Id': record['image'], 'Architecture': 'amd64', 'Config': {'Labels': labels}}
        return updater, root, bundle, catalog, info

    def install(self, updater, root, bundle, responses, **kwargs):
        calls = []
        def run(args, **_):
            calls.append(args)
            return responses.pop(0)
        with patch.object(updater.platform, 'machine', return_value='x86_64'), \
                patch.object(updater.subprocess, 'run', side_effect=run):
            result = updater.install(root, bundle, **kwargs)
        return result, calls

    def response(self, info):
        return subprocess.CompletedProcess([], 0, json.dumps([info]), '')

    def test_install_appends_both_preserves_firefox_accounts_and_server(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            old = json.loads(catalog.read_text())
            result, calls = self.install(updater, root, bundle, [self.response(info)])
            data = json.loads(catalog.read_text())
            self.assertEqual(data['images'][:2], old['images'])
            self.assertEqual(data['custom'], 'keep')
            self.assertEqual([x['name'] for x in data['images'][2:]], ['Google Chrome', 'Microsoft Edge'])
            self.assertEqual([x['binary'] for x in data['images'][2:]],
                             ['/opt/browser/chrome/chrome', '/opt/browser/edge/msedge'])
            self.assertTrue(all(x['claude_runtime'] == 'original-cli-v1' for x in data['images'][2:]))
            self.assertEqual((root / 'vms/account.json').read_text(), 'existing account')
            self.assertEqual((root / 'src/server.mjs').read_text(), 'existing server')
            self.assertEqual(calls, [['docker', 'image', 'inspect', info['Id']]])
            self.assertEqual(result['container_actions'], 0)
            self.assertFalse(result['service_restart'])
            self.assertTrue(result['catalog_changed'])
            result, _ = self.install(updater, root, bundle, [self.response(info)])
            self.assertFalse(result['catalog_changed'])
            self.assertEqual(len(list((root / '.runtime/official-browser-update-backups').glob('*.json'))), 1)

    def test_check_missing_image_never_loads_or_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, _ = self.fixture(Path(tmp))
            before = catalog.read_bytes()
            result, calls = self.install(updater, root, bundle, [
                subprocess.CompletedProcess([], 1, '', 'No such image')], check=True)
            self.assertEqual(catalog.read_bytes(), before)
            self.assertEqual(len(calls), 1)
            self.assertFalse(result['image_installed'])
            self.assertFalse(result['catalog_changed'])

    def test_load_reinspect_then_publish(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            result, calls = self.install(updater, root, bundle, [
                subprocess.CompletedProcess([], 1, '', 'No such image'),
                subprocess.CompletedProcess([], 0, 'loaded', ''), self.response(info)])
            self.assertEqual([x[1:3] for x in calls],
                             [['image', 'inspect'], ['image', 'load'], ['image', 'inspect']])
            self.assertTrue(result['catalog_changed'])

    def test_bad_identity_and_daemon_error_do_not_publish(self):
        for problem in ['identity', 'version', 'architecture', 'daemon', 'invalid-json']:
            with self.subTest(problem=problem), tempfile.TemporaryDirectory() as tmp:
                updater, root, bundle, catalog, info = self.fixture(Path(tmp))
                before = catalog.read_bytes()
                if problem == 'identity': info['Id'] = 'sha256:' + 'b' * 64
                if problem == 'version': info['Config']['Labels']['vm2api.edge.version'] = 'wrong'
                if problem == 'architecture': info['Architecture'] = 'arm64'
                response = self.response(info)
                if problem == 'daemon': response = subprocess.CompletedProcess([], 1, '', 'Cannot connect to Docker daemon')
                if problem == 'invalid-json': response = subprocess.CompletedProcess([], 0, '{}', '')
                with self.assertRaises((ValueError, RuntimeError)):
                    self.install(updater, root, bundle, [response])
                self.assertEqual(catalog.read_bytes(), before)

    def test_corrupt_archive_and_wrong_metadata_fail_before_docker(self):
        for problem in ['archive', 'metadata']:
            with self.subTest(problem=problem), tempfile.TemporaryDirectory() as tmp:
                updater, root, bundle, catalog, _ = self.fixture(Path(tmp))
                if problem == 'archive': (bundle / 'image.tar').write_bytes(b'corrupt')
                if problem == 'metadata':
                    record = json.loads((bundle / 'release.json').read_text())
                    record['browser_arches']['edge'] = 'arm64'
                    (bundle / 'release.json').write_text(json.dumps(record))
                before = catalog.read_bytes()
                with patch.object(updater.platform, 'machine', return_value='x86_64'), \
                        patch.object(updater.subprocess, 'run') as run:
                    with self.assertRaises((ValueError, RuntimeError)):
                        updater.install(root, bundle)
                    run.assert_not_called()
                self.assertEqual(catalog.read_bytes(), before)

    def test_concurrent_catalog_change_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            def run(*_, **__):
                catalog.write_text('{"schema":1,"images":[],"concurrent":true}')
                return self.response(info)
            with patch.object(updater.platform, 'machine', return_value='x86_64'), \
                    patch.object(updater.subprocess, 'run', side_effect=run):
                with self.assertRaisesRegex(RuntimeError, 'changed'):
                    updater.install(root, bundle)
            self.assertTrue(json.loads(catalog.read_text())['concurrent'])

    def test_official_launcher_preserves_extensions_and_uses_separate_profiles(self):
        helper = load('official_launch', 'scripts/official-browser.py')
        with tempfile.TemporaryDirectory() as tmp:
            for family, binary in [('chrome', '/opt/browser/chrome/chrome'), ('edge', '/opt/browser/edge/msedge')]:
                calls = []
                helper.launch(lambda name, args, env: calls.append((name, args, env)),
                              binary, {'HOME': tmp, 'LANG': 'zh_CN.UTF-8'})
                args = calls[-1][1]
                self.assertIn('--user-data-dir=' + tmp + '/' + family + '-profile', args)
                self.assertIn('--proxy-server=http://127.0.0.1:18991', args)
                self.assertFalse(any('load-extension' in x or 'disable-extensions' in x for x in args))
                self.assertNotIn('--no-sandbox', args)
                self.assertEqual(args[-1], '--restore-last-session')
                self.assertEqual([x[0] for x in calls], ['dbus', 'keepassxc', 'extension-server', 'browser'])
                config = Path(tmp) / '.config/keepassxc/keepassxc.ini'
                config.write_text('[Browser]\nEnabled=true\ncustom=preserved\n')
                helper.launch(lambda *args: None, binary, {'HOME': tmp})
                self.assertIn('custom=preserved', config.read_text())

    def test_arm64_refuses_unusable_edge_and_allows_verified_chrome_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            record = json.loads((bundle / 'release.json').read_text())
            record['arch'] = 'arm64'
            record['browser_arches']['chrome'] = 'arm64'
            (bundle / 'release.json').write_text(json.dumps(record))
            before = catalog.read_bytes()
            with patch.object(updater.platform, 'machine', return_value='aarch64'), \
                    patch.object(updater.subprocess, 'run') as run:
                with self.assertRaisesRegex(ValueError, 'EDGE_ARM64_UNSUPPORTED'):
                    updater.install(root, bundle)
                run.assert_not_called()
            self.assertEqual(catalog.read_bytes(), before)
            info['Architecture'] = 'arm64'
            info['Config']['Labels']['vm2api.chrome.arch'] = 'arm64'
            with patch.object(updater.platform, 'machine', return_value='aarch64'), \
                    patch.object(updater.subprocess, 'run', return_value=self.response(info)):
                result = updater.install(root, bundle, chrome_only=True)
            self.assertEqual(result['browsers'], ['Google Chrome'])
            self.assertEqual(len(json.loads(catalog.read_text())['images']), 3)

    def test_prepare_copies_no_accounts_and_enforces_passkeys_and_adblock(self):
        updater = load('official_prepare', 'scripts/host/update-official-browsers.py')
        with tempfile.TemporaryDirectory() as tmp:
            assets, destination = Path(tmp) / 'assets', Path(tmp) / 'context'
            assets.mkdir()
            packages = {}
            for family in ['chrome', 'edge']:
                file = assets / (family + '.deb')
                file.write_bytes(family.encode())
                origin = 'https://dl.google.com/linux/chrome/deb/' if family == 'chrome' else 'https://packages.microsoft.com/repos/edge/'
                packages[family] = {'version': '157.0.1.2-1', 'arch': 'amd64', 'url': origin + 'pool/package.deb',
                                    'sha256': updater.checksum(file)}
            (assets / 'packages.json').write_text(json.dumps(packages))
            def prepare_extensions(_, destination):
                destination.mkdir()
                return {'ExtensionSettings': {'oboonakemofpalcgghocfoadofidjkkk': {'installation_mode': 'force_installed'}},
                        '3rdparty': {'extensions': {'oboonakemofpalcgghocfoadofidjkkk': {'settings': {'passkeys': True}}}}}
            with patch.object(updater.importlib.util, 'module_from_spec', return_value=SimpleNamespace(prepare=prepare_extensions)), \
                    patch('importlib.machinery.SourceFileLoader.exec_module'), \
                    patch.object(updater.subprocess, 'run') as run:
                updater.prepare(destination, 'sha256:' + 'a' * 64, assets)
                run.assert_not_called()
            self.assertFalse((destination / 'vms').exists())
            self.assertFalse((destination / 'home').exists())
            self.assertTrue((destination / 'official-extension-server.py').is_file())
            policy = json.loads((destination / 'network.json').read_text())
            self.assertTrue(policy['3rdparty']['extensions']['oboonakemofpalcgghocfoadofidjkkk']['settings']['passkeys'])
            native = json.loads((destination / 'keepassxc-native.json').read_text())
            self.assertEqual(native['path'], '/usr/bin/keepassxc-proxy')
            self.assertEqual(native['allowed_origins'], ['chrome-extension://oboonakemofpalcgghocfoadofidjkkk/'])

    def test_launcher_defaults_to_install_and_keeps_prepare_explicit(self):
        with tempfile.TemporaryDirectory() as tmp:
            python = Path(tmp) / 'python3'
            python.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            python.chmod(0o755)
            env = dict(os.environ, PATH=tmp + ':' + os.environ['PATH'])
            for arguments, expected in [([], ['--install']), (['--check'], ['--install', '--check']),
                                        (['--prepare'], ['--prepare'])]:
                output = subprocess.check_output([str(ROOT / 'update-browsers.command'), *arguments], env=env, text=True)
                self.assertEqual(output.splitlines()[1:], expected)
            output = subprocess.check_output([str(ROOT / 'update-chrome.command'), '--check'], env=env, text=True)
            self.assertEqual(output.splitlines()[1:], ['--install', '--chrome-only', '--check'])


if __name__ == '__main__':
    unittest.main()
