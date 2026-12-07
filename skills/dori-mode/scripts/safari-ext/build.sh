#!/bin/bash
# Builds 도리 손 (the Safari extension) and installs it to ~/Applications/DoriHand.app. The hand token goes into the
# extension's built background.js at build time and stays out of git (those built copies are ignored). The build products copy is removed so Safari lists one 도리 손 only.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# The hand token: keychain dori-browser-hand.token first (dori vault), else the 0600 file, made once when neither has it.
tok="$HOME/.dori-superagent/secrets/browser-hand.token"
# Only "not in the keychain" (exit 44) falls back: any other failure stops here, never minting a token the bridge lacks.
set +e
hand="$(security find-generic-password -a dori -s dori-browser-hand.token -w 2>/dev/null)"
code=$?
set -e
if [ "$code" -ne 0 ] && [ "$code" -ne 44 ]; then
  echo "DORI_HAND_FAILED the keychain did not hand over dori-browser-hand.token (security exit $code)" >&2
  exit 1
fi
if [ -z "$hand" ]; then
  [ -s "$tok" ] || { mkdir -p "$(dirname "$tok")"; openssl rand -hex 24 > "$tok"; chmod 600 "$tok"; }
  hand="$(cat "$tok")"
fi
# The token goes into JavaScript between quotes: only the hex (or other plain) characters a token is made of may go there.
[[ "$hand" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "DORI_HAND_FAILED the hand token has characters that cannot go into background.js" >&2; exit 1; }
res="$here/xcode/DoriHand/DoriHand Extension/Resources"
cp "$here/ext/manifest.json" "$here/ext/content.js" "$res/"
{ printf 'const DORI_HAND_TOKEN = "%s";\n' "$hand"; cat "$here/ext/background.js"; } > "$res/background.js"
# Signed with the owner's Apple Development certificate when an Apple account is in Xcode (2026-12-04), so Safari keeps
# the extension across restarts without 'Allow unsigned extensions' and the Mac password. The team is the account's
# first team in Xcode's own settings (DORI_HAND_TEAM overrides); without one it falls back to the local ad-hoc signature.
team="${DORI_HAND_TEAM:-$(defaults export com.apple.dt.xcodebuild - 2>/dev/null | python3 -c 'import plistlib,sys
d=plistlib.loads(sys.stdin.buffer.read()).get("IDEProvisioningTeamByIdentifier",{})
print(next((t["teamID"] for ts in d.values() for t in ts if t.get("teamID")),""))' 2>/dev/null)}"
if [ -n "$team" ]; then
  sign=(-allowProvisioningUpdates DEVELOPMENT_TEAM="$team" CODE_SIGN_STYLE=Automatic)
else
  sign=(CODE_SIGN_IDENTITY="-" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="")
fi
cd "$here/xcode/DoriHand"
xcodebuild -project DoriHand.xcodeproj -scheme DoriHand -configuration Release -derivedDataPath "$here/build" \
  "${sign[@]}" build | grep -E "^error|BUILD (SUCCEEDED|FAILED)"
# The installed app is updated in place, never removed first: Safari turns 도리 손 off the moment its app is gone,
# even for the second it takes to move the new one in (2026-12-04, "Unable to find this application extension record").
built="$here/build/Build/Products/Release/DoriHand.app"
mkdir -p "$HOME/Applications/DoriHand.app"
rsync -a --delete "$built/" "$HOME/Applications/DoriHand.app/"
# Xcode registers the build copy too, and Safari may load 도리 손 from it: once that copy is deleted Safari cannot load
# the extension at all ("WKWebExtensionErrorDomain Code=2", 2026-12-04). The copy is unregistered before it goes.
ls=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
"$ls" -u "$built"
rm -rf "$built"
"$ls" -f "$HOME/Applications/DoriHand.app"
open -g "$HOME/Applications/DoriHand.app"
echo "DORI_HAND_INSTALLED $(plutil -extract version raw "$here/ext/manifest.json" 2>/dev/null || grep -o '"version": "[^"]*"' "$here/ext/manifest.json")"
