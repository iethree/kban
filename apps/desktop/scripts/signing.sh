# Sourced with set -euo pipefail by sign-release.sh and verify-downloads.sh.
team=43JD98Y785
signing_error() { echo "error: $*" >&2; exit 1; }

developer_identity() {
  local identities matches
  identities="$(security find-identity -v -p codesigning "$1")" || signing_error "Cannot list signing identities."
  matches="$(awk -v team="$team" '
    $1 ~ /^[0-9]+\)$/ && length($2)==40 && $2 ~ /^[0-9a-fA-F]+$/ &&
    $0 ~ ("\"Developer ID Application: .* \\(" team "\\)\"$") {print $2}
  ' <<< "$identities")"
  [[ -n "$matches" && "$matches" != *$'\n'* ]] ||
    signing_error "Expected one valid Developer ID Application identity for team $team."
  echo "$matches"
}

sign_app() {
  local app="$1" frameworks="$1/Contents/Frameworks" path
  local pty="$app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64"
  local electron="$frameworks/Electron Framework.framework/Versions/A"
  shift
  local sign=(codesign --force --options runtime --timestamp "$@")
  local jit=(--entitlements "$(dirname "${BASH_SOURCE[0]}")/entitlements.plist")

  # Sign inside out. Only the main process and renderer run JavaScript with V8.
  # Library validation stays on: the native module has the same team as the app.
  for path in "$pty/pty.node" "$pty/spawn-helper" "$electron"/Libraries/*.dylib \
    "$electron"/Helpers/* "$frameworks/Squirrel.framework/Versions/A/Resources/ShipIt" \
    "$frameworks"/*.framework "$frameworks"/*.app "$app"; do
    case "$path" in
      "$app"|*" Helper (Renderer).app") "${sign[@]}" "${jit[@]}" "$path" ;;
      *) "${sign[@]}" "$path" ;;
    esac
  done
}

verify_signature() {
  local path="$1" details
  codesign --verify --strict "$path"
  details="$(codesign --display --verbose=4 "$path" 2>&1)"
  grep -qx "TeamIdentifier=$team" <<< "$details" &&
    grep -q '^Authority=Developer ID Application: ' <<< "$details" &&
    grep -q '^Timestamp=.' <<< "$details" ||
    signing_error "Wrong team, missing Developer ID signature or missing secure timestamp on $path."
  if [[ "$path" != *.dmg ]]; then
    grep -Eq '^CodeDirectory .*flags=.*runtime' <<< "$details" ||
      signing_error "Missing hardened runtime on $path."
  fi
}

verify_app() {
  local app="$1" version="$2" plist="$1/Contents/Info.plist" path
  local pty="$app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64"
  [[ -d "$app" && ! -L "$app" && -f "$pty/pty.node" && -x "$pty/spawn-helper" ]] ||
    signing_error "Missing kban.app or node-pty binaries in $app."
  [[ "$(plutil -extract CFBundleIdentifier raw "$plist")" == dev.kban.desktop &&
     "$(plutil -extract CFBundleShortVersionString raw "$plist")" == "$version" ]] ||
    signing_error "Expected kban $version in $app."
  codesign --verify --deep --strict "$app"
  verify_signature "$app"
  # --deep doesn't check the signing policy of each binary or code in Resources.
  # Scan independently of the signing list so a new Electron binary can't slip through.
  find "$app" -type f -exec file {} + | sed -n 's/: *Mach-O .*//p' |
    while IFS= read -r path; do
      verify_signature "$path"
    done
}
