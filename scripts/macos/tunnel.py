"""Independent launchd-managed frpc and loopback API gate; never restarts vm2api."""
import argparse
import base64
import fcntl
import json
import logging
import os
import plistlib
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from logging.handlers import RotatingFileHandler
from pathlib import Path

STATE = Path.home() / 'Library/Application Support/vm2api'
RUNTIME = STATE / 'frp'
LOG = STATE / 'logs/tunnel.log'
LABEL = 'com.vm2api.macos.tunnel'
DOMAIN = 'gui/' + str(os.getuid())
JOB = DOMAIN + '/' + LABEL
STOP = threading.Event()


def configured():
    return (RUNTIME / 'frpc.toml').is_file() and (RUNTIME / 'settings.json').is_file()


def launchd_config():
    return {'Label': LABEL, 'ProgramArguments': [sys.executable, str(RUNTIME / 'tunnel.py'), 'monitor'],
            'WorkingDirectory': str(RUNTIME), 'RunAtLoad': True, 'KeepAlive': True,
            'ThrottleInterval': 10, 'ExitTimeOut': 15,
            'EnvironmentVariables': {'PATH': '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'},
            'StandardOutPath': str(STATE / 'logs/tunnel-launchd.log'),
            'StandardErrorPath': str(STATE / 'logs/tunnel-launchd.log')}


def command(args, check=True, timeout=15):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError('Tunnel command failed (exit=%s): %s' % (result.returncode, args[0]))
    return result


def loaded():
    return command(['/bin/launchctl', 'print', JOB], check=False).returncode == 0


def settings():
    data = json.loads((RUNTIME / 'settings.json').read_text())
    for key in ('domain', 'admin_port', 'admin_user', 'admin_password', 'node_bin'):
        if key not in data:
            raise RuntimeError('Tunnel settings incomplete: ' + key)
    return data


def probe_gate():
    try:
        token = (RUNTIME / 'health.token').read_text().strip()
        request = urllib.request.Request('http://127.0.0.1:8080/_tunnel_health',
                                         headers={'x-vm2api-tunnel-health': token})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=4) as response:
            data = json.load(response)
        return data.get('ok') is True, data.get('upstream') is True
    except (OSError, ValueError):
        return False, False


def registered(config):
    try:
        auth = base64.b64encode((config['admin_user'] + ':' + config['admin_password']).encode()).decode()
        request = urllib.request.Request('http://127.0.0.1:%s/api/status' % config['admin_port'],
                                         headers={'Authorization': 'Basic ' + auth})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=3) as response:
            data = json.load(response)
        rows = [row for group in data.values() if isinstance(group, list) for row in group]
        return any(str(row.get('name', '')).split('.')[-1] == 'CodexAPI' and
                   row.get('status') == 'running' for row in rows)
    except (OSError, ValueError, AttributeError):
        return False


def terminate(child):
    if child is None or child.poll() is not None:
        return
    try:
        os.killpg(child.pid, signal.SIGTERM)
        child.wait(timeout=5)
    except ProcessLookupError:
        pass
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=3)


def spawn_child(name, args, logger):
    env = {key: value for key, value in os.environ.items()
           if key.lower() not in ('http_proxy', 'https_proxy', 'all_proxy', 'no_proxy')}
    if name == 'api':
        env['VM2API_TUNNEL_HEALTH_TOKEN'] = (RUNTIME / 'health.token').read_text().strip()
    child = subprocess.Popen(args, cwd=RUNTIME, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, errors='replace',
                             start_new_session=True, env=env)
    private = re.findall(r'^(?:user|token|password)\s*=\s*"([^"]+)"',
                         (RUNTIME / 'frpc.toml').read_text(), re.M)

    def drain():
        try:
            for line in child.stdout:
                clean = line.rstrip()
                for secret in private:
                    clean = clean.replace(secret, '<redacted>')
                logger.info('[%s] %s', name, clean)
        finally:
            child.stdout.close()
    threading.Thread(target=drain, daemon=True).start()
    logger.info('[supervisor] started %s pid=%s', name, child.pid)
    return child


def ensure_child(name, child, args, logger):
    if child is not None and child.poll() is None:
        return child
    if child is not None:
        logger.warning('[supervisor] %s exited code=%s; recovering', name, child.returncode)
    return spawn_child(name, args, logger)


def monitor():
    LOG.parent.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger('vm2api-tunnel')
    logger.setLevel(logging.INFO)
    handler = RotatingFileHandler(LOG, maxBytes=5 * 1024 * 1024, backupCount=3)
    handler.setFormatter(logging.Formatter('%(asctime)s %(message)s'))
    logger.addHandler(handler)
    with (RUNTIME / 'monitor.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        config = settings()
        api_args = [config['node_bin'], str(RUNTIME / 'api-gate.mjs')]
        frp_args = [str(RUNTIME / 'bin/frpc'), '-c', str(RUNTIME / 'frpc.toml')]
        api = frp = None
        failures = 0
        previous = None
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: STOP.set())
        try:
            while not STOP.is_set():
                api = ensure_child('api', api, api_args, logger)
                gate, upstream = probe_gate()
                if gate:
                    failures = 0
                    frp = ensure_child('frpc', frp, frp_args, logger)
                else:
                    failures += 1
                    if failures >= 3:
                        logger.warning('[supervisor] API listener failed 3 checks; recovering listener only')
                        terminate(api)
                        api = None
                        failures = 0
                ready = registered(config) if frp and frp.poll() is None else False
                data = {'pid': os.getpid(), 'api_pid': api.pid if api else None,
                        'frpc_pid': frp.pid if frp and frp.poll() is None else None,
                        'listener': gate, 'upstream': upstream, 'registered': ready,
                        'url': 'https://' + config['domain'] + '/v1', 'updated': time.time()}
                current = (gate, upstream, ready)
                if current != previous:
                    logger.info('[state] listener=%s upstream=%s registered=%s', *current)
                    previous = current
                temp = RUNTIME / 'status.new'
                temp.write_text(json.dumps(data) + '\n')
                temp.replace(RUNTIME / 'status.json')
                STOP.wait(5)
        finally:
            # Close the public entrance before releasing its local listener.
            terminate(frp)
            terminate(api)
            logger.info('[supervisor] public tunnel and API listener stopped')


def start():
    if not configured():
        print('FRP 未配置，跳过公网 API 入口。')
        return
    config = settings()
    if not loaded():
        with socket.socket() as sock:
            try:
                sock.bind(('127.0.0.1', 8080))
            except OSError:
                raise RuntimeError('127.0.0.1:8080 已被其它程序占用，未启动隧道')
        LOG.parent.mkdir(parents=True, exist_ok=True)
        source = Path(__file__).resolve()
        if source != RUNTIME / 'tunnel.py':
            shutil.copy2(source, RUNTIME / 'tunnel.py')
            shutil.copy2(source.parent / 'api-gate.mjs', RUNTIME / 'api-gate.mjs')
        result = command([str(RUNTIME / 'bin/frpc'), 'verify', '-c', str(RUNTIME / 'frpc.toml')], check=False)
        if result.returncode:
            raise RuntimeError('FRP 配置校验失败；未启动公网入口')
        with (RUNTIME / 'tunnel.plist').open('wb') as output:
            plistlib.dump(launchd_config(), output)
        command(['/bin/launchctl', 'bootstrap', DOMAIN, str(RUNTIME / 'tunnel.plist')])
    for _ in range(8):
        try:
            current = json.loads((RUNTIME / 'status.json').read_text())
            if time.time() - current.get('updated', 0) < 20 and all(current.get(k) for k in ('listener', 'upstream', 'registered')):
                print('FRP HTTPS API 已就绪：https://' + config['domain'] + '/v1')
                print('仅开放 /v1/*；面板和管理路由已拦截。日志：' + str(LOG))
                return
        except (OSError, ValueError):
            pass
        time.sleep(3)
    raise RuntimeError('隧道尚未就绪；独立守护继续自动恢复。请查看 ' + str(LOG))


def stop():
    if loaded():
        command(['/bin/launchctl', 'bootout', JOB], timeout=20)
    print('FRP 公网入口、独立 frpc 和 API 监听已关闭。')


def status():
    if not configured():
        print('FRP：未配置')
        return
    active = loaded()
    try:
        current = json.loads((RUNTIME / 'status.json').read_text())
    except (OSError, ValueError):
        current = {}
    fresh = active and time.time() - current.get('updated', 0) < 25
    print('FRP 守护：' + ('运行中' if active else '已关闭'))
    print('API 监听：' + ('127.0.0.1:8080 正常' if fresh and current.get('listener') else '未就绪'))
    print('隧道注册：' + ('正常' if fresh and current.get('registered') else '未连接'))
    print('公网 API：https://' + settings()['domain'] + '/v1')
    print('仅开放 API；日志：' + str(LOG))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['start', 'stop', 'status', 'monitor'])
    action = parser.parse_args().action
    if action == 'monitor':
        monitor()
        return
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / 'tunnel-control.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        {'start': start, 'stop': stop, 'status': status}[action]()


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
