"""Enable only the two verified 6.2 models through the live controller, without restarting it."""
import argparse
import copy
import json
from pathlib import Path
import tempfile
import urllib.error
import urllib.request

MODELS = ('gpt-6.2-sol', 'gpt-6.2-astra')


def enabled_policy(policy):
    if not isinstance(policy, dict) or not isinstance(policy.get('models'), dict):
        raise ValueError('Invalid GPT model policy')
    result = copy.deepcopy(policy)
    for model in MODELS:
        row = result['models'].get(model)
        if (not isinstance(row, dict) or not isinstance(row.get('catalog'), dict)
                or row['catalog'].get('visibility') != 'list'):
            raise ValueError('Verified model is missing from the public official catalog: ' + model)
        row['enabled'] = True
    return result


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def activate(root):
    root = Path(root)
    profile = json.loads((root / '.runtime/host-deployment.json').read_text())
    port = profile.get('port', 8791)
    if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
        raise ValueError('Invalid controller port')
    key = json.loads((root / '.runtime/host-secrets.json').read_text())['VM2API_API_KEY']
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
                return json.load(response)
        except urllib.error.HTTPError as error:
            raise RuntimeError('Controller API ' + path + ': HTTP ' + str(error.code)) from None

    health = api('GET', '/health', auth=False)
    caps = health.get('capabilities', {})
    if (health.get('status') != 'ok' or caps.get('controller') != 'host'
            or caps.get('deployment_id') != profile.get('namespace')):
        raise RuntimeError('Unexpected controller identity')
    response = api('GET', '/api/panel/model-policy?platform=openai')
    if response.get('ok') is not True:
        raise RuntimeError('Cannot read model policy')
    previous = response.get('data', {}).get('policy')
    next_policy = enabled_policy(previous)
    if next_policy != previous:
        backups = root / '.runtime/model-policy-backups'
        backups.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode='w', prefix='before-6.2-', suffix='.json',
                                         dir=backups, delete=False) as backup:
            json.dump(previous, backup, ensure_ascii=False, indent=2)
        saved = api('PUT', '/api/panel/model-policy', {'platform': 'openai', 'policy': next_policy})
        if saved.get('ok') is not True:
            raise RuntimeError('Policy update was not confirmed; files remain installed')
    catalog = api('GET', '/v1/models')
    published = {m.get('id') for m in catalog.get('data', []) if isinstance(m, dict)}
    if not set(MODELS) <= published:
        raise RuntimeError('Live public catalog did not confirm both 6.2 models')
    print(json.dumps({'enabled': list(MODELS), 'restarted': False, 'public_catalog_verified': True}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=Path, default=Path('/opt/codex-vmapi'))
    args = parser.parse_args()
    try:
        activate(args.target)
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        parser.exit(1, 'Model activation failed: ' + str(error) + '\n')
