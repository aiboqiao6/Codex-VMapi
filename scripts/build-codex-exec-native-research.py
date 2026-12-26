"""Build an isolated, pinned Codex exec-native research candidate. Never deploys it."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
PATCH_DIR = ROOT / 'patches/codex-exec-native-research'


def digest(file):
    checksum = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            checksum.update(block)
    return checksum.hexdigest()


def command(*args, cwd=None, capture=False, env=None):
    return subprocess.run(args, cwd=cwd, env=env, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None)


def prepare_source(source, manifest):
    if source == ROOT or source == ROOT.parent / 'vm2api' or source in ROOT.parents:
        raise ValueError('Use a dedicated disposable source directory')
    if not source.exists():
        source.parent.mkdir(parents=True, exist_ok=True)
        command('git', 'clone', '--depth', '1', '--branch', manifest['tag'], '--single-branch',
                'https://github.com/openai/codex.git', str(source))
    revision = command('git', 'rev-parse', 'HEAD', cwd=source, capture=True).stdout.strip()
    if revision != manifest['commit']:
        raise RuntimeError('Source revision differs from the pinned official commit')
    if command('git', 'status', '--porcelain', cwd=source, capture=True).stdout.strip():
        raise RuntimeError('Source must be clean; no files were reset')
    patches = []
    for filename, expected in manifest['patches'].items():
        patch = PATCH_DIR / filename
        if patch.name != filename or digest(patch) != expected:
            raise RuntimeError('Research patch checksum mismatch')
        patches.append(patch)
    # Validate the entire series before mutating a clean checkout. A corrupt
    # later patch must not leave the earlier patches partly applied.
    for patch in patches:
        command('git', 'apply', '--check', str(patch), cwd=source)
        command('git', 'apply', str(patch), cwd=source)
    # Published Cargo.lock has 0.0.0 workspace entries while manifests say
    # 0.160.0. Change only those root-workspace entries; never resolve a newer
    # third-party dependency to make the research candidate compile.
    lock = source / 'codex-rs/Cargo.lock'
    text = lock.read_text()
    pattern = r'(\[\[package\]\]\nname = "[^"]+"\nversion = ")0\.0\.0("\n)(?!source = )'
    text, count = re.subn(pattern, r'\g<1>0.160.0\2', text)
    lock.write_text(text)
    return count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--prepare-only', action='store_true')
    parser.add_argument('--jobs', type=int, default=1)
    parser.add_argument('--official-package', type=Path, help='Verified official package directory, for helper packaging')
    parser.add_argument('--output', type=Path, help='New artifact folder; never an existing deployment directory')
    args = parser.parse_args()
    if not 1 <= args.jobs <= 8:
        parser.error('--jobs must be between 1 and 8')
    if bool(args.official_package) != bool(args.output):
        parser.error('--official-package and --output must be provided together')
    if args.output and args.output.exists():
        parser.error('--output must be a new artifact directory')
    manifest = json.loads((PATCH_DIR / 'manifest.json').read_text())
    source = args.source.resolve()
    count = prepare_source(source, manifest)
    report = {'source': str(source), 'upstream_commit': manifest['commit'], 'workspace_lock_entries_normalized': count,
              'research_only': True, 'installed': False}
    if not args.prepare_only:
        env = dict(os.environ)
        env.update({'CARGO_NET_GIT_FETCH_WITH_CLI': 'true', 'CARGO_PROFILE_DEV_DEBUG': '0', 'CARGO_PROFILE_DEV_INCREMENTAL': 'false'})
        command('cargo', 'build', '--locked', '-p', 'codex-exec', '--bin', 'codex-exec', '-j', str(args.jobs),
                cwd=source / 'codex-rs', env=env)
        target = Path(env.get('CARGO_TARGET_DIR', source / 'codex-rs/target'))
        if not target.is_absolute():
            target = source / 'codex-rs' / target
        binary = target / 'debug' / ('codex-exec.exe' if os.name == 'nt' else 'codex-exec')
        report.update({'binary': str(binary), 'sha256': digest(binary)})
        if args.output:
            package = args.official_package.resolve()
            if digest(package / 'bin/codex') != manifest['official_binary_sha256']:
                raise RuntimeError('Official package baseline checksum mismatch')
            for name in ['bin/codex-code-mode-host', 'codex-path/rg', 'codex-resources/bwrap', 'codex-package.json']:
                if not (package / name).is_file():
                    raise RuntimeError('Official complete package is required')
            shutil.copytree(package, args.output / 'package', symlinks=False)
            destination = args.output / 'package/bin/codex-exec'
            shutil.copy2(binary, destination)
            report['artifact_files'] = {file.relative_to(args.output).as_posix(): digest(file)
                                        for file in sorted(args.output.rglob('*')) if file.is_file()}
            (args.output / 'research-build.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
