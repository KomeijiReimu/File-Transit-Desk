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
rm -f -- acceptance/{compose,visitor,feedback,import,inbox,pending,recovery}.png acceptance/checks.txt
device INSTALL_APP install -t -r android/app/build/outputs/apk/debug/app-debug.apk
device INSTALL_TEST install -t -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
device GRANT shell pm grant desk.transit android.permission.POST_NOTIFICATIONS
device WAKE shell input keyevent KEYCODE_WAKEUP
device UNLOCK shell wm dismiss-keyguard

# Boot completion can precede the first stable launcher window on a cold AVD.
# Observe only; never dismiss a dialog, send HOME or refocus the app. Launcher
# readiness is a warm-up signal, not a substitute for the capture checks.
if timeout 30s adb shell '
  home=$(cmd package resolve-activity --brief --user current -a android.intent.action.MAIN -c android.intent.category.HOME | tail -n 1)
  case "$home" in */*) home=${home%%/*} ;; *) exit 1 ;; esac
  stable=0
  for sample in $(seq 1 20); do
    if dumpsys window displays | grep -F mCurrentFocus= | grep -Fq " $home/"; then
      stable=$((stable+1))
    else
      stable=0
    fi
    [ "$stable" -ge 3 ] && exit 0
    sleep 1
  done
  exit 1
' >/dev/null 2>&1; then
  echo 'phase=READY home=STABLE'
else
  echo 'phase=READY home=UNCONFIRMED'
fi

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
visitor='SCREENSHOT|VISITOR_SCREEN|FEEDBACK_SCREEN|FEEDBACK_DISMISS|IMPORT_PROGRESS|IMPORT_CANCEL|IMPORT_CLEANUP|LOOPBACK_UI|LOCAL_LINK|VISIT|ACTIVITY|PASSWORD|OPEN_ACCESS|LIMITS|LIVE_FILES|FILE_CONTROLS|VISITOR_CHAT|PICKER_BIND|PICKER_STALE'
extra='SHARE_SEND|SHARE_PENDING|SHARE_CONFIRM|SHARE_COPY|SHARE_CLEANUP|EXPORT_PICK|EXPORT_BYTES|EXPORT_CLEANUP|LEGACY_INBOX|IMMEDIATE_STOP|STOPPED|DARK_MODE|INBOX_SCREEN|PENDING_EXPORTS|PENDING_SCREEN|PENDING_SETTINGS|PENDING_CLEAR|RESTORE_THEME|SHARE_INCOMING|SAF_FOLDER'
extra+='|PICKER_SOURCE|PICKER_LAUNCH|PICKER_RECREATE|PICKER_IMPORT|PICKER_REPLAY|PICKER_CLEANUP|CHAT_RECOVERY'
phases="READY|NETWORK|IMPORT|START|HEALTH|QUICK_GUARD|OLD_TOKEN|UPLOAD_TOKEN|RAW_LEASE|RAW_UPLOAD|RAW_VALIDATE|RAW_RECEIPT|RAW_FAILURE_RECEIPT|MULTIPART|INBOX|DOWNLOAD_TOKEN|DOWNLOAD_LEASE|DOWNLOAD|INBOX_UI|STOP_UI|STOP_NOTIFICATION|STOP_IMPORT|STOPPED|GOROUTINES|PAUSE_OPEN|PAUSE_LEASE|PAUSE_SEND|PAUSE_REGISTER|DRAIN|CONFIRM_CANCEL|$visitor|$extra"
phases+='|RECOVERY_SCREEN|RECOVERY_DRAFT|RECOVERY_STOP|RECOVERY_UPLOAD|RECOVERY_NETWORK|RECOVERY_LIMIT'
failures='HTTP_400_FORMAT|HTTP_400_STREAM|HTTP_400_READ|HTTP_400_SIZE|HTTP_400|HTTP_401|HTTP_403|HTTP_404|HTTP_409|HTTP_411|HTTP_413|HTTP_429|HTTP_5XX|HTTP_OTHER|NETWORK_TIMEOUT|UI_TIMEOUT|IO|PERMISSION|JSON|ASSERTION|UNEXPECTED|ARGUMENT|MISSING_ITEM|STATE_TIMEOUT|PROVIDER|INTERRUPTED'
probes='SPACE_BYTES|DIRECTORY|CREATE|WRITE|CHMOD|HARDLINK|CLOSE|REMOVE_LINK|REMOVE_FILE|REMOVE_DIR'
states='READY|UPLOADING|COMMITTING|COMPLETED|FAILED|CANCELLED|UNKNOWN|UNAVAILABLE'
theme='SCROLL|OPEN|APPEARANCE|CHOOSE|SELECTED|PERSISTED|CLOSE|DISMISSED'
capture_steps='WAIT_CARD|CARD|OBSERVE|WAIT_IDLE|WAIT_WINDOW|FIXTURE|FRAME|PIXELS|ENCODE|RECEIPT|EXPORT_NOTICE|INBOX_BOUNDS|DISMISS_NOTICE|SETTINGS_REJECT|SHEET_BOUNDS|SHEET_DISMISS|NO_REPLAY'
stop_steps='WAIT|IDLE|STARTABLE|UI|STATE|SOCKET|REMOVE'
chat_steps='OPEN|MESSAGES|EDIT|SEND|READBACK|CLEARED|CLOSE|RESTORED'
recovery_steps='ATTACH|DRAFT|HIDDEN|RESTORE|SEND|RECEIPT|CLEARED|REPLACE|DISPOSED'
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
    -e "(cycle=1 phase=(SCREENSHOT|VISITOR_SCREEN|FEEDBACK_SCREEN|FEEDBACK_DISMISS|IMPORT_PROGRESS|RECOVERY_SCREEN)|cycle=5 phase=(INBOX_SCREEN|PENDING_SCREEN)) captureStep=($capture_steps)" \
    -e "(cycle=1 phase=(SCREENSHOT|VISITOR_SCREEN|FEEDBACK_SCREEN|IMPORT_PROGRESS|RECOVERY_SCREEN)|cycle=5 phase=(INBOX_SCREEN|PENDING_SCREEN)) window=(NONE|SYSTEM_UI|SYSTEM|LAUNCHER|PERMISSION_CONTROLLER|OTHER|APP) (observed|awake=$bool locked=$bool activity=(RESUMED|STARTED|CREATED|DESTROYED|INITIALIZED|UNKNOWN) focus=(true|false|unknown))" \
    -e 'cycle=1 phase=RECOVERY_SCREEN readStep=(LOST|NOTICE|HIDDEN|SAME)' \
    -e 'cycle=1 phase=RECOVERY_DRAFT readStep=(LOST|HIDDEN|SAME)' \
    -e 'cycle=2 phase=RECOVERY_STOP readStep=(LOST|NOTICE|STALE|STOP|DRAIN)' \
    -e 'cycle=3 phase=RECOVERY_UPLOAD readStep=(LOST|POLL|SAME)' \
    -e 'cycle=5 phase=RECOVERY_NETWORK readStep=(START|LOST|NETWORK|DRAIN|CLOSED)' \
    -e 'cycle=5 phase=RECOVERY_LIMIT readStep=(START|LOST|POLL|EXPIRED|DRAIN|CLOSED)' \
    -e 'cycle=1 phase=LIVE_FILES liveStep=(CREATE|WRITE|STALE|SELECT|AWAIT_FILE|LINK|REMOVE|CLEANUP|CLEANED)' \
    -e "cycle=1 phase=VISITOR_CHAT chatStep=($chat_steps)" \
    -e "cycle=5 phase=CHAT_RECOVERY recoveryStep=($recovery_steps)" \
    -e 'cycle=1 phase=PICKER_BIND pickerStep=(LAUNCH|MAP)' \
    -e 'cycle=1 phase=PICKER_STALE pickerStep=(BEFORE|MAP|DISPATCH|CONSUME|AFTER)' \
    -e 'cycle=5 phase=PICKER_SOURCE pickerStep=BEFORE' \
    -e 'cycle=5 phase=PICKER_LAUNCH pickerStep=(ORIGINAL|BEFORE|LAUNCH|MAP)' \
    -e 'cycle=5 phase=PICKER_IMPORT pickerStep=(BEFORE|MAP|DISPATCH|CONSUME|WAIT|AFTER|FILES|ORIGINAL|COPIES|BYTES)' \
    -e 'cycle=5 phase=PICKER_REPLAY pickerStep=(BEFORE|LAUNCH|MAP|REPLAY|CANCEL|DISPATCH|CONSUME|AFTER|ORIGINAL|COPIES|BYTES)' \
    -e 'cycle=5 phase=PICKER_CLEANUP pickerStep=(DELETE_SOURCE|REMOVE_COPY|CLEAN)' \
    -e 'cycle=5 phase=(EXPORT_BYTES|LEGACY_INBOX) exportSize=(WAIT|MATCHED)' \
    -e 'cycle=5 phase=EXPORT_CLEANUP exportDelete=(ENTER|THREW_ILLEGAL_STATE|THREW_ASSERTION|THREW_OTHER|ZERO|ONE|MANY|NEGATIVE)' \
    -e 'cycle=5 phase=EXPORT_CLEANUP exportPresence=(PRESENT|ABSENT|UNKNOWN)' \
    -e 'cycle=0 phase=NETWORK networkStep=(BUTTON|LOOPBACK|AUTO|RESTORE|CARD)' \
    -e 'cycle=0 phase=NETWORK networkStep=(LOOPBACK|AUTO|RESTORE) wait=(STATE|IDLE|DONE)' \
    -e 'cycle=[35] phase=PAUSE_REGISTER pauseStep=(STATE|IDLE|REGISTERED|TAB|RENDER|SCROLL|UNIQUE|VISIBLE|BUTTON|TOP|RECHECK)' \
    -e 'cycle=3 phase=DRAIN pauseStep=(SCROLL|UNIQUE|VISIBLE|BUTTON)' \
    -e "cycle=[1-5] phase=STOPPED stopStep=($stop_steps)" \
    -e "cycle=[1-5] phase=STOPPED running=$bool stopping=$bool busy=$bool owned=$bool canStart=$bool error=$bool" \
    -e "cycle=[1-5] phase=STOPPED (notification|serviceGone)=$bool" \
    -e "probe=($probes) (ok|ok value=[0-9]{1,19}|failed errno=[0-9]{1,5}|skipped)" \
    -e 'cycle=[1-5] upload=ok download=ok stopped=true goroutines=[0-9]{1,9}|sqlite=3\.[0-9]{1,4}\.[0-9]{1,4}|loopback_without_nearby_permission=true|completed=5' "$result.report" |
  tee acceptance/checks.txt; then
  report_ok=true
  collect_capture compose 1 SCREENSHOT || captures_ok=false
  collect_capture visitor 1 VISITOR_SCREEN || captures_ok=false
  collect_capture feedback 1 FEEDBACK_SCREEN || captures_ok=false
  collect_capture import 1 IMPORT_PROGRESS || captures_ok=false
  collect_capture recovery 1 RECOVERY_SCREEN || captures_ok=false
  collect_capture inbox 5 INBOX_SCREEN || captures_ok=false
  collect_capture pending 5 PENDING_SCREEN || captures_ok=false
fi

# Inspect only this invocation's private stream. Neither a missing completion
# marker nor an instrumentation exit code alone proves a process crash.
event=NO_FAILURE_MARKER
if grep -aqE '^INSTRUMENTATION_RESULT: shortMsg=Process crashed\.?[[:space:]]*$' "$result"; then
  event=PROCESS_CRASH
  # This emulator's crash buffer may contain arbitrary exception messages.
  # Only export fixed categories and allowlisted source positions, scoped
  # to the process that created this run's private receipt. Never log the PID.
  pid=$(grep -aEx 'process=[1-9][0-9]{0,8}' "$result.report" 2>/dev/null || :)
  if [[ $pid =~ ^process=([1-9][0-9]{0,8})$ ]]; then
    timeout 10s adb logcat -d -b crash -v raw --pid="${BASH_REMATCH[1]}" 2>/dev/null |
      awk '
        # Never print a raw match except for an anchored, bounded source location.
        # Keep the deepest recognized exception and first matching stack domain
        # separate: a stack frame alone does not establish a cause.
        function categoryOf(type) {
          if (type == "java.lang.IllegalStateException") return "ILLEGAL_STATE"
          if (type == "java.lang.IllegalArgumentException") return "ILLEGAL_ARGUMENT"
          if (type == "java.lang.SecurityException") return "SECURITY"
          if (type == "java.lang.NullPointerException") return "NULL_POINTER"
          if (type == "java.lang.AssertionError") return "ASSERTION"
          if (type == "java.lang.OutOfMemoryError") return "OUT_OF_MEMORY"
          if (type == "java.lang.StackOverflowError") return "STACK_OVERFLOW"
          if (type == "java.lang.NoSuchMethodError") return "NO_METHOD"
          if (type == "java.lang.UnsatisfiedLinkError") return "NATIVE_LINK"
          if (type == "java.lang.RuntimeException") return "RUNTIME"
          if (type == "android.os.DeadObjectException") return "DEAD_OBJECT"
          if (type ~ /^java\.lang\.(Array|String)?IndexOutOfBoundsException$/) return "BOUNDS"
          if (type == "java.util.ConcurrentModificationException") return "CONCURRENT_MODIFICATION"
          if (type == "java.util.NoSuchElementException") return "NO_ELEMENT"
          if (type == "androidx.compose.runtime.ComposeRuntimeError") return "COMPOSE_RUNTIME"
          if (type == "androidx.compose.runtime.snapshots.SnapshotApplyConflictException") return "SNAPSHOT_CONFLICT"
          if (type ~ /^androidx\.compose\.ui\.test\..*ComposeTimeoutException$/) return "COMPOSE_TIMEOUT"
          if (type ~ /^androidx\.compose\.ui\.test\..*ComposeNotIdleException$/) return "COMPOSE_NOT_IDLE"
          if (type ~ /^androidx\.test\.espresso\.(AppNotIdleException|IdlingResourceTimeoutException)$/) return "TEST_NOT_IDLE"
          if (type ~ /^androidx\.lifecycle\./) return "LIFECYCLE"
          if (type ~ /^androidx\.(test\.|compose\.ui\.test\.)/) return "TEST_FRAMEWORK"
          if (type ~ /^kotlinx\.coroutines\./) return "COROUTINE"
          return ""
        }
        { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, "") }
        /^FATAL EXCEPTION: / || /^Fatal signal [0-9]+ / {
          kind = /^FATAL EXCEPTION: / ? "JAVA" : "NATIVE"
          thread = category = hint = domain = frame = library = "UNKNOWN"
          if ($0 == "FATAL EXCEPTION: main") thread="MAIN"
          else if (/^FATAL EXCEPTION: (Instr: |AndroidJUnitRunner)/) thread="INSTRUMENTATION"
          else if (/^FATAL EXCEPTION: DefaultDispatcher-worker-/) thread="DISPATCHER"
          next
        }
        kind != "JAVA" { next }
        /^at / {
          if (domain == "UNKNOWN") {
            if (/^at androidx\.compose\.runtime\.snapshots\./) domain="SNAPSHOT"
            else if (/^at androidx\.compose\.(ui\.(node|layout)|foundation\.lazy)\./) domain="LAYOUT"
            else if (/^at androidx\.compose\.ui\.platform\./) domain="COMPOSE_VIEW"
            else if (/^at androidx\.compose\.runtime\./) domain="COMPOSITION"
            else if (/^at androidx\.(lifecycle|activity)\./) domain="LIFECYCLE"
            else if (/^at (androidx\.(test\.|compose\.ui\.test\.)|org\.junit\.|android\.app\.Instrumentation\.)/) domain="TEST_FRAMEWORK"
          }
          if (frame == "UNKNOWN" && /^at desk\.transit\./ && match($0, /\((Desk|DeskArtwork|DeskCabinet|DeskOptics|DeskScreen|DeskSettings|DeskSheets|DeskStorage|DeskTheme|DocumentFolders|MainActivity|TransferService|PrivateFiles|QuickTransferTest|FolderChecks|PickerRequest|ImportFixtureProvider)\.kt:[1-9][0-9]?[0-9]?[0-9]?[0-9]?\)$/))
            frame=substr($0, RSTART+1, RLENGTH-2)
          if (library == "UNKNOWN" && /^at androidx\./ && match($0, /\(((LayoutNode|LayoutNodeLayoutDelegate|MeasurePassDelegate|LayoutModifierNodeCoordinator|NodeCoordinator|MeasureAndLayoutDelegate|LazyListMeasure|SubcomposeLayout|AndroidComposeView|Snapshot|SnapshotStateObserver|Recomposer|Composer|Composition|LifecycleRegistry|ComponentActivity|ActivityResultRegistry|ComposeUiTest|AndroidComposeTestRule)(\.android|\.jvm)?\.kt|(ActivityScenario|Espresso|MonitoringInstrumentation)\.java):[1-9][0-9]?[0-9]?[0-9]?[0-9]?\)$/))
            library=substr($0, RSTART+1, RLENGTH-2)
          next
        }
        {
          sub(/^Caused by: /, "")
          type=$0; sub(/:.*/, "", type)
          found=categoryOf(type)
          if (!found) next
          category=found
          hint="UNKNOWN"
          if (/: (Reading a state that was created after the snapshot|Cannot modify a state object in a read-only snapshot|Unsupported concurrent change during composition)/) hint="SNAPSHOT_ACCESS"
          else if (/: (measure\(\) may not be called multiple times|Placement happened before lookahead|LayoutNode should be attached|Layout state is not idle|Vertically scrollable component was measured)/) hint="LAYOUT_CONSTRAINT"
          else if (/: (No LifecycleOwner|LifecycleOwner .*attempting to register|Cannot access ViewModels|State must be at least|ViewTreeLifecycleOwner not found)/) hint="LIFECYCLE_STATE"
          else if (/: (No compose hierarchies found|Cannot perform this operation on the main|Functions that involve synchronization|Compose did not get idle)/) hint="TEST_SYNC"
        }
        END {
          if (kind) print "phase=INSTRUMENTATION crash=" kind, "category=" category, "frame=" frame, "thread=" thread, "domain=" domain, "hint=" hint, "library=" library
        }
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
for part in ${chat_steps//|/ }; do
  grep -Fxq "cycle=1 phase=VISITOR_CHAT chatStep=$part" acceptance/checks.txt || fail VISITOR_CHAT MISSING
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
for part in ${recovery_steps//|/ }; do
  grep -Fxq "cycle=5 phase=CHAT_RECOVERY recoveryStep=$part" acceptance/checks.txt || fail CHAT_RECOVERY MISSING
done
check_reads() {
  local cycle=$1 phase=$2 part
  shift 2
  grep -Fxq "cycle=$cycle phase=$phase ok" acceptance/checks.txt || fail "$phase" MISSING
  for part in "$@"; do
    grep -Fxq "cycle=$cycle phase=$phase readStep=$part" acceptance/checks.txt || fail "$phase" MISSING
  done
}
check_reads 1 RECOVERY_SCREEN LOST NOTICE HIDDEN SAME
check_reads 1 RECOVERY_DRAFT LOST HIDDEN SAME
check_reads 2 RECOVERY_STOP LOST NOTICE STALE STOP DRAIN
check_reads 3 RECOVERY_UPLOAD LOST POLL SAME
check_reads 5 RECOVERY_NETWORK START LOST NETWORK DRAIN CLOSED
check_reads 5 RECOVERY_LIMIT START LOST POLL EXPIRED DRAIN CLOSED
grep -Fxq 'cycle=5 phase=RECOVERY_LIMIT http=503' acceptance/checks.txt || fail RECOVERY_LIMIT MISSING
[[ $captures_ok == true ]] || fail SCREENSHOT UNVERIFIED
