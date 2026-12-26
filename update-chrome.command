#!/bin/bash
set -eu
cd "$(dirname "$0")"
export LIMA_HOME="$HOME/.codex-vmapi/lima"
export PATH="$HOME/.codex-vmapi/lima-2.2.0/bin:$PATH"
case "${1:-}" in
  --prepare|--build|--install|--help) ;;
  *) set -- --install "$@" ;;
esac
if [ "$1" = --install ]; then shift; set -- --install --chrome-only "$@"; fi
exec python3 scripts/host/update-official-browsers.py "$@"
