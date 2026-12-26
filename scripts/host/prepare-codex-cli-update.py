"""Build a checksum-verified complete CLI release for the existing files-only installer.

The installer publishes a new immutable package and release record. It never
restarts the controller or touches account directories, credentials or sockets.
Already-running clients retain their previous package until a later account start.
"""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
VERSION = '0.177.3'
PACKAGE_SHA256 = '5fda5aafa3b0f43462508a58bd711dc4c0847d7918d898ef2f976fce2022715a'
BRIDGE = ('codex-native-server.mjs', 'codex-app-server-rpc.mjs',
          'codex-app-server-host.mjs', 'codex-app-server-contract.mjs')
REQUIRED = {'bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg',
            'codex-resources/bwrap', 'codex-package.json'}


def digest(file):
    value = hashlib.sha256()
    with Path(file).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def extract_package(archive, destination):
    seen = set()
    with tarfile.open(archive) as source:
        for member in source:
            # Official archives may prefix entries with ./.
            name = member.name.removeprefix('./').rstrip('/')
            if name in ('', '.') and member.isdir():
                continue
            path = PurePosixPath(name)
            if (str(path) != name or path.is_absolute() or '..' in path.parts or
                    '\\' in name or name in seen or not (member.isfile() or member.isdir())):
                raise RuntimeError('Invalid official package entry: ' + member.name)
            seen.add(name)
            target = destination / name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with source.extractfile(member) as data, target.open('xb') as output:
                shutil.copyfileobj(data, output)
            target.chmod(member.mode & 0o777)
    if not all((destination / name).is_file() for name in REQUIRED):
        raise RuntimeError('Official complete package is required')


def prepare(root, archive, destination, version=VERSION, expected=PACKAGE_SHA256, previous_release=None):
    root, archive, destination = Path(root), Path(archive), Path(destination)
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('Invalid upstream version')
    if not re.fullmatch(r'[a-f0-9]{64}', expected) or digest(archive) != expected:
        raise RuntimeError('Official package checksum mismatch')
    if destination.exists():
        raise RuntimeError('Destination exists; preserve the previous bundle')
    previous = json.loads(Path(previous_release or root / '.runtime/native-client-release.json').read_text())
    if previous.get('schema') != 2 or set(previous.get('bridge_files', {})) != set(BRIDGE):
        raise RuntimeError('Invalid previous native release')
    bridge_files = previous['bridge_files']
    for name, sha in bridge_files.items():
        if digest(root / 'src/lib/transport' / name) != sha:
            raise RuntimeError('Previous release bridge checksum mismatch: ' + name)
    spec = importlib.util.spec_from_file_location('files_only', root / 'scripts/host/replace-all-files.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='codex-cli-stage-', dir=destination.parent) as temporary:
        stage = Path(temporary)
        package = stage / 'package'
        package.mkdir()
        package_tar = archive
        if archive.suffix == '.zst':
            package_tar = stage / 'package.tar'
            with package_tar.open('wb') as output:
                subprocess.run(['zstd', '-q', '-d', '-c', str(archive)], stdout=output, check=True)
        extract_package(package_tar, package)
        package_files = {p.relative_to(package).as_posix(): digest(p)
                         for p in sorted(package.rglob('*')) if p.is_file()}
        binary_sha = package_files['bin/codex']
        # The custom bridge has its own integration version. Upgrading the
        # official executable must not silently replace either bridge variant.
        release_id = hashlib.sha256(json.dumps([package_files, bridge_files], sort_keys=True).encode()).hexdigest()
        record = {'schema': 2, 'id': release_id, 'sha256': binary_sha,
                  'package_files': package_files, 'bridge_files': bridge_files,
                  'upstream_version': version, 'official_package_sha256': expected}
        bundle = stage / 'bundle'
        bundle.mkdir()
        files = {}
        with tarfile.open(bundle / 'release.tar', 'w') as output:
            def add(file, name):
                installer.target_path(root, name)
                info = output.gettarinfo(str(file), arcname=name)
                if not info.isfile():
                    raise RuntimeError('Regular release files required')
                info.uid = info.gid = 0
                info.uname = info.gname = ''
                with file.open('rb') as stream:
                    output.addfile(info, stream)
                files[name] = digest(file)
            for name in package_files:
                add(package / name, 'bin/official-codex/' + binary_sha + '/package/' + name)
            add(root / 'scripts/host/prepare-codex-cli-update.py', 'scripts/host/prepare-codex-cli-update.py')
            data = json.dumps(record, indent=2).encode() + b'\n'
            name = '.runtime/native-client-release.json'
            info = tarfile.TarInfo(name)
            info.size, info.mode = len(data), 0o644
            output.addfile(info, io.BytesIO(data))
            files[name] = hashlib.sha256(data).hexdigest()
        manifest = {'schema': 3, 'files': files, 'sha256': digest(bundle / 'release.tar'),
                    'upstream_version': version, 'official_package_sha256': expected,
                    'installation_mode': 'files_only', 'service_restart': False,
                    'account_files_included': False, 'previous_release_id': previous['id'],
                    'native_release_id': release_id, 'preserved_bridge_files': bridge_files}
        (bundle / 'release.json').write_text(json.dumps(manifest, indent=2) + '\n')
        shutil.copy2(root / 'scripts/host/replace-all-files.py', bundle / 'file-installer.py')
        (bundle / 'replace-files.py').write_text(INSTALLER)
        (bundle / 'replace-files.sh').write_text(
            '#!/bin/sh\nset -eu\n'
            'bundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
            'exec python3 "$bundle/replace-files.py" --bundle "$bundle" '
            '--target /opt/codex-vmapi "$@"\n')
        (bundle / 'replace-files.sh').chmod(0o755)
        (bundle / 'README.txt').write_text(
            'Codex CLI ' + version + ' 完整官方 Linux ARM64 musl 文件更新包\n'
            '检查：sudo ./replace-files.sh --check\n安装：sudo ./replace-files.sh\n'
            '校验完整包及每个文件的 SHA-256，原子替换，失败自动回滚。\n'
            '备份：目标目录 .runtime/file-update-backups/。\n'
            '仅更新官方 CLI 及完整资源，保留现有定制 bridge。\n'
            '不会重启服务、操作容器或修改账号凭据、会话、网络和调度。\n'
            '现有客户端保留旧进程与旧包，后续账号启动时加载完整新版。\n'
            '运行中的进程无法仅凭文件替换切换版本；本脚本不触发切换。\n')
        installer.validate(root, bundle)
        shutil.move(str(bundle), str(destination))
    return {'bundle': str(destination), 'version': version, 'release_id': release_id,
            'binary_sha256': binary_sha, 'package_files': len(package_files),
            'service_restart': False, 'installed': False}


INSTALLER = '''"""Install only the official CLI package; preserve the custom bridge and live processes."""
import argparse
import importlib.util
import json
from pathlib import Path
import sys

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=Path, required=True)
    parser.add_argument('--bundle', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location('files_only', args.bundle / 'file-installer.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    manifest = module.validate(args.target, args.bundle)
    current = json.loads((args.target / '.runtime/native-client-release.json').read_text())
    if current.get('id') not in [manifest['previous_release_id'], manifest['native_release_id']]:
        raise RuntimeError('Native release changed after preparation; no files replaced')
    for name, expected in manifest['preserved_bridge_files'].items():
        if module.digest(args.target / 'src/lib/transport' / name) != expected:
            raise RuntimeError('Custom bridge changed after preparation; no files replaced')
    report = module.replace(args.target, args.bundle, args.check)
    report.update({'official_cli_version': manifest['upstream_version'], 'custom_bridge_preserved': True,
                   'live_clients_switched': False})
    print(json.dumps(report, ensure_ascii=False))

if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('Official CLI update failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--destination', type=Path, required=True)
    parser.add_argument('--previous-release', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(prepare(ROOT, args.archive, args.destination, previous_release=args.previous_release), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, tarfile.TarError, subprocess.CalledProcessError) as error:
        print('CLI 更新包准备失败：' + str(error), file=sys.stderr)
        sys.exit(1)
