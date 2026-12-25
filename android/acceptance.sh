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
result=$(mktemp "$RUNNER_TEMP/transit-instrumentation.XXXXXXXX")
trap 'rm -f "$result" "$result.png"' EXIT
status=0
timeout 6m adb shell am instrument -w -r desk.transit.test/androidx.test.runner.AndroidJUnitRunner > "$result" 2>&1 || status=$?

# Never echo the runner stream, exception stack or HTTP body. Even on a
# timeout collect the last safe progress marker and pre-token screenshot.
if adb exec-out run-as desk.transit cat files/acceptance-compose.png > "$result.png" 2>/dev/null &&
   [[ $(file -b --mime-type "$result.png") == image/png ]]; then
  cp "$result.png" acceptance/compose.png
fi
adb exec-out run-as desk.transit cat files/acceptance-checks.txt 2>/dev/null |
  grep -Ex 'cycle=[0-5] phase=[A-Z_]+ (started|ok|failed=[A-Z0-9_]+)|cycle=[1-5] upload=ok download=ok stopped=true goroutines=[0-9]+|sqlite=3\.[0-9]+\.[0-9]+|loopback_without_nearby_permission=true|completed=5' |
  tee acceptance/checks.txt || { echo 'phase=REPORT failed=UNAVAILABLE'; exit 1; }
if (( status != 0 )); then echo 'phase=INSTRUMENTATION failed=RUNNER'; exit "$status"; fi
grep -Fq 'OK (1 test)' "$result"
grep -Fq 'INSTRUMENTATION_CODE: -1' "$result"
test "$(grep -c 'phase=RAW_RECEIPT ok$' acceptance/checks.txt)" -eq 3
test "$(grep -c 'phase=MULTIPART ok$' acceptance/checks.txt)" -eq 2
grep -q '^completed=5$' acceptance/checks.txt
test -s acceptance/compose.png
