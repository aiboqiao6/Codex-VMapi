"""Apply a staged code-only browser release while the gateway is stopped; never changes account files/containers."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path('/opt/codex-vmapi')
UNIT = 'codex-vmapi.service'


def digest(file):
    value = hashlib.sha256()
    with file.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def allowed(relative):
    path = PurePosixPath(relative)
    return (not path.is_absolute() and '..' not in path.parts and
            (relative.startswith(('src/lib/', 'web/dist/', 'scripts/')) or relative in
             ['src/server.mjs', 'deploy/browser-seccomp.json', '.runtime/browser-images.json']))


def apply(root=ROOT, ensure_stopped=None):
    pending = root/'.runtime/pending-browser-update'
    if ensure_stopped:
        ensure_stopped()
    elif subprocess.run(['systemctl', 'is-active', '--quiet', UNIT], check=False).returncode == 0:
        raise RuntimeError('Gateway is running; no update was installed')
    if ensure_stopped is None:
        if os.geteuid() != 0:
            raise RuntimeError('Browser network protection requires the root host controller')
        for binary in ['nsenter', 'iptables', 'ip6tables']:
            if not shutil.which(binary):
                raise RuntimeError('Missing browser network prerequisite: ' + binary)
    manifest = json.loads((pending/'release.json').read_text())
    if digest(pending/'release.tar') != manifest['sha256']:
        raise RuntimeError('Browser release checksum mismatch')
    with tempfile.TemporaryDirectory(dir=pending) as temporary:
        temporary = Path(temporary)
        stage, backup = temporary/'stage', temporary/'backup'
        with tarfile.open(pending/'release.tar') as archive:
            members = archive.getmembers()
            if len(members) != len(manifest['files']) or {member.name for member in members} != set(manifest['files']):
                raise RuntimeError('Browser release inventory mismatch')
            for member in members:
                if not member.isfile() or not allowed(member.name):
                    raise RuntimeError('Invalid browser release path')
                target = stage/member.name
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, target.open('wb') as destination:
                    shutil.copyfileobj(source, destination)
                if digest(target) != manifest['files'][member.name]:
                    raise RuntimeError('Browser release file checksum mismatch')
                target.chmod(member.mode & 0o777)
        catalog = json.loads((stage/'.runtime/browser-images.json').read_text())
        for entry in catalog['images']:
            if entry.get('network_policy') != 2:
                raise RuntimeError('Browser image must enable enforced network protection')
            result = subprocess.run(['docker', 'image', 'inspect', entry['image']], check=True, capture_output=True, text=True)
            image = json.loads(result.stdout)[0]
            if image['Id'] != entry['image'] or image['Architecture'] != 'arm64':
                raise RuntimeError('Pinned browser image is missing or incompatible')
        applied = []
        try:
            for relative in manifest['files']:
                target, previous = root/relative, backup/relative
                if target.is_symlink():
                    raise RuntimeError('Refuse symlink deployment target')
                if target.exists():
                    previous.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(target, previous)
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(stage/relative, target)
                applied.append(relative)
        except Exception:
            for relative in reversed(applied):
                target, previous = root/relative, backup/relative
                if previous.exists():
                    os.replace(previous, target)
                else:
                    target.unlink(missing_ok=True)
            raise
    (pending/'installed.json').write_text(json.dumps({'installed': True, 'release_sha256': manifest['sha256'],
                                                      'account_files_changed': False}))
    print('Browser gateway update installed. Existing account containers were not changed.')


if __name__ == '__main__':
    apply()
