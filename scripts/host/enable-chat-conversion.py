"""Enable conversion only for already-admitted Chat/Completions routes, without restarting."""
import argparse
import json
from pathlib import Path
import tempfile
import urllib.error
import urllib.request


def conversion_patch(routing):
    if not isinstance(routing, dict) or not isinstance(routing.get('codex'), dict):
        raise ValueError('Invalid Codex routing configuration')
    codex = routing['codex']
    protocols, convert = codex.get('protocols', {}), codex.get('convert', {})
    if not isinstance(protocols, dict) or not isinstance(convert, dict):
        raise ValueError('Invalid protocol conversion configuration')
    updates = {}
    for protocol, key in [('openai.chat', 'chat_to_codex'), ('openai.completions', 'completions_to_codex')]:
        entry = protocols.get(protocol, {})
        if isinstance(entry, dict) and entry.get('enabled') is True and entry.get('mode') == 'convert':
            if convert.get(key) is False:
                updates[key] = True
    return {'codex': {'convert': updates}} if updates else None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def activate(root):
    root = Path(root)
    profile = json.loads((root / '.runtime/host-deployment.json').read_text())
    if not isinstance(profile, dict) or not isinstance(profile.get('namespace'), str) or not profile['namespace']:
        raise ValueError('Invalid deployment identity')
    port = profile.get('port', 8791)
    if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
        raise ValueError('Invalid controller port')
    secrets = json.loads((root / '.runtime/host-secrets.json').read_text())
    if not isinstance(secrets, dict):
        raise ValueError('Invalid host secrets format')
    key = secrets.get('VM2API_API_KEY')
    if not isinstance(key, str) or not key or any(ord(c) < 33 or ord(c) > 126 for c in key):
        raise ValueError('Invalid API key')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def api(method, path, body=None, auth=True):
        headers = {'Content-Type': 'application/json'}
        if auth:
            headers['Authorization'] = 'Bearer ' + key
        req = urllib.request.Request('http://127.0.0.1:' + str(port) + path,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers=headers, method=method)
        try:
            with opener.open(req, timeout=15) as response:
                data = json.load(response)
        except urllib.error.HTTPError as error:
            raise RuntimeError('Controller API ' + path + ': HTTP ' + str(error.code)) from None
        if not isinstance(data, dict):
            raise ValueError('Invalid controller response')
        return data

    health = api('GET', '/health', auth=False)
    caps = health.get('capabilities', {})
    if (not isinstance(caps, dict) or health.get('status') != 'ok' or caps.get('controller') != 'host'
            or caps.get('deployment_id') != profile.get('namespace')):
        raise RuntimeError('Unexpected controller identity')
    response = api('GET', '/api/panel/routing')
    if response.get('ok') is not True:
        raise RuntimeError('Cannot read routing configuration')
    routing = response.get('data')
    patch = conversion_patch(routing)
    if patch:
        backups = root / '.runtime/routing-update-backups'
        backups.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode='w', prefix='before-conversion-', suffix='.json', dir=backups, delete=False) as backup:
            json.dump({'codex': {'convert': routing['codex'].get('convert', {})}}, backup, indent=2)
        saved = api('PUT', '/api/panel/routing', patch)
        if saved.get('ok') is not True:
            raise RuntimeError('Live conversion update was not confirmed; files remain installed')
        verified = api('GET', '/api/panel/routing')
        if verified.get('ok') is not True:
            raise RuntimeError('Cannot verify routing configuration')
        current = verified.get('data', {}).get('codex', {}).get('convert', {})
        if any(current.get(k) is not True for k in patch['codex']['convert']):
            raise RuntimeError('Conversion settings verification failed')
    print(json.dumps({'conversion_patch': patch, 'restarted': False, 'inference_requests_sent': False}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    args = parser.parse_args()
    try:
        activate(args.target)
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        parser.exit(1, 'Conversion activation failed: ' + str(error) + '\n')
