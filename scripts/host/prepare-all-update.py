"""Merge verified browser and gateway releases without invoking Docker or account operations."""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import tarfile

ROOT=Path(__file__).resolve().parents[2]
SPEC=importlib.util.spec_from_file_location('all_update',ROOT/'scripts/host/apply-all-update.py')
MODULE=importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(MODULE)


def prepare(browser,gateway,destination):
    files={}
    sources=[]
    for bundle,sha_key in [(browser,'sha256'),(gateway,'archive_sha256')]:
        manifest=json.loads((bundle/'release.json').read_text())
        if MODULE.digest(bundle/'release.tar') != manifest[sha_key]:
            raise RuntimeError('Source release checksum mismatch')
        with tarfile.open(bundle/'release.tar') as archive:
            members=archive.getmembers()
            if len(members)!=len(manifest['files']) or {m.name for m in members}!=set(manifest['files']):
                raise RuntimeError('Source release inventory mismatch')
            for member in members:
                if not member.isfile() or not MODULE.allowed(member.name):
                    raise RuntimeError('Invalid source release path')
                data=archive.extractfile(member).read()
                if hashlib.sha256(data).hexdigest()!=manifest['files'][member.name]:
                    raise RuntimeError('Source file checksum mismatch')
                if member.name in files and files[member.name][0]!=data:
                    raise RuntimeError('Conflicting source releases: '+member.name)
                files[member.name]=(data,member.mode & 0o777)
        sources.append(manifest[sha_key])
    package=manifest['official_package']
    package_files={name[len(package)+1:]:value for name,value in manifest['files'].items() if name.startswith(package+'/')}
    bridges={name:manifest['files']['src/lib/transport/'+name] for name in MODULE.BRIDGES}
    native={'schema':2,'id':hashlib.sha256(json.dumps([package_files,bridges],sort_keys=True).encode()).hexdigest(),
            'sha256':package_files['bin/codex'],'package_files':package_files,
            'bridge_files':bridges,'upstream_version':'0.160.0'}
    files['.runtime/native-client-release.json']=(json.dumps(native,indent=2).encode(),0o644)
    version={'schema':1,'version':'20261107-import-proxy-leakfix',
             'changes':['resource-checklists','proxy-environment','network-isolation','import-cleanup','gateway-event-dedup']}
    files['web/dist/update-version.json']=(json.dumps(version).encode(),0o644)
    installer=ROOT/'scripts/host/apply-all-update.py'
    files['scripts/host/apply-all-update.py']=(installer.read_bytes(),0o644)
    for name in ['update-all.py','install-browser-release.py']:
        files['scripts/host/'+name]=((ROOT/'scripts/host'/name).read_bytes(),0o644)
    destination.mkdir(parents=True,exist_ok=False)
    with tarfile.open(destination/'release.tar','w') as archive:
        for name,(data,mode) in sorted(files.items()):
            info=tarfile.TarInfo(name); info.size=len(data); info.mode=mode
            archive.addfile(info,io.BytesIO(data))
    result={'schema':3,'files':{n:hashlib.sha256(v[0]).hexdigest() for n,v in sorted(files.items())},
            'sha256':MODULE.digest(destination/'release.tar'),'sources':sources,
            'existing_account_clients_updated':False,'account_files_included':False}
    (destination/'release.json').write_text(json.dumps(result,indent=2))
    shutil.copy2(installer,destination/'apply-all-update.py')
    MODULE.validate(destination,ROOT)
    print(json.dumps({'bundle':str(destination),'files':len(files),'sha256':result['sha256']}))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--browser',type=Path,default=ROOT/'.runtime/browser-hardening-release-20261107')
    parser.add_argument('--gateway',type=Path,default=ROOT/'.runtime/gateway-bugfix-release-20261107')
    parser.add_argument('--destination',type=Path,default=ROOT/'.runtime/all-update-20261107')
    args=parser.parse_args()
    prepare(args.browser,args.gateway,args.destination)
