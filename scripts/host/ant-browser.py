"""Install/manage the Mac Ant companion only; never restart the gateway, Lima or account containers."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
SUPPORT = Path.home() / 'Library/Application Support/codex-vmapi-ant-bridge'
PLIST = Path.home() / 'Library/LaunchAgents/com.codex-vmapi.ant-browser.plist'
LABEL = 'com.codex-vmapi.ant-browser'
TARGET = 'gui/' + str(os.getuid())
FILES = ['scripts/ant-browser-bridge.mjs', 'scripts/host/browser-snapshot.py',
         'src/lib/browser/ant-browser.mjs', 'src/lib/browser/ant-http.mjs', 'src/lib/browser/ant-host.mjs']


def loaded():
    return subprocess.run(['launchctl', 'print', TARGET + '/' + LABEL], stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, check=False).returncode == 0


def stop():
    if loaded():
        subprocess.run(['launchctl', 'bootout', TARGET + '/' + LABEL], check=True)


def start():
    if not PLIST.is_file():
        raise RuntimeError('Run install first')
    if not loaded():
        subprocess.run(['launchctl', 'bootstrap', TARGET, str(PLIST)], check=True)


def install():
    profile = json.loads((ROOT / '.runtime/host-deployment.json').read_text())
    if profile.get('namespace') != 'codex-vmapi' or profile.get('port') != 8791:
        raise RuntimeError('Unexpected gateway deployment; nothing was changed')
    node = shutil.which('node')
    if not node:
        raise RuntimeError('Node.js is required')
    if PLIST.exists():
        old = plistlib.loads(PLIST.read_bytes())
        if old.get('Label') != LABEL or str(SUPPORT / 'scripts/ant-browser-bridge.mjs') not in old.get('ProgramArguments', []):
            raise RuntimeError('Existing launch agent is not owned by this integration')
    for relative in FILES:
        if not (ROOT / relative).is_file():
            raise RuntimeError('Missing source: ' + relative)
    yaml_dir = ROOT / 'node_modules/yaml'
    if not yaml_dir.is_dir():
        raise RuntimeError('Install the existing project dependencies first')
    SUPPORT.mkdir(parents=True, exist_ok=True, mode=0o700)
    (SUPPORT / 'logs').mkdir(exist_ok=True, mode=0o700)
    stop()  # This label controls only the Ant companion, never the gateway.
    for relative in FILES:
        target = SUPPORT / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / relative, target)
    shutil.copytree(yaml_dir, SUPPORT / 'node_modules/yaml', dirs_exist_ok=True)
    config = {'namespace': profile['namespace'], 'gatewayUrl': 'http://127.0.0.1:8791', 'port': 8790,
              'origins': ['http://127.0.0.1:8791', 'http://localhost:8791']}
    (SUPPORT / 'bridge-config.json').write_text(json.dumps(config))
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    PLIST.write_bytes(plistlib.dumps({'Label': LABEL, 'ProgramArguments': [node, str(SUPPORT / 'scripts/ant-browser-bridge.mjs')],
        'WorkingDirectory': str(SUPPORT), 'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 5,
        'StandardOutPath': str(SUPPORT / 'logs/stdout.log'), 'StandardErrorPath': str(SUPPORT / 'logs/stderr.log'),
        'EnvironmentVariables': {'PATH': '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'}}))
    start()
    print('Ant companion installed on 127.0.0.1:8790. Gateway and containers were not restarted.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['install', 'start', 'stop', 'status'])
    args = parser.parse_args()
    try:
        if args.action == 'install':
            install()
        elif args.action == 'start':
            start()
        elif args.action == 'stop':
            stop()
        else:
            print('running' if loaded() else 'stopped')
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print('Ant companion: ' + str(error), file=sys.stderr)
        sys.exit(1)
