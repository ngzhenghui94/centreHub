#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
source_app=build/DerivedData/Build/Products/Release/CentreHub.app
[[ -d "$source_app" ]] || { echo 'Build first: scripts/build.sh mac' >&2; exit 1; }
[[ -s "$source_app/Contents/Resources/centrehub-bridge.mjs" && -x "$source_app/Contents/MacOS/CentreHub" ]] || { echo 'App bundle is incomplete; rebuild before installing' >&2; exit 1; }
[[ -s "$source_app/Contents/Resources/claude-agent-sdk-NOTICE.md" ]] || { echo 'Dependency notice is missing; rebuild before installing' >&2; exit 1; }
codesign --verify --strict "$source_app"
identifier=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$source_app/Contents/Info.plist")
[[ "$identifier" == com.centrehub.mac ]] || { echo 'Unexpected application identity' >&2; exit 1; }
if [[ -d /Applications/CentreHub.app ]]; then
  installed=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' /Applications/CentreHub.app/Contents/Info.plist)
  [[ "$installed" == "$identifier" ]] || { echo 'A different application uses this name; refusing replacement' >&2; exit 1; }
fi
staging=$(mktemp -d /Applications/.CentreHub-install.XXXXXX)
trap 'rm -rf "$staging"' EXIT
ditto "$source_app" "$staging/CentreHub.app"
codesign --verify --strict "$staging/CentreHub.app"
if [[ -d /Applications/CentreHub.app ]]; then mv /Applications/CentreHub.app "$staging/previous.app"; fi
if ! mv "$staging/CentreHub.app" /Applications/CentreHub.app; then
  if [[ -d "$staging/previous.app" ]]; then mv "$staging/previous.app" /Applications/CentreHub.app; fi
  exit 1
fi
open /Applications/CentreHub.app
