"""Stage the pinned original Claude runtime for an isolated Docker image build."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[1]


def stage(destination):
    runtime = ROOT / 'share/claude-original'
    record = json.loads((runtime / 'release.json').read_text())
    if record.get('schema') != 1 or set(record.get('files', {})) != {'cli-node.bin', 'kin-kernel.bin', 'kin-worker-arm64', 'kin-worker-amd64', 'qemu-x86_64'}:
        raise ValueError('Invalid Claude runtime manifest')
    for name, expected in record['files'].items():
        if hashlib.sha256((runtime / name).read_bytes()).hexdigest() != expected:
            raise ValueError('Claude runtime checksum mismatch: ' + name)
    destination.mkdir(parents=True, exist_ok=False)
    shutil.copytree(runtime, destination / 'runtime')
    for source, target in [('deploy/claude-browser.Dockerfile', 'Dockerfile'), ('scripts/browser-environment.py', 'environment.py'), ('src/lib/browser/browser-proxy.mjs', 'browser-proxy.mjs')]:
        shutil.copy2(ROOT / source, destination / target)
    return destination


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    print(stage(args.destination))
