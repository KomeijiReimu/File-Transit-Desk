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
[[ ! -L acceptance ]] || fail REPORT UNSAFE_OUTPUT
mkdir -p acceptance
# The workflow uploads these exact paths even on failure. Never leave a
# previous run's public files in place if this run produces fewer captures.
rm -f -- acceptance/{compose,visitor,import,inbox,pending}.png acceptance/checks.txt
device INSTALL_APP install -t -r android/app/build/outputs/apk/debug/app-debug.apk
device INSTALL_TEST install -t -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
device GRANT shell pm grant desk.transit android.permission.POST_NOTIFICATIONS
device WAKE shell input keyevent KEYCODE_WAKEUP
device UNLOCK shell wm dismiss-keyguard

# am instrument can return zero even when a test fails. Require JUnit's
# positive completion marker and the final Android instrumentation status.
result=$(mktemp "$RUNNER_TEMP/transit-instrumentation.XXXXXXXX")
trap 'rm -f -- "$result" "$result.png" "$result.report"' EXIT
run=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
[[ $run =~ ^[0-9a-f]{32}$ ]] || fail REPORT RUN_ID
status=0
timeout 6m adb shell am instrument -w -r -e acceptanceRun "$run" desk.transit.test/androidx.test.runner.AndroidJUnitRunner > "$result" 2>&1 || status=$?

# Never echo the runner stream, exception stack or HTTP body. Even on a
# timeout collect only the last safe progress markers. Never copy stale files
# from a previous app run or arbitrary assets from the device.
visitor='SCREENSHOT|VISITOR_SCREEN|IMPORT_PROGRESS|IMPORT_CANCEL|IMPORT_CLEANUP|LOOPBACK_UI|LOCAL_LINK|VISIT|ACTIVITY|PASSWORD|OPEN_ACCESS|LIMITS|LIVE_FILES|FILE_CONTROLS|VISITOR_CHAT|PICKER_BIND|PICKER_STALE'
extra='SHARE_SEND|SHARE_PENDING|SHARE_CONFIRM|SHARE_COPY|SHARE_CLEANUP|EXPORT_PICK|EXPORT_BYTES|EXPORT_CLEANUP|LEGACY_INBOX|IMMEDIATE_STOP|STOPPED|DARK_MODE|INBOX_SCREEN|PENDING_EXPORTS|PENDING_SCREEN|PENDING_SETTINGS|PENDING_CLEAR|RESTORE_THEME|SHARE_INCOMING|SAF_FOLDER'
extra+='|PICKER_SOURCE|PICKER_LAUNCH|PICKER_RECREATE|PICKER_IMPORT|PICKER_REPLAY|PICKER_CLEANUP'
phases="READY|NETWORK|IMPORT|START|HEALTH|QUICK_GUARD|OLD_TOKEN|UPLOAD_TOKEN|RAW_LEASE|RAW_UPLOAD|RAW_VALIDATE|RAW_RECEIPT|RAW_FAILURE_RECEIPT|MULTIPART|INBOX|DOWNLOAD_TOKEN|DOWNLOAD_LEASE|DOWNLOAD|INBOX_UI|STOP_UI|STOP_NOTIFICATION|STOP_IMPORT|STOPPED|GOROUTINES|PAUSE_OPEN|PAUSE_LEASE|PAUSE_SEND|PAUSE_REGISTER|DRAIN|CONFIRM_CANCEL|$visitor|$extra"
failures='HTTP_400_FORMAT|HTTP_400_STREAM|HTTP_400_READ|HTTP_400_SIZE|HTTP_400|HTTP_401|HTTP_403|HTTP_404|HTTP_409|HTTP_411|HTTP_413|HTTP_429|HTTP_5XX|HTTP_OTHER|NETWORK_TIMEOUT|UI_TIMEOUT|IO|PERMISSION|JSON|ASSERTION|UNEXPECTED|ARGUMENT|MISSING_ITEM|STATE_TIMEOUT|PROVIDER|INTERRUPTED'
probes='SPACE_BYTES|DIRECTORY|CREATE|WRITE|CHMOD|HARDLINK|CLOSE|REMOVE_LINK|REMOVE_FILE|REMOVE_DIR'
states='READY|UPLOADING|COMMITTING|COMPLETED|FAILED|CANCELLED|UNKNOWN|UNAVAILABLE'
theme='SCROLL|OPEN|APPEARANCE|CHOOSE|SELECTED|PERSISTED|CLOSE|DISMISSED'
capture_steps='WAIT_CARD|CARD|OBSERVE|WAIT_IDLE|WAIT_WINDOW|FIXTURE|FRAME|PIXELS|ENCODE|RECEIPT|EXPORT_NOTICE|INBOX_BOUNDS|DISMISS_NOTICE'
stop_steps='WAIT|IDLE|STARTABLE|UI|STATE|SOCKET|REMOVE'
bool='(true|false)'
collect_capture() {
  local name=$1 cycle=$2 phase=$3 receipt checksum
  grep -Fxq "cycle=$cycle phase=$phase ok" acceptance/checks.txt || return 1
  receipt=$(grep -aEx "capture=$run:$cycle:$name:[0-9a-f]{64}" "$result.report") || return 1
  [[ $receipt != *$'\n'* ]] || return 1
  timeout 15s adb exec-out run-as desk.transit cat "files/acceptance-$run-$name.png" > "$result.png" 2>/dev/null || return 1
  checksum=$(sha256sum "$result.png") || return 1
  [[ ${checksum%% *} == "${receipt##*:}" && $(file -b --mime-type "$result.png") == image/png ]] || return 1
  cp -- "$result.png" "acceptance/$name.png"
}

# Collect only allow-listed receipts from this invocation, even when a later
# assertion failed. Collecting evidence must never replace the runner failure.
report_ok=false
captures_ok=true
if timeout 15s adb exec-out run-as desk.transit cat "files/acceptance-$run-checks.txt" > "$result.report" 2>/dev/null &&
  grep -aEx -e "cycle=[0-5] phase=($phases) (started|ok|failed=($failures)|http=(0|[1-5][0-9]{2})|state=($states))" \
    -e "cycle=5 phase=(DARK_MODE|RESTORE_THEME) theme=($theme)" \
    -e 'cycle=5 phase=(INBOX_SCREEN|PENDING_SCREEN) area=(CONTENT|PENDING_LIST) total=[0-9]{1,8} dark=[0-9]{1,8} bright=[0-9]{1,8}' \
    -e "(cycle=1 phase=(SCREENSHOT|VISITOR_SCREEN|IMPORT_PROGRESS)|cycle=5 phase=(INBOX_SCREEN|PENDING_SCREEN)) captureStep=($capture_steps)" \
    -e "(cycle=1 phase=(SCREENSHOT|VISITOR_SCREEN|IMPORT_PROGRESS)|cycle=5 phase=(INBOX_SCREEN|PENDING_SCREEN)) window=(NONE|SYSTEM_UI|OTHER|APP) awake=$bool locked=$bool" \
    -e 'cycle=1 phase=LIVE_FILES liveStep=(CREATE|WRITE|STALE|SELECT|AWAIT_FILE|LINK|REMOVE|CLEANUP|CLEANED)' \
    -e 'cycle=0 phase=NETWORK networkStep=(BUTTON|LOOPBACK|AUTO|RESTORE|CARD)' \
    -e "cycle=[1-5] phase=STOPPED stopStep=($stop_steps)" \
    -e "cycle=[1-5] phase=STOPPED running=$bool stopping=$bool busy=$bool owned=$bool canStart=$bool error=$bool" \
    -e "cycle=[1-5] phase=STOPPED (notification|serviceGone)=$bool" \
    -e "probe=($probes) (ok|ok value=[0-9]{1,19}|failed errno=[0-9]{1,5}|skipped)" \
    -e 'cycle=[1-5] upload=ok download=ok stopped=true goroutines=[0-9]{1,9}|sqlite=3\.[0-9]{1,4}\.[0-9]{1,4}|loopback_without_nearby_permission=true|completed=5' "$result.report" |
  tee acceptance/checks.txt; then
  report_ok=true
  collect_capture compose 1 SCREENSHOT || captures_ok=false
  collect_capture visitor 1 VISITOR_SCREEN || captures_ok=false
  collect_capture import 1 IMPORT_PROGRESS || captures_ok=false
  collect_capture inbox 5 INBOX_SCREEN || captures_ok=false
  collect_capture pending 5 PENDING_SCREEN || captures_ok=false
fi

# Inspect only this invocation's private stream. Neither a missing completion
# marker nor an instrumentation exit code alone proves a process crash.
event=NO_FAILURE_MARKER
if grep -aqE '^INSTRUMENTATION_RESULT: shortMsg=Process crashed\.?[[:space:]]*$' "$result"; then
  event=PROCESS_CRASH
  # This emulator's crash buffer may contain arbitrary exception messages.
  # Only export fixed categories and allowlisted app source positions, scoped
  # to the process that created this run's private receipt. Never log the PID.
  pid=$(grep -aEx 'process=[1-9][0-9]{0,8}' "$result.report" 2>/dev/null || :)
  if [[ $pid =~ ^process=([1-9][0-9]{0,8})$ ]]; then
    timeout 10s adb logcat -d -b crash -v raw --pid="${BASH_REMATCH[1]}" 2>/dev/null |
      awk '
        /^FATAL EXCEPTION: / { kind="JAVA" }
        /^Fatal signal [0-9]+ / { kind="NATIVE" }
        /^(Caused by: )?(java\.lang\.|android\.os\.)(IllegalStateException|IllegalArgumentException|SecurityException|NullPointerException|OutOfMemoryError|StackOverflowError|NoSuchMethodError|UnsatisfiedLinkError|RuntimeException|DeadObjectException)(:|$)/ {
          sub(/^Caused by: /, ""); sub(/:.*/, ""); category=$0
        }
        /^[[:space:]]+at desk\.transit\./ && match($0, /\((Desk|DeskCabinet|DeskScreen|MainActivity|TransferService|PrivateFiles|QuickTransferTest)\.kt:[1-9][0-9]*\)/) && RLENGTH <= 32 && !frame {
          frame=substr($0, RSTART+1, RLENGTH-2)
        }
        END { if (kind) print "phase=INSTRUMENTATION crash=" kind, "category=" (category ? category : "UNKNOWN"), "frame=" (frame ? frame : "UNKNOWN") }
      ' | tee -a acceptance/checks.txt || :
  fi
elif grep -aqE '^INSTRUMENTATION_STATUS_CODE: -1[[:space:]]*$' "$result"; then
  event=TEST_ERROR
elif grep -aqE '^INSTRUMENTATION_STATUS_CODE: -2[[:space:]]*$' "$result"; then
  event=TEST_FAILURE
fi
junit=MISSING
completion=MISSING
grep -aqE '^OK \(1 test\)[[:space:]]*$' "$result" && junit=PRESENT
grep -aqE '^INSTRUMENTATION_CODE: -1[[:space:]]*$' "$result" && completion=PRESENT
if [[ $status != 0 || $event != NO_FAILURE_MARKER || $junit != PRESENT || $completion != PRESENT ]]; then
  printf 'phase=INSTRUMENTATION event=%s junit=%s normalExit=%s\n' "$event" "$junit" "$completion" |
    tee -a acceptance/checks.txt || :
  if (( status != 0 )); then echo 'phase=INSTRUMENTATION failed=RUNNER'; exit "$status"; fi
  [[ $junit == PRESENT ]] || fail INSTRUMENTATION JUNIT
  [[ $completion == PRESENT ]] || fail INSTRUMENTATION EXIT_CODE
  fail INSTRUMENTATION "$event"
fi
[[ $report_ok == true ]] || fail REPORT UNAVAILABLE
test "$(grep -c 'phase=RAW_RECEIPT ok$' acceptance/checks.txt)" -eq 3 || fail RAW_RECEIPT COUNT
test "$(grep -c 'phase=MULTIPART ok$' acceptance/checks.txt)" -eq 2 || fail MULTIPART COUNT
grep -Fxq 'cycle=0 phase=NETWORK ok' acceptance/checks.txt || fail NETWORK MISSING
for phase in ${visitor//|/ }; do
  grep -Fxq "cycle=1 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
for phase in PAUSE_OPEN PAUSE_LEASE PAUSE_SEND PAUSE_REGISTER STOP_UI DRAIN CONFIRM_CANCEL STOPPED; do
  grep -Fxq "cycle=3 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
for phase in START STOP_NOTIFICATION STOP_IMPORT STOPPED; do
  grep -Fxq "cycle=4 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
grep -Fxq 'completed=5' acceptance/checks.txt || fail REPORT INCOMPLETE
for phase in ${extra//|/ }; do
  grep -Fxq "cycle=5 phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
done
[[ $captures_ok == true ]] || fail SCREENSHOT UNVERIFIED
