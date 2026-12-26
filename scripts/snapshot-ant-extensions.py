"""Export signed extension code and global enable flags only. Never reads browser profiles or vaults."""
import base64
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import sqlite3
import struct
import subprocess
import sys
import tempfile
import zipfile


def fields(data):
    def number(index):
        value, shift = 0, 0
        while index < len(data) and shift < 70:
            byte = data[index]
            index += 1
            value |= (byte & 127) << shift
            if byte < 128:
                return value, index
            shift += 7
        raise ValueError('Invalid CRX protobuf')
    index = 0
    while index < len(data):
        key, index = number(index)
        if key & 7 != 2:
            raise ValueError('Unsupported CRX protobuf')
        length, index = number(index)
        end = index + length
        if end > len(data):
            raise ValueError('Truncated CRX')
        yield key >> 3, data[index:end]
        index = end


def public_key(crx, extension_id):
    if crx[:4] != b'Cr24' or struct.unpack('<I', crx[4:8])[0] != 3:
        raise ValueError('CRX3 required')
    length = struct.unpack('<I', crx[8:12])[0]
    header, archive = crx[12:12 + length], crx[12 + length:]
    parsed = list(fields(header))
    signed = next(value for field, value in parsed if field == 10000)
    message = b'CRX3 SignedData\x00' + struct.pack('<I', len(signed)) + signed + archive
    for kind, proof in parsed:
        if kind not in (2, 3):
            continue
        proof = dict(fields(proof))
        key, signature = proof[1], proof[2]
        actual = ''.join(chr(ord('a') + int(n, 16)) for n in hashlib.sha256(key).hexdigest()[:32])
        if actual != extension_id:
            continue
        with tempfile.TemporaryDirectory() as temporary:
            temporary = Path(temporary)
            (temporary/'key.der').write_bytes(key)
            (temporary/'sig').write_bytes(signature)
            (temporary/'message').write_bytes(message)
            subprocess.run(['openssl', 'pkey', '-pubin', '-inform', 'DER', '-in', str(temporary/'key.der'),
                            '-out', str(temporary/'key.pem')], check=True, capture_output=True)
            subprocess.run(['openssl', 'dgst', '-sha256', '-verify', str(temporary/'key.pem'),
                            '-signature', str(temporary/'sig'), str(temporary/'message')], check=True, capture_output=True)
        return base64.b64encode(key).decode(), archive
    raise ValueError('No signed key matches extension ID')


def snapshot(source, destination, exclude=()):
    destination.mkdir(parents=True, exist_ok=False)
    connection = sqlite3.connect((source/'app.db').as_uri() + '?mode=ro', uri=True)
    try:
        rows = connection.execute('SELECT extension_id,name,version,enabled,default_install FROM browser_extensions ORDER BY extension_id').fetchall()
    finally:
        connection.close()
    catalog = []
    for extension_id, name, version, enabled, default_install in rows:
        if extension_id in exclude:
            continue
        if not re.fullmatch('[a-p]{32}', extension_id):
            raise ValueError('Invalid extension ID')
        crx = (source/'extensions/packages'/ (extension_id + '.crx')).read_bytes()
        key, archive = public_key(crx, extension_id)
        directory = destination/extension_id
        directory.mkdir()
        with zipfile.ZipFile(io.BytesIO(archive)) as package:
            if sum(item.file_size for item in package.infolist()) > 256 * 1024 * 1024:
                raise ValueError('Extension package too large')
            for item in package.infolist():
                relative = PurePosixPath(item.filename)
                if relative.is_absolute() or '..' in relative.parts or (item.external_attr >> 16) & 0o170000 == 0o120000:
                    raise ValueError('Invalid extension file')
                target = directory.joinpath(*relative.parts)
                if item.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(package.read(item))
        manifest = json.loads((directory/'manifest.json').read_text())
        if manifest['version'] != version:
            raise ValueError('Ant extension version differs from signed package')
        manifest['key'] = key
        (directory/'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False))
        catalog.append({'id': extension_id, 'name': name, 'version': version, 'enabled': bool(enabled),
                        'default_install': bool(default_install), 'sha256': hashlib.sha256(crx).hexdigest()})
    (destination/'catalog.json').write_text(json.dumps(catalog, ensure_ascii=False, indent=2))
    print(json.dumps(catalog, ensure_ascii=False))


if __name__ == '__main__':
    snapshot(Path.home()/'Library/Application Support/ant-browser/data', Path(sys.argv[1]).resolve())
