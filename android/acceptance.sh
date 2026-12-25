#!/usr/bin/env bash
set -euo pipefail

mkdir -p acceptance
adb install -t -r android/app/build/outputs/apk/debug/app-debug.apk
adb install -t -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell pm grant desk.transit android.permission.POST_NOTIFICATIONS
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard

# am instrument can return zero even when a test fails. Require JUnit's
# positive completion marker and the final Android instrumentation status.
result="$RUNNER_TEMP/transit-instrumentation.txt"
timeout 6m adb shell am instrument -w -r desk.transit.test/androidx.test.runner.AndroidJUnitRunner > "$result"
sed -E 's@/(share|t)/[^[:space:]]+@/[redacted]@g' "$result"
adb exec-out run-as desk.transit cat files/acceptance-checks.txt > acceptance/checks.txt
adb exec-out run-as desk.transit cat files/acceptance-compose.png > acceptance/compose.png
grep -Fq 'OK (1 test)' "$result"
grep -Fq 'INSTRUMENTATION_CODE: -1' "$result"
grep -q '^completed=5$' acceptance/checks.txt
test -s acceptance/compose.png
