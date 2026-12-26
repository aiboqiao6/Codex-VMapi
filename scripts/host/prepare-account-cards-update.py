"""Prepare the shared update through the account console builder."""
import argparse
from pathlib import Path
import runpy

ROOT = Path(__file__).resolve().parents[2]
BASELINE = ROOT / '.runtime/account-console-compaction-replay-update'


def prepare(dist, destination, baseline=BASELINE):
    builder = runpy.run_path(str(Path(__file__).with_name('prepare-resident-update.py')))
    builder['build'](dist, baseline, destination)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, required=True)
    parser.add_argument('--destination', type=Path, required=True)
    parser.add_argument('--baseline', type=Path, default=BASELINE)
    args = parser.parse_args()
    prepare(args.dist, args.destination, args.baseline)
