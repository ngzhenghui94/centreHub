#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
target="${1:-mac}"
case "$target" in mac|ios|device|all) ;; *) echo "Usage: $0 [mac|ios|device|all]" >&2; exit 2 ;; esac
mkdir -p build/resources
npm --prefix bridge run build
cp bridge/dist/centrehub-bridge.mjs build/resources/centrehub-bridge.mjs
cp bridge/dist/claude-agent-sdk-NOTICE.md build/resources/claude-agent-sdk-NOTICE.md
xcodegen generate --spec project.yml --project build
if [[ "$target" == mac || "$target" == all ]]; then
  xcodebuild -project build/CentreHub.xcodeproj -scheme CentreHubMac -configuration Release -derivedDataPath build/DerivedData -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO build
  test -s build/DerivedData/Build/Products/Release/CentreHub.app/Contents/Resources/centrehub-bridge.mjs
  test -s build/DerivedData/Build/Products/Release/CentreHub.app/Contents/Resources/claude-agent-sdk-NOTICE.md
  test -x build/DerivedData/Build/Products/Release/CentreHub.app/Contents/MacOS/CentreHub
  codesign --force --sign "${CENTREHUB_SIGNING_IDENTITY:--}" build/DerivedData/Build/Products/Release/CentreHub.app
  codesign --verify --strict build/DerivedData/Build/Products/Release/CentreHub.app
fi
if [[ "$target" == ios || "$target" == all ]]; then
  xcodebuild -project build/CentreHub.xcodeproj -scheme CentreHubPhone -configuration Debug -derivedDataPath build/DerivedData -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
fi
if [[ "$target" == device ]]; then
  xcodebuild -project build/CentreHub.xcodeproj -scheme CentreHubPhone -configuration Release -derivedDataPath build/DerivedData -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
fi
