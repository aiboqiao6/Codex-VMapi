"""Fetch signed Firefox extensions at build time, or validate supplied offline XPIs."""
import hashlib
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request
import zipfile

EXTENSIONS = {
    'keepassxc-browser.xpi': {
        'id': 'keepassxc-browser@keepassxc.org', 'version': '1.10.4.1',
        'sha256': 'ae41157a3f017b0773abba2097d5b0056241631d0a38ad36d68d0b24b1a409c1',
        'url': 'https://addons.mozilla.org/firefox/downloads/file/5078406/keepassxc_browser-1.10.4.1.xpi'},
    'ublock-origin.xpi': {
        'id': 'uBlock0@raymondhill.net', 'version': '1.76.2',
        'sha256': '36320e4735818f4f9b5ac1506610590233f4b201ca50196c2834e30f3e808a1e',
        'url': 'https://addons.mozilla.org/firefox/downloads/file/5250345/ublock_origin-1.76.2.xpi'},
}


def validate(file, expected):
    if file.stat().st_size > 32 * 1024 * 1024:
        raise ValueError('Extension exceeds size limit: ' + file.name)
    with zipfile.ZipFile(file) as archive:
        if archive.getinfo('manifest.json').file_size > 1024 * 1024:
            raise ValueError('Extension manifest exceeds size limit')
        manifest = json.loads(archive.read('manifest.json'))
        settings = manifest.get('browser_specific_settings', manifest.get('applications', {}))
        if settings.get('gecko', {}).get('id') != expected['id'] or manifest.get('version') != expected['version']:
            raise ValueError('Extension identity/version mismatch: ' + file.name)
        names = {name.lower() for name in archive.namelist()}
        # Firefox verifies the actual Mozilla signature. Never accept unsigned ZIPs.
        if not ({'meta-inf/mozilla.rsa', 'meta-inf/mozilla.sf'} <= names):
            raise ValueError('Mozilla-signed XPI required: ' + file.name)
    checksum = hashlib.sha256(file.read_bytes()).hexdigest()
    if checksum != expected['sha256']:
        raise ValueError('Extension checksum mismatch: ' + file.name)
    return checksum


def fetch(destination, proxy=None):
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    checksums = {}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({'http': proxy, 'https': proxy})) if proxy else urllib.request.build_opener()
    for name, expected in EXTENSIONS.items():
        file = destination / name
        if not file.exists():
            partial = destination / (name + '.partial')
            try:
                request = urllib.request.Request(expected['url'], headers={'User-Agent': 'vm2api-firefox-builder/1'})
                with opener.open(request, timeout=60) as response, partial.open('wb') as output:
                    total = 0
                    while True:
                        block = response.read(1024 * 1024)
                        if not block:
                            break
                        total += len(block)
                        if total > 32 * 1024 * 1024:
                            raise ValueError('Extension exceeds size limit')
                        output.write(block)
                validate(partial, expected)
                partial.replace(file)
            except (OSError, ValueError, zipfile.BadZipFile):
                partial.unlink(missing_ok=True)
                raise
        checksums[name] = validate(file, expected)
    (destination / 'SHA256SUMS').write_text(''.join(
        value + '  ' + name + '\n' for name, value in sorted(checksums.items())))
    (destination / 'release.json').write_text(json.dumps({
        name: dict(EXTENSIONS[name], sha256=value) for name, value in checksums.items()}, indent=2))
    return checksums


if __name__ == '__main__':
    try:
        print(json.dumps(fetch(sys.argv[1])))
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        print('Firefox extension preparation failed: ' + str(error) +
              '. Supply the two exact-version signed XPIs using --extension-dir.', file=sys.stderr)
        sys.exit(1)
