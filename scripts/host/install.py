"""Install/update code on the independent Linux host; account state is never replaced by a code update."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
VM_NAME = 'codex-vmapi'
DEST = '/opt/codex-vmapi'
CODE = ['src', 'scripts', 'deploy', 'docker', 'node_modules', 'web/dist',
        'share/identity-runtime',
        'package.json', 'package-lock.json', 'VERSION', 'LICENSE', 'web/LICENSE', 'CHANGELOG.md']


def guest(*args, data=None, timeout=180):
    return subprocess.run(['limactl', 'shell', VM_NAME, 'sudo', *args], input=data,
                          check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)


def code_files():
    for relative in CODE:
        source = ROOT / relative
        if not source.exists():
            raise RuntimeError('Required deployment input missing: ' + relative)
        for file in source.rglob('*') if source.is_dir() else [source]:
            if file.is_file() and '__pycache__' not in file.parts:
                yield file


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--initialize', action='store_true', help='One-time state import; refused after installation')
    parser.add_argument('--runtime', action='store_true', help='Update prepared host binaries while the controller is stopped')
    args = parser.parse_args()
    marker = DEST + '/.runtime/deployment-installed.json'
    exists = subprocess.run(['limactl', 'shell', VM_NAME, 'sudo', 'test', '-f', marker],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    if args.initialize and exists:
        raise RuntimeError('Already installed. Update code without --initialize; Linux account credentials are authoritative.')
    if not args.initialize and not exists:
        raise RuntimeError('Use --initialize once for the independent deployment')
    if args.runtime:
        active = subprocess.run(['limactl', 'shell', VM_NAME, 'sudo', 'systemctl', 'is-active', '--quiet',
                                 'codex-vmapi.service'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if active.returncode == 0:
            raise RuntimeError('Stop the independent controller before updating host binaries')
    with tempfile.TemporaryDirectory(prefix='host-install-', dir=ROOT / '.runtime') as temporary:
        work = Path(temporary)
        bundle = work / 'release.tar'
        manifest = {}
        with tarfile.open(bundle, 'w') as archive:
            for file in code_files():
                relative = str(file.relative_to(ROOT))
                archive.add(file, arcname=relative, recursive=False)
                manifest[relative] = hashlib.sha256(file.read_bytes()).hexdigest()
            if args.initialize:
                # SQLite backup API takes a consistent read snapshot, including WAL contents.
                snapshot = work / 'kin.db'
                with sqlite3.connect((ROOT / 'data/kin.db').as_uri() + '?mode=ro', uri=True) as source:
                    with sqlite3.connect(snapshot) as target:
                        source.backup(target)
                snapshot.chmod(0o600)
                archive.add(snapshot, arcname='data/kin.db')
                archive.add(ROOT / 'vms', arcname='vms')
                for relative in ['.runtime/host-deployment.json', '.runtime/host-secrets.json']:
                    archive.add(ROOT / relative, arcname=relative)
            if args.initialize or args.runtime:
                for name in ['node', 'mihomo', 'kin-computer', 'kin-computer.bin']:
                    binary = ROOT / '.runtime/runtime-linux' / name
                    if not binary.is_file():
                        raise RuntimeError('Prepared Linux runtime missing: ' + name)
                    archive.add(binary, arcname='bin/' + name)
            record = work / 'code-manifest.json'
            record.write_text(json.dumps(manifest, indent=2) + '\n')
            archive.add(record, arcname='.runtime/code-manifest.json')
        guest('mkdir', '-p', DEST)
        with bundle.open('rb') as content:
            subprocess.run(['limactl', 'shell', VM_NAME, 'sudo', 'tar', '--no-same-owner', '-xf', '-', '-C', DEST],
                           stdin=content, check=True, timeout=180)
    guest('cp', DEST + '/deploy/codex-vmapi.service', '/etc/systemd/system/codex-vmapi.service')
    for unit in ('vm2api-cli-cache.service', 'vm2api-cli-cache.timer'):
        guest('install', '-m', '0644', DEST + '/deploy/' + unit, '/etc/systemd/system/' + unit)
    guest('systemctl', 'daemon-reload')
    guest('systemctl', 'enable', 'vm2api-cli-cache.timer')
    if args.initialize:
        guest('sh', '-c', 'umask 077; printf \'{"schema":1,"controller":"host"}\\n\' > ' + marker)
    print(json.dumps({'host': VM_NAME, 'root': DEST, 'code_files': len(manifest),
                      'state_initialized': args.initialize, 'source_service_modified': False}))


if __name__ == '__main__':
    raise SystemExit('此迁移工具不适用于独立版。请在 macOS 运行 start.command，Windows 运行 start.cmd。')
