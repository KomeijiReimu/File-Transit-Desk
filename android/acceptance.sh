#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

fail() { printf 'phase=%s failed=%s\n' "$1" "$2"; exit 1; }
device() {
  local phase=$1
  shift
  adb "$@" >/dev/null 2>&1 || fail "$phase" ADB
}

[[ $(adb shell getprop ro.boot.qemu 2>/dev/null | tr -d '\r') == 1 ||
   $(adb shell getprop ro.kernel.qemu 2>/dev/null | tr -d '\r') == 1 ]] || fail READY EMULATOR_REQUIRED
[[ $(adb shell getprop ro.hardware 2>/dev/null | tr -d '\r') =~ ^(ranchu|goldfish)$ &&
   $(adb shell getprop ro.product.cpu.abi 2>/dev/null | tr -d '\r') == x86_64 ]] || fail READY EMULATOR_REQUIRED
mkdir -p acceptance
device INSTALL_APP install -t -r android/app/build/outputs/apk/debug/app-debug.apk
device INSTALL_TEST install -t -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
device GRANT shell pm grant desk.transit android.permission.POST_NOTIFICATIONS
device WAKE shell input keyevent KEYCODE_WAKEUP
device UNLOCK shell wm dismiss-keyguard

# am instrument can return zero even when a test fails. Require JUnit's
# positive completion marker and the final Android instrumentation status.
result=$(mktemp "$RUNNER_TEMP/transit-instrumentation.XXXXXXXX")
trap 'rm -f "$result" "$result.png"' EXIT
status=0
timeout 6m adb shell am instrument -w -r desk.transit.test/androidx.test.runner.AndroidJUnitRunner > "$result" 2>&1 || status=$?

# Never echo the runner stream, exception stack or HTTP body. Even on a
# timeout collect only the last safe progress markers. Never copy stale files
# from a previous app run or arbitrary assets from the device.
visitor='SCREENSHOT|VISITOR_SCREEN|LOOPBACK_UI|LOCAL_LINK|VISIT|ACTIVITY|PASSWORD|OPEN_ACCESS|LIMITS|LIVE_FILES|FILE_CONTROLS|VISITOR_CHAT'
extra='SHARE_SEND|SHARE_PENDING|SHARE_CONFIRM|SHARE_COPY|SHARE_CLEANUP|EXPORT_PICK|EXPORT_BYTES|EXPORT_CLEANUP|LEGACY_INBOX|IMMEDIATE_STOP|STOPPED|DARK_MODE|INBOX_SCREEN|RESTORE_THEME|SHARE_INCOMING|SAF_FOLDER'
phases="READY|NETWORK|IMPORT|START|HEALTH|QUICK_GUARD|OLD_TOKEN|UPLOAD_TOKEN|RAW_LEASE|RAW_UPLOAD|RAW_VALIDATE|RAW_RECEIPT|RAW_FAILURE_RECEIPT|MULTIPART|INBOX|DOWNLOAD_TOKEN|DOWNLOAD_LEASE|DOWNLOAD|INBOX_UI|STOP_UI|STOP_NOTIFICATION|STOPPED|GOROUTINES|PAUSE_OPEN|PAUSE_LEASE|PAUSE_SEND|PAUSE_REGISTER|DRAIN|CONFIRM_CANCEL|$visitor|$extra"
failures='HTTP_400_FORMAT|HTTP_400_STREAM|HTTP_400_READ|HTTP_400_SIZE|HTTP_400|HTTP_401|HTTP_403|HTTP_404|HTTP_409|HTTP_411|HTTP_413|HTTP_429|HTTP_5XX|HTTP_OTHER|NETWORK_TIMEOUT|IO|PERMISSION|JSON|ASSERTION|UNEXPECTED'
probes='SPACE_BYTES|DIRECTORY|CREATE|WRITE|CHMOD|HARDLINK|CLOSE|REMOVE_LINK|REMOVE_FILE|REMOVE_DIR'
states='READY|UPLOADING|COMMITTING|COMPLETED|FAILED|CANCELLED|UNKNOWN|UNAVAILABLE'
adb exec-out run-as desk.transit cat files/acceptance-checks.txt 2>/dev/null |
  grep -Ex -e "cycle=[0-5] phase=($phases) (started|ok|failed=($failures)|http=(0|[1-5][0-9]{2})|state=($states))" \
    -e "probe=($probes) (ok|ok value=[0-9]{1,19}|failed errno=[0-9]{1,5}|skipped)" \
    -e 'cycle=[1-5] upload=ok download=ok stopped=true goroutines=[0-9]{1,9}|sqlite=3\.[0-9]{1,4}\.[0-9]{1,4}|loopback_without_nearby_permission=true|completed=5' |
  tee acceptance/checks.txt || fail REPORT UNAVAILABLE
if (( status != 0 )); then echo 'phase=INSTRUMENTATION failed=RUNNER'; exit "$status"; fi
grep -Fq 'OK (1 test)' "$result" || fail INSTRUMENTATION JUNIT
grep -Fq 'INSTRUMENTATION_CODE: -1' "$result" || fail INSTRUMENTATION EXIT_CODE
test "$(grep -c 'phase=RAW_RECEIPT ok$' acceptance/checks.txt)" -eq 3 || fail RAW_RECEIPT COUNT
test "$(grep -c 'phase=MULTIPART ok$' acceptance/checks.txt)" -eq 2 || fail MULTIPART COUNT
grep -Fxq 'cycle=0 phase=NETWORK ok' acceptance/checks.txt || fail NETWORK MISSING
for phase in ${visitor//|/ }; do
  grep -Fxq "cycle=1 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
for phase in PAUSE_OPEN PAUSE_LEASE PAUSE_SEND PAUSE_REGISTER STOP_UI DRAIN CONFIRM_CANCEL STOPPED; do
  grep -Fxq "cycle=3 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
grep -Fxq 'cycle=4 phase=START ok' acceptance/checks.txt || fail START MISSING
grep -Fxq 'completed=5' acceptance/checks.txt || fail REPORT INCOMPLETE
for phase in ${extra//|/ }; do
  grep -Fxq "cycle=5 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
for name in compose visitor inbox; do
  adb exec-out run-as desk.transit cat "files/acceptance-$name.png" > "$result.png" 2>/dev/null || fail SCREENSHOT MISSING
  [[ $(file -b --mime-type "$result.png") == image/png ]] || fail SCREENSHOT INVALID
  cp "$result.png" "acceptance/$name.png"
done
