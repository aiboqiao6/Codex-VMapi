"""Install the 24-hour error fixes without restarting services or clients."""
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
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/error-fix-20261118/update')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--files-only', action='store_true', help='Skip live protocol conversion activation')
    args = parser.parse_args()
    bundle = args.bundle.resolve()
    manifest = json.loads((bundle / 'release.json').read_text())
    if (manifest.get('schema') != 3 or manifest.get('installation_mode') != 'files_only'
            or helper.checksum(bundle / 'release.tar') != manifest.get('sha256')
            or helper.checksum(bundle / 'replace-files.py') != manifest.get('wrapper_sha256')
            or helper.checksum(bundle / 'file-installer.py') != manifest['files'].get('scripts/host/replace-all-files.py')):
        raise RuntimeError('Error update checksum mismatch')
    if sys.platform == 'darwin':
        lima = shutil.which('limactl') or '/opt/homebrew/bin/limactl'
        rows = helper.checked([lima, 'list', '--json'], '读取宿主机状态', capture=True, timeout=30)
        if not any(json.loads(line).get('name') == helper.INSTANCE and json.loads(line).get('status') == 'Running'
                   for line in rows.splitlines() if line.strip()):
            raise RuntimeError('Host is not running; no automatic startup')
        shell = [lima, 'shell', '--workdir', '/', helper.INSTANCE]
        remote = helper.checked([*shell, 'mktemp', '-d', '/tmp/vm2api-errors-XXXXXXXXXX'],
                                '准备暂存目录', capture=True, timeout=30)
        if not re.fullmatch('/tmp/vm2api-errors-[A-Za-z0-9]{10}', remote):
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
    if not args.check and not args.files_only:
        script = str(args.target / 'scripts/host/enable-chat-conversion.py')
        command = ([*shell, 'sudo', '-n', 'python3', script] if sys.platform == 'darwin'
                   else [sys.executable, script])
        helper.checked([*command, '--target', str(args.target)], '恢复已允许接口的转换（文件已安装）', timeout=60)
    print('检查完成，未替换文件或修改设置。' if args.check else
          '文件已安装，未重启任何进程。转换设置已热更新（除非指定 --files-only）；网关及账号新代码在之后正常重载时生效。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print('错误修复更新未完成：' + str(error), file=sys.stderr)
        sys.exit(1)
