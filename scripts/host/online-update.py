"""Build and install Codex-VMapi gateway releases from an explicitly trusted Git repository."""
import argparse
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
PREFIX = 'codex-vmapi-v'
VERSION = re.compile(r'(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}')
REQUIRED = {'VERSION', 'LICENSE', 'web/LICENSE', 'CHANGELOG.md', 'src/server.mjs',
            'web/dist/index.html', 'scripts/host/online-update.py', 'scripts/host/replace-all-files.py'}
BRIDGES = ('codex-native-server.mjs', 'codex-app-server-rpc.mjs',
           'codex-app-server-host.mjs', 'codex-app-server-contract.mjs')
SPEC = importlib.util.spec_from_file_location('installer', ROOT/'scripts/host/replace-all-files.py')
installer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(installer)


def version_key(value):
    if not isinstance(value, str) or not VERSION.fullmatch(value):
        raise ValueError('版本号格式错误')
    return tuple(map(int, value.split('.')))


def allowed(name):
    return name in REQUIRED or name.startswith(('src/lib/', 'web/dist/', 'scripts/'))


def pack(root, destination):
    version = (root/'VERSION').read_text().strip()
    version_key(version)
    files = set(REQUIRED)
    for folder in ('src/lib', 'web/dist', 'scripts'):
        for file in (root/folder).rglob('*'):
            if file.is_symlink():
                raise ValueError('发布目录不能含符号链接')
            if file.is_file() and not any(part.startswith('.') or part == '__pycache__'
                                          for part in file.relative_to(root).parts):
                if (folder == 'web/dist' or file.suffix in {'.mjs', '.js', '.py', '.go', '.sh', '.json', '.sql'}
                        or (file.parent == root/'scripts/host' and file.name in
                            {'bundle-files.txt', 'bundle-web.txt', 'bundle-exclude.txt'})):
                    files.add(file.relative_to(root).as_posix())
    destination.mkdir(parents=True, exist_ok=False)
    sums = {}
    with tarfile.open(destination/'release.tar', 'w') as archive:
        for name in sorted(files):
            file = installer.target_path(root, name)
            data = file.read_bytes()
            info = tarfile.TarInfo(name)
            info.size, info.mode = len(data), file.stat().st_mode & 0o755
            archive.addfile(info, io.BytesIO(data))
            sums[name] = hashlib.sha256(data).hexdigest()
    manifest = dict(product='codex-vmapi', schema=3, version=version, files=sums,
                    lock_sha256=installer.digest(root/'package-lock.json'),
                    sha256=installer.digest(destination/'release.tar'))
    (destination/'release.json').write_text(json.dumps(manifest, indent=2)+'\n')
    installer.validate(root, destination)
    return {'tag': PREFIX + version, 'files': len(files), 'directory': str(destination)}


def repository(root):
    try:
        url = (root/'.runtime/update-repo').read_text().strip()
    except FileNotFoundError:
        return None
    parts = urlsplit(url)
    local = parts.scheme == 'file' and not parts.netloc and parts.path.startswith('/')
    remote = parts.scheme in ('ssh', 'https') and parts.hostname and parts.path.strip('/')
    if (not (local or remote) or parts.password or parts.query or parts.fragment or
            re.search(r'[\s\x00-\x1f]', url) or 'dofastted/vm2api' in url.lower()):
        raise ValueError('请配置独立的 Codex-VMapi 更新仓库')
    return url


def git(work, *args, timeout=20):
    # No inherited gateway credentials, implicit parent repository or interactive prompts.
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'SSH_AUTH_SOCK') if k in os.environ}
    env.update(GIT_TERMINAL_PROMPT='0', GIT_CEILING_DIRECTORIES=str(work.parent),
               GIT_SSH_COMMAND='ssh -oBatchMode=yes -oStrictHostKeyChecking=yes',
               GIT_ALLOW_PROTOCOL='file:https:ssh')
    result = subprocess.run(['git', '-c', 'fetch.fsckObjects=true', *args], cwd=work, env=env,
                            check=True, timeout=timeout, capture_output=True, stdin=subprocess.DEVNULL)
    return result.stdout


def check(root):
    installed = (root/'VERSION').read_text().strip()
    current = version_key(installed)
    url = repository(root)
    result = dict(installed=installed, check_status='disabled', update_available=False)
    if url is None:
        return result
    with tempfile.TemporaryDirectory() as tmp:
        refs = git(Path(tmp), 'ls-remote', '--refs', '--tags', url, 'refs/tags/'+PREFIX+'*')
    releases = {}
    for line in refs.decode().splitlines():
        oid, ref = line.split('\t')
        tag = ref.removeprefix('refs/tags/'+PREFIX)
        if VERSION.fullmatch(tag) and re.fullmatch('[0-9a-f]{40}(?:[0-9a-f]{24})?', oid):
            releases[tag] = oid
    if not releases:
        raise RuntimeError('更新仓库没有 Codex-VMapi 正式标签')
    latest = max(releases, key=version_key)
    return dict(result, latest=latest, revision=releases[latest], check_status='ok',
                update_available=version_key(latest) > current)


def sync_bridges(root, bundle, manifest):
    """Keep the local official package and advance its immutable bridge record together."""
    name = '.runtime/native-client-release.json'
    record = installer.target_path(root, name)
    if not record.exists():
        return
    native = json.loads(record.read_text())
    if native.get('schema') != 2 or set(native['bridge_files']) != set(BRIDGES):
        raise RuntimeError('官方客户端记录不兼容')
    files = manifest['files']
    new = {b: files['src/lib/transport/'+b] for b in BRIDGES}
    if any(installer.digest(root/'src/lib/transport'/b) != native['bridge_files'][b] for b in BRIDGES):
        raise RuntimeError('本机适配器与已安装记录不一致')
    if new == native['bridge_files']:
        return
    native['bridge_files'] = new
    native['id'] = hashlib.sha256(json.dumps([native['package_files'], new], sort_keys=True).encode()).hexdigest()
    data = (json.dumps(native, indent=2)+'\n').encode()
    with tarfile.open(bundle/'release.tar', 'a') as archive:
        info = tarfile.TarInfo(name)
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
    files[name] = hashlib.sha256(data).hexdigest()
    manifest['base_files'][name] = installer.digest(record)
    manifest['sha256'] = installer.digest(bundle/'release.tar')


def install(root, version, revision):
    version_key(version)
    if not (root/'.runtime/update-repo').is_file():
        raise RuntimeError('尚未配置更新源')
    with (root/'.runtime/online-update.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        status = check(root)
        if not status['update_available'] or (version, revision) != (status['latest'], status['revision']):
            raise RuntimeError('版本已变化或无需更新，请重新检查')
        with tempfile.TemporaryDirectory(dir=root/'.runtime') as tmp:
            bundle = Path(tmp)
            git(bundle, 'init', '--bare', '-q')
            git(bundle, 'fetch', '--no-tags', '--depth=1', repository(root),
                'refs/tags/'+PREFIX+version, timeout=120)
            if git(bundle, 'rev-parse', 'FETCH_HEAD').decode().strip() != revision:
                raise RuntimeError('标签已变化，请重新检查')
            for name, limit in [('release.json', 2**21), ('release.tar', 128*2**20)]:
                obj = revision + ':' + name
                if int(git(bundle, 'cat-file', '-s', obj)) > limit:
                    raise RuntimeError('更新包过大')
                (bundle/name).write_bytes(git(bundle, 'cat-file', 'blob', obj))
            manifest = json.loads((bundle/'release.json').read_text())
            if not isinstance(manifest, dict) or not isinstance(manifest.get('files'), dict):
                raise RuntimeError('更新清单格式不正确')
            files = manifest['files']
            if (manifest['product'] != 'codex-vmapi' or manifest['version'] != version or
                    not REQUIRED.issubset(files) or not all(allowed(n) for n in files) or
                    files['VERSION'] != hashlib.sha256((version+'\n').encode()).hexdigest() or
                    files['LICENSE'] != installer.digest(root/'LICENSE') or
                    files['web/LICENSE'] != installer.digest(root/'web/LICENSE') or
                    manifest['lock_sha256'] != installer.digest(root/'package-lock.json')):
                raise RuntimeError('发布包、依赖或许可证不匹配，请手动检查')
            if not tarfile.is_tarfile(bundle/'release.tar'):
                raise RuntimeError('更新包损坏')
            with tarfile.open(bundle/'release.tar', 'r:') as archive:
                if any(not m.isfile() or m.mode & 0o7000 for m in archive):
                    raise RuntimeError('更新包包含异常文件')
            installer.validate(root, bundle)
            manifest['base_files'] = {'VERSION': installer.digest(root/'VERSION')}
            sync_bridges(root, bundle, manifest)
            (bundle/'release.json').write_text(json.dumps(manifest))
            report = installer.replace(root, bundle)
            return dict(status, installed=version, update_available=False, replaced=report['replaced'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    args = parser.add_mutually_exclusive_group(required=True)
    args.add_argument('--check', action='store_true')
    args.add_argument('--pack', type=Path)
    args.add_argument('--install', nargs=2, metavar=('VERSION', 'REVISION'))
    options = parser.parse_args()
    if options.pack:
        return pack(ROOT, options.pack)
    if options.install:
        return install(ROOT, *options.install)
    return check(ROOT)


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, tarfile.TarError, subprocess.SubprocessError) as err:
        # Never expose Git command lines, remote credentials or host paths to the panel.
        print(str(err) if isinstance(err, RuntimeError) else '更新失败：'+type(err).__name__, file=sys.stderr)
        sys.exit(1)
