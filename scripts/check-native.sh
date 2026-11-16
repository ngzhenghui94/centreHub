#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
swiftc -parse-as-library Apps/Shared/Models.swift Tests/NativeChecks.swift -o build/native-checks -module-cache-path build/swift-cache
build/native-checks
swiftc -parse-as-library Apps/Shared/Models.swift Apps/Shared/Connection.swift Apps/Shared/HubStore.swift Apps/Shared/Notifications.swift Tests/NetworkChecks.swift -o build/network-checks -module-cache-path build/swift-cache
node Tests/network-check.mjs
