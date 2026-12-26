"""Install the model catalog update and activate 6.2 without restarting live connections."""
import argparse
import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('files_launcher', ROOT / 'scripts/host/update-all.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/model-catalog-update-20261118')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--files-only', action='store_true', help='Skip live 6.2 activation')
    args = parser.parse_args()
    original = sys.argv
    try:
        sys.argv = [original[0], '--bundle', str(args.bundle), '--target', str(args.target)]
        if args.check:
            sys.argv.append('--check')
        helper.main()
    finally:
        sys.argv = original
    if args.check:
        print('检查完成，未修改生产文件或模型策略。')
        return
    if not args.files_only:
        script = str(args.target / 'scripts/host/enable-current-models.py')
        if sys.platform == 'darwin':
            lima = shutil.which('limactl') or '/opt/homebrew/bin/limactl'
            command = [lima, 'shell', '--workdir', '/', helper.INSTANCE, 'sudo', '-n',
                       'python3', script, '--target', str(args.target)]
        else:
            command = [sys.executable, script, '--target', str(args.target)]
        helper.checked(command, '启用并验证 6.2（文件已安装，不重启）', timeout=90)
    print('文件已安装，未重启网关或账号。自动发布逻辑在网关下次正常重载后生效；之后启动 5 秒同步，每 6 小时同步。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print('更新未完成：' + str(error), file=sys.stderr)
        sys.exit(1)
