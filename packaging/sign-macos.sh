#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${MACOS_P12_BASE64:?}" "${MACOS_P12_PASSWORD:?}" "${APPLE_TEAM_ID:?}"
tmp="$(mktemp -d "$RUNNER_TEMP/signing.XXXXXXXX")"
keychain="$tmp/temporary.keychain-db"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -f "$tmp/developer.p12"
  rmdir "$tmp" || true
}
trap cleanup EXIT
password="$(openssl rand -hex 32)"
security create-keychain -p "$password" "$keychain"
security unlock-keychain -p "$password" "$keychain"
printf '%s' "$MACOS_P12_BASE64" | base64 -D > "$tmp/developer.p12"
security import "$tmp/developer.p12" -k "$keychain" -P "$MACOS_P12_PASSWORD" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
identity="$(security find-identity -v -p codesigning "$keychain" |
  awk -v team="($APPLE_TEAM_ID)" '/"Developer ID Application: / && index($0, team) {print $2}')"
[[ "$identity" =~ ^[[:xdigit:]]{40}$ ]] || { echo 'Expected one valid Developer ID Application identity' >&2; exit 1; }
case "$1" in
  app)
    app="${EXE%/Contents/MacOS/*}"
    codesign --force --options runtime --timestamp --keychain "$keychain" --sign "$identity" "$app"
    codesign --verify --strict "$app"
    ;;
  dmg)
    : "${APPLE_ID:?}" "${APPLE_APP_PASSWORD:?}"
    codesign --timestamp --keychain "$keychain" --sign "$identity" "$PACKAGE"
    codesign --verify --strict "$PACKAGE"
    xcrun notarytool submit "$PACKAGE" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
      --password "$APPLE_APP_PASSWORD" --wait --output-format json |
      python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin)["status"] == "Accepted" else "Notarization rejected")'
    xcrun stapler staple "$PACKAGE"
    xcrun stapler validate "$PACKAGE"
    ;;
  *) exit 2 ;;
esac
