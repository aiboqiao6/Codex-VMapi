"""Apply a prepared release only after the controller and its account clients have stopped."""
import hashlib
import json
import os
import re
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path('/opt/codex-vmapi')
UNIT = 'codex-vmapi.service'
BRIDGE_FILES = ['codex-native-server.mjs', 'codex-app-server-rpc.mjs',
                'codex-app-server-host.mjs', 'codex-app-server-contract.mjs']


def checksum(file):
    digest = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def allowed(relative):
    path = PurePosixPath(relative)
    return (not path.is_absolute() and '..' not in path.parts and
            (relative.startswith(('src/lib/', 'scripts/', 'patches/', 'web/dist/')) or
             relative == 'src/server.mjs' or relative.startswith('bin/official-codex/')))


def require_stopped(root):
    if subprocess.run(['systemctl', 'is-active', '--quiet', UNIT], check=False).returncode == 0:
        raise RuntimeError('更新待安装，请先关闭服务，再重新启动。当前连接未中断。')
    profile = json.loads((root / '.runtime/host-deployment.json').read_text())
    running = subprocess.run(['docker', 'ps', '--filter', 'label=vm2api.deployment=' + profile['namespace'],
                              '--format', '{{.Names}}'], check=True, capture_output=True, text=True).stdout
    if running.strip():
        raise RuntimeError('账号客户端仍在运行，请先使用 stop.command 完整关闭服务。')


def apply_pending(root=ROOT, ensure_stopped=require_stopped):
    pending = root / '.runtime/pending-update'
    marker = pending / 'release.json'
    if not marker.exists():
        return False
    ensure_stopped(root)
    manifest = json.loads(marker.read_text())
    bundle = pending / 'release.tar'
    if checksum(bundle) != manifest['archive_sha256']:
        raise RuntimeError('Pending release checksum mismatch')
    with tempfile.TemporaryDirectory(prefix='release-', dir=pending) as temporary:
        stage = Path(temporary)
        with tarfile.open(bundle) as archive:
            members = archive.getmembers()
            if any(not item.isfile() or not allowed(item.name) for item in members):
                raise RuntimeError('Invalid pending release path')
            if {item.name for item in members} != set(manifest['files']):
                raise RuntimeError('Pending release inventory mismatch')
            for item in members:
                target = stage / item.name
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(item) as source, target.open('wb') as destination:
                    shutil.copyfileobj(source, destination)
                if checksum(target) != manifest['files'][item.name]:
                    raise RuntimeError('Pending file checksum mismatch: ' + item.name)
                target.chmod(item.mode & 0o777)
        for relative in manifest.get('delete', []):
            if not allowed(relative):
                raise RuntimeError('Invalid obsolete code path')
        package_root = manifest['official_package']
        binary_relative = package_root + '/bin/codex'
        if not package_root.startswith('bin/official-codex/') or not allowed(binary_relative) or binary_relative not in manifest['files']:
            raise RuntimeError('Invalid official package path')
        sha256 = manifest['files'][binary_relative]
        package_files = {relative[len(package_root) + 1:]: digest for relative, digest in manifest['files'].items()
                         if relative.startswith(package_root + '/')}
        if not all(name in package_files for name in ['bin/codex', 'bin/codex-code-mode-host',
                                                      'codex-path/rg', 'codex-resources/bwrap', 'codex-package.json']):
            raise RuntimeError('Official complete package is required')
        bridge_files = {}
        for filename in BRIDGE_FILES:
            relative = 'src/lib/transport/' + filename
            if relative not in manifest['files']:
                raise RuntimeError('Official bridge module missing: ' + filename)
            bridge_files[filename] = manifest['files'][relative]
        release_id = hashlib.sha256(json.dumps([package_files, bridge_files], sort_keys=True).encode()).hexdigest()
        account_paths = []
        installation_ids = []
        for record in sorted((root / 'vms').glob('vm-*.json')):
            vm = json.loads(record.read_text())
            if vm.get('codex_backend') != 'official_native' or vm.get('native_handoff_required') is not False:
                continue
            account_id = vm.get('id')
            if not isinstance(account_id, str) or not re.fullmatch(r'vm-[a-zA-Z0-9-]+', account_id):
                raise RuntimeError('Invalid account id')
            account_paths.append(root / 'vms' / account_id / 'cli-home/.kin/official-codex' / release_id)
            old_id = root / 'vms' / account_id / 'run/codex-installation-id'
            official_id = root / 'vms' / account_id / 'codex-native-home/installation_id'
            if old_id.exists() and not official_id.exists():
                identifier = old_id.read_text().strip()
                if not re.fullmatch(r'[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-4[a-fA-F0-9]{3}-[89abAB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}', identifier):
                    raise RuntimeError('Invalid persisted installation UUID')
                installation_ids.append((official_id, identifier))
        for relative in manifest['files']:
            destination = root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            os.replace(stage / relative, destination)
        for destination in account_paths:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.mkdir(exist_ok=True)
            for relative in package_files:
                target = destination / 'package' / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(root / package_root / relative, target)
            for filename in BRIDGE_FILES:
                source = root / 'src/lib/transport' / filename
                shutil.copyfile(source, destination / filename)
                (destination / filename).chmod(0o644)
        for relative in manifest.get('delete', []):
            (root / relative).unlink(missing_ok=True)
        for file, identifier in installation_ids:
            # The controller and clients are stopped. Never replace an official ID.
            with file.open('x') as stream:
                stream.write(identifier + '\n')
            file.chmod(0o600)
        release_file = root / '.runtime/native-client-release.json'
        temporary_record = release_file.with_suffix('.tmp')
        temporary_record.write_text(json.dumps({'schema': 2, 'id': release_id, 'sha256': sha256,
                                                'package_files': package_files, 'bridge_files': bridge_files,
                                                'upstream_version': '0.160.0'}) + '\n')
        os.replace(temporary_record, release_file)
    marker.rename(pending / 'applied-release.json')
    print(json.dumps({'event': 'pending-release-applied', 'files': len(manifest['files']),
                      'accounts': len(account_paths), 'native_sha256': sha256}))
    return True


if __name__ == '__main__':
    apply_pending()
