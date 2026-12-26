"""Run only in a NEW disposable Firefox image with an empty persistent HOME."""
import http.server
import importlib.util
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import threading
import time
from urllib.parse import urlsplit, parse_qs

if os.environ.get('VM2API_FIREFOX_LAB') != '1' or not Path('/opt/browser/firefox/firefox').is_file():
    raise RuntimeError('Requires a disposable Firefox image and VM2API_FIREFOX_LAB=1')

home = Path(os.environ['HOME'])
if (home / 'firefox-profile').exists():
    raise RuntimeError('Refuse an existing browser profile; use a fresh lab HOME')
spec = importlib.util.spec_from_file_location('firefox', '/opt/browser-tools/firefox-browser.py')
firefox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(firefox)
profile = firefox.prepare_profile(home, 'en_US.UTF-8')
requests = []
browser = None
phase = 1
children = {}
desktop_env = dict(os.environ, DISPLAY=':99')


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        requests.append({'path': self.path, 'cookie': self.headers.get('Cookie', '')})
        script = (
            "document.cookie='persist_probe=kept; Max-Age=86400; Path=/';"
            "localStorage.setItem('persist_probe','kept');"
            "fetch('/written');"
            if self.path == '/first' and phase == 1 else
            "fetch('/proof?value='+encodeURIComponent(localStorage.getItem('persist_probe')));"
        )
        body = ('<!doctype html><title>Firefox persistence test</title><script>try{' +
                script + "}catch(e){fetch('/js-error?message='+encodeURIComponent(e.message))}" +
                '</script>persistent history').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


server = http.server.ThreadingHTTPServer(('127.0.0.1', 18887), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()


def wait_for(check, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        errors = [r['path'] for r in requests if r['path'].startswith('/js-error?')]
        if errors:
            raise RuntimeError('Page script failed: ' + errors[-1])
        if browser is not None and browser.poll() is not None:
            raise RuntimeError('Firefox exited unexpectedly; inspect the lab browser.log')
        result = check()
        if result:
            return result
        time.sleep(.25)
    raise TimeoutError('Firefox lab condition timed out')


def active_extensions():
    try:
        addons = json.loads((profile / 'extensions.json').read_text())['addons']
        active = {a['id'] for a in addons if a.get('active') and
                  not a.get('appDisabled') and not a.get('userDisabled')}
        return active if {'keepassxc-browser@keepassxc.org', 'uBlock0@raymondhill.net'} <= active else None
    except (OSError, ValueError, KeyError):
        return None


def spawn(name, command, env=None):
    if name in children and children[name].poll() is None:
        return children[name]
    with (home / 'browser.log').open('ab') as log:
        child = subprocess.Popen(command, env=env, stdout=log, stderr=log, start_new_session=True)
    children[name] = child
    return child


def start(path):
    global browser
    def start_child(name, command, env=None):
        if name == 'browser':
            command = [*command, 'http://127.0.0.1:18887' + path]
        return spawn(name, command, env)
    firefox.launch(start_child, '/opt/browser/firefox/firefox', desktop_env)
    browser = children['browser']


def stop():
    global browser
    if browser is not None and browser.poll() is None:
        if not firefox.request_close(browser.pid):
            raise RuntimeError('Firefox did not expose a closable window')
        try:
            browser.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(browser.pid, signal.SIGKILL)
            browser.wait(timeout=5)
            raise RuntimeError('Firefox did not close in time')
    browser = None


try:
    spawn('xvfb', ['Xvfb', ':99', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], desktop_env)
    wait_for(lambda: Path('/tmp/.X11-unix/X99').exists())
    spawn('wm', ['fluxbox', '-display', ':99'], desktop_env)
    start('/first')
    wait_for(lambda: any(r['path'] == '/first' for r in requests))
    wait_for(lambda: any(r['path'] == '/written' for r in requests))
    addons = wait_for(active_extensions)
    time.sleep(2)
    stop()
    with sqlite3.connect(profile / 'cookies.sqlite') as db:
        assert db.execute("SELECT value FROM moz_cookies WHERE name='persist_probe'").fetchone() == ('kept',)
    phase = 2
    start('/second')
    wait_for(lambda: any(r['path'].startswith('/proof?') and
                        parse_qs(urlsplit(r['path']).query).get('value') == ['kept'] for r in requests))
    assert any(r['path'] == '/second' and 'persist_probe=kept' in r['cookie'] for r in requests)
    wait_for(active_extensions)
    time.sleep(2)
    stop()
    with sqlite3.connect(profile / 'places.sqlite') as db:
        history = {row[0] for row in db.execute("SELECT url FROM moz_places WHERE url LIKE 'http://127.0.0.1:18887/%'")}
    assert any(url.endswith('/first') for url in history), history
    assert any(url.endswith('/second') for url in history), history
    assert Path('/usr/bin/keepassxc-proxy').is_file()
    assert children['keepassxc'].poll() is None, 'KeePassXC GUI exited'
    report = {'cookie_survives_restart': True, 'local_storage_survives_restart': True,
              'history_survives_restart': True, 'active_extensions': sorted(addons),
              'profile': str(profile), 'graceful_close': True, 'keepassxc_running': True}
    (home / 'persistence-report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps(report))
finally:
    (home / 'requests.json').write_text(json.dumps(requests, indent=2))
    try:
        stop()
    finally:
        for child in children.values():
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=4)
        server.shutdown()
