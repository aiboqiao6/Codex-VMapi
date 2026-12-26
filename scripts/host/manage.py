"""Manage only the independent native Linux controller and its account containers."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
VM_NAME = 'codex-vmapi'
UNIT = 'codex-vmapi.service'
LOOPBACK_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
GIB = 1024 ** 3
START_TIMEOUT = 600
ELASTIC = ROOT / '.runtime/lima-elastic'
AGENT = ELASTIC / 'bin/limactl'
CAPACITY_PROBE = """
import json, re, shutil
from pathlib import Path
root = Path('/opt/codex-vmapi')
release = json.loads((root / '.runtime/native-client-release.json').read_text())['id']
if not re.fullmatch('[0-9a-f]{64}', release):
    raise ValueError('invalid release')
missing = sum(not (p / release).is_dir() for p in (root/'vms').glob('*/cli-home/.kin/official-codex'))
available = next(int(line.split()[1])*1024 for line in Path('/proc/meminfo').read_text().splitlines()
                 if line.startswith('MemAvailable:'))
oom = next(int(line.split()[1]) for line in Path('/proc/vmstat').read_text().splitlines()
           if line.startswith('oom_kill '))
print(json.dumps(dict(free=shutil.disk_usage(root).free, missing=missing, available=available, oom=oom)))
"""


def capacity_sample():
    try:
        result = run(['limactl', 'shell', VM_NAME, 'sudo', '-n', 'python3', '-c', CAPACITY_PROBE],
                     capture=True, timeout=15)
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print('无法读取资源状态，跳过自动扩容：' + type(error).__name__, file=sys.stderr)
        return None


def growth_flags(vm, sample, host_free, host_memory):
    """Reserve room for the next offline CLI rollout and leave macOS headroom."""
    if not isinstance(vm, dict) or vm.get('name') != VM_NAME or vm.get('status') != 'Stopped':
        return []
    if not isinstance(sample, dict) or not all(type(sample.get(k)) is int and sample[k] >= 0
                                              for k in ('free', 'available', 'missing', 'oom')):
        return []
    if not all(type(n) is int and n > 0 for n in (vm.get('disk'), vm.get('memory'), host_free, host_memory)):
        return []
    flags = []
    disk, memory = vm['disk'] / GIB, vm['memory'] / GIB
    if sample['free'] < (8 + sample['missing'] * 0.5) * GIB and disk < 384:
        target = min(384, int(disk) + 32)
        if host_free >= (target - disk + 64) * GIB:
            flags.append(f'--disk={target}')
    ceiling = min(24, host_memory // GIB - 8)
    if (sample['available'] < 1.5 * GIB or sample['oom']) and memory < ceiling:
        flags.append(f'--memory={min(ceiling, int(memory) + 4)}')
    return flags


def instance():
    rows = run(['limactl', 'list', '--json'], capture=True).stdout
    return next((row for row in map(json.loads, filter(str.strip, rows.splitlines()))
                 if row.get('name') == VM_NAME), None)


def capacity_flags(vm, sample):
    if not vm or not sample or sys.platform != 'darwin':
        return []
    memory = int(run(['sysctl', '-n', 'hw.memsize'], capture=True).stdout)
    return growth_flags(vm, sample, shutil.disk_usage(vm['dir']).free, memory)


def grow_stopped(sample):
    flags = capacity_flags(instance(), sample)
    if flags:
        print('自动扩容：' + ' '.join(flags), flush=True)
        run(['limactl', 'edit', '--tty=false', *flags, VM_NAME])


def elastic_agent():
    if not (ELASTIC / 'enabled').is_file() or os.environ.get('VM2API_STOCK_LIMA') == '1':
        return None
    try:
        if (not AGENT.is_file() or AGENT.is_symlink() or not os.access(AGENT, os.X_OK)
                or not (ELASTIC / 'share/lima/lima-guestagent.Linux-aarch64.gz').is_file()
                or (ELASTIC / 'limactl.sha256').read_text().strip() != hashlib.sha256(AGENT.read_bytes()).hexdigest()
                or run(['limactl', '--version'], capture=True).stdout.strip() != 'limactl version 2.2.0'):
            raise ValueError('private Lima build or version mismatch')
        run(['codesign', '--verify', '--strict', str(AGENT)], capture=True, timeout=15)
        return str(AGENT)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'动态内存启动器校验失败，改用原版 Lima：{error}', file=sys.stderr)
        return None


def start_guest(target):
    if not target or target.get('name') != VM_NAME or target.get('status') != 'Stopped':
        return
    agent = elastic_agent() if target.get('vmType') == 'vz' else None
    boot = ['start', '--tty=false', VM_NAME]
    if agent:
        previous = target['memory'] / GIB
        limit = min(24, int(run(['sysctl', '-n', 'hw.memsize'], capture=True).stdout) // GIB - 8)
        if 8 <= previous <= limit and previous.is_integer():
            if previous != limit:
                run(['limactl', 'edit', '--tty=false', f'--memory={limit}', VM_NAME])
            try:
                run([agent, *boot], timeout=600)
                return
            except (OSError, subprocess.SubprocessError):
                # A timed-out boot may already be serving work. Never stop a live VM.
                live = instance()
                if not live or live.get('status') != 'Stopped':
                    raise
                print('动态启动失败，恢复原配置并使用系统 Lima。', file=sys.stderr)
                if previous != limit:
                    run(['limactl', 'edit', '--tty=false', f'--memory={int(previous)}', VM_NAME])
    run(['limactl', *boot], timeout=600)


def print_memory_status():
    try:
        vm = instance()
        if not vm or vm.get('status') != 'Running':
            return
        pid = int(vm['hostAgentPID'])
        process = run(['ps', '-p', str(pid), '-o', 'comm='], capture=True).stdout.strip()
        if process != str(AGENT):
            print('内存模式：系统 Lima（固定上限）')
            return
        counters = run(['limactl', 'shell', VM_NAME, 'cat', '/proc/vmstat', '/proc/meminfo'],
                       capture=True, timeout=8).stdout.splitlines()
        fields = {k: int(v) for k, v, *_ in map(str.split, counters)
                  if k in ('balloon_inflate', 'balloon_deflate', 'MemAvailable:')}
        returned = (fields['balloon_inflate'] - fields['balloon_deflate']) / 262144
        print(f"动态内存：上限 {vm['memory']/GIB:.0f} GiB，气球回收 {returned:.2f} GiB，"
              f"Linux 可用 {fields['MemAvailable:']/1048576:.2f} GiB")
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError):
        print('暂无法获取动态内存状态', file=sys.stderr)


def service_command(action):
    if action not in {'start', 'stop', 'status', 'logs'}:
        raise ValueError('Unsupported host action')
    head = ['limactl', 'shell', VM_NAME, 'sudo']
    if action == 'logs':
        return head + ['journalctl', '-u', UNIT, '-n', '60', '-f', '--no-pager', '-o', 'cat']
    return head + ['systemctl', action, UNIT]


def is_our_health(data, namespace):
    caps = data.get('capabilities', {})
    return (data.get('status') == 'ok' and caps.get('host_platform') == 'linux'
            and caps.get('controller') == 'host' and caps.get('deployment_id') == namespace)


def run(args, timeout=180, capture=False):
    return subprocess.run(args, cwd=ROOT, check=True, timeout=timeout,
                          stdout=subprocess.PIPE if capture else None,
                          stderr=subprocess.PIPE if capture else None, text=True)


def get_health(port, path='/health'):
    try:
        response = LOOPBACK_HTTP.open(f'http://127.0.0.1:{port}{path}', timeout=3)
    except urllib.error.HTTPError as error:
        response = error
    except OSError:
        return 0, {}
    with response:
        try:
            data = json.load(response)
        except (OSError, ValueError):
            data = {}
        return response.code, data if isinstance(data, dict) else {}


def print_account_readiness(port):
    status, data = get_health(port, '/health/ready')
    accounts = data.get('accounts')
    if isinstance(accounts, list) and all(isinstance(account, dict) for account in accounts):
        ready = sum(account.get('ready') is True for account in accounts)
        if status == 200:
            print(f'账号内核：{ready}/{len(accounts)} 就绪', flush=True)
            return
        if status == 503:
            print(f'账号内核：{ready}/{len(accounts)} 就绪，详情见状态页或 logs.command', flush=True)
            return
    print('账号内核：' + ('就绪' if status == 200 else '暂无法读取就绪状态'), flush=True)


def config():
    profile = json.loads((ROOT / '.runtime/host-deployment.json').read_text())
    if profile.get('namespace') != 'codex-vmapi' or profile.get('controller') != 'host':
        raise RuntimeError('Unexpected deployment identity; no service was changed')
    return profile


def stop_preview():
    pidfile = ROOT / '.runtime/host-control.pid'
    if not pidfile.exists():
        return
    # The existing helper verifies command + cwd before sending a signal.
    node = run(['sh', '-c', 'command -v node'], capture=True).stdout.strip()
    run([node, str(ROOT / 'scripts/host-control.mjs'), 'stop'])


def start(profile, follow):
    port = profile.get('port', 8791)
    target = instance()
    if target is None:
        raise RuntimeError('Run start.command or start.cmd once to prepare the isolated environment')
    cold = target.get('status') == 'Stopped'
    if cold:
        start_guest(target)
    elif target.get('status') != 'Running':
        raise RuntimeError('Lima 实例状态异常，请先检查 limactl list')
    pending = '/opt/codex-vmapi/.runtime/pending-update'
    exists = subprocess.run(['limactl', 'shell', VM_NAME, 'sudo', 'test', '-f', pending + '/release.json'],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if exists.returncode == 0:
        run(['limactl', 'shell', VM_NAME, 'sudo', 'python3', pending + '/apply-pending.py'], timeout=300)
    if cold:
        # Only cycle an empty VM started by this invocation, never a live controller.
        sample = capacity_sample()
        # Plan against the original stopped configuration; grow_stopped()
        # independently checks the actual state and updated limits before editing.
        if capacity_flags(target, sample):
            idle = subprocess.run(['limactl', 'shell', VM_NAME, 'sudo', '-n', 'sh', '-ec',
                'test "$(systemctl show -p ActiveState --value codex-vmapi)" = inactive; '
                'ids=$(docker ps -q); test -z "$ids"'], timeout=15)
            if idle.returncode == 0:
                run(['limactl', 'stop', VM_NAME], timeout=180)
                grow_stopped(sample)
                start_guest(instance())
    status, data = get_health(port)
    if status == 200 and not is_our_health(data, profile['namespace']):
        stop_preview()
    run(service_command('start'))
    started = time.monotonic()
    next_report = started + 30
    while (now := time.monotonic()) < started + START_TIMEOUT:
        status, data = get_health(port)
        if status == 200 and is_our_health(data, profile['namespace']):
            print('\nCodex-VMapi\n' + '─' * 48, flush=True)
            print(f'控制台：http://127.0.0.1:{port}/console', flush=True)
            print_account_readiness(port)
            if follow:
                subprocess.run(service_command('logs'), cwd=ROOT, check=False)
            return
        if now >= next_report:
            print('正在逐个恢复账号，等待控制台就绪…', flush=True)
            next_report += 30
        time.sleep(1)
    raise RuntimeError(f'{START_TIMEOUT} 秒内未检测到本部署的控制台，请查看 logs.command')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['start', 'stop', 'status', 'logs'])
    parser.add_argument('--no-follow', action='store_true')
    parser.add_argument('--keep-vm', action='store_true')
    args = parser.parse_args()
    profile = config()
    if args.action == 'start':
        start(profile, not args.no_follow)
    elif args.action == 'stop':
        sample = capacity_sample() if not args.keep_vm else None
        run(['limactl', 'shell', VM_NAME, 'sudo', 'touch', '/opt/codex-vmapi/.runtime/stop-accounts.request'])
        run(service_command('stop'), timeout=300)
        run(['limactl', 'shell', VM_NAME, 'sudo', '/opt/codex-vmapi/node/bin/node',
             '/opt/codex-vmapi/scripts/stop-host-accounts.mjs', '--if-requested'])
        if not args.keep_vm:
            run(['limactl', 'stop', VM_NAME], timeout=180)
            if sample:
                grow_stopped(sample)
        print('副本控制台、账号客户端已关闭；原 vm2api 环境未操作。')
    elif args.action == 'status':
        port = profile.get('port', 8791)
        status, data = get_health(port)
        healthy = status == 200 and is_our_health(data, profile['namespace'])
        print('Codex 宿主机版：' + ('运行中' if healthy else '未运行'))
        print(f'控制台：http://127.0.0.1:{port}/console')
        if healthy:
            print_account_readiness(port)
        print_memory_status()
    else:
        subprocess.run(service_command('logs'), cwd=ROOT, check=False)


if __name__ == '__main__':
    # Retain the legacy Python entry point without implicitly starting a guest.
    if sys.platform == 'win32':
        if len(sys.argv) != 2 or sys.argv[1] not in ('start', 'stop', 'status', 'logs', 'password'):
            raise SystemExit('Use start.cmd [start|stop|status|logs|password]')
        raise SystemExit(subprocess.call(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass',
                                         '-File', str(ROOT / 'windows.ps1'), sys.argv[1]]))
    os.execv('/bin/bash', ['bash', str(ROOT / 'start.sh'), *(sys.argv[1:] or ['--help'])])
