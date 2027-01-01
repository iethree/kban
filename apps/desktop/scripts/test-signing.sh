#!/bin/bash
# Exercise the CI scripts with fake identities and Apple services. ditto, plutil and file are real.
set -euo pipefail
cd "$(dirname "$0")/.."
temp="$(mktemp -d "${TMPDIR:-/tmp}/kban-sign-test.XXXXXX")"
trap 'rm -rf "$temp"' EXIT
mkdir "$temp"/{scripts,bin,runner,release}
cp scripts/{sign-release,signing,verify-downloads}.sh scripts/entitlements.plist "$temp/scripts/"
cd "$temp"
export PATH="$temp/bin:/usr/bin:/bin:/usr/sbin:/sbin" LOG="$temp/log" RUNNER_TEMP="$temp/runner"
fail() { echo "FAILED $*" >&2; exit 1; }
reject() { if "$@" > "$temp/out" 2>&1; then fail "accepted $*"; fi; }

# Keep the bundle small, with real Mach-O files in both nested locations.
app=release/kban.app
pty="$app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64"
frameworks="$app/Contents/Frameworks"
electron="$frameworks/Electron Framework.framework/Versions/A"
mkdir -p "$pty" "$electron"/{Libraries,Helpers} "$frameworks/kban Helper (Renderer).app" "$frameworks/Squirrel.framework/Versions/A/Resources"
for file in "$pty/pty.node" "$pty/spawn-helper" "$electron/Libraries/test.dylib" "$electron/Helpers/helper" \
  "$frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"; do
  cp /usr/bin/true "$file"
done
echo '{"CFBundleIdentifier":"dev.kban.desktop","CFBundleShortVersionString":"1.2.3"}' > "$app/Contents/Info.plist"

cat > bin/security <<'SH'
#!/bin/bash
set -eu
[[ "$*" == *"$RUNNER_TEMP/"* && -z "${P12_PASSWORD:-}${NOTARY_PRIVATE_KEY:-}" ]] || exit 1
case "$1" in
  create-keychain) touch "${!#}" ;;
  list-keychains) [[ "$2 $3 $4" == "-d user -s" ]]; touch "$RUNNER_TEMP/searchable" ;;
  delete-keychain) rm -f "$RUNNER_TEMP/searchable"; echo deleted >> "$LOG" ;;
  import) if [[ "$2" == *.p12 ]]; then [[ "$(cat "$2")" == identity && "$*" == *"-P example "* ]]; fi ;;
  find-identity)
    echo "  1) $ID \"Developer ID Application: Example (${TEAM:-43JD98Y785})\""
    if [[ -n "${DUPLICATE:-}" ]]; then echo "  2) $ID \"Developer ID Application: Other (43JD98Y785)\""; fi ;;
esac
SH
cat > bin/codesign <<'SH'
#!/bin/bash
set -eu
file="${!#}"
case "$1" in
  --force)
    # The real codesign finds identities only in keychains on the search list, even with --keychain.
    [[ -f "$RUNNER_TEMP/searchable" ]] || { echo "$ID: no identity found" >&2; exit 1; }
    [[ "$*" == *"--sign $ID "* && "$*" == *"--keychain $RUNNER_TEMP/"* && "$*" == *--timestamp* && "$*" != *--deep* ]] || exit 1
    [[ "$file" == *.dmg || "$*" == *"--options runtime"* ]] || exit 1
    if [[ "$file" == */kban.app || "$file" == *"(Renderer).app" ]]; then
      [[ "$*" == *"--entitlements scripts/entitlements.plist"* ]] || exit 1
    else
      [[ "$*" != *--entitlements* ]] || exit 1
    fi
    echo "sign ${file##*/}" >> "$LOG" ;;
  --verify) [[ "$file" != *"${INVALID:-none}"* ]] ;;
  --display)
    echo 'Authority=Developer ID Application: Test (43JD98Y785)'
    echo "TeamIdentifier=${SIGNED_TEAM:-43JD98Y785}"
    if [[ -z "${NO_RUNTIME:-}" ]]; then echo 'CodeDirectory v=20500 flags=0x10000(runtime)'; fi
    if [[ "$file" != *"${NO_TIMESTAMP:-none}"* ]]; then echo 'Timestamp=Today'; fi ;;
  *) exit 1 ;;
esac
SH
cat > bin/xcrun <<'SH'
#!/bin/bash
set -eu
echo "$1 $2 ${3##*/}" >> "$LOG"
case "$1 $2" in
  "notarytool submit")
    [[ "$*" == *"--wait --output-format json --key $RUNNER_TEMP/"* && "$*" == *"--key-id test-id --issuer issuer" ]] || exit 1
    [[ "$(cat "$8")" == private-key && -f "$3" ]] || exit 1
    status=Accepted
    if [[ "$3" == *"${REJECT:-none}" ]]; then status=Invalid; fi
    echo "{\"status\":\"$status\",\"id\":\"test\"}" ;;
  "stapler staple")
    if [[ -d "$3" ]]; then touch "$3/ticket"; else echo ticket >> "$3"; fi ;;
  "stapler validate")
    [[ "$3" != *"${UNTICKETED:-none}"* ]] || exit 1
    if [[ -d "$3" ]]; then [[ -f "$3/ticket" ]]; else grep -q ticket "$3"; fi ;;
  *) exit 1 ;;
esac
SH
cat > bin/hdiutil <<'SH'
#!/bin/bash
set -eu
case "$1" in
  create) [[ -f release/image/kban.app/ticket ]] || exit 1; echo image > "${!#}" ;;
  attach) while [[ "$1" != -mountpoint ]]; do shift; done; ditto release/image/kban.app "$2/kban.app" ;;
  detach) echo detached >> "$LOG" ;;
esac
SH
cat > bin/spctl <<'SH'
#!/bin/bash
echo "assess ${!#}" >> "$LOG"
[[ "${!#}" != *"${DENIED:-none}"* ]] || exit 1
SH
printf '#!/bin/bash\necho G2 > "${!#}"\n' > bin/curl
printf '#!/bin/bash\ncat >/dev/null\n' > bin/shasum
chmod +x bin/*

export VERSION=1.2.3 ID=0123456789012345678901234567890123456789
export DEVELOPER_ID_P12=aWRlbnRpdHk= P12_PASSWORD=example NOTARY_PRIVATE_KEY=private-key NOTARY_KEY_ID=test-id NOTARY_ISSUER=issuer
for name in DEVELOPER_ID_P12 P12_PASSWORD NOTARY_PRIVATE_KEY NOTARY_KEY_ID NOTARY_ISSUER; do
  reject env -u "$name" scripts/sign-release.sh
  grep -q "$name" "$temp/out" || fail "missing $name"
done

cleaned() {
  [[ "$(tail -1 "$LOG")" == deleted && -z "$(ls -A "$RUNNER_TEMP")" ]] || fail "keychain or key left behind"
}
for problem in TEAM=wrong DUPLICATE=1 REJECT=.zip REJECT=.dmg; do
  : > "$LOG"
  reject env "$problem" scripts/sign-release.sh
  cleaned
  if [[ "$problem" == REJECT=* ]]; then grep -q "Apple rejected .*${problem#REJECT=}" "$temp/out" || fail "$problem"; fi
  rm -rf release/image release/downloads "$app/ticket"
done

: > "$LOG"
scripts/sign-release.sh
cleaned
grep -q '^sign pty.node$' "$LOG"
grep -q '^sign spawn-helper$' "$LOG"
grep -q '^sign kban-1.2.3-arm64.dmg$' "$LOG"
verify=(scripts/verify-downloads.sh 1.2.3 release/downloads)
"${verify[@]}"
[[ "$(grep -c '^assess ' "$LOG")" == 3 ]] || fail "expected three Gatekeeper assessments"
for problem in SIGNED_TEAM=wrong NO_RUNTIME=1 NO_TIMESTAMP=pty.node INVALID=spawn-helper \
  UNTICKETED=.dmg UNTICKETED=update/kban.app DENIED=volume/kban.app; do
  reject env "$problem" "${verify[@]}"
done
[[ "$(tail -1 "$LOG")" == detached ]] || fail "mount left behind after denial"
