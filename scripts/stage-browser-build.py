"""Create an offline Docker build context. Does not call Docker or change any service."""
import importlib.util
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]


def stage(destination):
    destination = destination.resolve()
    destination.mkdir(parents=True, exist_ok=False)
    spec = importlib.util.spec_from_file_location('ant_extensions', ROOT/'scripts/snapshot-ant-extensions.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.snapshot(Path.home()/'Library/Application Support/ant-browser/data', destination/'extensions',
                    exclude={'nngceckbapebfimnlniiiahkandclblb'})
    for source, target in [
        ('deploy/codex-browser.Dockerfile', 'Dockerfile'),
        ('deploy/browser-policies/network.json', 'policies/network.json'),
        ('.runtime/official-codex/codex-package.tar.zst', 'codex-package.tar.zst'),
        ('.runtime/browser-lab-20261106/fingerprint-arm64.tar.xz', 'fingerprint-arm64.tar.xz'),
        ('.runtime/browser-lab-20261106/standard-arm64.tar.xz', 'standard-arm64.tar.xz'),
        ('scripts/browser-environment.py', 'tools/environment.py'),
        ('scripts/browser-login-runner.mjs', 'tools/browser-login-runner.mjs'),
        ('src/lib/browser/browser-proxy.mjs', 'tools/browser-proxy.mjs')]:
        target = destination/target
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT/source, target)
    for name in ['codex-native-server.mjs', 'codex-app-server-rpc.mjs', 'codex-app-server-host.mjs', 'codex-app-server-contract.mjs']:
        (destination/'transport').mkdir(exist_ok=True)
        shutil.copy2(ROOT/'src/lib/transport'/name, destination/'transport'/name)
    shutil.copytree(ROOT/'node_modules', destination/'node_modules',
                    ignore=shutil.ignore_patterns('@biomejs', '.bin', '.cache', 'cpu-features', 'ssh2', 'buildcheck'))
    print('Offline browser build context: ' + str(destination))


if __name__ == '__main__':
    stage(Path(sys.argv[1]))
