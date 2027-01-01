#!/bin/bash
# Run only on the fresh signing runner. The build job already set Electron's fuses.
set +x
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?}" "${VERSION:?}" "${DEVELOPER_ID_P12:?}" "${P12_PASSWORD:?}" \
  "${NOTARY_PRIVATE_KEY:?}" "${NOTARY_KEY_ID:?}" "${NOTARY_ISSUER:?}"
# Don't pass credentials through the environment to child processes.
export -n DEVELOPER_ID_P12 P12_PASSWORD NOTARY_PRIVATE_KEY NOTARY_KEY_ID NOTARY_ISSUER
cd "$(dirname "$0")/.."
source scripts/signing.sh
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || signing_error "Invalid release version."

private="$(mktemp -d "$RUNNER_TEMP/kban-sign.XXXXXX")"
keychain="$private/signing.keychain-db"
clean_up() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$private"
}
trap clean_up EXIT
trap 'exit 1' HUP INT TERM

printf '%s' "$DEVELOPER_ID_P12" | base64 -D > "$private/identity.p12"
printf '%s\n' "$NOTARY_PRIVATE_KEY" > "$private/notary.p8"
unset DEVELOPER_ID_P12 NOTARY_PRIVATE_KEY

# Supply Apple's Developer ID G2 intermediate on a clean runner. Import as a certificate only.
curl -fsSL --retry 3 https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer -o "$private/G2.cer"
echo "f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a  $private/G2.cer" |
  shasum -a 256 --check --status
unlock="$(openssl rand -hex 32)"
security create-keychain -p "$unlock" "$keychain"
security set-keychain-settings -lut 7200 "$keychain"
security unlock-keychain -p "$unlock" "$keychain"
# codesign finds identities only in keychains on the search list, even with --keychain.
security list-keychains -d user -s "$keychain"
security import "$private/G2.cer" -k "$keychain"
security import "$private/identity.p12" -P "$P12_PASSWORD" -f pkcs12 -k "$keychain" -T /usr/bin/codesign \
  >/dev/null 2>&1 || signing_error "Could not import the Developer ID identity. Check the .p12 and its password."
unset P12_PASSWORD
rm "$private/identity.p12"
security set-key-partition-list -S apple-tool:,apple: -k "$unlock" "$keychain" >/dev/null
unset unlock
identity="$(developer_identity "$keychain")"
sign=(--keychain "$keychain" --sign "$identity")

notarize() {
  local submission="$1" target="$2" result="$private/result.json"
  # Keep command diagnostics private too, including for malformed credentials.
  xcrun notarytool submit "$submission" --wait --output-format json \
    --key "$private/notary.p8" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" > "$result" 2>/dev/null ||
    signing_error "notarytool could not submit or wait for $submission."
  if [[ "$(plutil -extract status raw "$result")" != Accepted ]]; then
    signing_error "Apple rejected $submission. Check notarytool log for submission $(plutil -extract id raw "$result")."
  fi
  xcrun stapler staple "$target"
  xcrun stapler validate "$target"
}

umask 022
app=release/kban.app
out=release/downloads
mkdir "$out"
sign_app "$app" "${sign[@]}"
verify_app "$app" "$VERSION"
ditto -c -k --sequesterRsrc --keepParent "$app" "$private/submission.zip"
notarize "$private/submission.zip" "$app"

# Both downloads contain the stapled app. Keep the image source separate from all credentials.
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/kban-$VERSION-arm64-mac.zip"
dmg="$out/kban-$VERSION-arm64.dmg"
mkdir release/image
ditto "$app" release/image/kban.app
ln -s /Applications release/image/Applications
hdiutil create -fs HFS+ -format UDZO -volname "kban $VERSION" -srcfolder release/image "$dmg"
codesign --force --timestamp "${sign[@]}" "$dmg"
verify_signature "$dmg"
notarize "$dmg" "$dmg"
