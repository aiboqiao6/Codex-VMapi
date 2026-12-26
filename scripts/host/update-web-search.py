"""Install a verified bridge update without controlling services or live clients."""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('files_launcher', ROOT / 'scripts/host/update-all.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/web-search-update-20261118')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    bundle = args.bundle.resolve()
    manifest = json.loads((bundle / 'release.json').read_text())
    if (manifest.get('schema') != 3 or manifest.get('installation_mode') != 'files_only'
            or helper.checksum(bundle / 'release.tar') != manifest.get('sha256')
            or helper.checksum(bundle / 'replace-files.py') != manifest.get('wrapper_sha256')
            or helper.checksum(bundle / 'file-installer.py') != manifest['files'].get('scripts/host/replace-all-files.py')):
        raise RuntimeError('Web search update checksum mismatch')
    if sys.platform == 'darwin':
        lima = shutil.which('limactl') or '/opt/homebrew/bin/limactl'
        rows = helper.checked([lima, 'list', '--json'], '读取宿主机状态', capture=True, timeout=30)
        if not any(json.loads(line).get('name') == helper.INSTANCE and json.loads(line).get('status') == 'Running'
                   for line in rows.splitlines() if line.strip()):
            raise RuntimeError('Host is not running; no automatic startup')
        shell = [lima, 'shell', '--workdir', '/', helper.INSTANCE]
        remote = helper.checked([*shell, 'mktemp', '-d', '/tmp/vm2api-search-XXXXXXXXXX'],
                                '准备暂存目录', capture=True, timeout=30)
        if not re.fullmatch('/tmp/vm2api-search-[A-Za-z0-9]{10}', remote):
            raise RuntimeError('Invalid temporary directory')
        helper.checked([lima, 'copy', *[str(bundle / name) for name in
                       ['release.tar', 'release.json', 'replace-files.py', 'file-installer.py']],
                        helper.INSTANCE + ':' + remote + '/'], '复制更新包')
        command = [*shell, 'sudo', '-n', 'python3', remote + '/replace-files.py',
                   '--bundle', remote, '--target', str(args.target)]
    else:
        command = [sys.executable, str(bundle / 'replace-files.py'), '--bundle', str(bundle), '--target', str(args.target)]
    if args.check:
        command.append('--check')
    helper.checked(command, '检查更新包' if args.check else '备份并替换文件', timeout=120)
    print('检查完成，未替换文件。' if args.check else
          '文件已更新，现有连接继续运行。账号下次正常停止、启动时加载搜索兼容修复；本脚本不安排重启。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print('搜索兼容更新未完成：' + str(error), file=sys.stderr)
        sys.exit(1)
