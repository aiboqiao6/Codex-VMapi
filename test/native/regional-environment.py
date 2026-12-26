"""Verify actual regional OS state and official request context in credential-free images.

Run on the isolated Linux build host. Project, model catalog and TLS directories
must contain only the existing fake-upstream fixtures, never production HOME.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

CASES = [
    ('America/Los_Angeles', 'en_US.UTF-8', '-0800', '-0700'),
    ('America/New_York', 'en_US.UTF-8', '-0500', '-0400'),
    ('Europe/London', 'en_US.UTF-8', '+0000', '+0100'),
    ('Europe/Berlin', 'en_US.UTF-8', '+0100', '+0200'),
    ('Asia/Tokyo', 'ja_JP.UTF-8', '+0900', '+0900'),
    ('Asia/Shanghai', 'zh_CN.UTF-8', '+0800', '+0800'),
    ('Asia/Kolkata', 'en_US.UTF-8', '+0530', '+0530'),
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', required=True)
    parser.add_argument('--project', type=Path, required=True)
    parser.add_argument('--models', type=Path, required=True)
    parser.add_argument('--tls-dir', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    results = []
    for zone, locale, winter, summer in CASES:
        with tempfile.TemporaryDirectory(prefix='regional-zone-') as temporary:
            timezone = Path(temporary) / 'timezone'
            timezone.write_text(zone + '\n'); timezone.chmod(0o644)
            base = ['docker', 'run', '--rm', '--network', 'none', '--read-only',
                    '--user', '10005:987', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                    '--pids-limit', '256', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m',
                    '-e', 'TZ=' + zone, '-e', 'LANG=' + locale, '-e', 'LC_ALL=' + locale]
            for source, target, readonly in [
                (Path('/usr/share/zoneinfo') / zone, '/etc/localtime', True),
                (timezone, '/etc/timezone', True), (args.project, '/testproject', True),
                (args.models, '/models.json', True), (args.tls_dir, '/testcerts', True),
                (args.output, '/evidence', False),
            ]:
                base.extend(['--mount', f'type=bind,src={source.resolve()},dst={target}' + (',readonly' if readonly else '')])
            filename = zone.replace('/', '_') + '.json'
            script = '''set -eu
test "$(locale charmap)" = UTF-8
test "$(cat /etc/timezone)" = "$TZ"
test "$(date --date=2026-01-15T12:00:00Z +%z)" = "$1"
test "$(date --date=2026-07-15T12:00:00Z +%z)" = "$2"
python3 /testproject/test/native/official-app-server.py --binary /opt/official-codex/bin/codex --models /models.json --mode text --transport https --proxy http --tls-dir /testcerts --expect-timezone "$TZ" --output "$3"
'''
            run = subprocess.run(base + [args.image, 'sh', '-c', script, 'regional-check', winter, summer, '/evidence/' + filename],
                                 text=True, capture_output=True, timeout=90)
            result = {'image': args.image, 'timezone': zone, 'locale': locale, 'winter_offset': winter,
                      'summer_offset': summer, 'ok': run.returncode == 0}
            if run.returncode:
                result.update({'stdout': run.stdout[-1000:], 'stderr': run.stderr[-2000:]})
            else:
                evidence = json.loads((args.output / filename).read_text())
                result['evidence_sha256'] = hashlib.sha256((args.output / filename).read_bytes()).hexdigest()
                result['upstream_originators'] = sorted({r['headers'].get('originator') for r in evidence['records']
                    if 'responses' in r['path'] and r['body'] and r['body'].get('generate') is not False})
            results.append(result)
            print(json.dumps(result), flush=True)
    (args.output / 'summary.json').write_text(json.dumps(results, indent=2) + '\n')
    if any(not result['ok'] for result in results):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
