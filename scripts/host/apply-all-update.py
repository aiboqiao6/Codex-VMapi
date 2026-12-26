"""Install the unified code release. Never operates on account containers or account files.

--apply refuses a running controller; --restart-gateway is the explicit opt-in
for a controller-only stop/start. Validate and stage everything before stopping.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

UNIT = 'codex-vmapi.service'
BRIDGES = ['codex-native-server.mjs', 'codex-app-server-rpc.mjs',
           'codex-app-server-host.mjs', 'codex-app-server-contract.mjs']


def digest(file):
    result = hashlib.sha256()
    with Path(file).open('rb') as source:
        for block in iter(lambda: source.read(1024*1024), b''):
            result.update(block)
    return result.hexdigest()


def allowed(name):
    if not isinstance(name,str):
        return False
    path = PurePosixPath(name)
    return (isinstance(name, str) and str(path) == name and not path.is_absolute()
            and '..' not in path.parts and '\\' not in name
            and (name.startswith(('src/lib/', 'scripts/', 'web/dist/', 'bin/official-codex/'))
                 or name in {'src/server.mjs', 'deploy/browser-seccomp.json',
                             '.runtime/browser-images.json', '.runtime/native-client-release.json'}))


def safe_target(root, name):
    if not allowed(name):
        raise RuntimeError('Invalid release path: ' + name)
    target = root/name
    for parent in [target, *target.parents]:
        if parent.is_symlink():
            raise RuntimeError('Refuse symlink deployment path: ' + name)
        if parent == root:
            break
    if target.exists() and not target.is_file():
        raise RuntimeError('Deployment path is not a file: ' + name)
    return target


def validate(bundle, root):
    manifest = json.loads((bundle/'release.json').read_text())
    files = manifest.get('files')
    if manifest.get('schema') != 3 or not isinstance(files, dict) or not files:
        raise RuntimeError('Invalid unified release manifest')
    for name, checksum in files.items():
        safe_target(root, name)
        if not isinstance(checksum, str) or not re.fullmatch('[a-f0-9]{64}', checksum):
            raise RuntimeError('Invalid file checksum')
    if digest(bundle/'release.tar') != manifest.get('sha256'):
        raise RuntimeError('Release archive checksum mismatch')
    with tarfile.open(bundle/'release.tar') as archive:
        members = archive.getmembers()
        if len(members) != len(files) or {m.name for m in members} != set(files):
            raise RuntimeError('Release inventory mismatch')
        for member in members:
            if not member.isfile():
                raise RuntimeError('Invalid archive path type')
            with archive.extractfile(member) as stream:
                value = hashlib.file_digest(stream, 'sha256').hexdigest() if hasattr(hashlib, 'file_digest') else None
                if value is None:
                    stream.seek(0); value = hashlib.sha256(stream.read()).hexdigest()
            if value != files[member.name]:
                raise RuntimeError('Release file checksum mismatch: ' + member.name)
    return manifest


def command(args):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=300).stdout


def snapshot():
    values = dict(line.split('=', 1) for line in command(
        ['systemctl', 'show', UNIT, '-p', 'ActiveState', '-p', 'MainPID', '-p', 'ExecMainStartTimestamp']).splitlines())
    if values.get('ActiveState') not in {'active', 'inactive'}:
        raise RuntimeError('Gateway state is not stable; no update installed')
    ids = command(['docker', 'ps', '-aq']).split()
    containers = []
    if ids:
        for item in json.loads(command(['docker', 'inspect', *ids])):
            containers.append({'id': item['Id'], 'image': item['Image'],
                               'status': item['State']['Status'], 'started': item['State']['StartedAt'],
                               'finished': item['State']['FinishedAt'], 'restarts': item['RestartCount']})
    return {'state': values['ActiveState'], 'pid': values['MainPID'],
            'started': values['ExecMainStartTimestamp'], 'containers': sorted(containers, key=lambda c:c['id'])}


def service(action):
    if action not in {'start', 'stop'}:
        raise ValueError('Unsupported service action')
    command(['systemctl', action, UNIT])


def prerequisites(root, stage):
    if os.geteuid() != 0:
        raise RuntimeError('Run the host installer with sudo')
    if (root/'.runtime/stop-accounts.request').exists():
        raise RuntimeError('Account stop request exists; refusing a gateway restart')
    for binary in ['nsenter', 'iptables', 'ip6tables', 'docker']:
        if not shutil.which(binary):
            raise RuntimeError('Missing network protection prerequisite: ' + binary)
    catalog = json.loads((stage/'.runtime/browser-images.json').read_text())
    if not catalog.get('images'):
        raise RuntimeError('Browser catalog is empty')
    for entry in catalog['images']:
        if entry.get('network_policy') != 2 or not re.fullmatch('sha256:[a-f0-9]{64}', entry.get('image', '')):
            raise RuntimeError('Browser image does not enforce network protection')
        actual = json.loads(command(['docker', 'image', 'inspect', entry['image']]))[0]
        if actual['Id'] != entry['image'] or actual['Architecture'] != entry['arch']:
            raise RuntimeError('Pinned browser image is missing or incompatible')
    release = json.loads((stage/'.runtime/native-client-release.json').read_text())
    if release.get('schema') != 2 or release.get('sha256') != release.get('package_files', {}).get('bin/codex'):
        raise RuntimeError('Invalid native release record')
    expected_id=hashlib.sha256(json.dumps([release['package_files'],release['bridge_files']],sort_keys=True).encode()).hexdigest()
    if release.get('id') != expected_id:
        raise RuntimeError('Native release id does not match its package and bridges')
    for name, checksum in release['package_files'].items():
        relative = 'bin/official-codex/' + release['sha256'] + '/package/' + name
        if not allowed(relative) or digest(stage/relative) != checksum:
            raise RuntimeError('Official package verification failed')
    for name in BRIDGES:
        if digest(stage/'src/lib/transport'/name) != release['bridge_files'].get(name):
            raise RuntimeError('Native bridge verification failed')


def restore(root, backup, applied):
    for name in reversed(applied):
        target = root/name
        if (backup/name).exists():
            os.replace(backup/name, target)
        else:
            target.unlink(missing_ok=True)


def apply(root, bundle, restart_gateway=False):
    root, bundle = Path(root).resolve(), Path(bundle).resolve()
    manifest = validate(bundle, root)
    before = snapshot()
    was_running = before['state'] == 'active'
    if was_running and not restart_gateway:
        raise RuntimeError('网关仍在运行，未安装任何文件。完整启用需要加载新后端；仅在允许短暂中断网关时使用 --restart-gateway。现有容器不会被更新。')
    runtime = root/'.runtime'
    runtime.mkdir(exist_ok=True)
    with (runtime/'all-update.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix='all-update-', dir=runtime) as temporary:
            stage, backup = Path(temporary)/'stage', Path(temporary)/'backup'
            with tarfile.open(bundle/'release.tar') as archive:
                for member in archive.getmembers():
                    target = stage/member.name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with archive.extractfile(member) as source, target.open('wb') as destination:
                        shutil.copyfileobj(source, destination)
                    target.chmod(member.mode & 0o777)
                    if digest(target) != manifest['files'][member.name]:
                        raise RuntimeError('Staged file checksum mismatch')
            prerequisites(root, stage)
            for name in manifest['files']:
                target = safe_target(root,name)
                if target.exists():
                    previous = backup/name
                    previous.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(target, previous)
            # Index is the last visible switch; retain old hashed assets for open tabs.
            names = sorted(manifest['files'], key=lambda n:n=='web/dist/index.html')
            applied, stopped = [], False
            try:
                if was_running:
                    stopped = True; service('stop')
                current = snapshot()
                if current['state'] != 'inactive' or current['containers'] != before['containers']:
                    raise RuntimeError('Gateway did not stop cleanly or container state changed')
                for name in names:
                    target = safe_target(root,name)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(stage/name,target); applied.append(name)
                if any(digest(root/n)!=h for n,h in manifest['files'].items()):
                    raise RuntimeError('Installed release verification failed')
                if was_running:
                    service('start'); stopped = False
                    verify_http(root,manifest)
                after = snapshot()
                if after['containers'] != before['containers']:
                    raise RuntimeError('Container state changed; account containers were not rolled back')
                if after['state'] != before['state']:
                    raise RuntimeError('Gateway did not return to its original state')
            except Exception:
                if applied:
                    if was_running and not stopped:
                        service('stop'); stopped = True
                    restore(root,backup,applied)
                if was_running and stopped:
                    service('start')
                raise
            report = {'installed': True, 'release_sha256': manifest['sha256'],
                      'files':len(names), 'gateway_restarted':was_running,
                      'containers_unchanged':True, 'before':before, 'after':after,
                      'existing_account_clients_updated':False}
            (runtime/'all-update-installed.json').write_text(json.dumps(report,indent=2))
            return report


def verify_http(root, manifest):
    profile = json.loads((root/'.runtime/host-deployment.json').read_text())
    origin = 'http://127.0.0.1:' + str(int(profile.get('port',8791)))
    last = ''
    for _ in range(30):
        try:
            with urllib.request.urlopen(origin+'/health',timeout=2) as response:
                data=json.load(response)
            if data.get('capabilities',{}).get('deployment_id') != profile['namespace']:
                raise RuntimeError('Unexpected gateway deployment identity')
            with urllib.request.urlopen(origin+'/console?update='+manifest['sha256'],timeout=2) as response:
                html=response.read()
            if hashlib.sha256(html).hexdigest()!=manifest['files']['web/dist/index.html']:
                raise RuntimeError('Served frontend is still an old version')
            return
        except (OSError,ValueError,RuntimeError) as error:
            last=str(error); time.sleep(1)
    raise RuntimeError('已安装，但在线验证未通过：'+last)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root',type=Path,default=Path('/opt/codex-vmapi'))
    parser.add_argument('--bundle',type=Path,default=Path(__file__).resolve().parent)
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--check',action='store_true')
    parser.add_argument('--restart-gateway',action='store_true')
    args=parser.parse_args()
    manifest=validate(args.bundle,args.root)
    if args.check or not args.apply:
        state=snapshot()
        different=[n for n,h in manifest['files'].items() if not (args.root/n).is_file() or digest(args.root/n)!=h]
        print(json.dumps({'package_valid':True,'files':len(manifest['files']),'different_files':len(different),
                          'gateway':state,'restart_required_for_backend':bool(different)}))
        return
    report=apply(args.root,args.bundle,args.restart_gateway)
    print(json.dumps({'installed':True,'files':report['files'],'gateway_restarted':report['gateway_restarted'],
                      'containers_unchanged':True,'online_verified':report['after']['state']=='active'}))
    print('代码与页面已安装。现有容器/账号文件未更新；运行中的账号客户端仍使用原版本。')


if __name__=='__main__':
    try:
        main()
    except (OSError,ValueError,RuntimeError,KeyError,subprocess.SubprocessError,tarfile.TarError) as error:
        print('统一更新失败：'+str(error),file=sys.stderr)
        sys.exit(1)
