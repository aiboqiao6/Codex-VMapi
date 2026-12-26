"""Repair verified BPS code permissions only; never invoke accounts, containers or services."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


def safe_path(root, relative):
    current = root
    for part in Path(relative).parts:
        if part in {'..', '.', ''}:
            raise RuntimeError('Invalid BPS path')
        current = current / part
        if current.is_symlink():
            raise RuntimeError('Refuse symlink: ' + str(current.relative_to(root)))
    return current


def repair(target, check=False, vm_id=None):
    root = Path(target).resolve()
    if json.loads((root/'package.json').read_text()).get('name') != 'codex-vmapi':
        raise RuntimeError('Target is not a Codex-VMapi project')
    if vm_id is not None and not re.fullmatch(r'vm-[A-Za-z0-9][A-Za-z0-9_-]*', vm_id):
        raise RuntimeError('Invalid VM id')
    release_file = safe_path(root, 'share/bps-local/release/release.json')
    release = json.loads(release_file.read_text())
    if release.get('schema') != 1 or not isinstance(release.get('files'), dict):
        raise RuntimeError('Invalid BPS release')
    known = {value for value in release['files'].values()
             if isinstance(value, str) and re.fullmatch('[a-f0-9]{64}', value)}
    if not known:
        raise RuntimeError('BPS release has no verified runners')
    accounts = [vm_id] if vm_id else sorted(p.stem for p in (root/'vms').glob('vm-*.json'))
    changes = []
    with ExitStack() as stack:
        def opened(relative, directory=False):
            file = safe_path(root, relative)
            flags = os.O_RDONLY | os.O_NOFOLLOW | (os.O_DIRECTORY if directory else 0)
            fd = os.open(file, flags)
            stack.callback(os.close, fd)
            info = os.fstat(fd)
            if not directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
                raise RuntimeError('Refuse non-regular or hard-linked BPS runner')
            return fd, info

        def plan(relative, fd, info):
            mode = stat.S_IMODE(info.st_mode)
            if mode != 0o755:
                changes.append({'path': str(relative), 'before': mode, 'after': 0o755, 'fd': fd})

        # Validate every selected runner before changing any permission.
        for account in accounts:
            relative = Path('vms')/account/'cli-home/.kin/bps'
            folder = safe_path(root, relative)
            if not folder.exists():
                continue
            root_fd, root_info = opened(relative, directory=True)
            valid_versions = 0
            for version in sorted(os.listdir(root_fd)):
                if version not in known:
                    continue
                version_path = relative/version
                version_fd, version_info = opened(version_path, directory=True)
                binary_path = version_path/'bps-gateway'
                binary_fd, binary_info = opened(binary_path)
                with os.fdopen(os.dup(binary_fd), 'rb') as source:
                    digest = hashlib.sha256()
                    for block in iter(lambda: source.read(1024 * 1024), b''):
                        digest.update(block)
                    value = digest.hexdigest()
                if value != version:
                    raise RuntimeError('BPS runner checksum mismatch: ' + str(binary_path))
                valid_versions += 1
                plan(version_path, version_fd, version_info)
                plan(binary_path, binary_fd, binary_info)
            if valid_versions:
                plan(relative, root_fd, root_info)
        public_changes = [{k: v for k, v in item.items() if k != 'fd'} for item in changes]
        report = {'changed_paths': len(changes), 'changes': public_changes, 'repaired': False,
                  'service_commands_executed': False, 'container_operations_executed': False,
                  'account_network_requests': False}
        if check or not changes:
            return report
        runtime = safe_path(root, '.runtime')
        runtime.mkdir(mode=0o700, exist_ok=True)
        backups = safe_path(root, '.runtime/bps-permission-backups')
        backups.mkdir(mode=0o700, exist_ok=True)
        fd, backup = tempfile.mkstemp(prefix='permissions-', suffix='.json', dir=backups)
        with os.fdopen(fd, 'w') as output:
            json.dump({'schema': 1, 'changes': public_changes}, output, indent=2)
        report['backup'] = backup
        applied = []
        try:
            for item in changes:
                os.fchmod(item['fd'], item['after'])
                applied.append(item)
        except OSError:
            for item in reversed(applied):
                os.fchmod(item['fd'], item['before'])
            raise
        report['repaired'] = True
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--vm-id')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    print(json.dumps(repair(args.target, args.check, args.vm_id), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError) as error:
        print('BPS permission repair failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
