"""Prepare/build a new Firefox image, or import it for future accounts. Never operates existing containers."""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
INSTANCE = 'codex-vmapi'
IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}')


def checksum(file):
    value = hashlib.sha256()
    with Path(file).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def run(command, timeout=600, stream=False):
    if stream:
        result = subprocess.run(command, timeout=timeout)
        if result.returncode:
            raise RuntimeError('Command failed (exit ' + str(result.returncode) + '); see build output above')
        return ''
    result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError('Command failed (exit ' + str(result.returncode) + '): ' +
                           (result.stderr or result.stdout)[-3000:])
    return result.stdout.strip()


def default_base():
    record = ROOT / '.runtime/claude-environment-20261108/release.json'
    return json.loads(record.read_text())['image'] if record.is_file() else None


def prepare(destination, base_image, extension_dir=None):
    if not isinstance(base_image, str) or not IMAGE_ID.fullmatch(base_image):
        raise ValueError('--base-image must be an immutable sha256 image ID with the official Codex runtime')
    spec = importlib.util.spec_from_file_location('firefox_extensions', ROOT / 'scripts/fetch-firefox-extensions.py')
    extensions = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(extensions)
    if extension_dir:
        for name, expected in extensions.EXTENSIONS.items():
            extensions.validate(extension_dir / name, expected)
    destination.mkdir(parents=True, exist_ok=False)
    copies = [
        ('deploy/firefox-browser.Dockerfile', 'Dockerfile'),
        ('deploy/browser-policies/firefox.json', 'firefox.json'),
        ('scripts/browser-environment.py', 'tools/environment.py'),
        ('scripts/firefox-browser.py', 'tools/firefox-browser.py'),
        ('scripts/fetch-firefox-extensions.py', 'tools/fetch-firefox-extensions.py'),
        ('scripts/browser-login-runner.mjs', 'tools/browser-login-runner.mjs'),
        ('src/lib/browser/browser-proxy.mjs', 'tools/browser-proxy.mjs'),
    ]
    for name in ['codex-native-server.mjs', 'codex-app-server-rpc.mjs',
                 'codex-app-server-host.mjs', 'codex-app-server-contract.mjs']:
        copies.append(('src/lib/transport/' + name, 'transport/' + name))
    try:
        for source, target in copies:
            file = destination / target
            file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / source, file)
        shutil.copytree(ROOT / 'node_modules', destination / 'node_modules',
                        ignore=shutil.ignore_patterns('@biomejs', '.bin', '.cache', 'cpu-features', 'ssh2', 'buildcheck'))
        (destination / 'extensions').mkdir()
        (destination / 'apt-cache').mkdir()
        (destination / 'apt-cache/README.txt').write_text('Optional verified Debian package cache for isolated builds.\n')
        (destination / 'apt-lists').mkdir()
        (destination / 'apt-lists/README.txt').write_text('Optional Debian metadata; APT still verifies freshness and signatures.\n')
        for name in ['claude-apt-cache', 'claude-apt-lists']:
            (destination / name).mkdir()
            (destination / name / 'README.txt').write_text('Optional cache for the original Claude runtime dependencies.\n')
        (destination / 'extensions/README.txt').write_text('Signed XPIs are downloaded only during image build.\n')
        if extension_dir:
            for name in extensions.EXTENSIONS:
                shutil.copy2(extension_dir / name, destination / 'extensions' / name)
        native = {
            'name': 'org.keepassxc.keepassxc_browser', 'description': 'KeePassXC browser integration',
            'path': '/usr/bin/keepassxc-proxy', 'type': 'stdio',
            'allowed_extensions': ['keepassxc-browser@keepassxc.org'],
        }
        (destination / 'keepassxc-native.json').write_text(json.dumps(native, indent=2))
        (destination / 'build.json').write_text(json.dumps({'schema': 1, 'base_image': base_image}, indent=2))
        return {'context': str(destination), 'base_image': base_image, 'container_actions': 0}
    except (OSError, ValueError):
        # Preserve any partial context for inspection. Never silently reuse it.
        print('Preparation incomplete; inspect ' + str(destination), file=sys.stderr)
        raise


def build(context, bundle, docker_context, build_proxy=None):
    if not docker_context:
        raise ValueError('--docker-context is required; select an isolated Linux builder explicitly')
    data = json.loads((context / 'build.json').read_text())
    base = data.get('base_image')
    if data.get('schema') != 1 or not isinstance(base, str) or not IMAGE_ID.fullmatch(base):
        raise ValueError('Invalid build context metadata')
    docker = ['docker', '--context', docker_context]
    info = json.loads(run([*docker, 'image', 'inspect', base], timeout=30))[0]
    if info['Id'] != base or info.get('Architecture') not in ['arm64', 'amd64']:
        raise ValueError('Base image is missing or incompatible')
    labels = info.get('Config', {}).get('Labels') or {}
    claude = labels.get('vm2api.claude.runtime', '')
    if claude not in ['', 'original-cli-v1']:
        raise ValueError('Unsupported Claude runtime')
    proxy_args = []
    if build_proxy:
        from urllib.parse import urlsplit
        proxy = urlsplit(build_proxy)
        if proxy.scheme not in ['http', 'https'] or not proxy.hostname or any(ord(c) < 32 for c in build_proxy):
            raise ValueError('Invalid build proxy URL')
        for name in ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']:
            proxy_args.extend(['--build-arg', name + '=' + build_proxy])
    if bundle.exists():
        raise ValueError('Release already exists; choose another --bundle path')
    bundle.parent.mkdir(parents=True, exist_ok=True)
    # A failed build keeps diagnostic staging files but never publishes a release.
    stage = Path(tempfile.mkdtemp(prefix='.firefox-release-staging-', dir=bundle.parent))
    iid = stage / 'image-id.txt'
    print('Building a new image on context ' + docker_context + '; no account container actions.', flush=True)
    print(run([*docker, 'build', '--iidfile', str(iid), '--build-arg', 'BASE_IMAGE=' + base,
               '--build-arg', 'CLAUDE_RUNTIME=' + claude, *proxy_args, str(context)], timeout=3600, stream=True))
    image = iid.read_text().strip()
    if not IMAGE_ID.fullmatch(image):
        raise ValueError('Builder returned invalid image ID')
    run([*docker, 'image', 'save', '--output', str(stage / 'image.tar'), image], timeout=1200)
    record = {'schema': 1, 'image': image, 'arch': info['Architecture'],
              'version': 'Firefox ESR / Debian 13', 'claude_runtime': claude,
              'sha256': checksum(stage / 'image.tar')}
    (stage / 'release.json').write_text(json.dumps(record, indent=2))
    shutil.copy2(Path(__file__), stage / 'update-firefox.py')
    os.rename(stage, bundle)
    return {'bundle': str(bundle), 'image': image, 'container_actions': 0, 'service_restart': False}


def metadata(bundle):
    record = json.loads((bundle / 'release.json').read_text())
    if (not isinstance(record, dict) or record.get('schema') != 1 or
            not isinstance(record.get('image'), str) or not IMAGE_ID.fullmatch(record['image']) or
            record.get('arch') not in ['arm64', 'amd64'] or
            record.get('claude_runtime', '') not in ['', 'original-cli-v1'] or
            not isinstance(record.get('version'), str) or not record['version'] or
            not isinstance(record.get('sha256'), str) or
            not re.fullmatch('[a-f0-9]{64}', record['sha256'])):
        raise ValueError('Invalid Firefox release metadata')
    if checksum(bundle / 'image.tar') != record['sha256']:
        raise ValueError('Firefox image archive checksum mismatch')
    return record


def install(root, bundle, check=False):
    root, bundle = Path(root).resolve(), Path(bundle).resolve()
    record = metadata(bundle)
    if record['arch'] != {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'amd64'}.get(platform.machine()):
        raise ValueError('Firefox image architecture does not match host')
    if not (root / 'src/server.mjs').is_file() or json.loads((root / 'package.json').read_text()).get('name') != 'codex-vmapi':
        raise ValueError('Target is not a Codex-VMapi project')
    runtime, catalog_file = root / '.runtime', root / '.runtime/browser-images.json'
    if runtime.is_symlink() or catalog_file.is_symlink():
        raise ValueError('Refuse symlink catalog path')
    original = catalog_file.read_bytes() if catalog_file.exists() else None
    catalog = json.loads(original) if original is not None else {'schema': 1, 'images': []}
    if not isinstance(catalog, dict) or catalog.get('schema') != 1 or not isinstance(catalog.get('images'), list):
        raise ValueError('Invalid installed browser catalog')
    result = subprocess.run(['docker', 'image', 'inspect', record['image']],
                            capture_output=True, text=True, timeout=30)
    image_installed = result.returncode == 0
    if not image_installed and not re.search(r'No such image|not found', result.stderr, re.I):
        raise RuntimeError('Docker image inspection failed (exit ' + str(result.returncode) + '): ' + result.stderr[-1200:])
    if not image_installed and not check:
        print('正在导入 Firefox 新镜像；不操作现有账号容器…', flush=True)
        run(['docker', 'image', 'load', '--input', str(bundle / 'image.tar')], timeout=1200)
        result = subprocess.run(['docker', 'image', 'inspect', record['image']],
                                capture_output=True, text=True, timeout=30)
        if result.returncode:
            raise RuntimeError('Loaded Firefox image cannot be inspected (exit ' + str(result.returncode) + ')')
        image_installed = True
    if image_installed:
        image = json.loads(result.stdout)[0]
        labels = image.get('Config', {}).get('Labels') or {}
        if (image['Id'] != record['image'] or image.get('Architecture') != record['arch'] or
                labels.get('vm2api.browser.family') != 'firefox' or labels.get('vm2api.passkeys') != 'keepassxc' or
                labels.get('vm2api.adblock') != 'ublock-origin' or
                labels.get('vm2api.claude.runtime', '') != record.get('claude_runtime', '')):
            raise ValueError('Firefox image identity/capabilities mismatch')
    entry = {'id': 'firefox-' + record['image'][7:23], 'name': 'Firefox',
             'version': record['version'], 'arch': 'x64' if record['arch'] == 'amd64' else 'arm64',
             'image': record['image'], 'binary': '/opt/browser/firefox/firefox', 'network_policy': 2}
    if record.get('claude_runtime'):
        entry['claude_runtime'] = record['claude_runtime']
    changed = catalog['images'] != [entry]
    report = {'image_installed': image_installed, 'catalog_changed': False, 'catalog_change_required': changed,
              'container_actions': 0, 'service_restart': False, 'existing_profiles_changed': False}
    if check or not changed:
        return report
    runtime.mkdir(exist_ok=True)
    lock_path = runtime / 'file-update.lock'
    if lock_path.is_symlink():
        raise ValueError('Refuse symlink update lock')
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if (catalog_file.read_bytes() if catalog_file.exists() else None) != original:
            raise RuntimeError('Browser catalog changed during update; retry')
        backups = runtime / 'firefox-update-backups'
        if backups.is_symlink():
            raise ValueError('Refuse symlink backup directory')
        backups.mkdir(mode=0o700, exist_ok=True)
        if original is not None:
            fd, backup = tempfile.mkstemp(prefix=hashlib.sha256(original).hexdigest()[:12] + '-', suffix='.json', dir=backups)
            with os.fdopen(fd, 'wb') as output:
                output.write(original)
            report['backup'] = backup
        catalog['images'] = [entry]
        fd, temporary = tempfile.mkstemp(prefix='.firefox-catalog-', dir=runtime)
        try:
            with os.fdopen(fd, 'w') as output:
                json.dump(catalog, output, ensure_ascii=False, indent=2)
            if catalog_file.exists():
                previous = catalog_file.stat()
                os.chmod(temporary, previous.st_mode & 0o777)
                if os.geteuid() == 0:
                    os.chown(temporary, previous.st_uid, previous.st_gid)
            else:
                os.chmod(temporary, 0o644)
            os.replace(temporary, catalog_file)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    report['catalog_changed'] = True
    return report


def install_on_lima(args):
    metadata(args.bundle)
    lima = shutil.which('limactl') or '/opt/homebrew/bin/limactl'
    rows = run([lima, 'list', '--json'], timeout=30)
    instance = next((json.loads(line) for line in rows.splitlines() if json.loads(line).get('name') == INSTANCE), None)
    if not instance or instance.get('status') != 'Running':
        raise RuntimeError('Host is not running; this script will not start it')
    shell = [lima, 'shell', '--workdir', '/', INSTANCE]
    remote = run([*shell, 'mktemp', '-d', '/tmp/vm2api-firefox-XXXXXXXXXX'], timeout=30)
    if not re.fullmatch('/tmp/vm2api-firefox-[A-Za-z0-9]{10}', remote):
        raise RuntimeError('Invalid host staging directory')
    run([lima, 'copy', str(Path(__file__)), str(args.bundle / 'release.json'), str(args.bundle / 'image.tar'),
         INSTANCE + ':' + remote + '/'], timeout=1200)
    command = [*shell, 'sudo', '-n', 'python3', remote + '/update-firefox.py',
               '--install', '--bundle', remote, '--target', str(args.target)]
    if args.check:
        command.append('--check')
    return run(command, timeout=1500)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--prepare', action='store_true', help='Write build context only; no Docker or downloads')
    action.add_argument('--build', action='store_true', help='Build/export on the explicitly selected isolated builder')
    action.add_argument('--install', action='store_true', help='Import image and replace choices with one Firefox; future accounts only')
    parser.add_argument('--context', type=Path, default=ROOT / '.runtime/firefox-build-20261114')
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/firefox-release-20261114')
    parser.add_argument('--base-image')
    parser.add_argument('--extension-dir', type=Path, help='Offline signed keepassxc-browser.xpi and ublock-origin.xpi')
    parser.add_argument('--docker-context', help='Explicit isolated Docker builder context, required for --build')
    parser.add_argument('--build-proxy', help='Temporary HTTP(S) proxy reachable from the isolated builder')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true', help='With --install: validate only; no catalog changes or image load')
    args = parser.parse_args()
    if args.check and not args.install:
        parser.error('--check requires --install')
    args.context, args.bundle = args.context.resolve(), args.bundle.resolve()
    if args.install:
        print('正在校验 Firefox 更新包；只检查模式不会导入镜像或替换浏览器目录。' if args.check
              else '正在校验并安装 Firefox 更新包；不重启网关或现有容器。', flush=True)
        result = install_on_lima(args) if sys.platform == 'darwin' else install(args.target, args.bundle, args.check)
    elif args.build:
        result = build(args.context, args.bundle, args.docker_context, args.build_proxy)
    else:
        assets = ROOT / '.runtime/firefox-assets'
        extension_dir = args.extension_dir or (assets if all((assets / n).is_file() for n in
                                                ['keepassxc-browser.xpi', 'ublock-origin.xpi']) else None)
        result = prepare(args.context, args.base_image or default_base(), extension_dir)
    print(json.dumps(result, ensure_ascii=False) if not isinstance(result, str) else result)
    if args.install and sys.platform != 'darwin':
        print('校验通过，未安装或修改浏览器目录。' if args.check else
              '更新完成：刷新页面或重新打开新建账号窗口后，仅显示 Firefox。现有账号容器未操作。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, IndexError, RuntimeError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        print('Firefox update incomplete: ' + str(error), file=sys.stderr)
        sys.exit(1)
