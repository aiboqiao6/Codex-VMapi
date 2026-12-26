#!/bin/bash
set -eu
cd "$(dirname "$0")"
export LIMA_HOME="$HOME/.codex-vmapi/lima"
export PATH="$HOME/.codex-vmapi/lima-2.2.0/bin:$PATH"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec python3 scripts/host/update-codex-cli.py --latest "$@"
