"""Copy the prepared offline bundle and replace files only. Never controls services."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[2]
INSTANCE='codex-vmapi'


def checksum(file):
    result=hashlib.sha256()
    with file.open('rb') as source:
        for block in iter(lambda:source.read(1024*1024),b''):
            result.update(block)
    return result.hexdigest()


def checked(args,stage,timeout=300,capture=False):
    result=subprocess.run(args,check=False,capture_output=True,text=True,timeout=timeout)
    if result.returncode:
        detail=(result.stderr or result.stdout or '无进一步错误信息').strip()
        raise RuntimeError(stage+'失败（退出码 '+str(result.returncode)+'）：'+detail[-4000:])
    if not capture and result.stdout:print(result.stdout,end='',flush=True)
    if result.stderr:print(result.stderr,end='',file=sys.stderr,flush=True)
    return result.stdout.strip()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle',type=Path,default=ROOT/'.runtime/file-update-20261110-bps-runtime-fix')
    parser.add_argument('--target',type=Path,default=Path('/opt/codex-vmapi'))
    parser.add_argument('--check',action='store_true')
    args=parser.parse_args()
    bundle=args.bundle.resolve()
    manifest=json.loads((bundle/'release.json').read_text())
    sha=manifest.get('sha256','')
    if manifest.get('schema')!=3 or not re.fullmatch('[a-f0-9]{64}',sha) or checksum(bundle/'release.tar')!=sha:
        raise RuntimeError('本地更新包校验失败')
    if checksum(bundle/'replace-files.py')!=manifest['files'].get('scripts/host/replace-all-files.py'):
        raise RuntimeError('文件替换脚本校验失败')
    print('离线文件包校验通过。此脚本只备份和替换文件，不重启服务或容器。',flush=True)
    if sys.platform!='darwin':
        command=[sys.executable,str(bundle/'replace-files.py'),'--bundle',str(bundle),'--target',str(args.target)]
    else:
        lima=shutil.which('limactl')
        if not lima:
            lima=next((str(p) for p in [Path('/opt/homebrew/bin/limactl'),Path('/usr/local/bin/limactl')] if p.is_file()),None)
        if not lima:raise RuntimeError('找不到 limactl；可将文件包复制到 Linux 后运行 replace-files.sh')
        rows=checked([lima,'list','--json'],'读取宿主机状态',timeout=30,capture=True)
        instance=next((json.loads(line) for line in rows.splitlines() if json.loads(line).get('name')==INSTANCE),None)
        if not instance or instance.get('status')!='Running':
            raise RuntimeError('宿主机 '+INSTANCE+' 未运行；本脚本不会自动启动它')
        shell=[lima,'shell','--workdir','/',INSTANCE]
        remote=checked([*shell,'mktemp','-d','/tmp/vm2api-files-XXXXXXXXXX'],'准备文件暂存目录',timeout=30,capture=True)
        if not re.fullmatch('/tmp/vm2api-files-[A-Za-z0-9]{10}',remote):
            raise RuntimeError('无法安全创建宿主机文件暂存目录')
        print('正在复制准备好的文件包…',flush=True)
        checked([lima,'copy',*[str(bundle/n) for n in ['release.tar','release.json','replace-files.py']],
                 INSTANCE+':'+remote+'/'],'复制文件包')
        command=[*shell,'sudo','-n','python3',remote+'/replace-files.py','--bundle',remote,'--target',str(args.target)]
    if args.check:command.append('--check')
    checked(command,'文件校验' if args.check else '备份并替换文件',timeout=600)


if __name__=='__main__':
    try:
        main()
    except (OSError,ValueError,KeyError,RuntimeError,subprocess.SubprocessError) as error:
        print('更新未完成：'+str(error),file=sys.stderr)
        sys.exit(1)
