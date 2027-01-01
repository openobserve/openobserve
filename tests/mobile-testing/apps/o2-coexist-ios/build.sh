#!/usr/bin/env bash
# A duplicate symbol between the two SDKs fails this build (#18148); Datadog 3.19.0 and later need Xcode 26.
set -euo pipefail
cd "$(dirname "$0")"

export O2_IOS_SDK_VERSION="${O2_IOS_SDK_VERSION:-0.2.0}"
export DD_IOS_SDK_VERSION="${DD_IOS_SDK_VERSION:-3.24.0}"
: "${IOS_SIM_UDID:?set IOS_SIM_UDID to a booted simulator}"

cat > Sources/GeneratedConfig.swift <<SWIFT
enum GeneratedConfig {
    static let host = "${O2_RUM_HOST:-http://127.0.0.1:5080}"
    static let org = "${O2_RUM_ORG:-default}"
    static let token = "${O2_RUM_TOKEN:-REPLACE_ME}"
    static let env = "${O2_RUM_ENV:-testing}"
    static let datadogIntake = "${DD_INTAKE_URL:-http://127.0.0.1:5199}"
}
SWIFT

echo "Linking OpenObserve ${O2_IOS_SDK_VERSION} beside Datadog ${DD_IOS_SDK_VERSION}"
xcodegen generate
xcodebuild -project O2CoexistIOS.xcodeproj -scheme O2CoexistIOS \
  -configuration Debug -sdk iphonesimulator -destination "id=${IOS_SIM_UDID}" \
  -derivedDataPath build build
xcrun simctl bootstatus "$IOS_SIM_UDID" -b
xcrun simctl install "$IOS_SIM_UDID" build/Build/Products/Debug-iphonesimulator/O2CoexistIOS.app
