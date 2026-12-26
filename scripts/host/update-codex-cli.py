"""Launch the official CLI files-only update from macOS without restarting live clients."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
INSTANCE = 'codex-vmapi'


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts/host' / filename)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


HELPERS = module('files_launcher', 'update-all.py')
PREPARE = module('prepare_cli', 'prepare-codex-cli-update.py')


def validate(bundle, version=None, expected=None):
    version = version or PREPARE.VERSION
    expected = expected or PREPARE.PACKAGE_SHA256
    manifest = json.loads((bundle / 'release.json').read_text())
    sha = manifest.get('sha256', '')
    if (manifest.get('schema') != 3 or manifest.get('installation_mode') != 'files_only'
            or manifest.get('upstream_version') != version
            or manifest.get('official_package_sha256') != expected
            or not re.fullmatch('[a-f0-9]{64}', sha)
            or HELPERS.checksum(bundle / 'release.tar') != sha):
        raise RuntimeError('官方 CLI 更新包校验失败')
    if HELPERS.checksum(bundle / 'replace-files.py') != hashlib.sha256(PREPARE.INSTALLER.encode()).hexdigest():
        raise RuntimeError('CLI 安装入口校验失败')
    if HELPERS.checksum(bundle / 'file-installer.py') not in {HELPERS.checksum(ROOT / 'scripts/host/replace-all-files.py'),
            '8df13fe5fa586d1cfc39491453cda4aad560470aa0fcbc5ee7132a40cd0ac8cd'}:
        raise RuntimeError('文件安装器校验失败')


ASSET = 'codex-package-aarch64-unknown-linux-musl.tar.zst'
RELEASES = 'https://api.github.com/repos/openai/codex/releases/latest'


def stable_asset(release):
    tag = release.get('tag_name', '')
    if release.get('draft') or release.get('prerelease') or not re.fullmatch(r'rust-v[0-9]+[.][0-9]+[.][0-9]+', tag):
        raise ValueError('未找到官方稳定版')
    url = f'https://github.com/openai/codex/releases/download/{tag}/{ASSET}'
    assets = [a for a in release.get('assets', []) if a.get('name') == ASSET and a.get('browser_download_url') == url]
    if len(assets) != 1:
        raise ValueError('缺少官方 Linux ARM64 完整包')
    sha = assets[0].get('digest') or ''
    size = assets[0].get('size')
    if not re.fullmatch('sha256:[a-f0-9]{64}', sha) or not isinstance(size, int) or not 0 < size <= 1024**3:
        raise ValueError('缺少有效的官方 SHA-256 或包大小')
    return tag[6:], url, sha[7:], size


def latest(args):
    record = args.target / '.runtime/native-client-release.json'
    if sys.platform == 'darwin':
        shell = ['limactl', 'shell', '--workdir', '/', INSTANCE]
        current = HELPERS.checked([*shell, 'sudo', '-n', 'cat', str(record)], '读取发布记录', timeout=30, capture=True)
        arch = HELPERS.checked([*shell, 'uname', '-m'], '检查架构', timeout=30, capture=True)
    else:
        import platform
        arch, current = platform.machine(), record.read_text()
    if arch != 'aarch64':
        raise ValueError('当前更新器仅支持 Linux ARM64')
    installed = json.loads(current)['upstream_version']
    if not re.fullmatch(r'[0-9]+[.][0-9]+[.][0-9]+', installed):
        raise ValueError('本机发布记录无效')
    with urllib.request.urlopen(RELEASES, timeout=20) as response:
        version, url, expected, size = stable_asset(json.loads(response.read(8 * 1024**2)))
    print(f'已安装 {installed}，官方稳定版 {version}', flush=True)
    if tuple(map(int, installed.split('.'))) >= tuple(map(int, version.split('.'))):
        print('无需更新，保留当前版本。')
        return
    with tempfile.TemporaryDirectory(prefix='codex-official-') as temp:
        directory = Path(temp)
        previous = directory / 'current.json'
        previous.write_text(current)
        package = directory / ASSET
        subprocess.run(['curl', '-q', '--proto', '=https', '--proto-redir', '=https', '--fail', '--location',
                        '--max-time', '600', '--retry', '2', '--max-filesize', str(size), '--output', str(package), url],
                       check=True, timeout=1900)
        if package.stat().st_size != size:
            raise RuntimeError('下载不完整')
        bundle = directory / 'update'
        PREPARE.prepare(ROOT, package, bundle, version, expected, previous_release=previous)
        install(args, bundle, version, expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--bundle', type=Path, default=ROOT / '.runtime' / f'codex-cli-{PREPARE.VERSION}' / 'update')
    mode.add_argument('--latest', action='store_true', help='下载并校验官方稳定版')
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    if args.latest:
        return latest(args)
    install(args, args.bundle.resolve(), PREPARE.VERSION, PREPARE.PACKAGE_SHA256)


def install(args, bundle, version, expected):
    validate(bundle, version, expected)
    checked = HELPERS.checked
    print('官方 CLI 完整包校验通过。保留现有连接，不重启网关或容器。', flush=True)
    if sys.platform == 'darwin':
        lima = shutil.which('limactl') or next((str(p) for p in [
            Path('/opt/homebrew/bin/limactl'), Path('/usr/local/bin/limactl')] if p.is_file()), None)
        if not lima:
            raise RuntimeError('找不到 limactl')
        rows = checked([lima, 'list', '--json'], '读取宿主机状态', timeout=30, capture=True)
        instances = [json.loads(line) for line in rows.splitlines() if line.strip()]
        instance = next((row for row in instances if row.get('name') == INSTANCE), None)
        if not instance or instance.get('status') != 'Running':
            raise RuntimeError('宿主机未运行；本脚本不会自动启动它')
        shell = [lima, 'shell', '--workdir', '/', INSTANCE]
        remote = checked([*shell, 'mktemp', '-d', '/tmp/vm2api-codex-cli-XXXXXXXXXX'],
                         '准备暂存目录', timeout=30, capture=True)
        if not re.fullmatch('/tmp/vm2api-codex-cli-[A-Za-z0-9]{10}', remote):
            raise RuntimeError('无法安全创建暂存目录')
        checked([lima, 'copy', *[str(bundle / name) for name in
                ['release.tar', 'release.json', 'replace-files.py', 'file-installer.py']],
                INSTANCE + ':' + remote + '/'], '复制更新包', timeout=600)
        command = [*shell, 'sudo', '-n', 'python3', remote + '/replace-files.py',
                   '--bundle', remote, '--target', str(args.target)]
    else:
        command = [sys.executable, str(bundle / 'replace-files.py'),
                   '--bundle', str(bundle), '--target', str(args.target)]
    if args.check:
        command.append('--check')
    checked(command, '校验更新包' if args.check else '安装官方 CLI', timeout=600)
    print('检查完成，未替换文件。' if args.check else
          f'官方 CLI {version} 已就绪。现有会话继续运行，账号下次正常启动加载新版。', flush=True)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print('CLI 更新未完成：' + str(error), file=sys.stderr)
        sys.exit(1)
