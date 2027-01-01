#!/usr/bin/env bash
# A slow emulator boot can leave a system "isn't responding" pop-up that covers every app under test.
set -uo pipefail

adb shell settings put global hide_error_dialogs 1

for _ in 1 2 3 4 5; do
  stuck=$(adb shell dumpsys window windows | tr -d '\r' | sed -n 's/.*Window{.* Application Not Responding: \([A-Za-z0-9_.]*\)}.*/\1/p' | sort -u)
  [ -z "$stuck" ] && exit 0
  for process in $stuck; do
    echo "Closing the \"$process isn't responding\" pop-up"
    adb shell "kill -9 \$(pidof $process)"
  done
  sleep 5
done

echo "::warning::A system pop-up is still covering the emulator screen"
