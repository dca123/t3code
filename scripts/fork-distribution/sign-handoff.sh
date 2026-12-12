#!/bin/bash
set -euo pipefail
umask 077

[[ $# == 1 && -n ${RUNNER_TEMP:-} && -n ${T3_FORK_SIGNING_P12_BASE64:-} && -n ${T3_FORK_SIGNING_PASSWORD:-} ]] || {
  echo 'sign-handoff: expected a verified staging directory, runner temp path and signing inputs' >&2
  exit 1
}

p12_base64=$T3_FORK_SIGNING_P12_BASE64
password=$T3_FORK_SIGNING_PASSWORD
unset T3_FORK_SIGNING_P12_BASE64 T3_FORK_SIGNING_PASSWORD

shopt -s nullglob
apps=("$1/"*.app)
[[ ${#apps[@]} == 1 && -d ${apps[0]} && ! -L ${apps[0]} ]] || {
  echo 'sign-handoff: expected exactly one staged app bundle' >&2
  exit 1
}

credentials="$RUNNER_TEMP/fork-mac-credentials"
/bin/mkdir -m 700 -- "$credentials"
trap '/bin/rm -rf -- "$credentials"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf '%s' "$p12_base64" | /usr/bin/base64 -D > "$credentials/identity.p12"
printf '%s' "$password" > "$credentials/password"
unset p12_base64 password

T3_FORK_SIGNING_P12="$credentials/identity.p12" \
  T3_FORK_SIGNING_PASSWORD_FILE="$credentials/password" \
  /bin/bash "${BASH_SOURCE[0]%/*}/../fork-release/sign-mac.sh" "${apps[0]}"
