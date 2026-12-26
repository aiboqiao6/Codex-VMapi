"""Package the account console, card management, and preview together for offline installation."""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import tarfile

ROOT = Path(__file__).resolve().parents[2]
RECORD = '.runtime/native-client-release.json'
INSTALLER = 'scripts/host/replace-all-files.py'
BRIDGE = ('codex-native-server.mjs', 'codex-app-server-rpc.mjs',
          'codex-app-server-host.mjs', 'codex-app-server-contract.mjs')
FILES = (
    'src/lib/db/migrations/045_cache_route.sql', 'src/lib/pool/codex-cache-policy.mjs',
    'src/lib/pool/codex-dispatch.mjs', 'src/lib/protocol/codex-convert.mjs',
    'src/lib/identity/identity-rewrite.mjs', 'src/lib/protocol/astra-media.mjs', 'src/lib/protocol/log-fields.mjs',
    'src/lib/admin/vm-test-schedule.mjs', 'scripts/astra-video.py',
    'src/lib/pool/codex-response-routes.mjs', 'src/lib/pool/sticky-router.mjs', 'src/lib/transport/go-worker-client.mjs',
    'deploy/browser-policies/firefox.json',
    'deploy/browser-policies/network.json',
    'src/lib/browser/browser-network.mjs',
    'src/lib/browser/proxy-environment.mjs',
    'src/lib/pool/api-protocol.mjs',
    'src/lib/pool/inference-backend.mjs',
    'src/lib/protocol/handle-claude.mjs',
    'src/lib/transport/api-kernel-client.mjs',
    'src/lib/transport/provider-http.mjs',
    'src/lib/vm/proxy-pool.mjs', 'src/lib/vm/proxy-yaml-core.mjs',
    'src/server.mjs', 'scripts/browser-environment.py', 'scripts/stop-host-accounts.mjs', INSTALLER,
    'src/lib/admin/account-card-format.mjs', 'src/lib/admin/account-cards-routes.mjs',
    'src/lib/admin/account-health-monitor.mjs', 'src/lib/admin/account-review.mjs',
    'src/lib/admin/account-test-batch.mjs', 'src/lib/admin/account-test-control.mjs',
    'src/lib/admin/backup-service.mjs',
    'src/lib/admin/catalog-monitor.mjs', 'src/lib/admin/official-price-sync.mjs',
    'src/lib/admin/panel-acl.mjs', 'src/lib/admin/panel-api.mjs', 'src/lib/admin/panel-routes.mjs',
    'src/lib/admin/panel-reports.mjs', 'src/lib/admin/panel-tenant.mjs', 'src/lib/admin/request-log.mjs', 'src/lib/admin/resident-account-monitor.mjs',
    'src/lib/db/repos/account-cards-repo.mjs', 'src/lib/db/repos/usage-logs-repo.mjs',
    'src/lib/admin/usage-estimate-rates.mjs', 'src/lib/admin/vm-test-chat.mjs',
    'src/lib/browser/browser-display.mjs', 'src/lib/browser/docker-browser.mjs',
    'src/lib/oauth/claude-docker-login.mjs', 'src/lib/oauth/openai-quota.mjs', 'src/lib/oauth/oauth-credentials.mjs',
    'src/lib/pool/account-health-policy.mjs', 'src/lib/pool/availability.mjs',
    'src/lib/pool/codex-slot-pool.mjs', 'src/lib/pool/openai-account-runtime.mjs',
    'src/lib/pool/openai-account-selector.mjs', 'src/lib/pool/openai-quota-policy.mjs',
    'src/lib/pool/resident-account-policy.mjs',
    'src/lib/protocol/responses-ws.mjs', 'src/lib/protocol/codex-usage.mjs', 'src/lib/protocol/handle-codex.mjs', 'src/lib/protocol/handle-protocol.mjs',
    'src/lib/protocol/models.mjs', 'src/lib/transport/codex-native-account.mjs',
    'src/lib/transport/http-client-error.mjs',
    'src/lib/transport/codex-native-credentials.mjs', 'src/lib/vm/codex-account-container.mjs', 'src/lib/vm/docker-hardware.mjs',
    'src/lib/vm/codex-slot.mjs', 'src/lib/vm/vm-package.mjs', 'src/lib/vm/vm-registry.mjs', 'src/lib/vm/slot-recovery.mjs',
    *(f'src/lib/transport/{name}' for name in BRIDGE),
)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def build(dist, baseline, destination, *, stream_cache_only=False):
    if not stream_cache_only and not (dist / 'index.html').is_file():
        raise RuntimeError('缺少已构建的控制台 index.html')
    with tarfile.open(baseline / 'release.tar') as archive:
        release = json.load(archive.extractfile(RECORD))
    if release.get('schema') != 2 or release.get('sha256') != release.get('package_files', {}).get('bin/codex'):
        raise RuntimeError('原版 Codex 发布记录无效')
    if stream_cache_only:
        before = json.loads((baseline / 'release.json').read_text())
        if digest((baseline / 'release.tar').read_bytes()) != before['sha256']:
            raise RuntimeError('基线更新包校验失败')
        names = [INSTALLER, 'src/lib/protocol/handle-codex.mjs', *(f'src/lib/transport/{name}' for name in BRIDGE)]
        sources = {name: ROOT / name for name in names}
        for name, source in sources.items():
            if name not in (INSTALLER, 'src/lib/protocol/handle-codex.mjs', 'src/lib/transport/codex-app-server-host.mjs'):
                if digest(source.read_bytes()) != before['files'][name]:
                    raise RuntimeError('桥接文件与基线不一致：' + name)
    else:
        assets = {f'web/dist/{p.relative_to(dist).as_posix()}': p for p in dist.rglob('*') if p.is_file()}
        sources = {name: ROOT / name for name in FILES} | assets
    release['bridge_files'] = {name: digest(sources[f'src/lib/transport/{name}'].read_bytes()) for name in BRIDGE}
    release['id'] = digest(json.dumps([release['package_files'], release['bridge_files']], sort_keys=True).encode())
    required = {
        f"bin/official-codex/{release['sha256']}/package/{name}": expected
        for name, expected in release['package_files'].items()
    }
    destination.mkdir(parents=True, exist_ok=False)
    hashes = {}
    with tarfile.open(destination / 'release.tar', 'w') as archive:
        for name in sorted([*sources, RECORD]):
            source = sources.get(name)
            data = source.read_bytes() if source else json.dumps(release, indent=2).encode()
            member = tarfile.TarInfo(name)
            member.mode = (source.stat().st_mode & 0o777) if source else 0o644
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
            hashes[name] = digest(data)
    manifest = {
        'schema': 3, 'files': hashes, 'sha256': digest((destination / 'release.tar').read_bytes()),
        'installation_mode': 'files_only', 'service_restart': False, 'account_files_included': False,
        'required_files': required,
    }
    if stream_cache_only:
        manifest['base_files'] = {name: before['files'][name] for name in hashes}
    (destination / 'release.json').write_text(json.dumps(manifest, indent=2))
    shutil.copy2(ROOT / INSTALLER, destination / 'replace-files.py')
    shell = destination / 'replace-files.sh'
    shell.write_text('#!/bin/sh\nset -eu\nbundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
                     'exec python3 "$bundle/replace-files.py" --bundle "$bundle" --target /opt/codex-vmapi "$@"\n')
    shell.chmod(0o755)
    spec = importlib.util.spec_from_file_location('resident_file_installer', destination / 'replace-files.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    installer.validate(ROOT, destination)
    print(json.dumps({'bundle': str(destination), 'files': len(hashes), 'sha256': manifest['sha256']}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    kind = parser.add_mutually_exclusive_group(required=True)
    kind.add_argument('--dist', type=Path)
    kind.add_argument('--stream-cache-only', action='store_true', help='仅打包网关保活、工具续接和安装器，并锁定基线')
    parser.add_argument('--baseline', type=Path, default=ROOT / '.runtime/codex-cli-0.177.3/update')
    parser.add_argument('--destination', type=Path, required=True)
    args = parser.parse_args()
    build(args.dist, args.baseline, args.destination, stream_cache_only=args.stream_cache_only)
