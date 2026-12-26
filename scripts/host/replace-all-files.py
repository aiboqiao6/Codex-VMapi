"""Offline file replacement only: no network, subprocesses, services or container operations."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
import tempfile


def digest(file):
    value=hashlib.sha256()
    with Path(file).open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024),b''):
            value.update(block)
    return value.hexdigest()


def target_path(root,name):
    if not isinstance(name,str):raise RuntimeError('Invalid release path')
    path=PurePosixPath(name)
    if (str(path)!=name or path.is_absolute() or '..' in path.parts or '\\' in name or
        not (name.startswith(('src/lib/','scripts/','web/dist/','bin/official-codex/','share/claude-original/','share/bps-local/')) or
             name in {'VERSION','CHANGELOG.md','LICENSE','web/LICENSE','src/server.mjs','deploy/browser-seccomp.json','deploy/browser-fonts.conf',
                      'deploy/codex-browser.Dockerfile','deploy/codex-browser-refresh.Dockerfile','deploy/claude-browser.Dockerfile','update-claude.command','update-bps.command','repair-bps.command',
                      'deploy/browser-policies/network.json','deploy/browser-policies/firefox.json',
                      '.runtime/browser-images.json','.runtime/native-client-release.json'})):
        raise RuntimeError('Invalid release path: '+name)
    target=root/name
    for part in [target,*target.parents]:
        if part.is_symlink():raise RuntimeError('Refuse symlink path: '+name)
        if part==root:break
    if target.exists() and not target.is_file():raise RuntimeError('Not a file path: '+name)
    return target


def validate(root,bundle):
    if not (root/'src/server.mjs').is_file() or json.loads((root/'package.json').read_text()).get('name')!='codex-vmapi':
        raise RuntimeError('目标不是 Codex-VMapi 项目目录，未替换文件')
    manifest=json.loads((bundle/'release.json').read_text())
    files=manifest.get('files')
    if manifest.get('schema')!=3 or not isinstance(files,dict) or not files:
        raise RuntimeError('Invalid release manifest')
    for name,checksum in files.items():
        target_path(root,name)
        if not isinstance(checksum,str) or not re.fullmatch('[a-f0-9]{64}',checksum):
            raise RuntimeError('Invalid file checksum')
    if digest(bundle/'release.tar')!=manifest.get('sha256'):
        raise RuntimeError('Archive checksum mismatch')
    with tarfile.open(bundle/'release.tar') as archive:
        members=archive.getmembers()
        if len(members)!=len(files) or {m.name for m in members}!=set(files):
            raise RuntimeError('Archive inventory mismatch')
        for member in members:
            if not member.isfile():raise RuntimeError('Invalid archive path type')
            value=hashlib.sha256()
            with archive.extractfile(member) as stream:
                for block in iter(lambda:stream.read(1024*1024),b''):value.update(block)
            if value.hexdigest()!=files[member.name]:
                raise RuntimeError('File checksum mismatch: '+member.name)
    return manifest


def check_baseline(root,manifest):
    # Incremental packages may be reapplied, but must never downgrade newer files.
    base=manifest.get('base_files',{})
    if not isinstance(base,dict):raise RuntimeError('Invalid base inventory')
    for name,expected in base.items():
        target=target_path(root,name)
        if not isinstance(expected,str) or not re.fullmatch('[a-f0-9]{64}',expected):
            raise RuntimeError('Invalid base checksum')
        if not target.is_file() or digest(target) not in (expected,manifest['files'].get(name)):
            raise RuntimeError('更新基线不匹配，已停止：'+name)


def replace(root,bundle,check=False):
    root,bundle=Path(root).resolve(),Path(bundle).resolve()
    manifest=validate(root,bundle)
    check_baseline(root,manifest)
    required=manifest.get('required_files', {})
    if not isinstance(required,dict):raise RuntimeError('Invalid prerequisite inventory')
    for name,checksum in required.items():
        if not isinstance(name,str) or not name.startswith('bin/official-codex/'):
            raise RuntimeError('Invalid prerequisite path')
        target=target_path(root,name)
        if not target.is_file() or digest(target)!=checksum:
            raise RuntimeError('目标机器缺少匹配的官方 Codex 发布资源：'+name)
    changed=[name for name,value in manifest['files'].items()
             if not (root/name).exists() or digest(root/name)!=value]
    report={'files':len(manifest['files']),'changed_files':len(changed),
            'release_sha256':manifest['sha256'],'replaced':False,
            'backend_reload_required':any(n.startswith('src/') for n in changed),
            'service_commands_executed':False,'container_operations_executed':False}
    if check or not changed:return report
    runtime=root/'.runtime';runtime.mkdir(exist_ok=True)
    with (runtime/'file-update.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        check_baseline(root,manifest)
        backups=runtime/'file-update-backups';backups.mkdir(exist_ok=True,mode=0o700)
        if backups.is_symlink():raise RuntimeError('Refuse symlink backup path')
        backup=Path(tempfile.mkdtemp(prefix=manifest['sha256'][:12]+'-',dir=backups))
        report['backup']=str(backup)
        old=[]
        for name in changed:
            target=target_path(root,name)
            if target.exists():
                previous=backup/'files'/name;previous.parent.mkdir(parents=True,exist_ok=True)
                shutil.copy2(target,previous);old.append(name)
        (backup/'backup.json').write_text(json.dumps({'files':changed,'previously_existed':old},indent=2))
        with tempfile.TemporaryDirectory(prefix='work-',dir=backup) as work:
            stage=Path(work)/'stage'
            with tarfile.open(bundle/'release.tar') as archive:
                members=archive.getmembers()
                if len(members)!=len(manifest['files']) or {m.name for m in members}!=set(manifest['files']):
                    raise RuntimeError('Archive changed after validation')
                for member in members:
                    if member.name not in changed:continue
                    if not member.isfile():raise RuntimeError('Invalid archive path type')
                    target=stage/member.name;target.parent.mkdir(parents=True,exist_ok=True)
                    with archive.extractfile(member) as source,target.open('wb') as destination:
                        shutil.copyfileobj(source,destination)
                    target.chmod(member.mode & 0o777)
                    if digest(target)!=manifest['files'][member.name]:
                        raise RuntimeError('Staged checksum mismatch')
            applied=[]
            try:
                # Publish the native record only after its modules/resources;
                # preserve old assets for open tabs and publish the index last.
                for name in sorted(changed,key=lambda n:(n=='VERSION',n=='web/dist/index.html',n=='.runtime/native-client-release.json',n)):
                    target=target_path(root,name);target.parent.mkdir(parents=True,exist_ok=True)
                    os.replace(stage/name,target);applied.append(name)
                if any(digest(root/n)!=h for n,h in manifest['files'].items()):
                    raise RuntimeError('Replacement checksum mismatch')
            except Exception:
                for name in reversed(applied):
                    target=root/name
                    if name in old:shutil.copy2(backup/'files'/name,target)
                    else:target.unlink(missing_ok=True)
                raise
        report['replaced']=True
        (runtime/'file-update-installed.json').write_text(json.dumps(report,indent=2))
        return report


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target',type=Path,required=True)
    parser.add_argument('--bundle',type=Path,default=Path(__file__).resolve().parent)
    parser.add_argument('--check',action='store_true')
    args=parser.parse_args()
    report=replace(args.target,args.bundle,args.check)
    print(json.dumps(report,ensure_ascii=False))
    if args.check:
        print('文件包校验通过，未替换文件。')
    else:
        print('文件替换完成。未启动或重启网关，未操作容器。')
        print('页面请刷新；正在运行的后端仍使用已加载代码，后端新逻辑需由你另行安排重新加载。')


if __name__=='__main__':
    try:main()
    except (OSError,ValueError,RuntimeError,KeyError,tarfile.TarError) as error:
        print('文件替换失败：'+str(error),file=sys.stderr);sys.exit(1)
