"""Build a minimal, files-only catalog update; never includes account data."""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import tarfile

ROOT = Path(__file__).resolve().parents[2]
FILES = (
    'src/lib/protocol/gpt-model-policy.mjs',
    'scripts/host/enable-current-models.py',
    'scripts/host/replace-all-files.py',
)


def prepare(destination):
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=False)
    hashes = {}
    with tarfile.open(destination / 'release.tar', 'w') as archive:
        for name in FILES:
            source = ROOT / name
            data = source.read_bytes()
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = source.stat().st_mode & 0o777
            archive.addfile(member, io.BytesIO(data))
            hashes[name] = hashlib.sha256(data).hexdigest()
    manifest = {'schema': 3, 'files': hashes,
                'sha256': hashlib.sha256((destination / 'release.tar').read_bytes()).hexdigest(),
                'installation_mode': 'files_only', 'service_restart': False,
                'account_files_included': False}
    (destination / 'release.json').write_text(json.dumps(manifest, indent=2))
    shutil.copy2(ROOT / 'scripts/host/replace-all-files.py', destination / 'replace-files.py')
    spec = importlib.util.spec_from_file_location('model_installer', destination / 'replace-files.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    installer.validate(ROOT, destination)
    print(json.dumps({'bundle': str(destination), 'files': len(hashes), 'sha256': manifest['sha256']}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--destination', type=Path, default=ROOT / '.runtime/model-catalog-update-20261118')
    prepare(parser.parse_args().destination)
