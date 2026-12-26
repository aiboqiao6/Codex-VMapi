"""Prepare a reviewable official-package release without touching live account state."""
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PACKAGE_SHA = '83d68fdeb6022722b66f50459363aa43f55ce0fb70778aa1cfeaa70e46ce97fe'
BINARY_SHA = '50b06603bdcdac39b714f5c3e68583c002b8ad8779ebfdaaf4932ff016b379c0'
RETIRED = ['src/lib/transport/codex-native-process.mjs', 'scripts/build-codex-native.py'] + [
    'patches/codex-native/' + name for name in ['manifest.json', 'README.md', '0001-pinned-build.patch',
    '0002-native-wire.patch', '0003-single-sampling.patch', '0004-jsonl-account-host.patch',
    '0005-mock-integration.patch', '0006-socks-proxy.patch', '0007-official-client-defaults.patch', '0008-auth-diagnostics.patch']]


def checksum(file):
    digest = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def main():
    archive = ROOT / '.runtime/official-codex/codex-package.tar.zst'
    if checksum(archive) != PACKAGE_SHA:
        raise RuntimeError('Official complete package checksum mismatch')
    output = ROOT / '.runtime/official-codex/pending-update'
    output.mkdir(parents=True, exist_ok=True)
    if (output / 'release.json').exists():
        raise RuntimeError('A prepared release already exists; preserve or move it before staging another')
    spec = importlib.util.spec_from_file_location('release', ROOT / 'scripts/host/apply-pending.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    package_root = 'bin/official-codex/' + BINARY_SHA + '/package'
    with tempfile.TemporaryDirectory(dir=output) as temporary:
        package = Path(temporary) / 'package'; package.mkdir()
        subprocess.run(['tar', '-xf', str(archive), '-C', str(package)], check=True)
        if checksum(package / 'bin/codex') != BINARY_SHA:
            raise RuntimeError('Official executable checksum mismatch')
        files = {}
        with tarfile.open(output / 'release.tar', 'w') as bundle:
            def add(file, relative):
                if file.is_symlink() or not file.is_file() or not module.allowed(relative):
                    raise RuntimeError('Invalid release input: ' + relative)
                bundle.add(file, arcname=relative, recursive=False)
                files[relative] = checksum(file)
            for folder in ['src/lib', 'scripts']:
                for file in sorted((ROOT / folder).rglob('*')):
                    if file.is_file() and '__pycache__' not in file.parts and file.name != '.DS_Store':
                        add(file, file.relative_to(ROOT).as_posix())
            add(ROOT / 'src/server.mjs', 'src/server.mjs')
            for file in sorted(package.rglob('*')):
                if file.is_file():
                    add(file, package_root + '/' + file.relative_to(package).as_posix())
        manifest = {'schema': 2, 'files': files, 'official_package': package_root,
                    'official_package_sha256': PACKAGE_SHA, 'archive_sha256': checksum(output / 'release.tar'), 'delete': RETIRED}
        (output / 'release.json').write_text(json.dumps(manifest, indent=2) + '\n')
        (output / 'apply-pending.py').write_bytes((ROOT / 'scripts/host/apply-pending.py').read_bytes())
    print(json.dumps({'directory': str(output), 'files': len(files), 'official_binary_sha256': BINARY_SHA,
                      'account_state_included': False, 'installed': False}))


if __name__ == '__main__':
    main()
