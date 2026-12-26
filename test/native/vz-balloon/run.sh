#!/bin/bash
# Pass an uncompressed arm64 Linux Image. No production disk or initrd is used.
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
[[ "$(uname -sm)" == "Darwin arm64" && $# == 1 && -f "$1" ]] || {
  echo "Usage on Apple Silicon: $0 /absolute/path/to/Image" >&2
  exit 2
}
work="$(mktemp -d "${TMPDIR:-/tmp}/vz-balloon.XXXXXXXX")"
trap 'rm -f "$work/guest/init" "$work/lab" "$work/initrd.gz" "$work/Image"; rmdir "$work/guest" "$work"' EXIT
mkdir "$work/guest"
ln -s "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")" "$work/Image"
cd "$work"
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o guest/init "$src/init.go"
(cd guest && echo init | cpio -o -H newc | gzip -1 > ../initrd.gz)
swiftc "$src/main.swift" -o lab
codesign --force --sign - --entitlements "$src/entitlements.plist" lab
./lab
