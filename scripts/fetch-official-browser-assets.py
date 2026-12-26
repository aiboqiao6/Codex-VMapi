"""Download official stable DEBs and store-signed CRXs; never invokes Docker."""
import argparse
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def fetch(url: str, destination: Path, expected: str = None, limit: int = 512 * 1024 * 1024) -> None:
    if destination.is_file() and expected and hashlib.sha256(destination.read_bytes()).hexdigest() == expected:
        return
    descriptor, temporary = tempfile.mkstemp(prefix='.download-', dir=destination.parent)
    try:
        with urllib.request.urlopen(url, timeout=90) as response, os.fdopen(descriptor, 'wb') as output:
            descriptor = None
            total, digest = 0, hashlib.sha256()
            while True:
                block = response.read(1024 * 1024)
                if not block:
                    break
                total += len(block)
                if total > limit:
                    raise ValueError('Download exceeds size limit')
                digest.update(block)
                output.write(block)
        if expected and digest.hexdigest() != expected:
            raise ValueError('Vendor package checksum mismatch')
        os.replace(temporary, destination)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if os.path.exists(temporary):
            os.unlink(temporary)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--arch', choices=['arm64', 'amd64'], default='arm64')
    parser.add_argument('--destination', type=Path, default=ROOT / '.runtime/official-browser-assets')
    args = parser.parse_args()
    destination = args.destination.resolve()
    destination.mkdir(parents=True, exist_ok=True)
    packages = {}
    for family, package, arch, origin in [
        ('chrome', 'google-chrome-stable', args.arch, 'https://dl.google.com/linux/chrome/deb/'),
        ('edge', 'microsoft-edge-stable', 'amd64', 'https://packages.microsoft.com/repos/edge/'),
    ]:
        index = destination / (family + '-Packages.gz')
        fetch(origin + 'dists/stable/main/binary-' + arch + '/Packages.gz', index, limit=16 * 1024 * 1024)
        records = [dict(line.split(': ', 1) for line in block.splitlines() if ': ' in line and not line.startswith(' '))
                   for block in gzip.decompress(index.read_bytes()).decode().strip().split('\n\n')]
        matches = [record for record in records if record.get('Package') == package and record.get('Architecture') == arch]
        if not matches:
            raise ValueError('No official stable package: ' + package + '/' + arch)
        # Vendor indexes are not guaranteed to be ordered by version.
        record = max(matches, key=lambda r: tuple(int(v) for v in re.split('[.-]', r['Version'])))
        if not record['Filename'].startswith('pool/') or '..' in record['Filename'].split('/'):
            raise ValueError('Invalid vendor package path')
        url = origin + record['Filename']
        print('Downloading ' + package + ' ' + record['Version'], flush=True)
        fetch(url, destination / (family + '.deb'), record['SHA256'])
        packages[family] = {'version': record['Version'], 'arch': arch, 'url': url, 'sha256': record['SHA256']}
    (destination / 'packages.json').write_text(json.dumps(packages, indent=2))
    for name, identifier in [('keepassxc.crx', 'oboonakemofpalcgghocfoadofidjkkk'),
                             ('ublock-lite.crx', 'ddkjiahejlhfcafbddmgiahcphecmpfh')]:
        fetch('https://clients2.google.com/service/update2/crx?response=redirect&prodversion=157.0.0.0&acceptformat=crx3&x=id%3D' +
              identifier + '%26uc', destination / name, limit=32 * 1024 * 1024)
    # Verify CRX3 signatures with the existing public-key verifier without reading
    # any Ant profiles. The temporary verification tree is not an account HOME.
    spec = importlib.util.spec_from_file_location('official_extensions', ROOT / 'scripts/official-browser-extensions.py')
    extensions = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(extensions)
    with tempfile.TemporaryDirectory(prefix='.verify-crx-', dir=destination) as temporary:
        extensions.prepare(destination, Path(temporary) / 'verified')
    print(json.dumps({'assets': str(destination), 'docker_actions': 0}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, StopIteration) as error:
        parser_error = 'Official asset download failed: ' + str(error)
        raise SystemExit(parser_error)
