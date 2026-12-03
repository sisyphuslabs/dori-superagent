#!/bin/bash
# Builds 도리 손 (the Safari extension) and installs it to ~/Applications/DoriHand.app. The hand token goes into the
# extension's built background.js at build time and stays out of git (those built copies are ignored). The build products copy is removed so Safari lists one 도리 손 only.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tok="$HOME/.dori-superagent/secrets/browser-hand.token"
[ -s "$tok" ] || { mkdir -p "$(dirname "$tok")"; openssl rand -hex 24 > "$tok"; chmod 600 "$tok"; }
res="$here/xcode/DoriHand/DoriHand Extension/Resources"
cp "$here/ext/manifest.json" "$here/ext/content.js" "$res/"
{ printf 'const DORI_HAND_TOKEN = "%s";\n' "$(cat "$tok")"; cat "$here/ext/background.js"; } > "$res/background.js"
cd "$here/xcode/DoriHand"
xcodebuild -project DoriHand.xcodeproj -scheme DoriHand -configuration Release -derivedDataPath "$here/build" \
  CODE_SIGN_IDENTITY="-" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="" build | grep -E "^error|BUILD (SUCCEEDED|FAILED)"
rm -rf "$HOME/Applications/DoriHand.app"
mv "$here/build/Build/Products/Release/DoriHand.app" "$HOME/Applications/DoriHand.app"
open -g "$HOME/Applications/DoriHand.app"
echo "DORI_HAND_INSTALLED $(plutil -extract version raw "$here/ext/manifest.json" 2>/dev/null || grep -o '"version": "[^"]*"' "$here/ext/manifest.json")"
