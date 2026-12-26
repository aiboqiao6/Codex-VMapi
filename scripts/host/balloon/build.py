"""Build an opt-in private Lima 2.2.0 host agent. Never change Homebrew files."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[2] / '.runtime/lima-elastic'
SHA = 'cdba3804df7d8c00a2af674a3fe0b24c19673a0e846e5f75ac9badf227ce52f5'
VERSION = '2.2.0'


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def build():
    cli = shutil.which('limactl')
    if not cli or sys.platform != 'darwin':
        raise RuntimeError('需要 macOS 和 Homebrew Lima')
    version = run(cli, '--version', capture_output=True, text=True).stdout.strip()
    if version != 'limactl version ' + VERSION:
        raise RuntimeError('请先核对系统 Lima 版本：' + version)
    prefix = Path(cli).resolve().parents[1]
    OUT.mkdir(parents=True, exist_ok=True)
    archive = OUT / 'lima.tar.gz'
    if not archive.exists():
        run('curl', '-fsSL', '--retry', '2', '--max-time', '180', '-o', archive,
            'https://codeload.github.com/lima-vm/lima/tar.gz/refs/tags/v' + VERSION)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA:
        raise RuntimeError('Lima 源码包校验失败')
    run('tar', '-xzf', archive, '-C', OUT)
    source = OUT / ('lima-' + VERSION)
    package = source / 'pkg/driver/vz'
    vm = package / 'vm_darwin.go'
    original = vm.read_text()
    hook = 'logrus.Info("[VZ] - vm state change: running")'
    if original.count(hook) != 1:
        raise RuntimeError('Lima VZ 启动入口不符')
    patched = OUT / 'vm_darwin.go'
    patched.write_text(original.replace(hook, hook + '\n\t\t\t\t\tgo runElastic(ctx, inst, machine)'))
    overlay = OUT / 'overlay.json'
    files = {str(package / p.name): str(p) for p in HERE.glob('*.go')}
    overlay.write_text(json.dumps({'Replace': {**files, str(vm): str(patched)}}))
    run('go', 'test', 'elastic.go', 'elastic_test.go', cwd=HERE)
    (OUT / 'bin').mkdir(exist_ok=True)
    for name in ('share', 'libexec'):
        link = OUT / name
        if not link.exists():
            link.symlink_to(prefix / name, target_is_directory=True)
        if link.resolve() != prefix / name:
            raise RuntimeError('Lima 支持文件版本不一致')
    staged = OUT / 'bin/limactl.new'
    run('go', 'build', '-p', '4', '-mod=readonly', '-overlay', overlay, '-ldflags',
        '-s -w -X github.com/lima-vm/lima/v2/pkg/version.Version=' + VERSION,
        '-o', staged, './cmd/limactl', cwd=source)
    run('codesign', '-f', '--entitlements', 'vz.entitlements', '-s', '-', staged, cwd=source)
    run('codesign', '--verify', '--strict', staged)
    run(staged, '--version')
    staged.replace(OUT / 'bin/limactl')
    digest = hashlib.sha256((OUT / 'bin/limactl').read_bytes()).hexdigest()
    (OUT / 'limactl.sha256').write_text(digest + '\n')


if __name__ == '__main__':
    try:
        build()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit('动态启动器构建失败：' + str(error))
