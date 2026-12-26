"""Load a verified new Claude image and append browser choices. Never changes containers or services."""
import argparse
import hashlib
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


def checksum(file):
    result = hashlib.sha256()
    with file.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def run(command, timeout=600):
    result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError('Command failed (' + str(result.returncode) + '): ' + (result.stderr or result.stdout)[-1200:])
    return result.stdout.strip()


def metadata(bundle, check=False):
    record = json.loads((bundle / 'release.json').read_text())
    if (record.get('schema') != 1 or not re.fullmatch(r'sha256:[a-f0-9]{64}', record.get('image', ''))
            or record.get('arch') not in ['arm64', 'amd64'] or not re.fullmatch('[a-f0-9]{64}', record.get('sha256', ''))
            or not isinstance(record.get('browsers'), list) or not record['browsers']):
        raise ValueError('Invalid Claude image release metadata')
    for item in record['browsers']:
        if (not isinstance(item, dict) or not re.fullmatch('[a-z0-9][a-z0-9.-]{0,63}', item.get('id', ''))
                or item.get('image') != record['image'] or item.get('claude_runtime') != 'original-cli-v1'
                or item.get('network_policy') != 2 or item.get('arch') != ('arm64' if record['arch'] == 'arm64' else 'x64')
                or not re.fullmatch('/opt/browser/[a-z0-9/-]+', item.get('binary', ''))
                or not isinstance(item.get('name'), str) or not isinstance(item.get('version'), str)):
            raise ValueError('Invalid Claude browser entry')
    archive = bundle / 'image.tar.gz'
    if archive.exists():
        if checksum(archive) != record['sha256']:
            raise ValueError('Claude image checksum mismatch')
    elif not check:
        raise ValueError('Claude image archive is missing')
    return record


def install(root, bundle, check=False):
    record = metadata(bundle, check)
    if record['arch'] != {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'amd64'}.get(platform.machine()):
        raise ValueError('Claude image architecture does not match this host')
    catalog_file = root / '.runtime/browser-images.json'
    catalog = json.loads(catalog_file.read_text())
    if catalog.get('schema') != 1 or not isinstance(catalog.get('images'), list):
        raise ValueError('Invalid installed browser catalog')
    entries = {item['id']: item for item in catalog['images']}
    for item in record['browsers']:
        if item['id'] in entries and entries[item['id']] != item:
            raise ValueError('Immutable Claude browser id already belongs to another release')
    result = subprocess.run(['docker', 'image', 'inspect', record['image']], capture_output=True, text=True)
    if result.returncode:
        if 'No such image' not in result.stderr and 'No such object' not in result.stderr:
            raise RuntimeError('Cannot inspect Docker image: ' + result.stderr[-1000:])
        installed = False
    else:
        info = json.loads(result.stdout)[0]
        if info['Id'] != record['image'] or info.get('Config', {}).get('Labels', {}).get('vm2api.claude.runtime') != 'original-cli-v1':
            raise ValueError('Claude image identity mismatch')
        installed = True
    missing = [item for item in record['browsers'] if item['id'] not in entries]
    if check:
        return {'check': True, 'image_installed': installed, 'catalog_additions': len(missing), 'container_actions': 0, 'service_restart': False}
    if not installed:
        run(['docker', 'load', '--input', str(bundle / 'image.tar.gz')], timeout=900)
        info = json.loads(run(['docker', 'image', 'inspect', record['image']]))[0]
        if info['Id'] != record['image'] or info.get('Config', {}).get('Labels', {}).get('vm2api.claude.runtime') != 'original-cli-v1':
            raise ValueError('Loaded Claude image identity mismatch')
    if missing:
        # Serialize catalog append against another installer; preserve unrelated choices.
        import fcntl
        with (root / '.runtime/claude-image-install.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            catalog = json.loads(catalog_file.read_text())
            entries = {item['id']: item for item in catalog['images']}
            for item in record['browsers']:
                if item['id'] in entries and entries[item['id']] != item:
                    raise ValueError('Claude catalog changed during install')
            additions = [item for item in record['browsers'] if item['id'] not in entries]
            catalog['images'].extend(additions)
            fd, tmp = tempfile.mkstemp(prefix='.claude-catalog-', dir=catalog_file.parent)
            try:
                with os.fdopen(fd, 'w') as output:
                    json.dump(catalog, output, ensure_ascii=False, indent=2)
                os.chmod(tmp, catalog_file.stat().st_mode & 0o777)
                os.replace(tmp, catalog_file)
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
    return {'image_installed': True, 'catalog_additions': len(missing), 'container_actions': 0, 'service_restart': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/claude-environment-20261108')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    bundle = args.bundle.resolve()
    metadata(bundle, args.check)
    if sys.platform == 'darwin':
        lima = shutil.which('limactl') or '/opt/homebrew/bin/limactl'
        rows = run([lima, 'list', '--json'], timeout=30)
        instance = next((json.loads(line) for line in rows.splitlines() if json.loads(line).get('name') == INSTANCE), None)
        if not instance or instance.get('status') != 'Running':
            raise RuntimeError('Host is not running; this installer never starts it')
        shell = [lima, 'shell', '--workdir', '/', INSTANCE]
        remote = run([*shell, 'mktemp', '-d', '/tmp/vm2api-claude-XXXXXXXXXX'], timeout=30)
        if not re.fullmatch('/tmp/vm2api-claude-[A-Za-z0-9]{10}', remote):
            raise RuntimeError('Invalid host staging directory')
        files = [str(Path(__file__).resolve()), str(bundle / 'release.json')]
        if not args.check:
            files.append(str(bundle / 'image.tar.gz'))
        run([lima, 'copy', *files, INSTANCE + ':' + remote + '/'], timeout=900)
        command = [*shell, 'sudo', '-n', 'python3', remote + '/install-claude-environment.py', '--bundle', remote, '--target', str(args.target)]
        if args.check:
            command.append('--check')
        print(run(command, timeout=1200))
    else:
        print(json.dumps(install(args.target, bundle, args.check), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print('Claude image installation incomplete: ' + str(error), file=sys.stderr)
        sys.exit(1)
