#!/bin/bash
# Verify the actual artifacts downloaded by the release job, without the signing keychain.
set -euo pipefail
source "$(dirname "$0")/signing.sh"
version="${1:?Expected a version}"
dmg="${2:?Expected a downloads directory}/kban-$version-arm64.dmg"
zip="$2/kban-$version-arm64-mac.zip"

verify_copy() {
  verify_app "$1" "$version"
  xcrun stapler validate "$1"
  spctl --assess --type execute --verbose=2 "$1"
}

verify_signature "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"

temp="$(mktemp -d "${TMPDIR:-/tmp}/kban-verify.XXXXXX")"
volume="$temp/volume"
mounted=""
clean_up() {
  if [[ -n "$mounted" ]] && ! hdiutil detach -quiet "$volume"; then
    echo "Couldn't unmount $volume. Leaving the temporary folder in place." >&2
    return
  fi
  rm -rf "$temp"
}
trap clean_up EXIT
trap 'exit 1' HUP INT TERM
ditto -x -k "$zip" "$temp/update"
verify_copy "$temp/update/kban.app"
mkdir "$volume"
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$volume" "$dmg"
mounted=1
verify_copy "$volume/kban.app"
hdiutil detach -quiet "$volume"
mounted=""
