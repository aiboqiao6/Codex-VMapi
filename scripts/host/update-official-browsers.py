"""Build offline vendor Chrome/Edge images, or append choices for future containers only."""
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

ROOT = Path(__file__).resolve().parents[2]
INSTANCE = 'codex-vmapi'
IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}')
HASH = re.compile(r'[a-f0-9]{64}')
VERSION = re.compile(r'[0-9]+(?:\.[0-9]+){3}-[0-9]+')
BINARIES = {'chrome': '/opt/browser/chrome/chrome', 'edge': '/opt/browser/edge/msedge'}
NAMES = {'chrome': 'Google Chrome', 'edge': 'Microsoft Edge'}


def checksum(file: Path) -> str:
    value = hashlib.sha256()
    with Path(file).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def run(command: list, timeout: int = 60, stream: bool = False) -> str:
    result = subprocess.run(command, timeout=timeout, **({} if stream else {'capture_output': True, 'text': True}))
    if result.returncode:
        detail = 'see command output' if stream else (result.stderr or result.stdout)[-2000:]
        raise RuntimeError('Command failed (exit ' + str(result.returncode) + '): ' + detail)
    return '' if stream else result.stdout.strip()


def validate_record(record: dict) -> dict:
    if (not isinstance(record, dict) or record.get('schema') != 1 or
            not isinstance(record.get('image'), str) or not IMAGE_ID.fullmatch(record['image']) or
            record.get('arch') not in ['arm64', 'amd64'] or
            not isinstance(record.get('sha256'), str) or not HASH.fullmatch(record['sha256']) or
            record.get('claude_runtime', '') not in ['', 'original-cli-v1']):
        raise ValueError('Invalid official browser release metadata')
    versions, arches = record.get('versions'), record.get('browser_arches')
    if (not isinstance(versions, dict) or set(versions) != set(BINARIES) or
            any(not isinstance(v, str) or not VERSION.fullmatch(v) for v in versions.values()) or
            arches != {'chrome': record['arch'], 'edge': 'amd64'}):
        raise ValueError('Invalid vendor versions/architectures')
    return record


def metadata(bundle: Path) -> dict:
    record = validate_record(json.loads((bundle / 'release.json').read_text()))
    if checksum(bundle / 'image.tar') != record['sha256']:
        raise ValueError('Official browser image archive checksum mismatch')
    return record


def verify_image(output: str, record: dict) -> None:
    try:
        info = json.loads(output)[0]
        labels = info.get('Config', {}).get('Labels') or {}
        valid = (info['Id'] == record['image'] and info['Architecture'] == record['arch'] and
                 labels.get('vm2api.browser.family') == 'official-chrome-edge' and
                 labels.get('vm2api.browser.original') == 'vendor-deb' and
                 labels.get('vm2api.passkeys') == 'keepassxc' and
                 labels.get('vm2api.adblock') == 'ublock-origin-lite' and
                 labels.get('vm2api.claude.runtime', '') == record.get('claude_runtime', '') and
                 all(labels.get('vm2api.' + family + '.version') == record['versions'][family] and
                     labels.get('vm2api.' + family + '.arch') == record['browser_arches'][family]
                     for family in BINARIES))
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as error:
        raise ValueError('Invalid Docker image inspection response') from error
    if not valid:
        raise ValueError('Official browser image identity/version/architecture mismatch')


def entries(record: dict, chrome_only: bool = False) -> list:
    result = []
    for family, binary in BINARIES.items():
        if chrome_only and family != 'chrome':
            continue
        entry = {'id': 'official-' + family + '-' + record['image'][7:23], 'name': NAMES[family],
                 'version': record['versions'][family], 'image': record['image'], 'binary': binary,
                 'arch': 'x64' if record['arch'] == 'amd64' else 'arm64', 'network_policy': 2}
        if record.get('claude_runtime'):
            entry['claude_runtime'] = record['claude_runtime']
        result.append(entry)
    return result


def install(root: Path, bundle: Path, check: bool = False, chrome_only: bool = False) -> dict:
    root, bundle = Path(root).resolve(), Path(bundle).resolve()
    record = metadata(bundle)
    if record['arch'] != {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'amd64'}.get(platform.machine()):
        raise ValueError('Official browser image architecture does not match host')
    if record['arch'] == 'arm64' and not chrome_only:
        raise ValueError('EDGE_ARM64_UNSUPPORTED: official Linux Edge is amd64; ARM64 emulation failed SIGSEGV/SIGTRAP. '
                         'Use --chrome-only for the verified Chrome update, or build both browsers on an amd64 host. No changes made.')
    if not (root / 'src/server.mjs').is_file() or json.loads((root / 'package.json').read_text()).get('name') != 'codex-vmapi':
        raise ValueError('Target is not a Codex-VMapi project')
    runtime, catalog_file = root / '.runtime', root / '.runtime/browser-images.json'
    if runtime.is_symlink() or catalog_file.is_symlink():
        raise ValueError('Refuse symlink catalog path')
    original = catalog_file.read_bytes() if catalog_file.exists() else None
    catalog = json.loads(original) if original is not None else {'schema': 1, 'images': []}
    if (not isinstance(catalog, dict) or catalog.get('schema') != 1 or
            not isinstance(catalog.get('images'), list) or
            any(not isinstance(item, dict) for item in catalog['images'])):
        raise ValueError('Invalid installed browser catalog')
    # Refresh only previously installed official browser choices. Existing account
    # records keep their pinned image IDs; Firefox and unrelated choices survive.
    additions = entries(record, chrome_only)
    replaced = {entry['binary'] for entry in additions}
    proposed = [item for item in catalog['images'] if item.get('binary') not in replaced] + additions
    changed = proposed != catalog['images']
    result = subprocess.run(['docker', 'image', 'inspect', record['image']],
                            capture_output=True, text=True, timeout=30)
    installed = result.returncode == 0
    if not installed and not re.search(r'No such image|not found', result.stderr, re.I):
        raise RuntimeError('Docker image inspection failed (exit ' + str(result.returncode) + '): ' + result.stderr[-1200:])
    if not installed and not check:
        print('正在导入原版 Chrome / Edge 镜像；只影响新容器…', flush=True)
        run(['docker', 'image', 'load', '--input', str(bundle / 'image.tar')], timeout=1200)
        result = subprocess.run(['docker', 'image', 'inspect', record['image']],
                                capture_output=True, text=True, timeout=30)
        if result.returncode:
            raise RuntimeError('Loaded image inspection failed (exit ' + str(result.returncode) + ')')
        installed = True
    if installed:
        verify_image(result.stdout, record)
    report = {'image_installed': installed, 'catalog_changed': False, 'catalog_change_required': changed,
              'browsers': [entry['name'] for entry in additions],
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
        backups = runtime / 'official-browser-update-backups'
        if backups.is_symlink():
            raise ValueError('Refuse symlink backup directory')
        backups.mkdir(mode=0o700, exist_ok=True)
        if original is not None:
            fd, backup = tempfile.mkstemp(prefix=hashlib.sha256(original).hexdigest()[:12] + '-', suffix='.json', dir=backups)
            with os.fdopen(fd, 'wb') as output:
                output.write(original)
                output.flush()
                os.fsync(output.fileno())
            report['backup'] = backup
        catalog['images'] = proposed
        fd, temporary = tempfile.mkstemp(prefix='.official-browser-catalog-', dir=runtime)
        try:
            with os.fdopen(fd, 'w') as output:
                json.dump(catalog, output, ensure_ascii=False, indent=2)
                output.flush()
                os.fsync(output.fileno())
            previous = catalog_file.stat() if original is not None else None
            os.chmod(temporary, previous.st_mode & 0o777 if previous else 0o644)
            if previous and os.geteuid() == 0:
                os.chown(temporary, previous.st_uid, previous.st_gid)
            os.replace(temporary, catalog_file)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    report['catalog_changed'] = True
    return report


def prepare(destination: Path, base_image: str, assets: Path) -> dict:
    if not isinstance(base_image, str) or not IMAGE_ID.fullmatch(base_image):
        raise ValueError('--base-image must be an immutable verified account image ID')
    packages = json.loads((assets / 'packages.json').read_text())
    if not isinstance(packages, dict) or set(packages) != set(BINARIES):
        raise ValueError('Expected Chrome and Edge package records')
    for family, package in packages.items():
        origin = 'https://dl.google.com/linux/chrome/deb/' if family == 'chrome' else 'https://packages.microsoft.com/repos/edge/'
        if (not isinstance(package, dict) or not isinstance(package.get('version'), str) or
                not VERSION.fullmatch(package['version']) or package.get('arch') not in ['arm64', 'amd64'] or
                (family == 'edge' and package['arch'] != 'amd64') or
                not isinstance(package.get('sha256'), str) or not HASH.fullmatch(package['sha256']) or
                not isinstance(package.get('url'), str) or not package['url'].startswith(origin + 'pool/') or
                checksum(assets / (family + '.deb')) != package['sha256']):
            raise ValueError('Invalid vendor package or checksum: ' + family)
    destination.mkdir(parents=True, exist_ok=False)
    for source, target in [
        ('deploy/official-browsers.Dockerfile', 'Dockerfile'),
        ('scripts/browser-environment.py', 'environment.py'),
        ('scripts/official-browser.py', 'official-browser.py'),
        ('scripts/official-extension-server.py', 'official-extension-server.py'),
    ]:
        shutil.copy2(ROOT / source, destination / target)
    network = json.loads((ROOT / 'deploy/browser-policies/network.json').read_text())
    spec = importlib.util.spec_from_file_location('official_extensions', ROOT / 'scripts/official-browser-extensions.py')
    extensions = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(extensions)
    network.update(extensions.prepare(assets, destination / 'extensions'))
    (destination / 'network.json').write_text(json.dumps(network, indent=2))
    (destination / 'keepassxc-native.json').write_text(json.dumps({
        'name': 'org.keepassxc.keepassxc_browser', 'description': 'Local KeePassXC passkeys',
        'path': '/usr/bin/keepassxc-proxy', 'type': 'stdio',
        'allowed_origins': ['chrome-extension://oboonakemofpalcgghocfoadofidjkkk/'],
    }, indent=2))
    (destination / 'packages').mkdir()
    for family, name in [('chrome', 'google-chrome'), ('edge', 'microsoft-edge')]:
        shutil.copy2(assets / (family + '.deb'), destination / 'packages' / (name + '.deb'))
    (destination / 'build.json').write_text(json.dumps({'schema': 1, 'base_image': base_image, 'packages': packages}, indent=2))
    return {'context': str(destination), 'container_actions': 0}


def build(context: Path, bundle: Path, docker_context: str) -> dict:
    if not docker_context:
        raise ValueError('--docker-context is required; choose an isolated Linux builder')
    if bundle.exists():
        raise ValueError('Bundle already exists; choose another destination')
    data = json.loads((context / 'build.json').read_text())
    base, packages = data.get('base_image'), data.get('packages')
    if data.get('schema') != 1 or not isinstance(base, str) or not IMAGE_ID.fullmatch(base):
        raise ValueError('Invalid build context metadata')
    docker = ['docker', '--context', docker_context]
    info = json.loads(run([*docker, 'image', 'inspect', base]))[0]
    if info.get('Id') != base or info.get('Architecture') != packages['chrome']['arch']:
        raise ValueError('Base image architecture mismatch')
    claude = (info.get('Config', {}).get('Labels') or {}).get('vm2api.claude.runtime', '')
    if claude not in ['', 'original-cli-v1']:
        raise ValueError('Unsupported base Claude runtime')
    bundle.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix='.official-browsers-staging-', dir=bundle.parent))
    arguments = ['--build-arg', 'BASE_IMAGE=' + base, '--build-arg', 'CLAUDE_RUNTIME=' + claude]
    for family in BINARIES:
        for field in ['sha256', 'version', 'arch']:
            arguments += ['--build-arg', family.upper() + '_' + field.upper() + '=' + packages[family][field]]
    run([*docker, 'build', '--iidfile', str(stage / 'image-id.txt'), *arguments, str(context)], timeout=3600, stream=True)
    image = (stage / 'image-id.txt').read_text().strip()
    if not IMAGE_ID.fullmatch(image):
        raise ValueError('Builder returned invalid image ID')
    run([*docker, 'image', 'save', '--output', str(stage / 'image.tar'), image], timeout=1200)
    record = {'schema': 1, 'image': image, 'arch': info['Architecture'], 'claude_runtime': claude,
              'versions': {family: p['version'] for family, p in packages.items()},
              'browser_arches': {family: p['arch'] for family, p in packages.items()},
              'packages': packages, 'sha256': checksum(stage / 'image.tar')}
    validate_record(record)
    verify_image(run([*docker, 'image', 'inspect', image]), record)
    (stage / 'release.json').write_text(json.dumps(record, indent=2))
    shutil.copy2(Path(__file__), stage / 'update-official-browsers.py')
    os.rename(stage, bundle)
    return {'bundle': str(bundle), 'image': image, 'container_actions': 0, 'service_restart': False}


def install_on_lima(args) -> str:
    metadata(args.bundle)
    lima = shutil.which('limactl') or '/opt/homebrew/bin/limactl'
    rows = [json.loads(line) for line in run([lima, 'list', '--json']).splitlines() if line.strip()]
    instance = next((row for row in rows if row.get('name') == INSTANCE), None)
    if not instance or instance.get('status') != 'Running':
        raise RuntimeError('Host is not running; it will not be started automatically')
    shell = [lima, 'shell', '--workdir', '/', INSTANCE]
    remote = run([*shell, 'mktemp', '-d', '/tmp/vm2api-official-browsers-XXXXXXXXXX'])
    if not re.fullmatch('/tmp/vm2api-official-browsers-[A-Za-z0-9]{10}', remote):
        raise RuntimeError('Invalid host staging directory')
    run([lima, 'copy', str(Path(__file__)), str(args.bundle / 'release.json'), str(args.bundle / 'image.tar'),
         INSTANCE + ':' + remote + '/'], timeout=1200)
    command = [*shell, 'sudo', '-n', 'python3', remote + '/update-official-browsers.py',
               '--install', '--bundle', remote, '--target', str(args.target)]
    if args.check:
        command.append('--check')
    if args.chrome_only:
        command.append('--chrome-only')
    return run(command, timeout=1500)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--prepare', action='store_true', help='Write build context only')
    action.add_argument('--build', action='store_true', help='Build/export on explicit isolated Docker context')
    action.add_argument('--install', action='store_true', help='Import image and append choices for future accounts')
    parser.add_argument('--context', type=Path, default=ROOT / '.runtime/official-browsers-build-20261114')
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/official-browsers-release-20261114')
    parser.add_argument('--assets', type=Path, default=ROOT / '.runtime/official-browser-assets')
    parser.add_argument('--base-image')
    parser.add_argument('--docker-context')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true', help='Validate without loading images or changing choices')
    parser.add_argument('--chrome-only', action='store_true', help='Install only verified native Chrome; required on ARM64')
    args = parser.parse_args()
    if args.check and not args.install:
        parser.error('--check requires --install')
    args.context, args.bundle = args.context.resolve(), args.bundle.resolve()
    if args.install:
        print('校验原版 Chrome / Edge 更新包；不重启网关或已有容器。', flush=True)
        result = install_on_lima(args) if sys.platform == 'darwin' else install(args.target, args.bundle, args.check, args.chrome_only)
    elif args.build:
        result = build(args.context, args.bundle, args.docker_context)
    else:
        base = args.base_image
        if not base:
            base = json.loads((ROOT / '.runtime/firefox-release-20261114/release.json').read_text())['image']
        result = prepare(args.context, base, args.assets)
    print(json.dumps(result, ensure_ascii=False) if not isinstance(result, str) else result)
    if args.install and sys.platform != 'darwin':
        print('校验通过，未安装或修改目录。' if args.check else
              '更新完成：刷新新建账号窗口即可获取新增浏览器选项。已有容器未操作。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, IndexError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        print('Official browser update incomplete: ' + str(error), file=sys.stderr)
        sys.exit(1)
