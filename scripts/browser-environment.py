#!/usr/bin/env python3
"""Own the browser, official login command and inference bridge in one container."""
import http.server
import json
import os
from pathlib import Path
import signal
import socketserver
import subprocess
import threading
import time
import secrets
import sys
import uuid
from urllib.parse import urlsplit
import runpy

RUN = Path('/run/kin')
TOOLS = Path('/opt/browser-tools')
AUTH = Path('/home/kincli/.codex/auth.json')
BROWSER_OPEN = RUN / 'browser-open'
DISPLAY_SOCKET = RUN / 'rfb.sock'
LOGIN_RECEIPT = RUN / 'codex-login-completed'
ACCOUNT_SNAPSHOT = RUN / 'codex-client-quota.json'
login = {'status': 'idle'}
login_job = None
CONFIG = json.loads((RUN / 'browser-environment.json').read_text())
children = {}
lock = threading.RLock()
challenge = secrets.token_hex(32)
IDLE_SECONDS = 120
idle_since = None
frozen = False


def network_ready():
    try:
        marker = json.loads((RUN / 'browser-network-ready.json').read_text())
        return marker.get('policy') == 2 and marker.get('challenge') == challenge and marker.get('namespace') == os.readlink('/proc/self/ns/net')
    except (OSError, ValueError):
        return False



def start(name, command, env=None, *, umask=-1):
    child = children.get(name)
    if child and child.poll() is None:
        return child
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True, env=env, umask=umask)
    children[name] = child
    return child


def stop(name, timeout=4):
    if name == 'browser':
        resume_browser()
    child = children.pop(name, None)
    if child and child.poll() is None:
        firefox = name == 'browser' and CONFIG['binary'] in [
            '/opt/browser/firefox/firefox', '/opt/browser/chrome/chrome', '/opt/browser/edge/msedge']
        if firefox:
            helper = runpy.run_path(str(TOOLS / 'firefox-browser.py'))
            requested = helper['request_close'](child.pid)
            try:
                child.wait(timeout=min(timeout, 6 if requested else 2))
                return
            except subprocess.TimeoutExpired:
                print(json.dumps({'event': 'firefox_close_fallback', 'requested': requested}), flush=True)
        try:
            if firefox:
                os.kill(child.pid, signal.SIGTERM)
            else:
                os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            child.wait(timeout=min(timeout, 2) if firefox else timeout)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=4)


def enabled_extensions(base=Path('/opt/extensions')):
    catalog = json.loads((base/'catalog.json').read_text())
    if not isinstance(catalog, list):
        raise ValueError('invalid_extension_catalog')
    enabled = []
    for entry in catalog:
        identifier = entry.get('id') if isinstance(entry, dict) else None
        if not isinstance(identifier, str) or len(identifier) != 32 or any(c not in 'abcdefghijklmnop' for c in identifier):
            raise ValueError('invalid_extension_id')
        if identifier == 'nngceckbapebfimnlniiiahkandclblb':
            continue
        if entry.get('enabled') is True:
            enabled.append(str(base/identifier))
    return enabled


def start_desktop(name, command, env=None):
    if name == 'browser' and '--no-remote' in command:
        command = [arg for arg in command if arg != '--no-remote']
    return start(name, command, env)


def open_browser_url(url):
    target = urlsplit(url)
    if target.scheme != 'https' or target.hostname != 'auth.openai.com' or target.username or target.password:
        raise ValueError('unexpected_official_login_url')
    binary = CONFIG['binary']
    if binary == '/opt/browser/firefox/firefox':
        command = [binary, '--profile', '/home/kincli/firefox-profile', '--new-tab', url]
    else:
        profiles = {'/opt/browser/chrome/chrome': 'chrome-profile', '/opt/browser/edge/msedge': 'edge-profile'}
        profile = profiles.get(binary, 'browser-profile')
        command = [binary, '--user-data-dir=/home/kincli/' + profile, url]
    subprocess.run(command, env=dict(os.environ, DISPLAY=':99'), check=True, timeout=15,
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def poll_login():
    global login_job, login
    if login_job is None:
        return
    child, deadline = login_job
    result = child.poll()
    if result is None and time.monotonic() < deadline:
        return
    try:
        if result != 0:
            raise RuntimeError('official_login_incomplete')
        receipt = LOGIN_RECEIPT.with_suffix('.tmp')
        receipt.write_text(str(uuid.uuid4()))
        receipt.replace(LOGIN_RECEIPT)
        login = {'status': 'completed'}
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(json.dumps({'event': 'codex_login_failed', 'error': type(error).__name__}), flush=True)
        login = {'status': 'failed'}
    finally:
        stop('login')
        login_job = None


def open_login():
    global login_job, login
    poll_login()
    if login_job is not None:
        return
    open_browser()
    BROWSER_OPEN.touch()
    config = json.loads((RUN / 'codex-kernel.json').read_text())
    proxy = 'http://127.0.0.1:18991'
    env = {key: value for key, value in os.environ.items()
           if not key.lower().endswith('_proxy') and not key.startswith(('OPENAI_', 'CODEX_'))}
    env.update(CODEX_HOME=str(AUTH.parent), DISPLAY=':99', BROWSER=str(Path(__file__).resolve()),
               HTTP_PROXY=proxy, HTTPS_PROXY=proxy, ALL_PROXY=proxy, NO_PROXY='127.0.0.1,localhost')
    # The official CLI owns this login and writes its regular auth file. Pause
    # the other official process so it cannot race a token rotation with login.
    stop('codex')
    ACCOUNT_SNAPSHOT.unlink(missing_ok=True)
    child = start('login', [config['native_binary'], 'login', '-c', 'cli_auth_credentials_store="file"',
                            '-c', 'features.respect_system_proxy=true'], env)
    login_job = (child, time.monotonic() + 900)
    login = {'status': 'pending'}


def cancel_login():
    global login_job, login
    if login_job is not None:
        stop('login')
        login_job = None
        login = {'status': 'cancelled'}


def running(name):
    child = children.get(name)
    return child is not None and child.poll() is None


def viewer_connected():
    """Detect local viewers and Unix clients from the gateway's network namespace."""
    try:
        local = set()
        for row in Path('/proc/net/unix').read_text().splitlines():
            fields = row.split(maxsplit=7)
            if len(fields) == 8 and fields[5] == '03' and fields[7] == str(DISPLAY_SOCKET):
                return True
            if len(fields) >= 7:
                local.add('socket:[' + fields[6] + ']')
        # Older viewer bridges connect to 127.0.0.1:5900 instead.
        vnc = children.get('vnc')
        for table in ('tcp', 'tcp6'):
            try:
                rows = (Path('/proc/net') / table).read_text().splitlines()
            except FileNotFoundError:
                if table == 'tcp6':  # IPv6 may be disabled in this namespace.
                    continue
                raise
            for row in rows:
                fields = row.split()
                if len(fields) >= 4 and fields[1] == '0100007F:170C' and fields[3] == '01':
                    return True
                if len(fields) >= 10:
                    local.add('socket:[' + fields[9] + ']')

        # Linux lists an accepted Unix socket under the connecting process's
        # network namespace. x11vnc still owns its fd. Exclude its local X11
        # connections and listeners, and treat any unaccounted socket as busy.
        if vnc is not None and vnc.poll() is None:
            for fd in (Path('/proc') / str(vnc.pid) / 'fd').iterdir():
                target = os.readlink(fd)
                if target.startswith('socket:[') and target not in local:
                    return True
    except (OSError, UnicodeError):
        return True  # Never suspend a potentially active desktop.
    return False


def resume_browser():
    global idle_since, frozen
    idle_since = None
    if frozen and running('browser'):
        try:
            os.killpg(children['browser'].pid, signal.SIGCONT)
        except ProcessLookupError:
            pass
    frozen = False


def manage_browser_idle(now):
    global idle_since, frozen
    # Each start() owns a separate session. Keep VNC, vault, proxy and Codex live.
    if not running('browser') or login_job is not None or viewer_connected():
        resume_browser()
    elif idle_since is None:
        idle_since = now
    elif not frozen and now - idle_since >= IDLE_SECONDS:
        os.killpg(children['browser'].pid, signal.SIGSTOP)
        frozen = True


def ensure_display():
    if not running('xvfb'):
        stop('vnc')
        stop('wm')
        display = start('xvfb', ['Xvfb', ':99', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'])
        for _ in range(50):
            if display.poll() is not None:
                raise RuntimeError('xvfb_exited')
            if Path('/tmp/.X11-unix/X99').exists():
                break
            time.sleep(0.1)
        else:
            raise RuntimeError('xvfb_not_ready')
    env = dict(os.environ, DISPLAY=':99')
    start('wm', ['fluxbox', '-display', ':99'], env)
    if not running('vnc'):
        DISPLAY_SOCKET.unlink(missing_ok=True)
        # Bind TCP only to loopback. The -localhost peer filter rejects Unix clients.
        vnc = start('vnc', ['x11vnc', '-display', ':99', '-listen', '127.0.0.1', '-no6', '-rfbport', '5900',
                            '-unixsock', str(DISPLAY_SOCKET), '-forever', '-shared', '-nopw',
                            '-quiet', '-xdamage'], env, umask=0o077)
        for _ in range(50):
            if vnc.poll() is not None:
                raise RuntimeError('vnc_exited')
            if DISPLAY_SOCKET.is_socket():
                break
            time.sleep(0.1)
        else:
            stop('vnc')
            raise RuntimeError('vnc_not_ready')
    return env


def open_browser():
    with lock:
        if not network_ready():
            raise RuntimeError('network_protection_not_ready')
        resume_browser()
        env = ensure_display()
        if running('browser'):
            return
        if CONFIG['binary'] == '/opt/browser/firefox/firefox':
            helper = runpy.run_path(str(TOOLS / 'firefox-browser.py'))
            helper['launch'](start_desktop, CONFIG['binary'], env)
            time.sleep(0.5)
            if children['browser'].poll() is not None:
                raise RuntimeError('browser_start_failed')
            return
        if CONFIG['binary'] in ['/opt/browser/chrome/chrome', '/opt/browser/edge/msedge']:
            helper = runpy.run_path(str(TOOLS / 'official-browser.py'))
            helper['launch'](start_desktop, CONFIG['binary'], env)
            time.sleep(0.5)
            if children['browser'].poll() is not None:
                raise RuntimeError('browser_start_failed')
            return
        enabled = enabled_extensions()
        args = [CONFIG['binary'], '--user-data-dir=/home/kincli/browser-profile',
                '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
                '--password-store=basic', '--lang=' + os.environ.get('LANG', 'en_US').split('.')[0].replace('_', '-'),
                '--accept-lang=' + os.environ.get('LANG', 'en_US').split('.')[0].replace('_', '-'),
                '--proxy-server=http://127.0.0.1:18991',
                '--proxy-bypass-list=127.0.0.1;localhost',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
                '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                '--disable-quic', '--dns-prefetch-disable',
                '--disable-features=AsyncDns,DnsOverHttps,UseDnsHttpsSvcb,MediaRouter']
        if enabled:
            args += ['--disable-extensions-except=' + ','.join(enabled), '--load-extension=' + ','.join(enabled)]
        else:
            args += ['--disable-extensions']
        # The official login command opens its own tab when invoked.
        start('browser', args + ['about:blank'], env)
        time.sleep(0.5)
        if children['browser'].poll() is not None:
            raise RuntimeError('browser_start_failed')


def close_browser():
    with lock:
        if CONFIG['binary'] in ['/opt/browser/firefox/firefox', '/opt/browser/chrome/chrome', '/opt/browser/edge/msedge']:
            # Keep the vault and desktop alive, including unsaved vault dialogs.
            # Closing only Firefox leaves inference and its connection untouched.
            stop('browser', timeout=10)
            return
        for name in ['browser', 'vnc', 'wm', 'xvfb']:
            stop(name)


def state():
    return {'ready': network_ready(), 'network_challenge': challenge, 'browser_open': running('browser'),
            'browser_frozen': frozen,
            'display_running': running('xvfb') and running('vnc'), 'codex_running': running('codex'),
            'official_login': login, 'resident_supervisor': True}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            with lock:
                if self.path == '/open':
                    open_browser()
                    BROWSER_OPEN.touch()
                elif self.path == '/close':
                    BROWSER_OPEN.unlink(missing_ok=True)
                    close_browser()
                elif self.path == '/login':
                    open_login()
                elif self.path == '/login-cancel':
                    cancel_login()
                elif self.path == '/import-auth':
                    if login_job is not None:
                        raise RuntimeError('login_pending')
                    candidate = AUTH.with_name('auth.import.json')
                    tokens = json.loads(candidate.read_text())['tokens']
                    if not all(isinstance(tokens.get(key), str) and tokens[key]
                               for key in ('access_token', 'refresh_token', 'id_token')):
                        raise ValueError('official_auth_incomplete')
                    stop('codex')
                    candidate.replace(AUTH)
                    ACCOUNT_SNAPSHOT.unlink(missing_ok=True)
                elif self.path != '/status':
                    self.send_error(404)
                    return
                payload, code = state(), 200
        except Exception as error:
            print(json.dumps({'event': 'browser_operation_failed', 'operation': self.path,
                              'error': type(error).__name__}), flush=True)
            payload, code = {'error': 'Docker 操作失败，请检查环境日志'}, 503
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def bridge_loop():
    while True:
        with lock:
            crashed = next((name for name in ('proxy', 'codex')
                            if name in children and children[name].poll() is not None), None)
            if crashed:
                print(json.dumps({'event': 'resident_process_exited', 'process': crashed,
                                  'exit_code': children[crashed].returncode}), flush=True)
                os.kill(os.getpid(), signal.SIGUSR1)
                return
            poll_login()
            if network_ready():
                # An old browser-open marker is not a request to restore the desktop.
                try:
                    manage_browser_idle(time.monotonic())
                except OSError as error:
                    print(json.dumps({'event': 'browser_idle_failed', 'errno': error.errno}), flush=True)
                if login_job is None and (RUN / 'codex-enabled').exists() and AUTH.is_file():
                    start('codex', ['node', CONFIG['bridge'], str(RUN / 'codex-kernel.json')])
        time.sleep(1)


def shutdown(signum, _frame):
    cancel_login()
    if CONFIG['binary'] in ['/opt/browser/firefox/firefox', '/opt/browser/chrome/chrome', '/opt/browser/edge/msedge']:
        # Flush browser/vault state before tearing down their display and D-Bus.
        for name in ['browser', 'keepassxc', 'vnc', 'wm', 'dbus', 'xvfb', *list(children)]:
            stop(name, timeout=10 if name in ['browser', 'keepassxc'] else 4)
    else:
        for name in list(children):
            stop(name)
    raise SystemExit(1 if signum == signal.SIGUSR1 else 0)


if __name__ == '__main__':
    if len(sys.argv) == 2:
        open_browser_url(sys.argv[1])
        sys.exit(0)
    signal.signal(signal.SIGUSR1, shutdown)
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    start('proxy', ['node', '/opt/browser-tools/browser-proxy.mjs', str(RUN / 'browser-environment.json')])
    socket_path = RUN / 'browser-control.sock'
    socket_path.unlink(missing_ok=True)
    server = Server(str(socket_path), Handler)
    os.chmod(socket_path, 0o600)
    threading.Thread(target=bridge_loop, daemon=True).start()
    server.serve_forever()
