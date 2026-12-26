"""Firefox launch helpers for NEW images; all browser/vault data lives in the account HOME."""
import json
import os
from pathlib import Path
import re
import subprocess


def prepare_profile(home, locale):
    home = Path(home)
    profile = home / 'firefox-profile'
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    language = locale.split('.')[0].replace('_', '-')
    if not re.fullmatch('[a-z]{2}-[A-Z]{2}', language):
        language = 'en-US'
    # Only preferences are refreshed. Never delete cookies, places, session backups,
    # extension storage, key databases, or the old Chromium profile.
    preferences = {
        'intl.accept_languages': language + ',' + language.split('-')[0],
        'network.dns.disableIPv6': False,
        'network.proxy.failover_direct': False,
        'network.trr.mode': 5,
        'network.prefetch-next': False,
        'network.dns.disablePrefetch': True,
        'network.http.speculative-parallel-limit': 0,
        'network.http.http3.enable': False,
        'media.peerconnection.enabled': False,
        'browser.shell.checkDefaultBrowser': False,
        'browser.sessionstore.privacy_level': 0,
        'browser.sessionstore.resume_from_crash': True,
        'browser.tabs.warnOnClose': False,
        'browser.warnOnQuitShortcut': False,
    }
    (profile / 'user.js').write_text(''.join(
        'user_pref(' + json.dumps(key) + ', ' + json.dumps(value) + ');\n'
        for key, value in preferences.items()), encoding='utf-8')
    config = home / '.config/keepassxc/keepassxc.ini'
    config.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Users own their vault password and pairing. No shared default vault/password.
    try:
        with config.open('x', encoding='utf-8') as output:
            output.write('[Browser]\nEnabled=true\n[GUI]\nShowTrayIcon=false\n')
        config.chmod(0o600)
    except FileExistsError:
        pass
    return profile


def launch(start, binary, env):
    if binary != '/opt/browser/firefox/firefox':
        raise ValueError('invalid_firefox_binary')
    home = Path(env['HOME'])
    profile = prepare_profile(home, env.get('LANG', 'en_US.UTF-8'))
    runtime = Path('/tmp') / ('kin-desktop-' + str(os.getuid()))
    runtime.mkdir(mode=0o700, exist_ok=True)
    if runtime.is_symlink() or runtime.stat().st_uid != os.getuid():
        raise RuntimeError('invalid_desktop_runtime')
    runtime.chmod(0o700)
    desktop_env = dict(env, XDG_RUNTIME_DIR=str(runtime),
                       DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(runtime / 'bus'))
    start('dbus', ['dbus-daemon', '--session', '--nofork',
                   '--address=' + desktop_env['DBUS_SESSION_BUS_ADDRESS']], desktop_env)
    start('keepassxc', ['keepassxc'], desktop_env)
    # No URL argument: Firefox restores the last session (policy startup.page=3).
    # The explicit stable profile avoids Firefox creating a fresh profile per start.
    return start('browser', [binary, '--no-remote', '--profile', str(profile)], desktop_env)


def request_close(pid):
    """Ask only this Firefox process's windows to close, allowing storage to flush."""
    if not isinstance(pid, int) or pid < 2:
        return False
    env = dict(os.environ, DISPLAY=':99')
    try:
        result = subprocess.run(['wmctrl', '-lp'], env=env, capture_output=True,
                                text=True, timeout=3)
        if result.returncode:
            return False
        windows = []
        for line in result.stdout.splitlines():
            parts = line.split(None, 4)
            if (len(parts) >= 4 and parts[2] == str(pid) and
                    re.fullmatch(r'0x[0-9a-fA-F]{1,16}', parts[0])):
                windows.append(parts[0])
        for window in windows:
            result = subprocess.run(['wmctrl', '-ic', window], env=env,
                                    capture_output=True, text=True, timeout=2)
            if result.returncode:
                return False
        return bool(windows)
    except (OSError, subprocess.SubprocessError):
        return False
