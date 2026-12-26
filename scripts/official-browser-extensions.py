"""Verify store-signed CRX3 files and create an offline managed installation."""
import importlib.util
import io
import json
from pathlib import Path
import shutil
import zipfile

EXTENSIONS = {
    'keepassxc.crx': 'oboonakemofpalcgghocfoadofidjkkk',
    'ublock-lite.crx': 'ddkjiahejlhfcafbddmgiahcphecmpfh',
}
UPDATE = 'http://127.0.0.1:18993/updates.xml'


def prepare(source: Path, destination: Path, *, passkeys_only=False) -> dict:
    spec = importlib.util.spec_from_file_location('signed_crx', Path(__file__).with_name('snapshot-ant-extensions.py'))
    verifier = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(verifier)
    records = []
    for filename, identifier in EXTENSIONS.items():
        if passkeys_only and filename != 'keepassxc.crx':
            continue
        file = source / filename
        if file.stat().st_size > 32 * 1024 * 1024:
            raise ValueError('Extension exceeds size limit')
        _, archive = verifier.public_key(file.read_bytes(), identifier)
        with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
            if zipped.getinfo('manifest.json').file_size > 1024 * 1024:
                raise ValueError('Extension manifest exceeds size limit')
            manifest = json.loads(zipped.read('manifest.json'))
        if manifest.get('manifest_version') != 3:
            raise ValueError('Manifest V3 required')
        version = manifest.get('version')
        if not isinstance(version, str) or not version or any(c not in '0123456789.' for c in version):
            raise ValueError('Invalid extension version')
        records.append({'id': identifier, 'version': version, 'filename': filename})
    destination.mkdir(parents=True, exist_ok=False)
    for record in records:
        shutil.copy2(source / record['filename'], destination / record['filename'])
    (destination / 'catalog.json').write_text(json.dumps(records, indent=2))
    (destination / 'updates.xml').write_text(
        '<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">' +
        ''.join('<app appid="' + r['id'] + '"><updatecheck codebase="http://127.0.0.1:18993/' +
                r['filename'] + '" version="' + r['version'] + '"/></app>' for r in records) + '</gupdate>')
    return {
        'ExtensionSettings': {item['id']: {'installation_mode': 'force_installed',
                                          'update_url': UPDATE, 'override_update_url': True}
                              for item in records},
        '3rdparty': {'extensions': {EXTENSIONS['keepassxc.crx']: {'settings': {'passkeys': True}}}},
    }
