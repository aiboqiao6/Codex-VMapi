#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# The Windows launcher reads these same lists with the system tar.exe.
# BSD tar only honors the last -T, so provide a single combined list.
{
  cat scripts/host/bundle-files.txt
  if [[ -f web/dist/index.html ]]; then
    echo web/dist
  else
    cat scripts/host/bundle-web.txt
  fi
} | COPYFILE_DISABLE=1 tar -cf - -X scripts/host/bundle-exclude.txt -T -
