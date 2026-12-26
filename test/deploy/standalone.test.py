"""Exercise the installer in disposable directories, without Docker or systemd."""
import json
import io
import shutil
import tarfile
import zipfile
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/host'))
import standalone


class Installation(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.image = 'sha256:' + 'a' * 64

    def configure(self):
        standalone.configure(self.root, self.image, 'arm64', '140.0', '151.0')

    def test_browser_version_output(self):
        standalone.configure(self.root, self.image, 'arm64', 'Mozilla Firefox 153.9.0esr',
                             'Google Chrome 159.0.8154.112 unknown')
        catalog = json.loads((self.root / '.runtime/browser-images.json').read_text())['images']
        self.assertEqual([item['version'] for item in catalog], ['153.9.0esr', '159.0.8154.112'])
        with self.assertRaises(ValueError):
            standalone.configure(self.root, self.image, 'arm64', 'Mozilla Firefox 153.9.0esr',
                                 'Google Chrome unknown')

    def test_configuration_and_restart(self):
        self.configure()
        runtime = self.root / '.runtime'
        path = runtime / 'host-secrets.json'
        initial = path.read_bytes()
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(set(json.loads(initial).values())), 3)
        profile = json.loads((runtime / 'host-deployment.json').read_text())
        self.assertEqual((profile['namespace'], profile['port']), ('codex-vmapi', 8791))
        catalog = json.loads((runtime / 'browser-images.json').read_text())['images']
        self.assertEqual([b['name'] for b in catalog], ['Firefox', 'Chrome'])
        self.assertTrue(all(b['image'] == self.image and b['network_policy'] == 2 for b in catalog))
        self.configure()
        self.assertEqual(initial, path.read_bytes())
        path.unlink()
        with self.assertRaises(ValueError):
            self.configure()

    def test_reject_existing_data_or_foreign_profile(self):
        (self.root / 'data').mkdir()
        (self.root / 'data/db').write_text('existing')
        with self.assertRaises(ValueError):
            self.configure()
        self.assertFalse((self.root / '.runtime/host-secrets.json').exists())

    def test_proxy_dependencies_match_the_image(self):
        recipe = (ROOT / 'deploy/standalone.Dockerfile').read_text()
        command = next(line.split('node ', 1)[1].split('"')[1] for line in recipe.splitlines()
                       if 'node ' in line and ' -e ' in line)
        command = command.replace('/opt/browser-tools/browser-proxy.mjs', './src/lib/browser/browser-proxy.mjs')
        result = subprocess.run(['node', '--input-type=module', '-e', command], cwd=ROOT,
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_passkey_policies_and_firefox_fallback(self):
        scripts = self.root / 'scripts'
        scripts.mkdir()
        for script in ('official-browser-extensions.py', 'fetch-firefox-extensions.py',
                       'snapshot-ant-extensions.py'):
            shutil.copy(ROOT / 'scripts' / script, scripts)
        shutil.copytree(ROOT / 'deploy/browser-policies', self.root / 'deploy/browser-policies')
        crx = self.root / 'keepassxc.crx'
        crx.write_bytes(b'not a CRX')
        with self.assertRaisesRegex(ValueError, 'CRX3 required'):
            standalone.passkeys(self.root, self.root)
        # Substitute only the signature reader in the temporary test tree.
        (scripts / 'snapshot-ant-extensions.py').write_text(
            'def public_key(data, identifier): return "", data\n')
        with zipfile.ZipFile(crx, 'w') as container:
            container.writestr('manifest.json', '{"manifest_version":3,"version":"1.2.3"}')
        standalone.passkeys(self.root, self.root)

        def read(name):
            return json.loads((self.root / name).read_text())
        chrome = read('passkeys.json')
        firefox = read('deploy/browser-policies/firefox.json')['policies']
        for settings, family, field, expected in [
            (chrome, 'chrome', 'allowed_origins', 'chrome-extension://oboonakemofpalcgghocfoadofidjkkk/'),
            (firefox, 'firefox', 'allowed_extensions', 'keepassxc-browser@keepassxc.org')
        ]:
            native = read(family + '-native.json')
            self.assertEqual(native[field], [expected])
            self.assertEqual(native['path'], '/usr/bin/keepassxc-proxy')
            self.assertEqual(len(settings['ExtensionSettings']), 1)
            third_party = next(iter(settings['3rdparty'].values()))
            self.assertTrue(next(iter(third_party.values()))['settings']['passkeys'])
        self.assertIn('https://addons.mozilla.org/', next(iter(firefox['ExtensionSettings'].values()))['install_url'])
        self.assertTrue(firefox['Proxy']['Locked'])
        self.assertIn('keepassxc.crx', (self.root / 'extensions/updates.xml').read_text())

    def test_start_bundle_and_legacy_entry_points(self):
        installer = (ROOT / 'scripts/host/standalone.sh').read_text()
        for legacy in ('kin-computer', 'qemu-x86_64', 'qemu-user', 'dofastted/vm2api/releases'):
            self.assertNotIn(legacy, installer)
        for path in [*ROOT.glob('*.command'), ROOT / 'scripts/host/install.py',
                     ROOT / 'scripts/host/manage.py', ROOT / 'src/lib/browser/ant-host.mjs',
                     ROOT / 'scripts/start-host.mjs']:
            self.assertNotIn('vm2api-codex-host', path.read_text(), path.name)
        result = subprocess.run(['bash', 'scripts/host/source-bundle.sh'], cwd=ROOT,
                                capture_output=True, check=True)
        with tarfile.open(fileobj=io.BytesIO(result.stdout)) as archive:
            names = set(archive.getnames())
            self.assertIn('src/lib/identity/slot-computer.mjs', names)
            self.assertIn('src/lib/identity/container-hardware.mjs', names)
            self.assertNotIn('scripts/fetch-payload.mjs', names)
            self.assertTrue({'deploy/standalone.Dockerfile', 'deploy/codex-vmapi.service',
                             'scripts/host/standalone.py', 'src/config/routing.json',
                             'scripts/snapshot-ant-extensions.py'}.issubset(names))
            self.assertTrue('web/dist/index.html' in names or 'web/pnpm-lock.yaml' in names)
            for name in names:
                self.assertNotIn(Path(name).parts[0], {'data', 'vms'})
                self.assertFalse(set(Path(name).parts) & {'.runtime', 'node_modules', '.git'})
                self.assertNotIn(Path(name).suffix, {'.kdbx', '.key', '.pem', '.db'})

    def test_fresh_source_bundle(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'scripts/host').mkdir(parents=True)
            for name in ('source-bundle.sh', 'bundle-web.txt', 'bundle-files.txt', 'bundle-exclude.txt'):
                shutil.copy(ROOT / 'scripts/host' / name, root / 'scripts/host')
            for manifest in ('bundle-web.txt', 'bundle-files.txt'):
                for name in (root / 'scripts/host' / manifest).read_text().splitlines():
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if not path.exists():
                        path.touch()
            (root / 'scripts/host/standalone.py').touch()
            (root / 'scripts/host/test.key').touch()
            result = subprocess.run(['bash', 'scripts/host/source-bundle.sh'], cwd=root,
                                    capture_output=True, check=True)
            with tarfile.open(fileobj=io.BytesIO(result.stdout)) as archive:
                names = set(archive.getnames())
                self.assertTrue({'scripts/host/standalone.py', 'web/pnpm-lock.yaml',
                                 'src/server.mjs'}.issubset(names))
                self.assertNotIn('scripts/host/test.key', names)

    def test_invalid_image(self):
        self.image = 'latest'
        with self.assertRaises(ValueError):
            self.configure()

    def test_desktop_platforms(self):
        result = subprocess.run(['bash', '-c', 'uname() { echo Linux; }; source ./start.sh status'],
                                cwd=ROOT, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('start.cmd', result.stderr.decode())
        self.assertIn('windows.ps1', (ROOT / 'start.cmd').read_text())
        windows = (ROOT / 'windows.ps1').read_text()
        self.assertNotIn('--shutdown', windows)
        self.assertNotIn('--unregister', windows)
        config = (ROOT / 'deploy/wsl.conf').read_text()
        self.assertIn('systemd=true', config)
        self.assertIn('appendWindowsPath=false', config)
        self.assertIn('Get-FileHash', windows)

    def test_launchers(self):
        for action in ('start', 'stop', 'status', 'logs'):
            self.assertIn('start.sh ' + action, (ROOT / (action + '.command')).read_text())
        for file in ['start.sh', 'scripts/host/standalone.sh', 'deploy/standalone.yaml',
                     'deploy/codex-vmapi.service']:
            content = (ROOT / file).read_text()
            self.assertNotIn('vm2api-codex-host', content)
            self.assertNotIn('8789', content)
        result = subprocess.run(['bash', 'start.sh', 'invalid'], cwd=ROOT, capture_output=True)
        self.assertEqual(result.returncode, 2)


if __name__ == '__main__':
    unittest.main()
