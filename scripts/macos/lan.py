"""LAN-only lifecycle for an independent SSH forward into the existing Lima VM."""
import argparse
import fcntl
import json
import os
import plistlib
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

STATE = Path.home() / 'Library/Application Support/vm2api'
PLIST = STATE / 'lan.plist'
LOG = STATE / 'logs/lan.log'
LABEL = 'com.vm2api.macos.lan'
DOMAIN = 'gui/' + str(os.getuid())
JOB = DOMAIN + '/' + LABEL
PORT = 18787


def command(args, check=True):
    result = subprocess.run(args, capture_output=True, text=True, timeout=20)
    if check and result.returncode:
        raise RuntimeError('LAN command failed (exit=%s): %s; see %s' %
                           (result.returncode, args[0], LOG))
    return result


def loaded():
    return command(['/bin/launchctl', 'print', JOB], check=False).returncode == 0


def launchd_config():
    return {
        'Label': LABEL,
        'ProgramArguments': [
            '/usr/bin/ssh', '-F', str(Path.home() / '.lima/vm2api/ssh.config'),
            '-N', '-T', '-S', 'none',
            '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
            '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
            '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
            '-o', 'ConnectTimeout=10',
            '-L', '0.0.0.0:18787:127.0.0.1:8787', 'lima-vm2api',
        ],
        'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 10,
        'StandardOutPath': str(LOG), 'StandardErrorPath': str(LOG),
    }


def port_free():
    with socket.socket() as probe:
        try:
            probe.bind(('0.0.0.0', PORT))
            return True
        except OSError:
            return False


def ready():
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open('http://127.0.0.1:18787/health', timeout=2) as response:
            data = json.load(response)
            return response.status == 200 and data.get('status') == 'ok' and data.get('service') == 'vm2api'
    except (OSError, ValueError, AttributeError):
        return False


def addresses():
    # Report all assigned non-loopback IPv4 addresses, including Ethernet.
    result = subprocess.run(['/sbin/ifconfig'], capture_output=True, text=True, timeout=5)
    if result.returncode:
        return []
    return list(dict.fromkeys(
        parts[1] for line in result.stdout.splitlines()
        if len(parts := line.split()) >= 2 and parts[0] == 'inet'
        and not parts[1].startswith(('127.', '169.254.', '198.18.', '198.19.'))
    ))


def print_urls():
    ips = addresses() or ['<Mac 的局域网 IP>']
    for ip in ips:
        print('局域网面板：http://%s:%s/console' % (ip, PORT))
        print('局域网 API：http://%s:%s/v1' % (ip, PORT))


def start():
    if not loaded():
        if not port_free():
            raise RuntimeError('局域网端口 18787 已被其它程序占用，未替换该监听')
        LOG.parent.mkdir(parents=True, exist_ok=True)
        # Keep an existing job intact until the replacement plist is complete.
        temporary = PLIST.with_suffix('.plist.new')
        with temporary.open('wb') as output:
            plistlib.dump(launchd_config(), output)
        temporary.chmod(0o600)
        temporary.replace(PLIST)
        command(['/bin/launchctl', 'bootstrap', DOMAIN, str(PLIST)])
    for _ in range(12):
        if ready():
            print_urls()
            print('局域网转发已就绪，SSH 断线由 launchd 自动重连；日志：' + str(LOG))
            return
        time.sleep(1)
    raise RuntimeError('局域网转发未就绪，守护继续重连；请查看 ' + str(LOG))


def stop():
    if loaded():
        command(['/bin/launchctl', 'bootout', JOB])
    print('局域网 18787 转发已关闭。')


def status():
    print('局域网转发守护：' + ('运行中' if loaded() else '已关闭'))
    print('局域网入口健康：' + ('正常' if ready() else '未就绪'))
    print_urls()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['start', 'stop', 'status'])
    action = parser.parse_args().action
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / 'lan-control.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        {'start': start, 'stop': stop, 'status': status}[action]()


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
