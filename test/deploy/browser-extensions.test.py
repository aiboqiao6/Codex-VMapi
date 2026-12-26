import ast
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
REMOVED = 'nngceckbapebfimnlniiiahkandclblb'

class BrowserExtensionsTest(unittest.TestCase):
    def test_build_snapshot_excludes_removed_extension_before_reading_package(self):
        spec = importlib.util.spec_from_file_location('extension_snapshot', ROOT/'scripts/snapshot-ant-extensions.py')
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            connection = sqlite3.connect(source/'app.db')
            connection.execute('CREATE TABLE browser_extensions(extension_id,name,version,enabled,default_install)')
            connection.execute('INSERT INTO browser_extensions VALUES (?,?,?,?,?)', (REMOVED, 'Bitwarden', '1', 1, 1))
            connection.commit(); connection.close()
            module.snapshot(source, source/'export', exclude={REMOVED})
            self.assertEqual(json.loads((source/'export/catalog.json').read_text()), [])
            self.assertFalse((source/'export'/REMOVED).exists())

    def test_supervisor_never_loads_removed_extension_even_from_old_catalog(self):
        tree = ast.parse((ROOT/'scripts/browser-environment.py').read_text())
        definition = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'enabled_extensions')
        scope = {'Path': Path, 'json': json}
        exec(compile(ast.Module(body=[definition], type_ignores=[]), '<extension-helper>', 'exec'), scope)
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            (base/'catalog.json').write_text(json.dumps([{'id': REMOVED, 'enabled': True}]))
            self.assertEqual(scope['enabled_extensions'](base), [])

if __name__ == '__main__':
    unittest.main()
