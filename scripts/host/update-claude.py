"""Install prepared Claude files and a new image without restarting the gateway or any container."""
import argparse
import importlib.util
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, default=ROOT / '.runtime/file-update-20261108-claude-docker')
    parser.add_argument('--image-bundle', type=Path, default=ROOT / '.runtime/claude-environment-20261108')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location('claude_image', ROOT / 'scripts/host/install-claude-environment.py')
    image = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(image)
    image.metadata(args.image_bundle, args.check)
    for name, bundle in [('update-all.py', args.bundle), ('install-claude-environment.py', args.image_bundle)]:
        command = [sys.executable, str(ROOT / 'scripts/host' / name), '--bundle', str(bundle), '--target', str(args.target)]
        if args.check:
            command.append('--check')
        subprocess.run(command, check=True)
    print('检查完成；未替换文件、未加载镜像。' if args.check else '文件和 Claude 镜像安装完成。后端新增功能待后续加载；本脚本没有重启网关或任何容器。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print('Claude 更新未完成：' + str(error), file=sys.stderr)
        sys.exit(1)
