"""Run the narrow, verified BPS permission repair without restarting anything."""
import argparse
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--vm-id')
    parser.add_argument('--target', default='/opt/codex-vmapi')
    args = parser.parse_args()
    script = ROOT/'scripts/host/repair-bps-permissions.py'
    if sys.platform == 'darwin':
        lima = shutil.which('limactl')
        if not lima and Path('/opt/homebrew/bin/limactl').is_file():
            lima = '/opt/homebrew/bin/limactl'
        if not lima:
            raise RuntimeError('找不到 limactl；可在 Linux 中运行 repair-bps-permissions.py')
        command = [lima, 'shell', '--workdir', '/', 'codex-vmapi',
                   'sudo', '-n', 'python3', '-c', script.read_text()]
    else:
        command = [sys.executable, str(script)]
    command += ['--target', args.target]
    if args.check:
        command.append('--check')
    if args.vm_id:
        command += ['--vm-id', args.vm_id]
    result = subprocess.run(command, capture_output=True, text=True, timeout=60)
    if result.stdout:
        print(result.stdout, end='')
    if result.returncode:
        raise RuntimeError('修复未完成（退出码 ' + str(result.returncode) + '）：' + result.stderr.strip())
    print('仅检查完成，未修改权限。' if args.check else
          'BPS 运行目录权限已就绪。未重启网关或容器，未调用账号登录或推理接口。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
