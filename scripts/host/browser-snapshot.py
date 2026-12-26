"""Read only browser-relevant Docker metadata. Never read official account credentials."""
import json
from pathlib import Path
import re
import sys


def snapshot(root, account_id):
    if not re.fullmatch(r'vm-\d{2,6}', account_id):
        raise ValueError('invalid account ID')
    vm = json.loads((root / 'vms' / (account_id + '.json')).read_text())
    if not isinstance(vm, dict) or vm.get('id') != account_id:
        raise ValueError('invalid account metadata')
    machine = vm.get('machine') if isinstance(vm.get('machine'), dict) else {}
    proxy = vm.get('proxy') if isinstance(vm.get('proxy'), dict) else {}
    fields = {'machine_id': 'system/etc/machine-id', 'logical_cpus': 'system/hardware/logical_cpus',
              'ram_gb': 'system/hardware/ram_gb'}
    base = root / 'vms' / account_id / 'kvm/fingerprint'
    identity = {}
    for key, relative in fields.items():
        try:
            identity[key] = (base / relative).read_text().strip()
        except FileNotFoundError:
            identity[key] = ''
    allowed = False
    try:
        hold = json.loads((root / '.runtime/account-network-hold.json').read_text())
        allowed = isinstance(hold, dict) and (hold.get('active') is False or
                  isinstance(hold.get('test_accounts'), list) and account_id in hold['test_accounts'])
    except FileNotFoundError:
        allowed = True
    except (ValueError, OSError):
        pass  # Invalid maintenance marker fails closed.
    return {'vm': {key: vm.get(key) for key in ['id', 'name', 'timezone', 'node_id', 'codex_backend']},
            'identity': identity, 'resources': {'memory': machine.get('memory', '512m')},
            'proxy': {key: proxy.get(key) for key in ['id', 'url']}, 'network_allowed': allowed}


if __name__ == '__main__':
    try:
        print(json.dumps(snapshot(Path(sys.argv[2] if len(sys.argv) > 2 else '/opt/codex-vmapi'), sys.argv[1])))
    except FileNotFoundError:
        print(json.dumps({'error': 'account_not_found'}))
        sys.exit(4)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({'error': type(error).__name__}))
        sys.exit(5)
