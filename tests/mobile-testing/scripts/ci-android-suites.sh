#!/usr/bin/env bash
# The coexistence app takes new Datadog releases, so its failure must not stop the older suites from running.
set -uo pipefail
cd "$(dirname "$0")/.."

bash scripts/clear-android-popups.sh

status=0
BLOB_REPORT_NAME=report-android.zip npx playwright test --project=rn-android --project=android-native || status=1

export PLAYWRIGHT_BLOB_OUTPUT_DIR=blob-report-coexist
adb install -r apps/o2-coexist-android/app/build/outputs/apk/debug/app-debug.apk &&
  BLOB_REPORT_NAME=report-android-coexist.zip npx playwright test --project=coexist-android || status=1

exit "$status"
