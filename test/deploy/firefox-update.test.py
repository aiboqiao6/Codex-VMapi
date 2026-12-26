import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from unittest.mock import Mock
from types import SimpleNamespace
import signal
import zipfile
import ast
import threading
import os
import subprocess

ROOT = Path(__file__).resolve().parents[2]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


class FirefoxUpdateTest(unittest.TestCase):
    def test_graceful_close_targets_firefox_windows_and_leaves_vault_alone(self):
        firefox = load('firefox_close', 'scripts/firefox-browser.py')
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            output = '0x00123456 0 42 host Firefox\n0x00234567 0 51 host KeePassXC\n' if args == ['wmctrl', '-lp'] else ''
            return subprocess.CompletedProcess(args, 0, output, '')
        with patch.object(firefox.subprocess, 'run', side_effect=run):
            self.assertTrue(firefox.request_close(42))
        self.assertEqual(calls, [['wmctrl', '-lp'], ['wmctrl', '-ic', '0x00123456']])

    def test_supervisor_waits_for_firefox_save_before_using_signals(self):
        child = SimpleNamespace(pid=42, poll=lambda: None, wait=Mock(return_value=0))
        os_calls = SimpleNamespace(kill=Mock(), killpg=Mock())
        scope = {'children': {'browser': child}, 'CONFIG': {'binary': '/opt/browser/firefox/firefox'},
                 'runpy': SimpleNamespace(run_path=lambda _: {'request_close': lambda pid: True}),
                 'TOOLS': ROOT / 'scripts', 'resume_browser': Mock(),
                 'os': os_calls, 'subprocess': subprocess, 'signal': signal, 'json': json}
        stop = self.supervisor_function('stop', scope)
        stop('browser', timeout=10)
        child.wait.assert_called_once_with(timeout=6)
        os_calls.kill.assert_not_called()
        os_calls.killpg.assert_not_called()

    def test_failed_build_does_not_publish_or_block_a_release_path(self):
        updater = load('firefox_failed_build', 'scripts/host/update-firefox.py')
        with tempfile.TemporaryDirectory() as tmp:
            context, bundle = Path(tmp) / 'context', Path(tmp) / 'release'
            context.mkdir()
            base = 'sha256:' + 'b' * 64
            (context / 'build.json').write_text(json.dumps({'schema': 1, 'base_image': base}))
            info = {'Id': base, 'Architecture': 'arm64', 'Config': {'Labels': {}}}
            def run(args, **kwargs):
                if 'inspect' in args:
                    return json.dumps([info])
                raise RuntimeError('build failed')
            with patch.object(updater, 'run', side_effect=run):
                with self.assertRaisesRegex(RuntimeError, 'build failed'):
                    updater.build(context, bundle, 'isolated')
            self.assertFalse(bundle.exists())

    def test_launcher_installs_by_default_and_keeps_explicit_prepare(self):
        with tempfile.TemporaryDirectory() as tmp:
            python = Path(tmp) / 'python3'
            python.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            python.chmod(0o755)
            env = dict(os.environ, PATH=tmp + ':' + os.environ['PATH'])
            launcher = str(ROOT / 'update-firefox.command')
            for args, expected in [([], ['--install']), (['--check'], ['--install', '--check']),
                                   (['--prepare'], ['--prepare'])]:
                result = subprocess.check_output([launcher, *args], text=True, env=env).splitlines()
                self.assertEqual(result[1:], expected)

    def supervisor_function(self, name, scope):
        tree = ast.parse((ROOT / 'scripts/browser-environment.py').read_text())
        definition = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name)
        exec(compile(ast.Module(body=[definition], type_ignores=[]), '<supervisor>', 'exec'), scope)
        return scope[name]

    def test_closing_firefox_preserves_vault_desktop_and_inference(self):
        stopped = []
        close = self.supervisor_function('close_browser', {
            'CONFIG': {'binary': '/opt/browser/firefox/firefox'}, 'lock': threading.RLock(),
            'stop': lambda name, **kwargs: stopped.append(name)})
        close()
        self.assertEqual(stopped, ['browser'])

    def test_shutdown_flushes_browser_and_vault_before_display(self):
        stopped = []
        shutdown = self.supervisor_function('shutdown', {
            'CONFIG': {'binary': '/opt/browser/firefox/firefox'},
            'cancel_login': Mock(), 'signal': signal,
            'children': {'xvfb': None, 'keepassxc': None, 'browser': None, 'codex': None},
            'stop': lambda name, **kwargs: stopped.append(name)})
        with self.assertRaises(SystemExit):
            shutdown(signal.SIGTERM, None)
        self.assertLess(stopped.index('browser'), stopped.index('xvfb'))
        self.assertLess(stopped.index('keepassxc'), stopped.index('xvfb'))

    def test_profile_retains_history_cookies_and_existing_vault_settings(self):
        firefox = load('firefox', 'scripts/firefox-browser.py')
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            profile = firefox.prepare_profile(home, 'zh_CN.UTF-8')
            for name in ['cookies.sqlite', 'places.sqlite', 'sessionstore.jsonlz4']:
                (profile / name).write_bytes(b'keep')
            config = home / '.config/keepassxc/keepassxc.ini'
            config.write_text('[Browser]\nEnabled=true\ncustom=preserve\n')
            firefox.prepare_profile(home, 'en_US.UTF-8')
            for name in ['cookies.sqlite', 'places.sqlite', 'sessionstore.jsonlz4']:
                self.assertEqual((profile / name).read_bytes(), b'keep')
            self.assertIn('custom=preserve', config.read_text())
            self.assertIn('network.dns.disableIPv6", false', (profile / 'user.js').read_text())
            self.assertEqual(profile, home / 'firefox-profile')

    def fixture(self, base):
        updater = load('firefox_update', 'scripts/host/update-firefox.py')
        root, bundle = base / 'target', base / 'bundle'
        (root / '.runtime').mkdir(parents=True); bundle.mkdir()
        (root / 'package.json').write_text('{"name":"codex-vmapi"}')
        (root / 'src').mkdir(); (root / 'src/server.mjs').write_text('existing')
        (root / 'vms').mkdir(); (root / 'vms/marker').write_text('keep')
        catalog = root / '.runtime/browser-images.json'
        catalog.write_text('{"schema":1,"images":[{"id":"chromium-old"}]}')
        (bundle / 'image.tar').write_bytes(b'image fixture')
        record = {'schema': 1, 'image': 'sha256:' + 'a' * 64, 'arch': 'arm64',
                  'sha256': updater.checksum(bundle / 'image.tar'), 'version': '140.0',
                  'claude_runtime': 'original-cli-v1'}
        (bundle / 'release.json').write_text(json.dumps(record))
        info = {'Id': record['image'], 'Architecture': 'arm64', 'Config': {'Labels': {
            'vm2api.browser.family': 'firefox', 'vm2api.passkeys': 'keepassxc',
            'vm2api.adblock': 'ublock-origin', 'vm2api.claude.runtime': 'original-cli-v1'}}}
        return updater, root, bundle, catalog, info

    def test_check_does_not_load_image_or_write_catalog(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, _ = self.fixture(Path(tmp))
            before = catalog.read_bytes()
            calls = []
            def run(args, **kwargs):
                calls.append(args)
                return updater.subprocess.CompletedProcess(args, 1, '', 'No such image')
            with patch.object(updater.platform, 'machine', return_value='aarch64'), patch.object(updater.subprocess, 'run', side_effect=run):
                self.assertFalse(updater.install(root, bundle, check=True)['image_installed'])
            self.assertEqual(calls, [['docker', 'image', 'inspect', 'sha256:' + 'a' * 64]])
            self.assertEqual(catalog.read_bytes(), before)

    def test_install_replaces_choices_with_one_firefox_and_preserves_accounts(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            calls = []
            def run(args, **kwargs):
                calls.append(args)
                return updater.subprocess.CompletedProcess(args, 0, json.dumps([info]), '')
            with patch.object(updater.platform, 'machine', return_value='aarch64'), patch.object(updater.subprocess, 'run', side_effect=run):
                result = updater.install(root, bundle)
                updater.install(root, bundle)
            images = json.loads(catalog.read_text())['images']
            self.assertEqual(len(images), 1)
            self.assertEqual(images[0]['binary'], '/opt/browser/firefox/firefox')
            self.assertEqual(images[0]['claude_runtime'], 'original-cli-v1')
            self.assertEqual((root / 'vms/marker').read_text(), 'keep')
            self.assertTrue(all(c[0:3] == ['docker', 'image', 'inspect'] for c in calls))
            self.assertEqual(result['container_actions'], 0)
            self.assertEqual(len(list((root / '.runtime/firefox-update-backups').glob('*.json'))), 1)

    def test_corrupt_image_and_wrong_arch_fail_before_docker(self):
        for problem in ['corrupt', 'architecture']:
            with self.subTest(problem=problem), tempfile.TemporaryDirectory() as tmp:
                updater, root, bundle, catalog, _ = self.fixture(Path(tmp))
                before = catalog.read_bytes()
                if problem == 'corrupt': (bundle / 'image.tar').write_bytes(b'bad')
                with patch.object(updater.platform, 'machine', return_value='x86_64'), patch.object(updater.subprocess, 'run') as run:
                    with self.assertRaises(ValueError): updater.install(root, bundle)
                    run.assert_not_called()
                self.assertEqual(catalog.read_bytes(), before)

    def test_missing_image_is_loaded_and_reinspected_before_catalog_publish(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            commands = []
            responses = [
                updater.subprocess.CompletedProcess([], 1, '', 'No such image'),
                updater.subprocess.CompletedProcess([], 0, 'loaded', ''),
                updater.subprocess.CompletedProcess([], 0, json.dumps([info]), ''),
            ]
            def run(args, **kwargs):
                commands.append(args)
                return responses.pop(0)
            with patch.object(updater.platform, 'machine', return_value='aarch64'), patch.object(updater.subprocess, 'run', side_effect=run):
                self.assertTrue(updater.install(root, bundle)['catalog_changed'])
            self.assertEqual([c[1:3] for c in commands],
                             [['image', 'inspect'], ['image', 'load'], ['image', 'inspect']])
            self.assertEqual(len(json.loads(catalog.read_text())['images']), 1)

    def test_daemon_error_is_not_treated_as_a_missing_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, _ = self.fixture(Path(tmp))
            before = catalog.read_bytes()
            result = updater.subprocess.CompletedProcess([], 1, '', 'Cannot connect to the Docker daemon')
            with patch.object(updater.platform, 'machine', return_value='aarch64'), patch.object(updater.subprocess, 'run', return_value=result) as run:
                with self.assertRaisesRegex(RuntimeError, 'inspection failed'):
                    updater.install(root, bundle)
                self.assertEqual(run.call_count, 1)
            self.assertEqual(catalog.read_bytes(), before)

    def test_image_capability_mismatch_cannot_replace_choices(self):
        with tempfile.TemporaryDirectory() as tmp:
            updater, root, bundle, catalog, info = self.fixture(Path(tmp))
            before = catalog.read_bytes()
            info['Config']['Labels']['vm2api.adblock'] = 'missing'
            result = updater.subprocess.CompletedProcess([], 0, json.dumps([info]), '')
            with patch.object(updater.platform, 'machine', return_value='aarch64'), patch.object(updater.subprocess, 'run', return_value=result):
                with self.assertRaisesRegex(ValueError, 'capabilities'):
                    updater.install(root, bundle)
            self.assertEqual(catalog.read_bytes(), before)

    def test_unsigned_or_wrong_extension_is_rejected_offline(self):
        extensions = load('extensions', 'scripts/fetch-firefox-extensions.py')
        expected = extensions.EXTENSIONS['keepassxc-browser.xpi']
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'extension.xpi'
            for identifier, signed, message in [
                (expected['id'], False, 'signed'),
                ('another@extension', True, 'identity'),
            ]:
                with zipfile.ZipFile(file, 'w') as archive:
                    archive.writestr('manifest.json', json.dumps({
                        'version': expected['version'],
                        'browser_specific_settings': {'gecko': {'id': identifier}}}))
                    if signed:
                        archive.writestr('META-INF/mozilla.rsa', b'fixture')
                        archive.writestr('META-INF/mozilla.sf', b'fixture')
                with self.assertRaisesRegex(ValueError, message):
                    extensions.validate(file, expected)

    def test_prepare_never_calls_docker_or_downloads_or_copies_account_data(self):
        updater = load('firefox_update_prepare', 'scripts/host/update-firefox.py')
        with tempfile.TemporaryDirectory() as tmp:
            destination = Path(tmp) / 'context'
            with patch.object(updater.subprocess, 'run') as run:
                updater.prepare(destination, 'sha256:' + 'b' * 64)
                run.assert_not_called()
            self.assertTrue((destination / 'tools/firefox-browser.py').is_file())
            self.assertFalse((destination / 'vms').exists())
            self.assertFalse((destination / 'home').exists())
            self.assertFalse(list((destination / 'extensions').glob('*.xpi')))
            self.assertEqual(json.loads((destination / 'firefox.json').read_text())['policies']['SanitizeOnShutdown'], False)

    def test_policies_enable_extensions_and_persistent_browsing(self):
        data = json.loads((ROOT / 'deploy/browser-policies/firefox.json').read_text())['policies']
        for identifier in ['keepassxc-browser@keepassxc.org', 'uBlock0@raymondhill.net']:
            self.assertEqual(data['ExtensionSettings'][identifier]['installation_mode'], 'force_installed')
            self.assertTrue(data['ExtensionSettings'][identifier]['install_url'].startswith('file:///opt/extensions/'))
        self.assertTrue(data['3rdparty']['Extensions']['keepassxc-browser@keepassxc.org']['settings']['passkeys'])
        self.assertEqual(data['Proxy']['HTTPProxy'], '127.0.0.1:18991')
        self.assertTrue(data['Proxy']['Locked'])
        self.assertFalse(data['DNSOverHTTPS']['Enabled'])
        self.assertFalse(data['SanitizeOnShutdown'])
        self.assertTrue(data['DisablePrivateBrowsing'])
        self.assertFalse(data['Preferences']['privacy.sanitize.sanitizeOnShutdown']['Value'])
        self.assertEqual(data['Preferences']['browser.startup.page']['Value'], 3)


if __name__ == '__main__':
    unittest.main()
