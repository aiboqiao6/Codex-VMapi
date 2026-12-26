"""Release clean, unmapped CLI pages left by startup checksum scans (Linux only)."""
from contextlib import ExitStack
import errno
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

ROOT = Path('/opt/codex-vmapi')
MIB = 1024 ** 2
BINARIES = ('bin/codex', 'bin/codex-exec-server', 'bin/codex-code-mode-host',
            'codex-resources/voice/bin/codex-voice-host')


def memory():
    values = {}
    for line in Path('/proc/meminfo').read_text().splitlines():
        key, value = line.split(':', 1)
        if key in ('MemTotal', 'MemFree', 'MemAvailable', 'Inactive(file)'):
            values[key] = int(value.split()[0]) * 1024
    return values


def should_reclaim(total, free, inactive):
    return 0 <= free < total // 4 and inactive >= 1024 * MIB


def advise_file(parent, relative, now, advise):
    # Account-controlled directories must not redirect a privileged open.
    with ExitStack() as stack:
        for component in relative.parts[:-1]:
            parent = os.open(component, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=parent)
            stack.callback(os.close, parent)
        info = os.stat(relative.name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return False
        fd = os.open(relative.name, os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK, dir_fd=parent)
        stack.callback(os.close, fd)
        current = os.fstat(fd)
        if not os.path.samestat(info, current) or current.st_nlink != 1:
            return False
        if now - max(current.st_atime, current.st_mtime, current.st_ctime) < 300:
            return False
        advise(fd)
        return True


def reclaim(root, now, advise):
    release = json.loads((root / '.runtime/native-client-release.json').read_text())
    if (not isinstance(release, dict) or release.get('schema') != 2
            or not isinstance(release.get('id'), str) or not re.fullmatch('[a-f0-9]{64}', release['id'])
            or not isinstance(release.get('package_files'), dict)):
        raise ValueError('invalid release')
    files = [name for name in BINARIES if name in release['package_files']]
    base = Path('cli-home/.kin/official-codex') / release['id'] / 'package'
    count = 0
    parent = os.open(root / 'vms', os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        for account in os.listdir(parent):
            try:
                info = os.stat(account, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(info.st_mode):
                continue
            for name in files:
                try:
                    count += advise_file(parent, Path(account) / base / name, now, advise)
                except OSError as error:
                    if error.errno not in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
                        raise
    finally:
        os.close(parent)
    return count


def main():
    before = memory()
    if not should_reclaim(before['MemTotal'], before['MemFree'], before['Inactive(file)']):
        return
    count = reclaim(ROOT, time.time(), lambda fd: os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED))
    after = memory()
    print(json.dumps({'event': 'cli_cache_reclaim', 'files_advised': count,
                      'free_mib_before': before['MemFree'] // MIB,
                      'free_mib_after': after['MemFree'] // MIB,
                      'available_mib': after['MemAvailable'] // MIB}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError) as error:
        print(json.dumps({'event': 'cli_cache_error', 'type': type(error).__name__,
                          'errno': getattr(error, 'errno', None)}), file=sys.stderr)
        sys.exit(1)
