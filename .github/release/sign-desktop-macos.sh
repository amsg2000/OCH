#!/usr/bin/env bash
# sign-desktop-macos.sh <out dir> <app tarball>...: signs each unsigned .app inside-out with hardened runtime,
# notarizes them in one submission, staples them, and only then builds opencode-desktop-mac-<arch>.{zip,dmg,app.tar.gz}
# from the stapled apps. Dry runs sign ad-hoc and skip notarization. Dev and beta trade larger files for faster
# packaging (zip and dmg at zlib level 1) and skip the .app.tar.gz, which only the retired Tauri updater feed read.
# Notarization reads APPLE_NOTARY_KEY (the .p8 contents), APPLE_NOTARY_KEY_ID and APPLE_NOTARY_ISSUER_ID.
# For a local Herdr RC, use --local-herdr <release dir> <app tarball> with OPENCODE_LOCAL_MAC_SIGNING_IDENTITY
# set to the same signing identity across builds. The development launcher is managed separately.
. "$(dirname "$0")/lib.sh"

local_herdr=false
if [ "${1:-}" = --local-herdr ]; then
  local_herdr=true
  shift
  [ "$#" -eq 2 ] || die "Local Herdr signing requires one output directory and one app tarball"
fi

out=$1
shift
identity=- timestamp=--timestamp=none
zip_level=() dmg_level=() preview=false
case "$OPENCODE_CHANNEL" in dev | beta) preview=true ;; esac
if [ "$preview" = true ]; then zip_level=(--zlibCompressionLevel 1) dmg_level=(-imagekey zlib-level=1); fi
if [ "$local_herdr" = true ]; then
  identity=${OPENCODE_LOCAL_MAC_SIGNING_IDENTITY:-}
  [[ "$identity" =~ ^[[:xdigit:]]{40}$ ]] || die "Set OPENCODE_LOCAL_MAC_SIGNING_IDENTITY to your code-signing identity fingerprint"
elif ! dry_run; then
  identity=$(security find-identity -v -p codesigning build.keychain | sed -n 's/.*"\(Developer ID Application:.*\)"/\1/p' | head -n 1)
  [ -n "$identity" ] || die "Developer ID Application identity not found"
  timestamp=--timestamp
fi
mkdir -p "$out"
if [ "$local_herdr" = true ]; then
  out=$(cd "$out" && pwd -P)
  installed_app="$out/OCH.app"
  apps=$(mktemp -d "$out/.herdr-release.XXXXXX")
  previous_app="$apps/previous.app"
  cleanup_local_herdr() {
    if [ -d "$previous_app" ] && [ ! -e "$installed_app" ]; then
      mv "$previous_app" "$installed_app" || die "Could not restore the previous bundle from $previous_app"
    fi
    rm -rf "$apps"
  }
  trap cleanup_local_herdr EXIT
else
  apps=$(mktemp -d)
fi
sign() {
  if [ "$identity" = - ]; then
    codesign --force --entitlements "$2" --sign "$identity" "$1"
  else
    codesign --force "$timestamp" --options runtime --entitlements "$2" --sign "$identity" "$1"
  fi
}
bundle() {
  find "$apps/$1" -mindepth 1 -maxdepth 1 -name '*.app' -type d
}

for tarball in "$@"; do
  arch=$(basename "$tarball" .app.tar)
  arch=${arch#opencode-desktop-mac-}
  [ "$arch" = arm64 ] || [ "$arch" = x64 ] || die "Unexpected app tarball: $tarball"
  mkdir -p "$apps/$arch"
  tar -xf "$tarball" -C "$apps/$arch"
  if [ "$(find "$apps/$arch" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" != 1 ] || [ -z "$(bundle "$arch")" ]; then
    die "Expected exactly one .app bundle in $tarball"
  fi
  app=$(bundle "$arch")
  if [ "$local_herdr" = true ]; then
    bundle_id=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")
    [ "$bundle_id" = ai.opencode.desktop.herdr-rc ] || die "The app tarball is not an OpenCode Herdr release candidate"
  fi

  # Every nested Mach-O file and bundle, deepest first, then the app itself.
  list=$(mktemp)
  {
    find "$app/Contents" -type f -print0 | while IFS= read -r -d '' file; do
      case "$(file -b --mime-type "$file")" in application/x-mach-binary*) printf '%s\n' "$file" ;; esac
    done
    find "$app/Contents" -type d \( -name '*.app' -o -name '*.framework' \) -print
  } | awk -F/ '{ print NF "\t" $0 }' | sort -t "$(printf '\t')" -k1,1nr | cut -f2- > "$list"
  echo "Signing $(wc -l < "$list" | tr -d ' ') items in $app"
  while IFS= read -r item; do
    if [ "$item" = "$app/Contents/Resources/opencode-cli" ]; then
      # The bundled Bun CLI loads bun-pty's native library; Electron and its helpers do not need this exception.
      sign "$item" "$release_dir/entitlements/desktop-cli.plist"
    else
      sign "$item" "$release_dir/entitlements/desktop.plist"
    fi
  done < "$list"
  sign "$app" "$release_dir/entitlements/desktop.plist"
  codesign --verify --deep --strict --verbose=2 "$app"
done

if [ "$local_herdr" = true ]; then
  if /bin/ps -ax -o comm= | grep -Fx -- "$installed_app/Contents/MacOS/OCH" >/dev/null; then
    die "Quit the running Herdr release before replacing its bundle"
  fi
  if [ -e "$installed_app" ]; then
    bundle_id=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$installed_app/Contents/Info.plist")
    [ "$bundle_id" = ai.opencode.desktop.herdr-rc ] || die "The existing bundle is not an OpenCode Herdr release candidate"
  fi
  # Swap complete, already-signed bundles. Updating Mach-O files in place can invalidate macOS's signature cache.
  if [ -d "$installed_app" ]; then mv "$installed_app" "$previous_app"; fi
  mv "$app" "$installed_app"
  exit 0
fi

if ! dry_run; then
  key=$(mktemp)
  printf '%s\n' "$APPLE_NOTARY_KEY" > "$key"
  ditto -c -k --sequesterRsrc "$apps" "$apps.zip"
  xcrun notarytool submit "$apps.zip" --key "$key" --key-id "$APPLE_NOTARY_KEY_ID" --issuer "$APPLE_NOTARY_ISSUER_ID" \
    --wait --timeout 60m --output-format json > "$apps.json"
  rm -f "$key"
  cat "$apps.json"
  [ "$(jq -r .status "$apps.json")" = Accepted ] || die "Notarization was not accepted"
fi

for dir in "$apps"/*; do
  arch=$(basename "$dir")
  app=$(bundle "$arch")
  name=$(basename "$app")
  if ! dry_run; then
    xcrun stapler staple "$app"
    xcrun stapler validate "$app"
    spctl --assess --type execute --verbose=2 "$app"
  fi
  ditto -c -k ${zip_level[@]+"${zip_level[@]}"} --sequesterRsrc --keepParent "$app" "$out/opencode-desktop-mac-$arch.zip"
  staging=$(mktemp -d)
  ditto "$app" "$staging/$name"
  ln -s /Applications "$staging/Applications"
  hdiutil create -volname "${name%.app}" -srcfolder "$staging" -fs HFS+ -format UDZO ${dmg_level[@]+"${dmg_level[@]}"} -ov "$out/opencode-desktop-mac-$arch.dmg"
  if [ "$preview" = true ]; then continue; fi
  COPYFILE_DISABLE=1 tar --no-mac-metadata -czf "$out/opencode-desktop-mac-$arch.app.tar.gz" -C "$dir" "$name"
done
