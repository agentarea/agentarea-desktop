#!/bin/bash
# Cargo runner (src-tauri/.cargo/config.toml): starts the dev app from a small
# .app bundle, signed with the stable dev identity.
# - The bundle gives it a name, an icon and a notification center of its own;
#   macOS shows a bare binary as "exec" and lets it do no more than a banner.
# - The signature keeps Keychain and privacy grants across rebuilds. Without
#   the identity (see dev-signing-setup.sh) it is signed for this build only.
# macOS allows no notifications from a build folder under /tmp.
# It names no URL scheme, so agentarea:// links stay with the installed app.
# Anything else cargo runs (tests, examples) runs as is.
CERT="AgentArea Dev Signing"
bin="$1"
[[ "$(basename "$bin")" == "agentarea-desktop" ]] || exec "$@"
shift

# What `tauri dev --config` changed, else tauri.conf.json. Never the installed app's own id.
conf() {
  local v
  v="$(/usr/bin/plutil -extract "$1" raw -o - - 2>/dev/null <<<"${TAURI_CONFIG:-}")" ||
    v="$(/usr/bin/plutil -extract "$1" raw -o - "$here/tauri.conf.json" 2>/dev/null)" || return 1
  echo "$v"
}
here="$(cd "$(dirname "$0")/../src-tauri" && pwd)"
id="$(conf identifier)"; name="$(conf productName)"; version="$(conf version)"
[[ "$id" == *.dev ]] || { id="$id.dev"; name="$name Dev"; }

app="$(cd "$(dirname "$bin")" && pwd)/$name.app"
bundle() {
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" &&
    cp "$here/icons/icon.icns" "$app/Contents/Resources/icon.icns" &&
    # A clone where the disk can, so it costs neither time nor space.
    { cp -cf "$bin" "$app/Contents/MacOS/agentarea-desktop" 2>/dev/null || cp -f "$bin" "$app/Contents/MacOS/agentarea-desktop"; } &&
    cat >"$app/Contents/Info.plist" <<PLIST || return 1
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key><string>$id</string>
	<key>CFBundleName</key><string>$name</string>
	<key>CFBundleDisplayName</key><string>$name</string>
	<key>CFBundleExecutable</key><string>agentarea-desktop</string>
	<key>CFBundleIconFile</key><string>icon</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>$version</string>
	<key>CFBundleVersion</key><string>$version</string>
	<key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
  # Signed with the bundle's own id: macOS refuses notifications when they differ.
  if security find-identity -v -p codesigning 2>/dev/null | grep -q "$CERT"; then
    codesign -f -s "$CERT" -i "$id" "$app" 2>/dev/null
  else
    codesign -f -s - -i "$id" "$app" 2>/dev/null
  fi
}

# WebKit keeps the page's storage (sign-in, pins, settings) by bundle id, and by
# the binary's name without one: the first start from the bundle brings it along.
storage() {
  local old="$HOME/Library/WebKit/agentarea-desktop" new="$HOME/Library/WebKit/$id"
  [[ -d "$old" && ! -e "$new" ]] || return 0
  cp -cR "$old" "$new.part" 2>/dev/null && mv "$new.part" "$new"
}

if bundle && storage; then
  # So that a notification finds the app's icon, and a click on it this copy.
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app" 2>/dev/null
  exec "$app/Contents/MacOS/agentarea-desktop" "$@"
fi
echo "dev-run: could not make $app; running the bare binary" >&2
exec "$bin" "$@"
