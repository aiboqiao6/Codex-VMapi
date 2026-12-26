"""Launch unmodified vendor browsers with persistent, per-account profiles."""
from pathlib import Path
import os
import re

BINARIES = {'/opt/browser/chrome/chrome': 'chrome', '/opt/browser/edge/msedge': 'edge'}


def launch(start, binary: str, env: dict):
    family = BINARIES.get(binary)
    if family is None:
        raise ValueError('invalid_official_browser_binary')
    home = Path(env['HOME'])
    profile = home / (family + '-profile')
    if profile.is_symlink():
        raise ValueError('invalid_official_browser_profile')
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    runtime = Path('/tmp') / ('kin-desktop-' + str(os.getuid()))
    runtime.mkdir(mode=0o700, exist_ok=True)
    if runtime.is_symlink() or runtime.stat().st_uid != os.getuid():
        raise RuntimeError('invalid_desktop_runtime')
    runtime.chmod(0o700)
    env = dict(env, XDG_RUNTIME_DIR=str(runtime), DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(runtime / 'bus'))
    config = home / '.config/keepassxc/keepassxc.ini'
    config.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        with config.open('x', encoding='utf-8') as output:
            output.write('[Browser]\nEnabled=true\n[GUI]\nShowTrayIcon=false\n')
        config.chmod(0o600)
    except FileExistsError:
        pass
    start('dbus', ['dbus-daemon', '--session', '--nofork', '--address=' + env['DBUS_SESSION_BUS_ADDRESS']], env)
    start('keepassxc', ['keepassxc'], env)
    start('extension-server', ['python3', '/opt/browser-tools/official-extension-server.py'], env)
    language = env.get('LANG', 'en_US.UTF-8').split('.')[0].replace('_', '-')
    if not re.fullmatch('[a-z]{2}-[A-Z]{2}', language):
        language = 'en-US'
    # No unpacked extensions or extension-disable flags: users retain vendor-store
    # extensions, settings, cookies, history, and session data in their own HOME.
    return start('browser', [binary, '--user-data-dir=' + str(profile),
        '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
        '--password-store=basic', '--lang=' + language, '--accept-lang=' + language,
        '--proxy-server=http://127.0.0.1:18991',
        '--proxy-bypass-list=127.0.0.1;localhost',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-quic', '--dns-prefetch-disable',
        '--disable-features=AsyncDns,DnsOverHttps,UseDnsHttpsSvcb,MediaRouter',
        '--restore-last-session'], env)
