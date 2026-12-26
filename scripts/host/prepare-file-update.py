"""Prepare a standalone offline file replacement bundle from the verified unified release."""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import tarfile

ROOT=Path(__file__).resolve().parents[2]
SPEC=importlib.util.spec_from_file_location('replace_files',ROOT/'scripts/host/replace-all-files.py')
MODULE=importlib.util.module_from_spec(SPEC);SPEC.loader.exec_module(MODULE)


def prepare(source,destination,overlays=(),browser_catalog=None):
    previous=MODULE.validate(ROOT,source)
    files={}
    with tarfile.open(source/'release.tar') as archive:
        for member in archive.getmembers():
            files[member.name]=(archive.extractfile(member).read(),member.mode & 0o777)
    for name in ['replace-all-files.py','update-all.py','install-browser-release.py']:
        files['scripts/host/'+name]=((ROOT/'scripts/host'/name).read_bytes(),0o644)
    for name in overlays:
        MODULE.target_path(ROOT,name)
        source_file=ROOT/name
        if not source_file.is_file():raise RuntimeError('Missing overlay file: '+name)
        files[name]=(source_file.read_bytes(),source_file.stat().st_mode & 0o777)
    if browser_catalog:
        catalog=json.loads(browser_catalog.read_text())
        if catalog.get('schema')!=1 or not catalog.get('images'):
            raise RuntimeError('Invalid browser catalog')
        files['.runtime/browser-images.json']=(browser_catalog.read_bytes(),0o644)
    # Bridge modules and their immutable release record must advance together.
    # Existing account directories keep their old release until a later start.
    native_path='.runtime/native-client-release.json'
    if native_path in files:
        native=json.loads(files[native_path][0])
        names={'codex-native-server.mjs','codex-app-server-rpc.mjs',
               'codex-app-server-host.mjs','codex-app-server-contract.mjs'}
        if native.get('schema')!=2 or set(native.get('bridge_files',{}))!=names:
            raise RuntimeError('Invalid native bridge release record')
        if native.get('package_files',{}).get('bin/codex')!=native.get('sha256'):
            raise RuntimeError('Invalid official package release record')
        for name,expected in native['package_files'].items():
            entry=files.get('bin/official-codex/'+native['sha256']+'/package/'+name)
            if not entry or hashlib.sha256(entry[0]).hexdigest()!=expected:
                raise RuntimeError('Official package resource checksum mismatch: '+name)
        native['bridge_files']={name:hashlib.sha256(files['src/lib/transport/'+name][0]).hexdigest()
                                for name in sorted(names)}
        native['id']=hashlib.sha256(json.dumps([native['package_files'],native['bridge_files']],sort_keys=True).encode()).hexdigest()
        files[native_path]=(json.dumps(native,indent=2).encode(),0o644)
    destination.mkdir(parents=True,exist_ok=False)
    with tarfile.open(destination/'release.tar','w') as archive:
        for name,(data,mode) in sorted(files.items()):
            info=tarfile.TarInfo(name);info.size=len(data);info.mode=mode
            archive.addfile(info,io.BytesIO(data))
    manifest={'schema':3,'files':{n:hashlib.sha256(d).hexdigest() for n,(d,_) in sorted(files.items())},
              'sha256':MODULE.digest(destination/'release.tar'),'source_sha256':previous['sha256'],
              'installation_mode':'files_only','service_restart':False,'account_files_included':False}
    (destination/'release.json').write_text(json.dumps(manifest,indent=2))
    shutil.copy2(ROOT/'scripts/host/replace-all-files.py',destination/'replace-files.py')
    shell='#!/bin/sh'+chr(10)+'set -eu'+chr(10)+'bundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)'+chr(10)+'exec python3 "$bundle/replace-files.py" --bundle "$bundle" --target /opt/codex-vmapi "$@"'+chr(10)
    (destination/'replace-files.sh').write_text(shell);(destination/'replace-files.sh').chmod(0o755)
    lines=['离线文件替换包','在 Linux 宿主机中运行：sudo ./replace-files.sh',
           '只检查：sudo ./replace-files.sh --check',
           '其他目录：sudo ./replace-files.sh --target /你的项目路径',
           '只校验、备份和替换文件；不下载依赖，不重启服务，不操作容器。',
           '备份位于目标目录 .runtime/file-update-backups/。',
           '权限修复采用调用端外部执行策略；保留调用端自身权限说明和容器隔离。',
           '运行中的客户端保留当前会话；权限修复需在以后重新启动该账号客户端时加载。',
           '刷新页面可加载新静态资源；运行中的后端继续使用原来已加载的代码，重新加载由你另行安排。']
    (destination/'README.txt').write_text(chr(10).join(lines)+chr(10))
    MODULE.validate(ROOT,destination)
    print(json.dumps({'bundle':str(destination),'files':len(files),'sha256':manifest['sha256'],'mode':'files_only'}))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',type=Path,default=ROOT/'.runtime/all-update-20261107')
    parser.add_argument('--destination',type=Path,default=ROOT/'.runtime/file-update-20261107')
    parser.add_argument('--overlay',action='append',default=[])
    parser.add_argument('--browser-catalog',type=Path)
    args=parser.parse_args();prepare(args.source,args.destination,args.overlay,args.browser_catalog)
