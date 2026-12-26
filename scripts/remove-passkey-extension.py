"""Build-time removal from a NEW image only; never reads account profiles or vaults."""
import json
from pathlib import Path
import shutil

base = Path('/opt/extensions')
identifier = 'nngceckbapebfimnlniiiahkandclblb'
catalog = json.loads((base/'catalog.json').read_text())
if not isinstance(catalog, list) or any(not isinstance(entry, dict) for entry in catalog):
    raise ValueError('invalid_extension_catalog')
for name in [identifier, 'bitwarden']:
    directory = base/name
    if directory.is_symlink():
        raise ValueError('extension_directory_must_not_be_symlink')
    if directory.exists():
        shutil.rmtree(directory)
(base/'catalog.json').write_text(json.dumps([entry for entry in catalog if entry.get('id') != identifier]))
