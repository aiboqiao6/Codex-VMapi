"""Bootstrap the standalone controller in a private, unpublished staging directory."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
KEYS = ('KIN_ADMIN_PASSWORD', 'KIN_DB_SECRET', 'KIN_API_KEY')


def save(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as file:
        json.dump(value, file, indent=2)
        file.write('\n')
    try:
        os.replace(file.name, path)
    finally:
        Path(file.name).unlink(missing_ok=True)


def configure(root, image, arch, firefox, chrome):
    if not re.fullmatch('sha256:[0-9a-f]{64}', image) or arch not in ('x64', 'arm64'):
        raise ValueError('账号镜像或架构无效')
    images = []
    for name, version in [('Firefox', firefox), ('Chrome', chrome)]:
        # Chrome may append a channel label such as "unknown" after the version.
        prefix = 'Google Chrome' if name == 'Chrome' else 'Mozilla Firefox'
        match = re.fullmatch(rf'(?:{prefix} )?([0-9][0-9.a-zA-Z+-]{{0,60}})(?: [a-zA-Z-]+)?', version)
        if not match:
            raise ValueError(f'{name} 版本无效')
        version = match.group(1)
        family = name.lower()
        images.append(dict(id=family + '-' + image[7:23], name=name, version=version,
                           binary=f'/opt/browser/{family}/{family}', image=image, arch=arch,
                           network_policy=2))
    runtime = root / '.runtime'
    runtime.mkdir(mode=0o700, exist_ok=True)
    keys = runtime / 'host-secrets.json'
    profile = runtime / 'host-deployment.json'
    deployment = dict(schema=1, controller='host', account_runtime='docker', mode='active',
                      namespace='codex-vmapi', port=8791, account_image=image)
    if profile.exists() and json.loads(profile.read_text()) != deployment:
        raise ValueError('已有其他部署配置，停止安装')
    if keys.exists():
        stored = json.loads(keys.read_text())
        if set(stored) != set(KEYS) or not all(re.fullmatch('[a-f0-9]{64}', stored[k]) for k in KEYS):
            raise ValueError('已有密钥格式异常，请恢复备份')
    elif profile.exists() or any((root / directory).exists() and any((root / directory).iterdir())
                                 for directory in ('vms', 'data')):
        raise ValueError('已有运行数据但缺少密钥，请恢复备份')
    else:
        save(keys, {key: secrets.token_hex(32) for key in KEYS})
    (root / 'vms').mkdir(mode=0o700, exist_ok=True)
    save(runtime / 'browser-images.json', dict(schema=1, images=images))
    save(profile, deployment)


def passkeys(root, assets):
    """Keep each browser's native messaging access limited to KeePassXC-Browser."""
    chrome = runpy.run_path(str(root / 'scripts/official-browser-extensions.py'))
    firefox = runpy.run_path(str(root / 'scripts/fetch-firefox-extensions.py'))
    policy = chrome['prepare'](assets, assets / 'extensions', passkeys_only=True)
    save(assets / 'passkeys.json', policy)
    native = dict(name='org.keepassxc.keepassxc_browser', path='/usr/bin/keepassxc-proxy',
                  description='KeePassXC browser integration', type='stdio')
    chrome_id = chrome['EXTENSIONS']['keepassxc.crx']
    save(assets / 'chrome-native.json',
         dict(native, allowed_origins=['chrome-extension://' + chrome_id + '/']))
    expected = firefox['EXTENSIONS']['keepassxc-browser.xpi']
    save(assets / 'firefox-native.json', dict(native, allowed_extensions=[expected['id']]))
    # The standalone build has no ad blocker. Keep network settings intact.
    path = root / 'deploy/browser-policies/firefox.json'
    rules = json.loads(path.read_text())
    extension = rules['policies']['ExtensionSettings'][expected['id']]
    xpi = assets / 'firefox/keepassxc-browser.xpi'
    if xpi.exists():
        firefox['validate'](xpi, expected)
    else:
        # Firefox ESR performs Mozilla signature and ID checks on policy installation.
        extension['install_url'] = 'https://addons.mozilla.org/firefox/downloads/latest/keepassxc-browser/latest.xpi'
        print('Mozilla 扩展暂不可下载，Firefox 将在首次联网时安装 KeePassXC-Browser。', file=sys.stderr)
    rules['policies']['ExtensionSettings'] = {expected['id']: extension}
    save(path, rules)
    path.chmod(0o644)


def official_package(archive, expected):
    """Use the same release format as the online bridge updater."""
    spec = importlib.util.spec_from_file_location('cli', ROOT / 'scripts/host/prepare-codex-cli-update.py')
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    if cli.digest(archive) != expected:
        raise ValueError('Codex 客户端校验失败')
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        unpacked = Path(tmp) / 'cli.tar'
        subprocess.run(['zstd', '-dq', str(archive), '-o', str(unpacked)], check=True)
        package = Path(tmp) / 'package'
        package.mkdir()
        cli.extract_package(unpacked, package)
        files = {p.relative_to(package).as_posix(): cli.digest(p)
                 for p in sorted(package.rglob('*')) if p.is_file()}
        bridges = {name: cli.digest(ROOT / 'src/lib/transport' / name) for name in cli.BRIDGE}
        binary = files['bin/codex']
        destination = ROOT / 'bin/official-codex' / binary
        destination.mkdir(parents=True)
        package.rename(destination / 'package')
        release_id = hashlib.sha256(json.dumps([files, bridges], sort_keys=True).encode()).hexdigest()
        save(ROOT / '.runtime/native-client-release.json',
             dict(schema=2, id=release_id, sha256=binary, package_files=files, bridge_files=bridges,
                  upstream_version='0.177.3', official_package_sha256=expected))


if __name__ == '__main__':
    if sys.argv[1] == 'configure':
        configure(ROOT, *sys.argv[2:])
    elif sys.argv[1] == 'passkeys':
        passkeys(ROOT, Path(sys.argv[2]))
    elif sys.argv[1] == 'official':
        official_package(Path(sys.argv[2]), sys.argv[3])
    else:
        sys.exit('未知安装步骤')
