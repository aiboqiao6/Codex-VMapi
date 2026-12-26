"""Fetch the pinned, unmodified Linux ARM64 official complete Codex package."""
import hashlib
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SHA256 = '83d68fdeb6022722b66f50459363aa43f55ce0fb70778aa1cfeaa70e46ce97fe'
URL = 'https://github.com/openai/codex/releases/download/rust-v0.160.0/codex-package-aarch64-unknown-linux-musl.tar.zst'


def checksum(file):
    digest = hashlib.sha256()
    with file.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    directory = ROOT / '.runtime/official-codex'
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / 'codex-package.tar.zst'
    if target.exists() and checksum(target) == SHA256:
        print(str(target)); return
    with tempfile.TemporaryDirectory(dir=directory) as temporary:
        download = Path(temporary) / 'package'
        subprocess.run(['curl', '--fail', '--location', '--retry', '2', '--max-time', '300', '--output', str(download), URL], check=True)
        if checksum(download) != SHA256:
            raise RuntimeError('Official package checksum mismatch')
        download.replace(target)
    print(str(target))


if __name__ == '__main__':
    main()
