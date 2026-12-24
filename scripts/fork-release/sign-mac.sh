#!/bin/bash
set -euo pipefail
umask 077

fail() { printf 'sign-mac: %s\n' "$*" >&2; exit 1; }

[[ $# == 2 ]] || fail 'usage: sign-mac.sh <app-path> <identity-sha1>'
[[ $(/usr/bin/uname -s) == Darwin ]] || fail 'macOS is required'
app=${1%/}
[[ $app == *.app && ! -L $app && -f $app/Contents/Info.plist ]] ||
  fail 'expected a packaged .app directory'
app=$(/usr/bin/readlink -f -- "$app")
identity=$2
tmp=$(/usr/bin/mktemp -d /tmp/t3-fork-sign.XXXXXXXX)
trap '/bin/rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Electron keeps some native code outside the directories codesign walks with --deep.
/usr/bin/find -d "$app" \( \
  -type d \( -name '*.app' -o -name '*.xpc' -o -path '*.framework/Versions/*' \) -o \
  -type f \( -name '*.dylib' -o -name '*.node' -o -name '*.so' -o -name ShipIt \) \
  \) -print0 > "$tmp/paths"

paths=()
while IFS= read -r -d '' path; do
  if [[ -f $path ]]; then
    kind=$(/usr/bin/file -b -- "$path")
    [[ $kind == Mach-O* ]] || continue
  elif [[ $path != *.app && $path != *.xpc && ${path%/*} != *.framework/Versions ]]; then
    continue
  fi
  paths+=("$path")
done < "$tmp/paths"

/usr/bin/codesign --force --timestamp=none --sign "$identity" "${paths[@]}"
/usr/bin/codesign --verify --deep --strict --all-architectures --verbose=2 "$app"
