"""Compatibility entry point for the unified updater; no implicit gateway restart."""
from pathlib import Path
import runpy


if __name__ == '__main__':
    runpy.run_path(str(Path(__file__).with_name('update-all.py')),run_name='__main__')
