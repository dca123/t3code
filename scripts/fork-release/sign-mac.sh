#!/bin/bash
set -euo pipefail
umask 077

fail() { printf 'sign-mac: %s\n' "$*" >&2; exit 1; }

[[ $# == 1 ]] || fail 'usage: sign-mac.sh <app-path>'
[[ $(/usr/bin/uname -s) == Darwin ]] || fail 'macOS is required'
[[ -n ${T3_FORK_SIGNING_P12:-} && -n ${T3_FORK_SIGNING_PASSWORD_FILE:-} ]] ||
  fail 'set T3_FORK_SIGNING_P12 and T3_FORK_SIGNING_PASSWORD_FILE to files outside the app'

app=${1%/}
[[ $app == *.app && ! -L $app && -f $app/Contents/Info.plist ]] ||
  fail 'expected a packaged .app directory'
app=$(/usr/bin/readlink -f -- "$app")
credentials=()
for input in "$T3_FORK_SIGNING_P12" "$T3_FORK_SIGNING_PASSWORD_FILE"; do
  [[ -f $input && -r $input ]] || fail 'a signing input is missing or unreadable'
  resolved=$(/usr/bin/readlink -f -- "$input")
  case $resolved in
    "$app"/*) fail 'signing inputs must not be inside the app' ;;
  esac
  credentials+=("$resolved")
done

source_dir=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")" && pwd -P)
tmp=$(/usr/bin/mktemp -d /tmp/t3-fork-sign.XXXXXXXX)
trap '/bin/rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

/usr/bin/xcrun clang -fobjc-arc -Wall -Wextra -Werror \
  -framework Foundation -framework Security "$source_dir/sign-mac.m" -o "$tmp/sign"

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

"$tmp/sign" "${credentials[@]}" "${paths[@]}"
/usr/bin/codesign --verify --deep --strict --all-architectures --verbose=2 "$app"
