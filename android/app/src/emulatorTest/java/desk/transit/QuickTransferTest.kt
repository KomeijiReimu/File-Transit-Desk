package desk.transit

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.Instrumentation
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import android.provider.MediaStore
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URL
import java.nio.ByteBuffer
import java.nio.channels.SocketChannel
import java.nio.file.Files
import java.security.DigestOutputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import mobile.Mobile
import org.json.JSONArray
import org.json.JSONObject
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class QuickTransferTest {
    companion object {
        // Run before the Compose activity rule can launch the application.
        @BeforeClass @JvmStatic fun requireEmulator() {
            check(Build.HARDWARE in setOf("ranchu", "goldfish") && "x86_64" in Build.SUPPORTED_ABIS)
        }
    }

    @get:Rule val ui = createAndroidComposeRule<MainActivity>()

    private val app get() = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as DeskApplication
    private val desk get() = app.desk
    private val state get() = desk.state.value
    private val notifications get() = checkNotNull(app.getSystemService(NotificationManager::class.java))
    private val foreground get() = notifications.activeNotifications.firstOrNull {
        it.notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0
    }?.notification
    private val payload = "File Transit Desk · 你好\n".toByteArray()
    private val base = "http://127.0.0.1:17878"
    private val runId by lazy {
        checkNotNull(InstrumentationRegistry.getArguments().getString("acceptanceRun"))
            .also { check(it.matches(Regex("[0-9a-f]{32}"))) }
    }
    private val report get() = File(app.filesDir, "acceptance-$runId-checks.txt")
    private var cycle = 0
    private var currentPhase = Phase.READY

    private enum class Phase {
        READY, SCREENSHOT, IMPORT, START, HEALTH, QUICK_GUARD, OLD_TOKEN, UPLOAD_TOKEN,
        RAW_LEASE, RAW_UPLOAD, RAW_VALIDATE, RAW_RECEIPT, RAW_FAILURE_RECEIPT, MULTIPART, INBOX, DOWNLOAD_TOKEN, DOWNLOAD_LEASE,
        DOWNLOAD, INBOX_UI, STOP_UI, STOP_NOTIFICATION, STOPPED, GOROUTINES, STOP_IMPORT,
        PAUSE_OPEN, PAUSE_LEASE, PAUSE_SEND, PAUSE_REGISTER, DRAIN, CONFIRM_CANCEL,
        SHARE_SEND, SHARE_PENDING, SHARE_CONFIRM, SHARE_COPY, SHARE_CLEANUP,
        EXPORT_PICK, EXPORT_BYTES, EXPORT_CLEANUP, PENDING_EXPORTS, PENDING_SCREEN, PENDING_SETTINGS, PENDING_CLEAR,
        VISIT, PASSWORD, OPEN_ACCESS, LIMITS, LIVE_FILES, IMMEDIATE_STOP, LEGACY_INBOX,
        NETWORK, VISITOR_SCREEN, FEEDBACK_SCREEN, FEEDBACK_DISMISS, INBOX_SCREEN, ACTIVITY, FILE_CONTROLS, SHARE_INCOMING, SAF_FOLDER, VISITOR_CHAT,
        LOOPBACK_UI, LOCAL_LINK, DARK_MODE, RESTORE_THEME, IMPORT_PROGRESS, IMPORT_CANCEL, IMPORT_CLEANUP,
        PICKER_BIND, PICKER_STALE, PICKER_SOURCE, PICKER_LAUNCH, PICKER_RECREATE, PICKER_IMPORT, PICKER_REPLAY, PICKER_CLEANUP,
        CHAT_RECOVERY,
        RECOVERY_SCREEN, RECOVERY_DRAFT, RECOVERY_STOP, RECOVERY_UPLOAD, RECOVERY_NETWORK, RECOVERY_LIMIT,
    }

    private enum class NetworkStep { BUTTON, LOOPBACK, AUTO, RESTORE, CARD }
    private enum class NetworkWait { STATE, IDLE, DONE }

    private enum class Failure {
        HTTP_400_FORMAT, HTTP_400_STREAM, HTTP_400_READ, HTTP_400_SIZE, HTTP_400,
        HTTP_401, HTTP_403, HTTP_404, HTTP_409, HTTP_411, HTTP_413, HTTP_429, HTTP_5XX, HTTP_OTHER,
        NETWORK_TIMEOUT, UI_TIMEOUT, IO, PERMISSION, JSON, ASSERTION, UNEXPECTED,
        ARGUMENT, MISSING_ITEM, STATE_TIMEOUT, PROVIDER, INTERRUPTED,
    }

    private class HttpFailure(val category: Failure) : Exception()

    private enum class Probe {
        SPACE_BYTES, DIRECTORY, CREATE, WRITE, CHMOD, HARDLINK, CLOSE, REMOVE_LINK, REMOVE_FILE, REMOVE_DIR,
    }

    // Diagnostic only. Never touch the real inbox, and never make the transfer
    // test conditional on storage features (including hard-link support).
    private fun probeStorage() {
        val results = mutableListOf<String>()
        fun <T : Any> probe(name: Probe, action: () -> T): T? {
            return try {
                val value = action()
                val suffix = if (value is Long) " value=$value" else ""
                results.add("probe=$name ok$suffix")
                value
            } catch (e: Exception) {
                val errno = (e as? ErrnoException)?.errno ?: (e.cause as? ErrnoException)?.errno ?: 0
                results.add("probe=$name failed errno=$errno")
                null
            }
        }
        probe(Probe.SPACE_BYTES) { StatFs(app.filesDir.path).availableBytes }
        val directory = probe(Probe.DIRECTORY) { Files.createTempDirectory(app.filesDir.toPath(), "probe-") }
        if (directory != null) {
            val staged = directory.resolve("staged")
            val sibling = directory.resolve("sibling")
            try {
                val fd = probe(Probe.CREATE) {
                    Os.open(staged.toString(), OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL, 0x180)
                }
                if (fd != null) {
                    var linked = false
                    try {
                        probe(Probe.WRITE) {
                            check(Os.write(fd, payload, 0, payload.size) == payload.size)
                            check(Os.fstat(fd).st_size == payload.size.toLong())
                        }
                        probe(Probe.CHMOD) {
                            Os.fchmod(fd, 0x180) // 0600, as in the host's staging path.
                            check((Os.fstat(fd).st_mode and 0x1ff) == 0x180)
                        }
                        probe(Probe.HARDLINK) {
                            Os.link(staged.toString(), sibling.toString())
                            linked = true
                            check(Files.isSameFile(staged, sibling))
                        }
                    } finally {
                        probe(Probe.CLOSE) { Os.close(fd) }
                        if (linked) probe(Probe.REMOVE_LINK) { Files.delete(sibling) }
                        probe(Probe.REMOVE_FILE) { Files.delete(staged) }
                    }
                }
            } finally {
                probe(Probe.REMOVE_DIR) { Files.delete(directory) }
            }
        }
        for (name in listOf(Probe.WRITE, Probe.CHMOD, Probe.HARDLINK)) {
            if (results.none { it.startsWith("probe=$name ") }) results.add("probe=$name skipped")
        }
        runCatching { report.appendText(results.joinToString("\n", postfix = "\n")) }
    }

    // Never attach raw failures as causes: HTTP, JSON and Compose exceptions can
    // include credentials, private paths or a complete semantics tree.
    private fun <T> step(phase: Phase, action: () -> T): T {
        currentPhase = phase
        val label = "cycle=$cycle phase=$phase"
        report.appendText("$label started\n")
        return try {
            val result = action()
            report.appendText("$label ok\n")
            result
        } catch (error: Throwable) {
            val category = when (error) {
                is HttpFailure -> error.category
                is java.net.SocketTimeoutException -> Failure.NETWORK_TIMEOUT
                is ComposeTimeoutException -> Failure.UI_TIMEOUT
                is java.util.concurrent.TimeoutException -> Failure.STATE_TIMEOUT
                is NoSuchElementException -> Failure.MISSING_ITEM
                is IllegalArgumentException -> Failure.ARGUMENT
                is android.os.RemoteException, is android.database.SQLException -> Failure.PROVIDER
                is InterruptedException, is java.util.concurrent.CancellationException -> Failure.INTERRUPTED
                is java.io.IOException -> Failure.IO
                is SecurityException -> Failure.PERMISSION
                is org.json.JSONException -> Failure.JSON
                is AssertionError, is IllegalStateException -> Failure.ASSERTION
                else -> Failure.UNEXPECTED
            }
            val failure = "$label failed=$category"
            report.appendText("$failure\n")
            throw AssertionError(failure)
        }
    }

    private fun classify(connection: HttpURLConnection): Failure = when (connection.responseCode) {
        400 -> {
            val code = runCatching {
                val body = checkNotNull(connection.errorStream).bufferedReader().use { reader ->
                    val buffer = CharArray(2048)
                    var count = 0
                    while (count < buffer.size) {
                        val n = reader.read(buffer, count, buffer.size - count)
                        if (n <= 0) break
                        count += n
                    }
                    String(buffer, 0, count)
                }
                JSONObject(body).optString("code")
            }.getOrNull()
            when (code) {
                "upload_invalid_format" -> Failure.HTTP_400_FORMAT
                "upload_stream_unavailable" -> Failure.HTTP_400_STREAM
                "upload_read_failed" -> Failure.HTTP_400_READ
                "upload_size_mismatch" -> Failure.HTTP_400_SIZE
                else -> Failure.HTTP_400
            }
        }
        401 -> Failure.HTTP_401
        403 -> Failure.HTTP_403
        404 -> Failure.HTTP_404
        409 -> Failure.HTTP_409
        411 -> Failure.HTTP_411
        413 -> Failure.HTTP_413
        429 -> Failure.HTTP_429
        in 500..599 -> Failure.HTTP_5XX
        else -> Failure.HTTP_OTHER
    }

    // Android still exposes the caller's own services. The notification can
    // disappear between stopForeground() and destruction of the old instance.
    @Suppress("DEPRECATION")
    private fun serviceGone(): Boolean = checkNotNull(app.getSystemService(ActivityManager::class.java))
        .getRunningServices(Int.MAX_VALUE).none { it.service.className == TransferService::class.java.name }

    private fun await(beforeIdle: () -> Unit = {}, predicate: () -> Boolean) {
        ui.waitUntil(timeoutMillis = 30_000, condition = predicate)
        beforeIdle()
        ui.waitForIdle()
    }

    private enum class StopStep { WAIT, IDLE, STARTABLE, UI, STATE, SOCKET, REMOVE }

    private fun stopStep(part: StopStep) = report.appendText("cycle=$cycle phase=STOPPED stopStep=$part\n")

    private fun awaitStopped() {
        // Preserve await's deadline and short-circuit order. Do not query Android
        // services before the host and its foreground notification have gone.
        var lastState: String? = null
        var lastNotice: Boolean? = null
        var lastGone: Boolean? = null
        val prefix = "cycle=$cycle phase=STOPPED"
        stopStep(StopStep.WAIT)
        await(beforeIdle = { stopStep(StopStep.IDLE) }) {
            val snapshot = state
            val flags = "running=${snapshot.running} stopping=${snapshot.stopping} busy=${snapshot.busy} " +
                "owned=${snapshot.serviceId != null} canStart=${snapshot.canStart} error=${snapshot.error != null}"
            if (flags != lastState) {
                report.appendText("$prefix $flags\n")
                lastState = flags
            }
            if (snapshot.serviceId != null) check(!snapshot.canStart)
            if (snapshot.running || snapshot.stopping || snapshot.busy || snapshot.serviceId != null) return@await false
            val notice = foreground != null
            if (notice != lastNotice) {
                report.appendText("$prefix notification=$notice\n")
                lastNotice = notice
            }
            if (notice) return@await false
            val gone = serviceGone()
            if (gone != lastGone) {
                report.appendText("$prefix serviceGone=$gone\n")
                lastGone = gone
            }
            gone
        }
    }

    private enum class CaptureStep {
        WAIT_CARD, CARD, OBSERVE, WAIT_IDLE, WAIT_WINDOW, FIXTURE, FRAME, PIXELS, ENCODE, RECEIPT,
        EXPORT_NOTICE, INBOX_BOUNDS, DISMISS_NOTICE, SETTINGS_REJECT, SHEET_BOUNDS, SHEET_DISMISS, NO_REPLAY,
    }

    private val rejectedPort = "请输入 1 到 65535 之间的端口号。"

    private fun captureStep(part: CaptureStep) {
        report.appendText("cycle=$cycle phase=$currentPhase captureStep=$part\n")
    }

    private fun assertLoopbackCard() {
        check(state.running && !state.stopping && state.host == "127.0.0.1" && state.addresses == listOf(base))
        ui.onNodeWithText("共享中").assertIsDisplayed()
        ui.onNodeWithText("仅本机可访问").assertIsDisplayed()
        val copy = ui.onNodeWithTag("copy-address").assertIsDisplayed().assertIsEnabled().assertHasClickAction()
        copy.assert(hasText(base.removePrefix("http://"), substring = true))
        check(copy.fetchSemanticsNode().config[SemanticsActions.OnClick].label == "复制本机地址")
        ui.onNodeWithText("网络设置").assertIsEnabled().assertHasClickAction()
    }

    private val qr = hasContentDescription("局域网共享二维码") or hasContentDescription("临时链接二维码") or
        hasText("同一网络下扫码连接")

    private fun assertNoQr() = ui.onAllNodes(qr, useUnmergedTree = true).assertCountEquals(0)

    private fun checkNoQrWhileVisible(anchor: SemanticsMatcher, assertScreen: () -> Unit) {
        // Never retry a failed assertion. Check all controls before and after
        // observation; sample the anchor and forbidden nodes in ONE tree per
        // frame instead of repeatedly synchronizing every control in waitUntil.
        assertScreen()
        assertNoQr()
        if (currentPhase == Phase.SCREENSHOT) captureStep(CaptureStep.OBSERVE)
        val begin = SystemClock.elapsedRealtime()
        var observations = 0
        val sample = ui.onAllNodes(anchor or qr, useUnmergedTree = true)
        ui.waitUntil(timeoutMillis = 10_000) {
            val nodes = sample.fetchSemanticsNodes()
            check(nodes.size == 1 && anchor.matches(nodes.first()) && !qr.matches(nodes.first()))
            observations += 1
            observations >= 3 && SystemClock.elapsedRealtime() - begin >= 1_500
        }
        assertScreen()
        assertNoQr()
    }

    private fun copyLoopbackAddress() {
        assertLoopbackCard()
        assertNoQr()
        val clipboard = checkNotNull(app.getSystemService(ClipboardManager::class.java))
        val changed = AtomicBoolean(false)
        val listener = ClipboardManager.OnPrimaryClipChangedListener { changed.set(true) }
        clipboard.addPrimaryClipChangedListener(listener)
        try {
            ui.onNodeWithTag("copy-address").performClick()
            ui.waitUntil(timeoutMillis = 5_000) { changed.get() }
            val clip = checkNotNull(clipboard.primaryClip)
            check(clip.itemCount == 1 && clip.getItemAt(0).text?.toString() == base)
            if (Build.VERSION.SDK_INT >= 28) clipboard.clearPrimaryClip()
        } finally {
            clipboard.removePrimaryClipChangedListener(listener)
        }
    }

    private val appearance get() = app.getSharedPreferences("desk.appearance", Context.MODE_PRIVATE)
    private fun darkPreference(): Boolean? = if (appearance.contains("dark")) appearance.getBoolean("dark", false) else null

    private fun cabinetList() = ui.onNode(hasScrollToIndexAction() and
        SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange) and !hasAnyAncestor(isDialog()))

    private enum class ThemeStep { SCROLL, OPEN, APPEARANCE, CHOOSE, SELECTED, PERSISTED, CLOSE, DISMISSED }

    private fun setAppearance(dark: Boolean?) {
        fun mark(part: ThemeStep) = report.appendText("cycle=$cycle phase=$currentPhase theme=$part\n")
        // The header and connection card share a tall lazy item. The header can
        // still be composed above the viewport when the last inbox row is visible.
        mark(ThemeStep.SCROLL)
        cabinetList().performScrollToIndex(0)
        ui.waitForIdle()
        mark(ThemeStep.OPEN)
        ui.onNodeWithTag("visitor-settings").assertIsDisplayed().assertIsEnabled().performClick()
        val sheet = hasAnyAncestor(isDialog())
        mark(ThemeStep.APPEARANCE)
        ui.onNode(sheet and hasText("外观") and hasClickAction())
            .performScrollTo().assertIsDisplayed().performClick()
        val choice = when (dark) {
            true -> "深色"
            false -> "浅色"
            null -> "跟随系统"
        }
        mark(ThemeStep.CHOOSE)
        val option = ui.onNode(sheet and hasText(choice) and hasClickAction())
        option.performScrollTo().assertIsDisplayed().performClick()
        mark(ThemeStep.SELECTED)
        option.assertIsSelected()
        mark(ThemeStep.PERSISTED)
        check(darkPreference() == dark)
        mark(ThemeStep.CLOSE)
        ui.onNode(sheet and hasContentDescription("关闭") and hasClickAction())
            .performScrollTo().assertIsDisplayed().performClick()
        mark(ThemeStep.DISMISSED)
        ui.waitUntil(timeoutMillis = 5_000) { ui.onAllNodes(isDialog()).fetchSemanticsNodes().isEmpty() }
        ui.onNodeWithText("减少动态效果").assertDoesNotExist()
    }

    private fun checkDarkPixels(image: Bitmap) {
        // A sparse grid can miss all the text on a dimmed sheet. Sample the
        // captured pixels, not the theme preference, and exclude system bars.
        val pixels = checkNotNull(image.copy(Bitmap.Config.ARGB_8888, false))
        try {
            val row = IntArray(pixels.width)
            fun checkRegion(area: String, bounds: Rect) {
                check(Rect(0, 0, pixels.width, pixels.height).contains(bounds) && !bounds.isEmpty)
                var total = 0
                var dark = 0
                var bright = 0
                for (y in bounds.top until bounds.bottom step 4) {
                    pixels.getPixels(row, 0, pixels.width, 0, y, pixels.width, 1)
                    for (x in bounds.left until bounds.right step 4) {
                        val color = row[x]
                        val level = (Color.red(color) * 3 + Color.green(color) * 6 + Color.blue(color)) / 10
                        total++
                        if (level < 115) dark++
                        if (level > 145) bright++
                    }
                }
                report.appendText("cycle=$cycle phase=$currentPhase area=$area total=$total dark=$dark bright=$bright\n")
                check(total > 0 && dark * 5 >= total * 3 && bright * 1000 >= total)
            }
            checkRegion("CONTENT", Rect(pixels.width / 20, pixels.height / 10,
                pixels.width * 19 / 20, pixels.height * 9 / 10))
            // Check the list itself, excluding the dimmed inbox behind the dialog.
            if (currentPhase == Phase.PENDING_SCREEN) {
                val list = ui.onNodeWithTag("pending-export-list").assertIsDisplayed().fetchSemanticsNode()
                val bounds = ui.runOnIdle {
                    val origin = list.positionOnScreen
                    val x = origin.x.toInt()
                    val y = origin.y.toInt()
                    Rect(x, y, x + list.size.width, y + list.size.height)
                }
                checkRegion("PENDING_LIST", bounds)
            }
        } finally {
            pixels.recycle()
        }
    }

    // Include the actual settings dialog and app window, but only on an
    // emulator with our app in front, synthetic data and a loopback listener.
    private fun screenshot(name: String) {
        captureStep(CaptureStep.WAIT_IDLE)
        ui.waitForIdle()
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        check(Build.HARDWARE in setOf("ranchu", "goldfish"))
        captureStep(CaptureStep.WAIT_WINDOW)
        var active = "NONE"
        val observed = mutableSetOf<String>()
        fun appInFront(): Boolean {
            active = when (automation.rootInActiveWindow?.packageName?.toString()) {
                app.packageName -> "APP"
                null -> "NONE"
                "com.android.systemui" -> "SYSTEM_UI"
                "android" -> "SYSTEM"
                "com.android.launcher3", "com.google.android.apps.nexuslauncher" -> "LAUNCHER"
                "com.android.permissioncontroller", "com.google.android.permissioncontroller" -> "PERMISSION_CONTROLLER"
                else -> "OTHER"
            }
            if (observed.add(active)) {
                report.appendText("cycle=$cycle phase=$currentPhase window=$active observed\n")
            }
            return active == "APP"
        }
        try {
            ui.waitUntil(timeoutMillis = 10_000) { appInFront() }
        } catch (timeout: ComposeTimeoutException) {
            val awake = checkNotNull(app.getSystemService(PowerManager::class.java)).isInteractive
            val locked = checkNotNull(app.getSystemService(KeyguardManager::class.java)).isKeyguardLocked
            var lifecycle = "UNKNOWN"
            var focus = "unknown"
            // An unavailable activity must not turn the capture timeout into
            // an unrelated lifecycle failure. A dialog may itself own focus.
            try {
                ui.activityRule.scenario.onActivity {
                    lifecycle = it.lifecycle.currentState.name
                    focus = it.hasWindowFocus().toString()
                }
            } catch (_: IllegalStateException) { /* no current activity */ }
            report.appendText("cycle=$cycle phase=$currentPhase window=$active awake=$awake locked=$locked activity=$lifecycle focus=$focus\n")
            throw timeout
        }
        captureStep(CaptureStep.FIXTURE)
        check(state.host == "127.0.0.1" && !state.autoHost && state.link == null && !state.passwordRequired)
        check(state.addresses.all { it == base } && state.interfaces.all { it == "127.0.0.1" || it.startsWith("10.0.2.") })
        check(state.exportFolder == null && state.importFolder == null)
        if (name != "recovery") check(state.error == null)
        check(state.files.singleOrNull()?.name == "fixture.txt" && state.sessions.isEmpty() && state.messages.isEmpty())
        when (name) {
            "recovery" -> checkRecoveryFrame()
            "compose", "visitor" -> check(cycle == 1 && state.running && state.incoming.isEmpty())
            "feedback" -> check(currentPhase == Phase.FEEDBACK_SCREEN && cycle == 1 && state.running &&
                state.incoming.isEmpty() && state.message == rejectedPort && state.pending == 0 && !state.busy)
            "import" -> {
                check(currentPhase == Phase.IMPORT_PROGRESS && cycle == 1 && state.running && state.incoming.isEmpty())
                val task = checkNotNull(state.importProgress)
                check(task.name == ImportFixtureProvider.NAME && task.phase == ImportPhase.Copying &&
                    task.size == ImportFixtureProvider.SIZE && task.bytes in 1L until ImportFixtureProvider.SIZE)
                check(state.transfers.isEmpty() && state.pending == 0 && state.message == null)
                ui.onNodeWithTag("cancel-import").assertIsEnabled().assertIsDisplayed()
            }
            "inbox", "pending" -> {
                check(cycle == 5 && state.canStart && darkPreference() == true &&
                    state.incoming.sorted() == List(5) { "inbound-$it.txt" })
                if (name == "pending") {
                    check(currentPhase == Phase.PENDING_SCREEN && state.pendingExports == pendingNames &&
                        state.exportFolderIssue == null && !state.storageBusy && state.message == null &&
                        state.events.isEmpty() && state.transfers.isEmpty() && state.pending == 0)
                    assertPendingPanel()
                } else check(state.pendingExports.isEmpty())
            }
            else -> error("Unexpected capture")
        }
        captureStep(CaptureStep.FRAME)
        val anchor = when (name) {
            "recovery" -> hasText(SNAPSHOT_RETRY)
            "compose" -> hasTestTag("copy-address")
            "visitor" -> hasText("上传限制")
            "feedback" -> sheet and hasAnyAncestor(hasTestTag("sheet-snackbar")) and hasText(rejectedPort)
            "import" -> hasTestTag("cancel-import")
            "inbox" -> hasContentDescription("导出：inbound-4.txt")
            "pending" -> sheet and hasText("未导出的文件（2）")
            else -> error("Unexpected capture")
        }
        ui.onNode(anchor).assertIsDisplayed()
        check(appInFront())
        val image = checkNotNull(automation.takeScreenshot())
        try {
            check(appInFront())
            ui.onNode(anchor).assertIsDisplayed()
            if (name == "recovery") checkRecoveryFrame()
            captureStep(CaptureStep.PIXELS)
            if (name == "inbox" || name == "pending") checkDarkPixels(image)
            captureStep(CaptureStep.ENCODE)
            val digest = MessageDigest.getInstance("SHA-256")
            val file = File(app.filesDir, "acceptance-$runId-$name.png")
            check(file.createNewFile())
            DigestOutputStream(file.outputStream(), digest).use {
                check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
            // Only attest the bytes after all fixture checks and a successful
            // close. This private receipt is not part of the uploaded log.
            captureStep(CaptureStep.RECEIPT)
            val hash = digest.digest().joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
            report.appendText("capture=$runId:$cycle:$name:$hash\n")
        } finally {
            image.recycle()
        }
    }

    private fun request(
        path: String, body: ByteArray? = null, type: String = "application/json",
        status: Int = 200, bearer: String? = null, phase: Phase = currentPhase,
        cookie: String? = null, saveCookie: ((String) -> Unit)? = null,
    ): ByteArray {
        check(path.startsWith('/') && !path.startsWith("//"))
        val connection = URL(base + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5000
            connection.readTimeout = 10000
            connection.setRequestProperty("Connection", "close")
            if (bearer != null) connection.setRequestProperty("Authorization", "Bearer $bearer")
            if (cookie != null) connection.setRequestProperty("Cookie", cookie)
            if (body != null) {
                if (path.startsWith("/api/")) connection.setRequestProperty("Origin", base)
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.setRequestProperty("Content-Type", type)
                connection.outputStream.use { it.write(body) }
            }
            val code = connection.responseCode
            report.appendText("cycle=$cycle phase=$phase http=${code.takeIf { it in 100..599 } ?: 0}\n")
            if (code != status) throw HttpFailure(classify(connection))
            saveCookie?.invoke(checkNotNull(connection.getHeaderField("Set-Cookie")).substringBefore(';'))
            return if (status >= 400) byteArrayOf() else connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
    }

    private fun visit(password: String = ""): String {
        var cookie = ""
        val body = JSONObject().put("password", password).toString().toByteArray()
        val result = JSONObject(request("/api/auth/visit", body, saveCookie = { cookie = it }).decodeToString())
        check(result.getBoolean("authenticated") && result.getString("role") == "user" && cookie.isNotEmpty())
        return cookie
    }

    private enum class LiveStep { CREATE, WRITE, STALE, SELECT, AWAIT_FILE, LINK, REMOVE, CLEANUP, CLEANED }

    private fun liveStep(part: LiveStep) = report.appendText("cycle=$cycle phase=LIVE_FILES liveStep=$part\n")

    private fun checkVisitorAccess() {
        val owner = checkNotNull(state.serviceId)
        val pickedBeforeRestart = state.importTarget
        val initial = step(Phase.VISIT) {
            check(request("/").isNotEmpty())
            check(JSONObject(request("/api/auth/options").decodeToString()).getString("access") == "open")
            val cookie = visit()
            val resources = JSONArray(request("/api/dirs", cookie = cookie).decodeToString())
            check(resources.length() == 2)
            val inbox = List(resources.length()) { resources.getJSONObject(it) }.single { it.getString("id") == "inbox" }
            check(inbox.getBoolean("allowUpload") && !inbox.getBoolean("allowDownload") && !inbox.has("root"))
            cookie
        }
        step(Phase.ACTIVITY) {
            desk.refresh()
            await { state.sessions.any { it.method == "visitor" } && state.events.any { it.action == "dirs" } }
            check(state.activityError == null)
        }
        val oldRequest = step(Phase.PICKER_BIND) {
            check(state.canImport && state.sameImportTarget(pickedBeforeRestart))
            onCurrentActivity { activity, mark -> PickerRequest.launch(activity, mark) }
        }
        step(Phase.PASSWORD) {
            desk.setPassword("1234")
            await { state.running && state.passwordRequired && !state.busy }
            request("/api/dirs", cookie = initial, status = 401)
            request("/api/auth/visit", "{}".toByteArray(), status = 401)
            request("/api/dirs", cookie = visit("1234"))
            token("inbox", "upload")
        }
        step(Phase.LIMITS) {
            desk.setLimits(32, 16)
            await { state.running && state.uploadMaxMB == 32 && state.uploadMaxFileMB == 16 && !state.busy }
            check(state.passwordRequired)
            val limits = JSONObject(request("/api/upload-policy", cookie = visit("1234")).decodeToString())
            check(limits.getInt("uploadMaxMB") == 32 && limits.getInt("uploadMaxFileMB") == 16)
        }
        step(Phase.FILE_CONTROLS) {
            val file = state.files.single()
            check(file.size == payload.size.toLong() && !file.disabled)
            desk.rename(file.id, "renamed.txt")
            await { state.canEdit && state.files.single().name == "renamed.txt" }
            desk.toggle(file.id, false)
            await { state.running && state.canEdit && state.files.single().disabled }
            val visible = JSONArray(request("/api/dirs", cookie = visit("1234")).decodeToString())
            check(visible.length() == 1 && visible.getJSONObject(0).getString("id") == "inbox")
            desk.toggle(file.id, true)
            await { state.running && state.canEdit && !state.files.single().disabled }
            desk.rename(file.id, file.name)
            await { state.canEdit && state.files.single() == file }
        }
        step(Phase.OPEN_ACCESS) {
            desk.setPassword("")
            await { state.running && !state.passwordRequired && !state.busy }
            request("/api/dirs", cookie = visit())
        }
        step(Phase.VISITOR_CHAT) {
            check(!state.visitorChat && state.messages.isEmpty())
            desk.setVisitorChat(true)
            await { state.running && !state.busy && state.visitorChat }
            check(state.messageRead == MessageRead.Unread)
            desk.refreshMessages()
            await { state.let { !it.busy && it.messageRead == MessageRead.Loaded } }
            check(state.messages.isEmpty() && state.messageListHint == "还没有消息。")
            val submission = MessageSubmission(checkNotNull(state.messageGeneration), "fixture")
            val receipt = desk.sendMessage(submission)
            await { receipt.isCompleted && state.let { !it.busy && it.messages.singleOrNull()?.body == "fixture" } }
            check(runBlocking { receipt.await() } == submission.id)
            check(state.messages.single().mine && state.messages.single().author == "我")
            check(state.messageListHint == null)
            checkMessageComposer()
            step(Phase.RECOVERY_DRAFT) { checkServiceDraft() }
            currentPhase = Phase.VISITOR_CHAT
            desk.setVisitorChat(false)
            await { state.running && !state.busy && !state.visitorChat && state.messages.isEmpty() }
            check(state.messageRead == MessageRead.Unread)
        }
        step(Phase.LIVE_FILES) {
            val name = "live-${UUID.randomUUID()}.txt"
            liveStep(LiveStep.CREATE)
            val uri = createDownload(name)
            withCleanup({
                liveStep(LiveStep.CLEANUP)
                check(app.contentResolver.delete(uri, null, null) == 1)
                liveStep(LiveStep.CLEANED)
            }) {
                liveStep(LiveStep.WRITE)
                checkNotNull(app.contentResolver.openOutputStream(uri)).use { it.write(payload) }
                // Password and chat edits replaced the listener but not its
                // foreground service. A late picker result must not publish.
                liveStep(LiveStep.STALE)
                check(state.serviceId == owner && state.managementId != pickedBeforeRestart.managementId)
                step(Phase.PICKER_STALE) {
                    onCurrentActivity { activity, mark ->
                        mark(PickerStep.BEFORE)
                        check(state.canImport)
                        desk.message(null)
                        oldRequest.deliver(activity, uri, mark)
                        mark(PickerStep.AFTER)
                        check(!state.importing && state.message == "共享状态已改变，请重新导入。")
                    }
                    check(state.files.none { it.name == name })
                }
                currentPhase = Phase.LIVE_FILES // Preserve the existing HTTP receipt for the subsequent link.
                check(state.canImport && !desk.includePicked(listOf(uri), pickedBeforeRestart))
                check(!state.importing && state.files.none { it.name == name })
                // Explicitly confirming the same source now is still allowed.
                liveStep(LiveStep.SELECT)
                desk.include(listOf(uri))
                liveStep(LiveStep.AWAIT_FILE)
                await { state.running && state.canEdit && state.files.any { it.name == name } }
                val id = state.files.single { it.name == name }.id
                liveStep(LiveStep.LINK)
                token(id, "download")
                liveStep(LiveStep.REMOVE)
                desk.remove(id)
                await { state.running && state.canEdit && state.files.none { it.id == id } }
                check(state.serviceId == owner && state.addresses == listOf(base))
            }
        }
    }

    private enum class ChatStep { OPEN, MESSAGES, EDIT, SEND, READBACK, CLEARED, CLOSE, RESTORED }

    private fun checkMessageComposer() {
        fun mark(part: ChatStep) = report.appendText("cycle=$cycle phase=VISITOR_CHAT chatStep=$part\n")
        val before = state
        val original = before.messages.single()
        val body = "compose-fixture"
        val viewport = sheet and hasAnyAncestor(hasTestTag("sheet-viewport"))
        val history = viewport and hasAnyAncestor(hasScrollToIndexAction())
        mark(ChatStep.OPEN)
        cabinetList().performScrollToIndex(0)
        ui.onNodeWithTag("visitor-settings").assertIsDisplayed().assertIsEnabled().performClick()
        mark(ChatStep.MESSAGES)
        ui.onNode(viewport and hasText("查看消息") and hasClickAction())
            .performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
        ui.onAllNodes(isDialog()).assertCountEquals(1)
        ui.onNode(history and hasText(original.body)).performScrollTo().assertIsDisplayed()

        mark(ChatStep.EDIT)
        // SetText exercises the real field without tapping it or depending on an IME.
        // EditableText excludes the placeholder and the identical body in history.
        val editor = viewport and hasSetTextAction()
        val input = ui.onNode(editor)
        fun draft() = input.fetchSemanticsNode().config[SemanticsProperties.EditableText].text
        input.performScrollTo().assertIsDisplayed().assertIsEnabled()
        check(draft().isEmpty())
        input.performTextReplacement(body)
        check(draft() == body)
        mark(ChatStep.SEND)
        val sendButton = viewport and hasText("发送")
        val send = ui.onNode(sendButton).performScrollTo()
        // Opening Messages starts a refresh. Cached history alone says nothing
        // about whether this dialog is ready to accept a send.
        val buttons = ui.onAllNodes(sendButton)
        val actionable = isEnabled() and hasClickAction()
        ui.waitUntil(timeoutMillis = 5_000) {
            val nodes = buttons.fetchSemanticsNodes()
            val current = state
            check(nodes.size <= 1 && current.sameImportTarget(before.importTarget) &&
                current.messageGeneration == before.messageGeneration && current.messages == before.messages &&
                current.messageRead != MessageRead.Failed)
            !current.busy && nodes.size == 1 && actionable.matches(nodes.single())
        }
        send.assertIsDisplayed().assertIsEnabled().assertHasClickAction().performClick()

        mark(ChatStep.READBACK)
        // Observe the existing flow only; do not issue a refresh to rescue a failed read.
        val saved = runBlocking {
            withTimeoutOrNull(10_000) {
                desk.state.first { !it.busy && (it.messages != before.messages || it.messageRead == MessageRead.Failed ||
                    it.messageGeneration != before.messageGeneration) }
            }
        } ?: throw java.util.concurrent.TimeoutException()
        check(saved.sameImportTarget(before.importTarget) && saved.messageRead == MessageRead.Loaded)
        check(saved.messages.size == 2 && original in saved.messages)
        val added = saved.messages.single { it.id != original.id }
        check(added.id > original.id && added.mine && added.author == "我" && added.body == body)
        // The model read and the Compose receipt consumer can finish in either order.
        val bubble = history and hasText(body)
        val refresh = viewport and hasContentDescription("刷新消息")
        val rendered = ui.onAllNodes(bubble or editor or refresh)
        ui.waitUntil(timeoutMillis = 5_000) {
            val nodes = rendered.fetchSemanticsNodes()
            nodes.count { bubble.matches(it) } == 1 &&
                nodes.any { refresh.matches(it) && isEnabled().matches(it) } &&
                nodes.singleOrNull { editor.matches(it) }?.config?.get(SemanticsProperties.EditableText)?.text == ""
        }
        ui.onNode(bubble).performScrollTo().assertIsDisplayed()

        mark(ChatStep.CLEARED)
        input.performScrollTo().assertIsDisplayed()
        check(draft().isEmpty())
        // Disabled because the draft is empty, not because a send is still busy.
        ui.onNode(refresh).assertIsEnabled()
        send.performScrollTo().assertIsDisplayed().assertIsNotEnabled()
        mark(ChatStep.CLOSE)
        ui.onNode(viewport and hasContentDescription("关闭") and hasClickAction())
            .performScrollTo().assertIsDisplayed().performClick()
        ui.waitForIdle()
        ui.onAllNodes(isDialog()).assertCountEquals(0)
        ui.onNodeWithText("停止共享").assertIsDisplayed().assertIsEnabled()
        val restored = state
        check(restored.sameImportTarget(before.importTarget) && !restored.busy && restored.messages == saved.messages)
        mark(ChatStep.RESTORED)
    }

    private fun receipt(ticket: JSONObject, phase: Phase): JSONObject {
        val bytes = request("/t/upload-operation", bearer = ticket.getString("operationToken"), phase = phase)
        val receipt = JSONObject(bytes.decodeToString())
        val state = when (receipt.optString("state")) {
            "ready" -> "READY"
            "uploading" -> "UPLOADING"
            "committing" -> "COMMITTING"
            "completed" -> "COMPLETED"
            "failed" -> "FAILED"
            "cancelled" -> "CANCELLED"
            else -> "UNKNOWN"
        }
        report.appendText("cycle=$cycle phase=$phase state=$state\n")
        return receipt
    }

    private fun verifyUpload(response: JSONObject, name: String) {
        check(response.getBoolean("ok") && response.getInt("uploaded") == 1)
        val files = response.getJSONArray("files")
        check(files.length() == 1)
        val file = files.getJSONObject(0)
        check(file.getString("name") == name && file.getLong("size") == payload.size.toLong())
    }

    private fun rawUpload(upload: String, name: String) {
        val ticket = step(Phase.RAW_LEASE) {
            val operationId = "emulator-$cycle"
            val body = JSONObject().put("fileName", name).put("fileSize", payload.size)
                .put("operationId", operationId).toString().toByteArray()
            JSONObject(request("$upload/upload-lease", body).decodeToString()).also {
                check(it.getString("operationId") == operationId)
                check(it.getString("rawUploadUrl") == "/t/upload-raw-by-lease")
                check(it.getString("lease").isNotBlank() && it.getString("operationToken").isNotBlank())
            }
        }
        val bytes = step(Phase.RAW_UPLOAD) {
            try {
                request(ticket.getString("rawUploadUrl"), payload, "application/octet-stream",
                    bearer = ticket.getString("lease"))
            } catch (original: Exception) {
                // A read-only receipt can distinguish a failure before redemption
                // from a failed/uncertain commit. Never retry or mask the POST.
                try {
                    receipt(ticket, Phase.RAW_FAILURE_RECEIPT)
                } catch (_: Exception) {
                    runCatching { report.appendText("cycle=$cycle phase=RAW_FAILURE_RECEIPT state=UNAVAILABLE\n") }
                }
                throw original
            }
        }
        val finalName = step(Phase.RAW_VALIDATE) {
            val response = JSONObject(bytes.decodeToString())
            verifyUpload(response, name)
            response.getString("fileName").also { check(it == name) }
        }
        step(Phase.RAW_RECEIPT) {
            val receipt = receipt(ticket, Phase.RAW_RECEIPT)
            check(receipt.getString("state") == "completed" && receipt.getString("fileName") == finalName)
        }
    }

    private fun multipartUpload(upload: String, name: String) = step(Phase.MULTIPART) {
        val multipart = ("--fixture\r\nContent-Disposition: form-data; name=\"file\"; filename=\"$name\"\r\n" +
            "Content-Type: text/plain\r\n\r\n").toByteArray() + payload + "\r\n--fixture--\r\n".toByteArray()
        val bytes = request("$upload/upload", multipart, "multipart/form-data; boundary=fixture")
        verifyUpload(JSONObject(bytes.decodeToString()), name)
    }

    private val pausedName = "paused.txt"
    private val cancelPaused = hasContentDescription("取消上传：$pausedName")
    private enum class PauseStep { STATE, IDLE, REGISTERED, TAB, RENDER, SCROLL, UNIQUE, VISIBLE, BUTTON, TOP, RECHECK }

    private fun pauseStep(part: PauseStep) = report.appendText("cycle=$cycle phase=$currentPhase pauseStep=$part\n")

    private fun pausedButton(): SemanticsNodeInteraction {
        // The transfer row is virtualised on every tab, including during drain.
        pauseStep(PauseStep.SCROLL)
        if (ui.onAllNodes(cancelPaused).fetchSemanticsNodes().isEmpty()) {
            cabinetList().performScrollToNode(cancelPaused)
        }
        pauseStep(PauseStep.UNIQUE)
        ui.onAllNodes(cancelPaused).assertCountEquals(1)
        val button = ui.onNode(cancelPaused)
        pauseStep(PauseStep.VISIBLE)
        button.performScrollTo().assertIsDisplayed()
        pauseStep(PauseStep.BUTTON)
        return button.assertIsEnabled().assertHasClickAction()
    }

    private fun addDuringUpload(name: String, upload: String): SharedFile {
        val before = state
        check(before.canImport && !before.canEdit && before.managementId != null && before.messageGeneration == null)
        val activeId = before.transfers.single { it.fileName == pausedName }.id
        val cookie = visit()
        val existing = token(before.files.single().id, "download")
        val ticket = JSONObject(request("$existing/download-lease", byteArrayOf()).decodeToString()).getString("url")
        desk.shareIncoming(name)
        await { state.let { s -> s.canImport && s.files.any { it.name == name } } }
        val after = state
        val added = after.files.single { it.name == name }
        check(after.sameImportTarget(before.importTarget) && !after.canEdit && after.files.containsAll(before.files))
        val visible = JSONArray(request("/api/dirs", cookie = cookie).decodeToString())
        check((0 until visible.length()).any { visible.getJSONObject(it).getString("id") == added.id })
        check(JSONObject(request("$upload/info").decodeToString()).getBoolean("valid"))
        check(ticket.startsWith("/t/") && request(ticket).contentEquals(payload))
        desk.refresh()
        await { state.transfers.any { it.id == activeId && it.fileName == pausedName && it.canCancel } }
        return added
    }

    private fun pauseUpload(socket: SocketChannel, upload: String, operation: String = "paused-$cycle") {
        val size = 8 * 1024 * 1024
        val lease = step(Phase.PAUSE_LEASE) {
            val body = JSONObject().put("fileName", pausedName).put("fileSize", size)
                .put("operationId", operation).toString().toByteArray()
            val ticket = JSONObject(request("$upload/upload-lease", body).decodeToString())
            check(ticket.getString("rawUploadUrl") == "/t/upload-raw-by-lease")
            ticket.getString("lease").also { check(it.matches(Regex("[A-Za-z0-9_-]+"))) }
        }
        step(Phase.PAUSE_SEND) {
            socket.socket().connect(InetSocketAddress("127.0.0.1", 17878), 5000)
            socket.configureBlocking(false)
            val headers = "POST /t/upload-raw-by-lease HTTP/1.1\r\nHost: 127.0.0.1:17878\r\n" +
                "Content-Type: application/octet-stream\r\nContent-Length: $size\r\n" +
                "Authorization: Bearer $lease\r\nConnection: close\r\n\r\n"
            val bytes = ByteBuffer.wrap(headers.toByteArray(Charsets.US_ASCII) + ByteArray(128 * 1024))
            ui.waitUntil(timeoutMillis = 10_000) {
                socket.write(bytes)
                !bytes.hasRemaining()
            }
        }
        step(Phase.PAUSE_REGISTER) {
            fun registered(s: DeskState) = s.running && s.canCancelUploads && s.active == 1 &&
                s.transfers.any { it.fileName == pausedName && it.canCancel && it.total == size.toLong() }
            pauseStep(PauseStep.STATE)
            await(beforeIdle = { pauseStep(PauseStep.IDLE) }) { registered(state) }
            pauseStep(PauseStep.REGISTERED)
            val snapshot = state
            check(registered(snapshot))
            val uploadId = snapshot.transfers.single { it.fileName == pausedName }.id

            // The StateFlow snapshot can precede the frame inserting the lazy
            // row. Synchronize on the transfer tab's count, not button enabledness.
            pauseStep(PauseStep.TAB)
            val tab = hasText(Folder.Transfers.label) and hasClickAction()
            cabinetList().performScrollToNode(tab)
            pauseStep(PauseStep.RENDER)
            val countedTab = ui.onAllNodes(tab and hasText("1"))
            ui.waitUntil(timeoutMillis = 3_000) { countedTab.fetchSemanticsNodes().isNotEmpty() }
            countedTab.assertCountEquals(1)
            pausedButton()
            pauseStep(PauseStep.TOP)
            cabinetList().performScrollToIndex(0)
            ui.waitForIdle()
            pauseStep(PauseStep.RECHECK)
            val current = state
            check(registered(current) && current.serviceId == snapshot.serviceId &&
                current.transfers.single { it.fileName == pausedName }.id == uploadId)
        }
    }

    private fun cancelDuringDrain() {
        step(Phase.DRAIN) {
            await {
                val s = state
                if (!s.waitingForTransfers || !s.draining || s.busy || s.active != 1 ||
                    s.transfers.none { it.fileName == pausedName && it.canCancel }) return@await false
                val notice = foreground ?: return@await false
                notice.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == "正在等待 1 项传输完成" &&
                    notice.actions.isNullOrEmpty() && notice.contentIntent != null
            }
            // Verify the existing activity destination without sending the intent
            // or creating a second Activity over the controlled upload.
            val open = PendingIntent.getActivity(app, 0, Intent(app, MainActivity::class.java),
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE)
            check(checkNotNull(foreground?.contentIntent) == open)
            val draining = state
            check(!draining.running && !draining.canStart && !draining.canImport && draining.serviceId != null)
            ui.onNodeWithText("正在等待传输完成").assertIsDisplayed()
            ui.onNodeWithText("立即停止").assertIsEnabled()
            ui.onAllNodes(hasText("停止共享") and isEnabled()).assertCountEquals(0)
            ui.onAllNodes(hasText("生成收件链接") and isEnabled()).assertCountEquals(0)
            pausedButton().performClick()
        }
        step(Phase.CONFIRM_CANCEL) {
            ui.onNodeWithText("取消上传？").assertIsDisplayed()
            ui.onNodeWithText("将尝试停止上传。未完成的文件需要重新上传。").assertIsDisplayed()
            val confirming = state
            check(confirming.draining && confirming.transfers.any { it.fileName == pausedName && it.canCancel })
            ui.onNodeWithText("取消上传").assertIsEnabled().performClick()
        }
    }

    private fun token(id: String, kind: String): String {
        desk.link(id)
        await { !state.busy && state.link != null }
        val link = checkNotNull(state.link)
        if (cycle == 1 && currentPhase == Phase.UPLOAD_TOKEN) step(Phase.LOCAL_LINK) {
            ui.waitUntil(timeoutMillis = 5_000) { ui.onAllNodesWithText("复制链接").fetchSemanticsNodes().isNotEmpty() }
            checkNoQrWhileVisible(hasText("复制链接")) {
                check(state.link == link && state.host == "127.0.0.1")
                ui.onNodeWithText("复制链接").assertIsDisplayed().assertIsEnabled().assertHasClickAction()
            }
        }
        desk.dismissLink()
        check(link.startsWith("$base/share/"))
        val endpoint = "/t/" + link.removePrefix("$base/share/")
        val info = JSONObject(request("$endpoint/info").decodeToString())
        check(info.getBoolean("valid") && info.getString("type") == kind)
        return endpoint
    }

    private fun importFixture() {
        val resolver = app.contentResolver
        val uri = checkNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, "fixture.txt")
            put(MediaStore.MediaColumns.MIME_TYPE, "text/plain")
        }))
        try {
            checkNotNull(resolver.openOutputStream(uri)).use { it.write(payload) }
            val target = state.importTarget
            check(state.canImport && !target.running && target.serviceId == null)
            check(!desk.includePicked(emptyList(), target))
            check(!desk.includePicked(listOf(uri), null))
            check(!desk.includePicked(listOf(uri), target.copy(managementId = "obsolete")))
            check(state.files.isEmpty() && !state.importing)
            check(desk.includePicked(listOf(uri, uri), target))
            await { state.canEdit && state.files.size == 1 }
        } finally {
            resolver.delete(uri, null, null)
        }
    }

    private fun checkRecoveryGuards() {
        // Pure inputs only. No Wi-Fi address is ever passed to the real listener.
        val wifi = "192.168.1.12"
        val available = listOf(wifi, Loopback)
        check(bindingIssue(wifi, available, permitted = true) == null)
        check(bindingIssue(wifi, listOf(Loopback), permitted = true) == NO_WIFI)
        check(bindingIssue(wifi, available, permitted = false)?.contains("没有局域网访问权限") == true)
        check(bindingIssue(wifi, listOf("192.168.1.13", Loopback), permitted = true)?.contains("地址已不可用") == true)
        check(bindingIssue(Loopback, listOf(Loopback), permitted = true) == null)
        val failed = DeskState(serviceId = "old", ready = false).releaseIfStopped("old")
        check(failed.serviceId == "old" && !failed.canStart)
        val running = failed.copy(ready = true, running = true).releaseIfStopped("old")
        check(running.serviceId == "old")
        val moving = running.copy(active = 1, managementId = "first")
        val deadline = checkNotNull(moving.retryDeadline("old", 1L))
        check(deadline == 4_501L && moving.retryDeadline("other", 1L) == null)
        val loss = moving.copy(ready = false, retryUntilMs = deadline)
        check(loss.retryDeadline("old", deadline - 1) == deadline && loss.retryDeadline("old", deadline) == null)
        check(loss.copy(starting = true).retryDeadline("old", 1L) == null)
        check(loss.copy(draining = true).retryDeadline("old", 1L) == null)
        check(loss.copy(waitingForTransfers = true).retryDeadline("old", 1L) == null)
        check(loss.copy(serviceId = "new").retryDeadline("old", 1L) == null)
        check(moving.copy(activityError = "fixture").withInbox(null).let { it.ready && !it.retrying })
        check(moving.canImport && !moving.canEdit && moving.messageGeneration == null)
        check(!moving.copy(changing = true).canImport && !moving.copy(storageBusy = true).canImport)
        val task = ImportProgress()
        val importing = moving.copy(importProgress = task)
        check(!importing.canImport && !moving.copy(draining = true).canImport)
        val preparing = importing.copy(host = Loopback, addresses = listOf(base))
        check(preparing.copyAccessHint.startsWith("导入后，只有本机能下载副本。"))
        val lan = moving.copy(host = "192.0.2.10")
        check(lan.copyAccessHint == "导入后，访客就能下载副本。")
        check(lan.copy(running = false, serviceId = null).copyAccessHint == "开启共享后，访客就能下载副本。")
        check(lan.copy(networkHint = "未连接").copyAccessHint.contains("确认地址后开启共享"))
        val copying = preparing.copy(importProgress = task.copy(phase = ImportPhase.Copying, name = "private.txt", bytes = 4096L))
        val warning = "停止共享时会尝试取消当前导入"
        check(preparing.transferNotice() == TransferNotice(warning, "仅本机可访问 · $base · 1 项传输中", canStop = true))
        check(copying.transferNotice() == preparing.transferNotice())
        check(copying.copy(importProgress = null).transferNotice().title == "文件传输台")
        for (hasSubtitle in listOf(false, true)) {
            val tile = preparing.transferTileInfo(hasSubtitle)
            check(tile == copying.transferTileInfo(hasSubtitle) && tile.description == "文件传输台，$warning")
            if (hasSubtitle) check(tile.label == "文件传输台" && tile.subtitle == "停止可能取消导入")
            else check(tile.label == "停止可能取消导入" && tile.subtitle == null)
            val finished = copying.copy(importProgress = null).transferTileInfo(hasSubtitle)
            check(finished.label == "文件传输台" && finished.description == "文件传输台，轻触停止")
            val busy = moving.copy(changing = true).transferTileInfo(hasSubtitle)
            check(busy.state == android.service.quicksettings.Tile.STATE_UNAVAILABLE && busy.description == "文件传输台，正在处理")
        }
        val claims = MutableStateFlow(importing)
        check(claims.claimImport("previous", ImportPhase.Cancelling) == null)
        check(claims.claimImport(task.id, ImportPhase.Publishing) != null)
        check(claims.value.busy && claims.claimImport(task.id, ImportPhase.Cancelling) == null)
        check(claims.value.transferNotice().title == "正在添加到共享文件…")
        check(claims.value.transferTileInfo(true).subtitle == "正在添加到共享文件…")
        claims.value = importing.copy(importProgress = task.copy(phase = ImportPhase.Copying))
        check(claims.claimImport(task.id, ImportPhase.Cancelling) != null)
        check(claims.claimImport(task.id, ImportPhase.Publishing) == null)
        check(claims.claimImport(task.id, ImportPhase.Cancelling) == null)
        check(claims.value.transferNotice().title == "正在取消导入…")
        check(claims.value.transferTileInfo(false).label == "正在取消导入…")
        val target = moving.importTarget
        check(moving.copy(active = 0).sameImportTarget(target))
        check(!moving.copy(serviceId = "new").sameImportTarget(target))
        check(!moving.copy(managementId = "second").sameImportTarget(target))
        check(!moving.copy(running = false, serviceId = null).sameImportTarget(target))
        val draining = running.copy(running = false, draining = true).releaseIfStopped("old")
        check(draining.serviceId == "old" && draining.canCancelUploads && !draining.canStart)
        val unconfirmed = draining.copy(ready = false)
        check(unconfirmed.transferNotice() == TransferNotice("文件传输台", "暂时无法确认共享是否已停止，正在重试。", false))
        check(unconfirmed.transferTileInfo(true).subtitle == "停止状态待确认")
        val cleanup = draining.copy(active = 1)
        val waiting = cleanup.copy(waitingForTransfers = true)
        check(cleanup.transferNotice() == TransferNotice("文件传输台", "正在停止共享 · 1 项传输未结束", canStop = false))
        check(waiting.transferNotice() == TransferNotice("文件传输台", "正在等待 1 项传输完成", canStop = false))
        check(draining.transferNotice() == TransferNotice("文件传输台", "正在停止共享…", canStop = false))
        val releasing = draining.copy(draining = false)
        check(releasing.stopping && !releasing.transferNotice().canStop)
        for ((snapshot, status) in listOf(waiting to "等待传输完成", cleanup to "正在停止", releasing to "正在停止")) {
            val tile = snapshot.transferTileInfo(true)
            check(tile.state == android.service.quicksettings.Tile.STATE_UNAVAILABLE)
            check(tile.label == "文件传输台" && tile.subtitle == status && tile.description == "文件传输台，$status")
            check(snapshot.transferTileInfo(false) == tile.copy(label = status, subtitle = null))
        }
        val stopped = draining.copy(draining = false).releaseIfStopped("old")
        check(stopped.serviceId == null && stopped.canStart)
        val next = stopped.copy(serviceId = "next", starting = true)
        check(next.releaseIfStopped("old") == next)
        checkListReads(running.copy(visitorChat = true, managementId = "current"))
    }

    private fun checkListReads(initial: DeskState) {
        // A host read failure can leave the previous running flag and records in memory.
        val loading = DeskState()
        val unavailable = initial.copy(ready = false, managementId = null, error = "fixture",
            sessions = listOf(DeskSession("fixture", "visitor", "", "")),
            events = listOf(DeskEvent("dirs", "", "", "", "")))
        val restored = unavailable.copy(ready = true, managementId = "current", error = null)
        for (page in listOf(SettingsPage.Messages, SettingsPage.Activity, SettingsPage.Network)) {
            check(loading.sharedStatusHint(page) == "正在读取共享状态…")
            check(unavailable.sharedStatusHint(page) == "暂时无法读取共享状态。")
            check(restored.sharedStatusHint(page) == null)
        }
        check(unavailable.sharedStatusHint(SettingsPage.Home) == null)
        check(loading.recentAccessSummary == "正在读取共享状态…")
        check(unavailable.recentAccessSummary == "暂时无法读取共享状态。")
        check(restored.recentAccessSummary == "1 个有效会话" && initial.recentAccessSummary == "0 个有效会话")
        check(restored.copy(activityError = "fixture").recentAccessSummary == "读取失败")
        check(DeskState(ready = true).recentAccessSummary == "共享未开启")
        checkMessageEditor(restored, unavailable)

        val failed = scanInbox { throw java.io.IOException() }
        check(failed == null)
        check(scanInbox { throw java.io.UncheckedIOException(java.io.IOException()) } == null)
        val empty = scanInbox { emptyList() }
        check(empty == emptyList<String>())
        val unknown = initial.withInbox(failed)
        check(unknown.ready && unknown.inboxReadHint("") != null && unknown.inboxReadHint("missing") != null)
        val names = listOf("cached.txt")
        val cached = unknown.withInbox(names)
        check(cached.inboxReadHint("") == null)
        val stale = cached.withInbox(failed)
        check(stale.incoming == names && stale.withInbox(failed) === stale)
        check(stale.inboxReadHint("")?.contains("过时") == true)
        check(stale.inboxReadHint("missing")?.contains("可能不完整") == true)
        val refreshed = stale.withInbox(empty)
        check(refreshed.incoming.isEmpty() && refreshed.inboxReadHint("missing") == null)

        check(initial.messageListHint == "正在读取消息…")
        val unreadable = initial.withMessages("current", null)
        check(unreadable.messageListHint?.contains("刷新重试") == true)
        val messages = listOf(DeskMessage(1L, "访客", "fixture", false))
        val loaded = unreadable.withMessages("current", messages)
        check(loaded.messageListHint == null && loaded.withMessages("previous", null) === loaded)
        val outdated = loaded.withMessages("current", null)
        check(outdated.messages == messages && outdated.messageListHint?.contains("刷新失败") == true)
        check(outdated.withMessages("previous", emptyList()) === outdated)
        val recovered = outdated.withMessages("current", emptyList())
        check(recovered.messages.isEmpty() && recovered.messageListHint == "还没有消息。")
        checkMessageReceipts(initial)
    }

    private fun checkMessageEditor(ready: DeskState, unavailable: DeskState) {
        val editor = MessageEditor(null).forSnapshot(ready)
        val submission = MessageSubmission(checkNotNull(editor.generation), "fixture")
        editor.draft = MessageDraft("unsent")
        check(editor.forSnapshot(unavailable).forSnapshot(ready).draft.text == "unsent")

        val pending = MessageDraft(submission.body, submission.id)
        editor.draft = pending
        val hidden = editor.forSnapshot(unavailable)
        check(hidden === editor)
        hidden.finish(submission, submission.id)
        check(hidden.forSnapshot(ready).draft == MessageDraft())
        editor.draft = pending
        editor.forSnapshot(unavailable).finish(submission, null)
        check(editor.forSnapshot(ready).draft == MessageDraft(submission.body))
        editor.draft = MessageDraft("edited")
        editor.forSnapshot(unavailable).finish(submission, submission.id)
        check(editor.forSnapshot(ready).draft.text == "edited")

        val replaced = hidden.forSnapshot(ready.copy(managementId = "replacement"))
        check(replaced !== editor && replaced.draft == MessageDraft())
        replaced.draft = MessageDraft("new draft")
        replaced.finish(submission, submission.id)
        check(replaced.draft.text == "new draft")
        for (closed in listOf(ready.copy(running = false), ready.copy(visitorChat = false))) {
            val discarded = hidden.forSnapshot(closed)
            check(discarded.generation == null && discarded.draft == MessageDraft())
            check(discarded.forSnapshot(ready).draft == MessageDraft())
        }
    }

    private fun checkMessageReceipts(initial: DeskState) {
        val generation = checkNotNull(initial.messageGeneration)
        val submission = MessageSubmission(generation, "fixture")
        val pending = MessageDraft(submission.body, submission.id)
        var sends = 0
        val sent = CompletableDeferred<String?>()
        var acknowledgedBeforeRead = false
        val items = exchangeMessages(submission, sent, { sends++ }) {
            acknowledgedBeforeRead = sent.isCompleted
            throw java.io.IOException()
        }
        check(acknowledgedBeforeRead && sends == 1 && items == null)
        val receipt = runBlocking { sent.await() }
        check(receipt == submission.id && !sent.complete(null))
        check(initial.withMessages(generation, items).messageRead == MessageRead.Failed)
        check(pending.finish(submission, receipt, generation) == MessageDraft())
        for (draft in listOf(MessageDraft("edited"), MessageDraft(submission.body))) {
            check(draft.finish(submission, receipt, generation) === draft)
        }
        val other = MessageSubmission(generation, submission.body)
        check(pending.finish(other, other.id, generation) === pending)
        check(pending.finish(submission, receipt, "another") === pending)
        val failure = java.io.IOException()
        val failed = CompletableDeferred<String?>()
        val rejected = runCatching {
            exchangeMessages(submission, failed, { throw failure }) { error("unexpected read") }
        }
        check(rejected.exceptionOrNull() === failure && failed.isCompleted)
        val retry = pending.finish(submission, runBlocking { failed.await() }, generation)
        check(retry.text == submission.body && retry.pending == null)
        // A later refresh can find identical history but can never acknowledge a send.
        val refresh = CompletableDeferred<String?>()
        exchangeMessages(null, refresh, { sends++ }) { listOf(DeskMessage(9L, "我", submission.body, true)) }
        check(refresh.isCompleted && runBlocking { refresh.await() } == null && sends == 1)
        check(retry.finish(submission, null, generation) === retry)
    }

    private fun createDownload(name: String): Uri = checkNotNull(
        app.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, "text/plain")
        }),
    )

    private fun checkImportCancellation() {
        val before = state
        val outbox = File(app.filesDir.canonicalFile, "transit/outbox")
        fun directories() = checkNotNull(outbox.listFiles()).toSet()
        val original = directories()
        step(Phase.IMPORT_PROGRESS) {
            check(before.canImport && before.running && before.importProgress == null)
            check(desk.includePicked(listOf(ImportFixtureProvider.source), before.importTarget))
            val pipe = checkNotNull(ImportFixtureProvider.writers.poll(10, TimeUnit.SECONDS))
            ParcelFileDescriptor.AutoCloseOutputStream(pipe).use { source ->
                await { state.importProgress?.phase == ImportPhase.Copying }
                val task = checkNotNull(state.importProgress)
                desk.cancelImport("previous")
                check(state.importProgress == task)
                source.write(ByteArray(4096))
                fun staged() = (directories() - original).singleOrNull()?.resolve(ImportFixtureProvider.NAME)
                await { staged()?.length() == 4096L }
                // Advance beyond the progress throttle, not the time needed to copy.
                SystemClock.sleep(200)
                source.write(ByteArray(4096))
                await { state.importProgress?.bytes == 8192L && staged()?.length() == 8192L && state.message == null }
                for (tab in Folder.entries) {
                    cabinetList().performScrollToNode(hasText(tab.label) and hasClickAction())
                    ui.onNode(hasText(tab.label) and hasClickAction()).performClick().assertIsSelected()
                    cabinetList().performScrollToNode(hasTestTag("import-progress"))
                    ui.onNodeWithTag("import-progress").performScrollTo().assertIsDisplayed()
                    ui.onNodeWithText(ImportFixtureProvider.NAME).assertIsDisplayed()
                    ui.onNodeWithText("已复制 ", substring = true).assertIsDisplayed()
                    ui.onNodeWithText("暂无进行中的传输").assertDoesNotExist()
                    check(state.importProgress?.id == task.id)
                }
                screenshot("import")
                step(Phase.IMPORT_CANCEL) {
                    ui.onNodeWithTag("cancel-import").assert(hasText("取消导入")).performClick()
                    // Release the write end after the stop signal, never before it.
                    await { task.signal.isCanceled }
                }
            }
        }
        step(Phase.IMPORT_CLEANUP) {
            await { state.canImport && !state.importing }
            check(state.sameImportTarget(before.importTarget) && state.files == before.files && directories() == original)
            ui.onNodeWithTag("import-progress").assertDoesNotExist()
            request("/api/health")
            cabinetList().performScrollToNode(hasText(Folder.Files.label) and hasClickAction())
            ui.onNode(hasText(Folder.Files.label) and hasClickAction()).performClick()
            cabinetList().performScrollToIndex(0)
        }
    }

    // Keep a provider read pending while the notification stops the host. A
    // failure at the publication gate after EOF would not prove cancellation.
    private fun stopWhileImporting() = step(Phase.STOP_IMPORT) {
        val before = state
        val originalStop = checkNotNull(foreground?.actions?.singleOrNull()?.actionIntent)
        val outbox = File(app.filesDir.canonicalFile, "transit/outbox")
        fun directories() = checkNotNull(outbox.listFiles()).toSet()
        val original = directories()
        check(before.running && desk.includePicked(listOf(ImportFixtureProvider.source), before.importTarget))
        val pipe = checkNotNull(ImportFixtureProvider.writers.poll(10, TimeUnit.SECONDS))
        ParcelFileDescriptor.AutoCloseOutputStream(pipe).use { source ->
            source.write(ByteArray(4096))
            await { (directories() - original).singleOrNull()?.resolve(ImportFixtureProvider.NAME)?.length() == 4096L }
            val task = checkNotNull(state.importProgress)
            check(task.phase == ImportPhase.Copying && !task.signal.isCanceled)
            step(Phase.STOP_NOTIFICATION) {
                var warnedStop: PendingIntent? = null
                await {
                    val notice = foreground ?: return@await false
                    val action = notice.actions?.singleOrNull() ?: return@await false
                    if (notice.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() != "停止共享时会尝试取消当前导入" ||
                        notice.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() != "仅本机可访问 · $base" ||
                        action.title.toString() != "停止共享" || action.actionIntent != originalStop) return@await false
                    warnedStop = action.actionIntent
                    true
                }
                val blocked = checkNotNull(state.importProgress)
                check(blocked.id == task.id && blocked.phase == ImportPhase.Copying && !task.signal.isCanceled)
                checkNotNull(warnedStop).send()
            }
            await { task.signal.isCanceled }
        }
        await { !state.importing }
        check(state.files == before.files && directories() == original)
    }

    private fun checkSharedCopy() {
        val name = "share-${UUID.randomUUID()}.txt"
        val bytes = "Synthetic ACTION_SEND fixture\n".toByteArray()
        val before = state.files
        val outbox = File(app.filesDir.canonicalFile, "transit/outbox")
        fun copies() = checkNotNull(outbox.listFiles()).map { File(it, name) }.filter { it.isFile }
        val source = step(Phase.SHARE_SEND) {
            check(state.canStart && before.size == 1 && copies().isEmpty())
            createDownload(name)
        }
        var deleted = false
        try {
            step(Phase.SHARE_PENDING) {
                checkNotNull(app.contentResolver.openOutputStream(source)).use { it.write(bytes) }
                val activity = ui.activity
                ui.runOnUiThread {
                    activity.startActivity(Intent(activity, MainActivity::class.java).apply {
                        action = Intent.ACTION_SEND
                        type = "text/plain"
                        clipData = ClipData.newUri(activity.contentResolver, "fixture", source)
                        putExtra(Intent.EXTRA_STREAM, source)
                        addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    })
                }
                ui.waitUntil(timeoutMillis = 10_000) {
                    ui.onAllNodesWithText("确认导入").fetchSemanticsNodes().isNotEmpty()
                }
                check(ui.activity === activity)
                check(state.canStart && state.host == Loopback)
                ui.onNodeWithText("导入其他应用分享的 1 个文件？").assertIsDisplayed()
                ui.onNodeWithText("文件会复制到应用内。开启共享后，只有本机能下载副本。要让其他设备访问，请在网络设置中选择 Wi-Fi 地址。").assertIsDisplayed()
                ui.onNodeWithText("确认导入").assertIsEnabled()
                check(state.canStart && state.files == before && copies().isEmpty())
            }
            step(Phase.SHARE_CONFIRM) {
                ui.onNodeWithText("确认导入").performClick()
                await { state.canEdit && state.files.size == before.size + 1 }
                ui.onNodeWithText("确认导入").assertDoesNotExist()
                check(state.canStart && state.files.containsAll(before))
                check((state.files - before.toSet()).single().name == name)
            }
            step(Phase.SHARE_COPY) {
                check(app.contentResolver.delete(source, null, null) == 1)
                deleted = true
                val copy = copies().single()
                check(copy.canonicalFile == copy && copy.readBytes().contentEquals(bytes))
            }
        } finally {
            step(Phase.SHARE_CLEANUP) {
                if (!deleted) check(app.contentResolver.delete(source, null, null) == 1)
                state.files.singleOrNull { it.name == name && it !in before }?.let { added ->
                    desk.remove(added.id)
                    await { !state.busy && added !in state.files }
                }
                check(state.files == before && copies().isEmpty())
            }
        }
    }

    private fun withCleanup(cleanup: () -> Unit, action: () -> Unit) {
        // Both steps write their own sanitized diagnostics. If both fail, keep
        // the original failure as the JUnit result rather than masking it.
        val primary = runCatching(action)
        val secondary = runCatching(cleanup)
        primary.getOrThrow()
        secondary.getOrThrow()
    }

    private fun checkInboxNotice(name: String) {
        // Exercise the actual export acknowledgement while the last row is in view.
        captureStep(CaptureStep.EXPORT_NOTICE)
        val text = "已导出 $name。"
        ui.waitUntil(timeoutMillis = 10_000) {
            ui.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        }
        captureStep(CaptureStep.INBOX_BOUNDS)
        ui.onNodeWithContentDescription("导出：$name").performScrollTo()
        ui.onNodeWithText(text).assertIsDisplayed()
        ui.onNodeWithText("关闭").assertIsDisplayed().assertHasClickAction()
        val viewport = ui.onNodeWithTag("desk-viewport")
        val bounds = viewport.fetchSemanticsNode().boundsInRoot
        val notice = ui.onNodeWithTag("desk-snackbar").fetchSemanticsNode().boundsInRoot
        check(notice.height > 0 && bounds.bottom <= notice.top)
        for (label in listOf("导出：$name", "更多操作：$name")) {
            val action = ui.onNodeWithContentDescription(label).assertIsDisplayed().assertIsEnabled().fetchSemanticsNode()
            val box = action.boundsInRoot
            check(box.top >= bounds.top && box.bottom <= bounds.bottom && box.height >= action.size.height - 1)
        }
        screenshot("inbox")
        captureStep(CaptureStep.DISMISS_NOTICE)
        // Encoding a screenshot may outlast a short snackbar. Check its natural dismissal.
        ui.waitUntil(timeoutMillis = 10_000) {
            ui.onAllNodesWithText(text).fetchSemanticsNodes().isEmpty() &&
                viewport.fetchSemanticsNode().boundsInRoot.bottom > bounds.bottom
        }
    }

    private val pendingNames = listOf("inbound-1.txt", "inbound-3.txt")
    private val sheet = hasAnyAncestor(isDialog())

    private fun checkSettingsFeedback() {
        // Exercise the real settings rejection and message path, not a fake Snackbar.
        // Deliberately bypass the editor's local validation while the settings window stays open.
        captureStep(CaptureStep.SETTINGS_REJECT)
        await { state.message == null && state.canEdit }
        val before = state
        // Reject the port in mobile.validate, before Apply. An Apply failure would
        // also leave a persistent host error on the connection card behind the dialog.
        val reason = rejectedPort
        desk.setNetwork("127.0.0.1", 0)
        await { state.let { !it.busy && it.message == reason } }
        check(state.let { it.managementId == before.managementId && it.running && it.error == null &&
            it.host == before.host && it.port == before.port && it.autoHost == before.autoHost })

        captureStep(CaptureStep.SHEET_BOUNDS)
        val inNotice = sheet and hasAnyAncestor(hasTestTag("sheet-snackbar"))
        ui.onAllNodes(sheet and hasText(reason)).assertCountEquals(1)
        ui.onAllNodes(hasAnyAncestor(hasTestTag("desk-snackbar")) and hasText(reason)).assertCountEquals(0)
        ui.onNode(inNotice and hasText(reason)).assertIsDisplayed()
        ui.onNode(sheet and hasText("刷新地址和文件列表")).performScrollTo().assertIsDisplayed()
        val viewport = ui.onNode(sheet and hasTestTag("sheet-viewport")).fetchSemanticsNode().boundsInRoot
        val notice = ui.onNode(sheet and hasTestTag("sheet-snackbar")).fetchSemanticsNode().boundsInRoot
        check(viewport.height > 0 && notice.height > 0 && viewport.bottom <= notice.top)
        ui.onNode(inNotice and hasText(reason)).assertIsDisplayed()
        screenshot("feedback")
    }

    private fun dismissSettingsFeedback() {
        captureStep(CaptureStep.SHEET_DISMISS)
        val inNotice = sheet and hasAnyAncestor(hasTestTag("sheet-snackbar"))
        ui.onNode(inNotice and hasText("关闭") and hasClickAction()).assertIsDisplayed().performClick()
        await { state.message == null }
        ui.onAllNodes(sheet and hasText(rejectedPort)).assertCountEquals(0)
        ui.onAllNodes(isDialog()).assertCountEquals(1)
        ui.onNode(sheet and hasText("上传限制")).performScrollTo().assertIsDisplayed()
    }

    private fun assertPendingPanel() {
        ui.onAllNodes(isDialog()).assertCountEquals(1)
        ui.onNode(sheet and hasText("未导出的文件（2）")).assertIsDisplayed()
        // The same names are also present in the inbox behind this dialog.
        val row = sheet and hasAnyAncestor(hasTestTag("pending-export-list"))
        ui.onAllNodes(row and SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)).assertCountEquals(2)
        for (name in pendingNames) ui.onNode(row and hasText(name)).assertIsDisplayed()
        ui.onNode(sheet and hasText("请先选择导出文件夹。")).assertIsDisplayed()
        ui.onAllNodesWithTag("retry-exports", useUnmergedTree = true).assertCountEquals(0)
        ui.onNode(sheet and hasTestTag("pending-export-settings")).assert(hasText("导出文件夹设置"))
            .assertIsDisplayed().assertIsEnabled().assertHasClickAction()
        ui.onNode(sheet and hasTestTag("dismiss-pending-exports")).assert(hasText("清除未导出记录"))
            .assertIsDisplayed().assertIsEnabled().assertHasClickAction()
    }

    private fun openPendingPanel() {
        check(state.pendingExports == pendingNames && state.exportFolder == null && !state.storageBusy)
        val row = hasTestTag("pending-exports")
        cabinetList().performScrollToNode(row)
        ui.onNode(row).assert(hasText("2 个文件未导出")).assertIsDisplayed().assertIsEnabled().performClick()
        assertPendingPanel()
    }

    private fun closeExportPanel() {
        ui.onNode(sheet and hasContentDescription("关闭") and hasClickAction())
            .performScrollTo().assertIsDisplayed().performClick()
        ui.waitForIdle()
        ui.onAllNodes(isDialog()).assertCountEquals(0)
    }

    private fun checkPendingExports() {
        val original = List(5) { "inbound-$it.txt" }
        fun checkOriginals() {
            check(cycle == 5 && state.canStart && darkPreference() == true && state.incoming.sorted() == original)
            check(state.exportFolder == null && state.exportFolderIssue == null && !state.storageBusy)
            for (name in original) check(File(app.filesDir, "transit/desk-inbox/$name").readBytes().contentEquals(payload))
        }
        step(Phase.PENDING_EXPORTS) {
            checkOriginals()
            check(state.pendingExports.isEmpty())
            desk.exportToFolder(pendingNames)
            // Let the normal snackbar finish before capturing a separate window.
            await { !state.storageBusy && state.pendingExports == pendingNames && state.message == null }
        }
        withCleanup({
            // Leave the original theme restoration reachable on a failed assertion.
            val known = sheet and (hasText("未导出的文件（2）") or hasText("导出文件夹"))
            if (ui.onAllNodes(known).fetchSemanticsNodes().isNotEmpty()) closeExportPanel()
        }) {
            step(Phase.PENDING_SCREEN) {
                openPendingPanel()
                screenshot("pending")
            }
            step(Phase.PENDING_SETTINGS) {
                closeExportPanel()
                openPendingPanel()
                ui.onNode(sheet and hasTestTag("pending-export-settings")).performClick()
                ui.onNode(sheet and hasText("导出文件夹")).assertIsDisplayed()
                // Verify the destination, but never launch the platform tree picker.
                ui.onNode(sheet and hasText("选择导出文件夹")).assertIsDisplayed().assertIsEnabled().assertHasClickAction()
                closeExportPanel()
            }
            step(Phase.PENDING_CLEAR) {
                openPendingPanel()
                ui.onNode(sheet and hasTestTag("dismiss-pending-exports")).performClick()
                ui.waitForIdle()
                ui.onAllNodes(isDialog()).assertCountEquals(0)
                ui.onAllNodesWithTag("pending-exports").assertCountEquals(0)
                check(state.pendingExports.isEmpty())
                checkOriginals()
            }
        }
    }

    private fun awaitExportSize(destination: Uri, expected: Int, ready: () -> Boolean = { true }) {
        val label = "cycle=$cycle phase=$currentPhase exportSize="
        report.appendText("${label}WAIT\n")
        await(beforeIdle = { report.appendText("${label}MATCHED\n") }) {
            ready() && app.contentResolver.query(destination, arrayOf(MediaStore.MediaColumns.SIZE), null, null, null)?.use {
                it.moveToFirst() && !it.isNull(0) && it.getLong(0) == expected.toLong()
            } == true
        }
    }

    private enum class ExportDelete { ENTER, THREW_ILLEGAL_STATE, THREW_ASSERTION, THREW_OTHER, ZERO, ONE, MANY, NEGATIVE }
    private enum class ExportPresence { PRESENT, ABSENT, UNKNOWN }

    private fun deleteExport(destination: Uri) {
        val label = "cycle=$cycle phase=EXPORT_CLEANUP"
        fun mark(result: ExportDelete) {
            // Diagnostics must never prevent the one delete or replace its failure.
            runCatching { report.appendText("$label exportDelete=$result\n") }
        }
        fun probeFailure() {
            val presence = runCatching {
                app.contentResolver.query(destination, arrayOf(android.provider.BaseColumns._ID), null, null, null)?.use {
                    if (it.moveToFirst()) ExportPresence.PRESENT else ExportPresence.ABSENT
                }
            }.getOrNull() ?: ExportPresence.UNKNOWN
            runCatching { report.appendText("$label exportPresence=$presence\n") }
        }

        mark(ExportDelete.ENTER)
        val deleted = try {
            app.contentResolver.delete(destination, null, null)
        } catch (failure: Throwable) {
            mark(when (failure) {
                is IllegalStateException -> ExportDelete.THREW_ILLEGAL_STATE
                is AssertionError -> ExportDelete.THREW_ASSERTION
                else -> ExportDelete.THREW_OTHER
            })
            probeFailure()
            throw failure
        }
        mark(when {
            deleted < 0 -> ExportDelete.NEGATIVE
            deleted == 0 -> ExportDelete.ZERO
            deleted == 1 -> ExportDelete.ONE
            else -> ExportDelete.MANY
        })
        if (deleted != 1) probeFailure()
        check(deleted == 1)
    }

    private fun checkInboxExport() {
        val name = "inbound-4.txt" // Only the fifth cycle's successfully verified synthetic upload.
        val destination = step(Phase.EXPORT_PICK) {
            check(state.canStart && name in state.incoming)
            createDownload("export-${UUID.randomUUID()}.txt")
        }
        withCleanup({
            step(Phase.EXPORT_CLEANUP) { deleteExport(destination) }
        }) {
            step(Phase.EXPORT_BYTES) {
                val instrumentation = InstrumentationRegistry.getInstrumentation()
                val picked = AtomicBoolean(false)
                // Intercept only the platform picker. Compose, CreateDocument, its result
                // callback and the actual output stream all run in the application.
                val monitor = object : Instrumentation.ActivityMonitor() {
                    override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                        if (intent.action != Intent.ACTION_CREATE_DOCUMENT) return null
                        picked.set(intent.type == "application/octet-stream" && intent.getStringExtra(Intent.EXTRA_TITLE) == name)
                        return Instrumentation.ActivityResult(Activity.RESULT_OK, Intent().setData(destination))
                    }
                }
                instrumentation.addMonitor(monitor)
                try {
                    ui.onNodeWithTag("inbox-tab").performClick()
                    val export = hasContentDescription("导出：$name")
                    if (ui.onAllNodes(export).fetchSemanticsNodes().isEmpty()) {
                        cabinetList().performScrollToNode(export)
                    }
                    ui.onNode(export).performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
                    awaitExportSize(destination, payload.size) { picked.get() }
                    checkNotNull(app.contentResolver.openInputStream(destination)).use {
                        check(it.readBytes().contentEquals(payload))
                    }
                    step(Phase.INBOX_SCREEN) { checkInboxNotice(name) }
                } finally {
                    instrumentation.removeMonitor(monitor)
                }
                checkPendingExports()
                check(File(app.filesDir, "transit/desk-inbox/$name").readBytes().contentEquals(payload))
                step(Phase.SHARE_INCOMING) {
                    desk.shareIncoming(name)
                    await { state.canEdit && state.files.any { it.name == name } }
                    val added = state.files.single { it.name == name }
                    val copy = checkNotNull(File(app.filesDir, "transit/outbox").listFiles())
                        .map { File(it, name) }.single { it.isFile }
                    check(copy.readBytes().contentEquals(payload))
                    desk.remove(added.id)
                    await { state.canEdit && added !in state.files }
                    check(!copy.exists() && File(app.filesDir, "transit/desk-inbox/$name").readBytes().contentEquals(payload))
                }
                step(Phase.LEGACY_INBOX) {
                    val legacy = File(app.filesDir, "transit/inbox/$name")
                    val bytes = "legacy".toByteArray()
                    check(legacy.createNewFile())
                    withCleanup({
                        check(legacy.delete())
                        desk.refresh()
                    }) {
                        legacy.writeBytes(bytes)
                        desk.refresh()
                        await { name in state.incoming && "旧收件箱/$name" in state.incoming }
                        val storage = PrivateFiles(app, File(app.filesDir.canonicalFile, "transit"))
                        storage.export("旧收件箱/$name", destination)
                        checkNotNull(app.contentResolver.openInputStream(destination)).use {
                            check(it.readBytes().contentEquals(bytes))
                        }
                        // The same row can still report the first export's longer size after close.
                        awaitExportSize(destination, bytes.size)
                        check(runCatching { storage.export("旧收件箱/../desk-inbox/$name", destination) }.isFailure)
                    }
                }
            }
        }
    }

    private fun pickerStep(part: PickerStep) = report.appendText("cycle=$cycle phase=$currentPhase pickerStep=$part\n")

    // Reacquire the Activity after recreate(). Do registry work on main, but
    // flush the fixed checkpoints and propagate failures on the test thread.
    private fun <T> onCurrentActivity(action: (MainActivity, (PickerStep) -> Unit) -> T): T {
        var result: Result<T>? = null
        val observed = mutableListOf<PickerStep>()
        ui.activityRule.scenario.onActivity { activity ->
            result = runCatching {
                check(Looper.myLooper() == Looper.getMainLooper())
                action(activity) { observed.add(it) }
            }
        }
        observed.forEach(::pickerStep)
        return checkNotNull(result).getOrThrow()
    }

    private fun checkRecreatedPicker() {
        val initial = state
        val before = initial.files
        val original = initial.importTarget
        fun checkStopped(snapshot: DeskState) {
            check(snapshot.canStart && snapshot.canImport && snapshot.error == null)
            check(!snapshot.running && snapshot.serviceId == null && !snapshot.managementId.isNullOrBlank())
            check(snapshot.host == initial.host && snapshot.port == initial.port && snapshot.autoHost == initial.autoHost)
        }
        val name = "picker-${UUID.randomUUID()}.txt"
        val outbox = File(app.filesDir.canonicalFile, "transit/outbox")
        fun copies() = checkNotNull(outbox.listFiles()).map { File(it, name) }.filter { it.isFile }
        val source = step(Phase.PICKER_SOURCE) {
            pickerStep(PickerStep.BEFORE)
            checkStopped(initial)
            check(cycle == 5 && before.single().name == "fixture.txt")
            check(copies().isEmpty())
            createDownload(name)
        }
        fun checkOriginal() {
            pickerStep(PickerStep.ORIGINAL)
            checkNotNull(app.contentResolver.openInputStream(source)).use { check(it.readBytes().contentEquals(payload)) }
        }
        fun checkCopy(): File {
            pickerStep(PickerStep.COPIES)
            val copy = copies().single()
            pickerStep(PickerStep.BYTES)
            check(copy.canonicalFile == copy && copy.readBytes().contentEquals(payload))
            return copy
        }
        withCleanup({
            step(Phase.PICKER_CLEANUP) {
                pickerStep(PickerStep.DELETE_SOURCE)
                check(app.contentResolver.delete(source, null, null) == 1)
                pickerStep(PickerStep.REMOVE_COPY)
                state.files.singleOrNull { it.name == name && it !in before }?.let { added ->
                    desk.remove(added.id)
                    await { state.let { it.canStart && added !in it.files } }
                }
                pickerStep(PickerStep.CLEAN)
                val cleaned = state
                checkStopped(cleaned)
                check(cleaned.files == before && copies().isEmpty())
            }
        }) {
            val request = step(Phase.PICKER_LAUNCH) {
                checkNotNull(app.contentResolver.openOutputStream(source)).use { it.write(payload) }
                checkOriginal()
                onCurrentActivity { activity, mark ->
                    mark(PickerStep.BEFORE)
                    check(state.sameImportTarget(original))
                    PickerRequest.launch(activity, mark)
                }
            }
            step(Phase.PICKER_RECREATE) {
                val old = onCurrentActivity { activity, _ ->
                    request.assertPending(activity)
                    activity.lifecycle
                }
                ui.activityRule.scenario.recreate()
                onCurrentActivity { activity, _ ->
                    check(old.currentState == Lifecycle.State.DESTROYED && activity.lifecycle !== old)
                    check(activity.lifecycle.currentState == Lifecycle.State.RESUMED)
                    activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    request.assertPending(activity)
                }
                await { state.canImport }
                val restored = state
                checkStopped(restored)
                check(restored.sameImportTarget(original) && restored.files == before && copies().isEmpty())
            }
            val (imported, copy) = step(Phase.PICKER_IMPORT) {
                onCurrentActivity { activity, mark ->
                    mark(PickerStep.BEFORE)
                    val ready = state
                    checkStopped(ready)
                    check(ready.sameImportTarget(original) && ready.files == before)
                    request.deliver(activity, source, mark)
                }
                pickerStep(PickerStep.WAIT)
                await { state.let { snapshot -> snapshot.canStart && snapshot.files.any { it.name == name } } }
                pickerStep(PickerStep.AFTER)
                val saved = state
                checkStopped(saved)
                // While stopped, saveQuick replaces the config object. Its view
                // generation must rotate on publication, not before dispatch.
                check(saved.managementId != original.managementId)
                pickerStep(PickerStep.FILES)
                check(saved.files.size == before.size + 1 && saved.files.containsAll(before))
                val added = (saved.files - before.toSet()).single()
                check(added.name == name && added.size == payload.size.toLong() && !added.disabled)
                checkOriginal()
                saved to checkCopy()
            }
            step(Phase.PICKER_REPLAY) {
                onCurrentActivity { activity, mark ->
                    mark(PickerStep.BEFORE)
                    check(state.sameImportTarget(imported.importTarget))
                    val next = PickerRequest.launch(activity, mark)
                    mark(PickerStep.REPLAY)
                    request.replayDuring(activity, source, next)
                    check(!state.importing)
                    mark(PickerStep.CANCEL)
                    next.deliver(activity, null, mark) // The next request receives its own cancellation.
                }
                ui.waitForIdle()
                pickerStep(PickerStep.AFTER)
                val replayed = state
                checkStopped(replayed)
                check(replayed.sameImportTarget(imported.importTarget) && replayed.files == imported.files)
                checkOriginal()
                check(checkCopy() == copy)
            }
        }
    }

    private enum class ReadStep { START, LOST, NOTICE, HIDDEN, POLL, SAME, STALE, STOP, NETWORK, EXPIRED, DRAIN, CLOSED }
    private fun readStep(part: ReadStep) = report.appendText("cycle=$cycle phase=$currentPhase readStep=$part\n")
    private val faults get() = app as EmulatorApplication

    // Only the read boundary is faulted. Every successful read, network
    // request, ownership transition and notification comes from the live app.
    private fun duringReadLoss(action: (String, Long, PendingIntent) -> Unit): DeskState {
        val before = state
        val owner = checkNotNull(before.serviceId)
        val stop = checkNotNull(foreground?.actions?.singleOrNull()?.actionIntent)
        check(before.ready && before.running && !before.busy && before.managementId != null && before.currentAddress == base)
        check(!faults.failReads && !faults.hideLoopback)
        val count = faults.failedReads.get()
        try {
            faults.failReads = true
            runBlocking { desk.poll(owner) }
            val hidden = state
            check(faults.failedReads.get() > count && hidden.serviceId == owner && hidden.retrying)
            check(!hidden.ready && !hidden.canStart && !hidden.canEdit && !hidden.canImport && !hidden.canLink)
            check(hidden.addresses.isEmpty() && hidden.sessions.isEmpty() && hidden.events.isEmpty() && hidden.link == null)
            check(hidden.transfers.isEmpty() && !hidden.canCancelUploads && hidden.messages.isEmpty() && hidden.managementId == null)
            readStep(ReadStep.LOST)
            action(owner, checkNotNull(hidden.retryUntilMs), stop)
        } finally {
            faults.hideLoopback = false
            faults.failReads = false
        }
        return before
    }

    private fun checkSameListener(before: DeskState) {
        await { state.let { it.sameImportTarget(before.importTarget) && !it.busy && it.currentAddress == base } }
        check(state.retryUntilMs == null && state.error == null && foreground != null)
        request("/api/health")
        readStep(ReadStep.SAME)
    }

    private fun retryAction(original: PendingIntent): PendingIntent {
        var actual: PendingIntent? = null
        ui.waitUntil(timeoutMillis = 4_500) {
            val notice = foreground ?: return@waitUntil false
            actual = notice.actions?.singleOrNull()?.actionIntent
            notice.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == SNAPSHOT_RETRY && actual == original
        }
        check(state.retrying)
        readStep(ReadStep.NOTICE)
        return checkNotNull(actual)
    }

    private fun checkRecoveryFrame() {
        val s = state
        check(currentPhase == Phase.RECOVERY_SCREEN && cycle == 1 && s.retrying && s.error == SNAPSHOT_RETRY)
        check(s.host == Loopback && !s.autoHost && s.files.singleOrNull()?.name == "fixture.txt" && !s.passwordRequired)
        check(s.link == null && s.message == null && s.pending == 0 && s.importFolder == null && s.exportFolder == null)
        check(s.incoming.isEmpty() && !s.importing && !s.busy && s.transfers.isEmpty() && s.addresses.isEmpty())
        check(s.messages.isEmpty() && s.sessions.isEmpty() && s.events.isEmpty() && s.interfaces.isEmpty())
        ui.onAllNodes(isDialog()).assertCountEquals(0)
        ui.onNodeWithTag("copy-address").assertDoesNotExist()
        ui.onNodeWithText("停止共享").assertIsEnabled()
        ui.onNodeWithContentDescription("刷新").assertIsEnabled()
        assertNoQr()
    }

    private fun checkRecoveryScreen() {
        cabinetList().performScrollToIndex(0)
        ui.onNodeWithTag("copy-address").assertIsDisplayed()
        val before = duringReadLoss { _, _, stop ->
            retryAction(stop)
            ui.onNodeWithText(SNAPSHOT_RETRY).performScrollTo().assertIsDisplayed()
            readStep(ReadStep.HIDDEN)
            screenshot("recovery")
        }
        // Let the existing service poll recover, without a manual refresh.
        checkSameListener(before)
        await { foreground?.extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString() == "仅本机可访问 · $base" }
        cabinetList().performScrollToIndex(0)
        assertLoopbackCard()
    }

    private fun checkServiceDraft() {
        val viewport = sheet and hasAnyAncestor(hasTestTag("sheet-viewport"))
        val draft = "draft-fixture"
        cabinetList().performScrollToIndex(0)
        ui.onNodeWithTag("visitor-settings").assertIsDisplayed().performClick()
        ui.onNode(viewport and hasText("查看消息") and hasClickAction()).performScrollTo().assertIsDisplayed().performClick()
        val editor = ui.onNode(viewport and hasSetTextAction())
        editor.performScrollTo().assertIsDisplayed().performTextReplacement(draft)
        check(editor.fetchSemanticsNode().config[SemanticsProperties.EditableText].text == draft)
        await { state.let { !it.busy && it.messageRead == MessageRead.Loaded } }
        val before = duringReadLoss { _, _, _ ->
            ui.onNode(viewport and hasText("暂时无法读取共享状态。")).performScrollTo().assertIsDisplayed()
            editor.assertDoesNotExist()
            ui.onNode(viewport and hasText("发送")).assertDoesNotExist()
            ui.onNode(viewport and hasText("compose-fixture")).assertDoesNotExist()
            readStep(ReadStep.HIDDEN)
        }
        checkSameListener(before)
        await { state.let { !it.busy && it.messageRead == MessageRead.Loaded && it.messages == before.messages } }
        check(editor.performScrollTo().assertIsDisplayed().fetchSemanticsNode().config[SemanticsProperties.EditableText].text == draft)
        ui.onNode(viewport and hasContentDescription("关闭") and hasClickAction()).performScrollTo().performClick()
        ui.onAllNodes(isDialog()).assertCountEquals(0)
    }

    private fun checkUploadRecovery(upload: String) {
        val before = duringReadLoss { _, deadline, _ ->
            val count = faults.failedReads.get()
            ui.waitUntil(timeoutMillis = 4_500) { faults.failedReads.get() > count }
            check(state.retryUntilMs == deadline && state.retrying)
            readStep(ReadStep.POLL)
            ui.onNode(cancelPaused).assertDoesNotExist()
            check(JSONObject(request("$upload/info").decodeToString()).getBoolean("valid"))
        }
        checkSameListener(before)
        val task = state.transfers.single()
        check(task.id == before.transfers.single().id && task.canCancel && task.fileName == pausedName)
    }

    private fun checkClosingBlind(owner: String) {
        await {
            val s = state
            val notice = foreground ?: return@await false
            s.stopUnconfirmed && s.serviceId == owner && s.draining && !s.retrying && !s.canStart && s.error == STOP_UNCONFIRMED &&
                notice.actions.isNullOrEmpty() && notice.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == STOP_UNCONFIRMED
        }
        check(!serviceGone())
        readStep(ReadStep.DRAIN)
    }

    // No upload is outstanding in the notification and network cases. Prove
    // the listener closes before permitting a successful read or owner release.
    private fun checkRefusedWhileBlind(owner: String, deadline: Long) {
        ui.waitUntil(timeoutMillis = 4_500) {
            java.net.Socket().use { probe ->
                try {
                    probe.connect(InetSocketAddress(Loopback, 17878), 1_000)
                    false
                } catch (_: java.net.ConnectException) { true }
            }
        }
        check(SystemClock.elapsedRealtime() < deadline)
        check(state.let { it.draining && !it.ready && it.serviceId == owner } && foreground != null)
    }

    private fun checkStopDuringLoss(stale: PendingIntent) {
        duringReadLoss { owner, deadline, stop ->
            val action = retryAction(stop)
            check(stale != action)
            try { stale.send() } catch (_: PendingIntent.CanceledException) { /* already invalidated */ }
            ui.waitForIdle()
            request("/api/health")
            check(state.retryUntilMs == deadline && state.serviceId == owner)
            readStep(ReadStep.STALE)
            action.send()
            readStep(ReadStep.STOP)
            checkClosingBlind(owner)
            checkRefusedWhileBlind(owner, deadline)
        }
    }

    // Separate, explicit starts after all five normal cycles. A paused upload
    // keeps graceful shutdown observable, even when the snapshot cannot be read.
    private fun startRecoveryCase() {
        check(state.canStart && state.host == Loopback && !state.autoHost && state.port == 17878)
        cabinetList().performScrollToIndex(0)
        ui.onNodeWithText("开启共享").assertIsEnabled().performClick()
        await { state.let { it.running && it.canImport && it.currentAddress == base } &&
            foreground?.actions?.singleOrNull()?.actionIntent != null }
        request("/api/health")
        readStep(ReadStep.START)
    }

    private fun checkClosed() {
        await { state.canStart && foreground == null && serviceGone() }
        java.net.Socket().use {
            val failure = runCatching { it.connect(InetSocketAddress(Loopback, 17878), 2_000) }.exceptionOrNull()
            check(failure is java.net.ConnectException)
        }
        readStep(ReadStep.CLOSED)
    }

    // The listener and all probes stay on loopback. Simulate the bound address
    // disappearing from the eligibility check, not a physical Wi-Fi disconnect.
    private fun checkBindingUnavailable() {
        startRecoveryCase()
        duringReadLoss { owner, deadline, _ ->
            check(state.host == Loopback && !state.autoHost)
            faults.hideLoopback = true
            runBlocking { desk.poll(owner) }
            check(state.draining && SystemClock.elapsedRealtime() < deadline)
            readStep(ReadStep.NETWORK)
            checkClosingBlind(owner)
            checkRefusedWhileBlind(owner, deadline)
        }
        checkClosed()
    }

    private fun checkReadDeadline() {
        startRecoveryCase()
        val upload = token("inbox", "upload")
        SocketChannel.open().use { socket ->
            pauseUpload(socket, upload, "read-deadline")
            currentPhase = Phase.RECOVERY_LIMIT
            val before = duringReadLoss { owner, deadline, _ ->
                val count = faults.failedReads.get()
                ui.waitUntil(timeoutMillis = 4_500) { faults.failedReads.get() > count }
                runBlocking { desk.poll(owner) }
                check(state.retryUntilMs == deadline)
                readStep(ReadStep.POLL)
                ui.waitUntil(timeoutMillis = 7_000) { state.draining }
                check(SystemClock.elapsedRealtime() in deadline..(deadline + POLL_MS))
                readStep(ReadStep.EXPIRED)
                checkClosingBlind(owner)
                request("$upload/info", status = 503)
            }
            await { state.let { it.ready && it.waitingForTransfers && it.canCancelUploads } }
            val draining = state
            val task = draining.transfers.single()
            check(task.canCancel && task.id == before.transfers.single().id && before.serviceId == draining.serviceId)
            desk.cancel(checkNotNull(draining.serviceId), task.id)
            checkClosed()
            check(socket.isOpen && pausedName !in state.incoming)
        }
    }

    private enum class RecoveryStep { ATTACH, DRAFT, HIDDEN, RESTORE, SEND, RECEIPT, CLEARED, REPLACE, DISPOSED }

    private fun checkChatRecovery() = step(Phase.CHAT_RECOVERY) {
        fun mark(part: RecoveryStep) = report.appendText("cycle=$cycle phase=CHAT_RECOVERY recoveryStep=$part\n")
        mark(RecoveryStep.ATTACH)
        check(cycle == 5 && state.canStart)
        ui.onAllNodes(isDialog()).assertCountEquals(0)
        val ready = DeskState(ready = true, running = true, visitorChat = true, serviceId = "test",
            managementId = "first", messageRead = MessageRead.Loaded)
        val unavailable = ready.copy(ready = false, managementId = null, error = "fixture")
        val screen = mutableStateOf(ready)
        val receipt = CompletableDeferred<String?>()
        var sent: MessageSubmission? = null
        var sends = 0
        var refreshes = 0
        // Use the current Activity after the picker recreation. Only the test
        // dialog is visible; the original Activity's content stays attached.
        val (parent, host) = onCurrentActivity { activity, _ ->
            val actions = object : DeskActions by activity {
                override fun refreshMessages() = Unit
                override fun refresh() { refreshes++; screen.value = ready }
                override fun sendMessage(submission: MessageSubmission): CompletableDeferred<String?> {
                    sends++
                    sent = submission
                    return receipt
                }
            }
            checkNotNull(activity.findViewById<ViewGroup>(android.R.id.content)) to ComposeView(activity).apply {
                id = View.generateViewId()
                setContent {
                    DeskTheme { appearance, change ->
                        SettingsSheet(SettingsPage.Messages, screen.value, actions, appearance, change) {}
                    }
                }
            }
        }
        withCleanup({
            ui.runOnUiThread {
                parent.removeView(host)
                host.disposeComposition()
            }
            ui.waitForIdle()
            ui.onAllNodes(isDialog()).assertCountEquals(0)
        }) {
            ui.runOnIdle { parent.addView(host, 1, 1) }
            val viewport = sheet and hasAnyAncestor(hasTestTag("sheet-viewport"))
            val input = ui.onNode(viewport and hasSetTextAction())
            val send = ui.onNode(viewport and hasText("发送"))
            fun draft() = input.fetchSemanticsNode().config[SemanticsProperties.EditableText].text
            fun hide() {
                ui.runOnIdle { screen.value = unavailable }
                ui.onNode(viewport and hasText("暂时无法读取共享状态。")).performScrollTo().assertIsDisplayed()
                ui.onNode(viewport and hasText("当前共享未开放消息。")).assertDoesNotExist()
                input.assertDoesNotExist()
                send.assertDoesNotExist()
            }
            fun restore() {
                ui.onNode(viewport and hasText("刷新共享状态")).performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
                input.performScrollTo().assertIsDisplayed()
            }

            mark(RecoveryStep.DRAFT)
            val body = "recovery-fixture"
            input.performScrollTo().assertIsDisplayed().performTextReplacement(body)
            check(draft() == body)
            mark(RecoveryStep.HIDDEN)
            hide()
            mark(RecoveryStep.RESTORE)
            restore()
            check(draft() == body)
            ui.runOnIdle { check(refreshes == 1 && sends == 0) }

            mark(RecoveryStep.SEND)
            send.performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
            send.assertIsNotEnabled()
            check(draft() == body)
            hide()
            mark(RecoveryStep.RECEIPT)
            ui.runOnIdle {
                val submission = checkNotNull(sent)
                check(sends == 1 && submission.body == body && submission.generation == ready.messageGeneration)
                check(receipt.complete(submission.id))
            }
            mark(RecoveryStep.CLEARED)
            restore()
            check(draft().isEmpty())
            send.assertIsNotEnabled()

            mark(RecoveryStep.REPLACE)
            input.performTextReplacement("other-draft")
            check(draft() == "other-draft")
            hide()
            ui.runOnIdle { screen.value = ready.copy(managementId = "second") }
            input.performScrollTo().assertIsDisplayed()
            check(draft().isEmpty())
            send.assertIsNotEnabled()
            ui.runOnIdle { check(sends == 1 && refreshes == 2) }
        }
        mark(RecoveryStep.DISPOSED)
    }

    @Test fun quickTransfer() {
        check(report.createNewFile())
        // Private receipt only. The runner never publishes a PID or raw logs.
        report.appendText("process=${android.os.Process.myPid()}\n")
        step(Phase.READY) {
            // Only the emulator fixture stays awake. Keep all foreground checks
            // before and after capture, even if another window takes focus.
            ui.activityRule.scenario.onActivity { it.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
            checkRecoveryGuards()
            await { state.ready && !state.busy }
            check(!state.running && !state.passwordRequired && state.files.isEmpty() && state.incoming.isEmpty())
            check(state.host != "127.0.0.1" && (state.host.isEmpty() && state.networkHint != null || state.host in state.interfaces))
            check(app.checkSelfPermission(Manifest.permission.INTERNET) == PERMISSION_GRANTED)
            check(app.checkSelfPermission(Manifest.permission.ACCESS_NETWORK_STATE) == PERMISSION_GRANTED)
            check(app.checkSelfPermission(Manifest.permission.NEARBY_WIFI_DEVICES) != PERMISSION_GRANTED)
            val version = Mobile.engineVersion()
            check(version.matches(Regex("3\\.[0-9]+\\.[0-9]+")))
            report.appendText("sqlite=$version\nloopback_without_nearby_permission=true\n")
        }
        step(Phase.NETWORK) {
            fun mark(part: NetworkStep) = report.appendText("cycle=0 phase=NETWORK networkStep=$part\n")
            fun configure(part: NetworkStep, host: String, port: Int, matches: (DeskState) -> Boolean) {
                fun waiting(at: NetworkWait) = report.appendText("cycle=0 phase=NETWORK networkStep=$part wait=$at\n")
                mark(part)
                desk.setNetwork(host, port)
                waiting(NetworkWait.STATE)
                await(beforeIdle = { waiting(NetworkWait.IDLE) }) {
                    // Busy and the selected network can change in separate emissions.
                    // Never combine readiness from one snapshot with another's address.
                    val snapshot = state
                    snapshot.canStart && matches(snapshot)
                }
                waiting(NetworkWait.DONE)
            }
            mark(NetworkStep.BUTTON)
            ui.onNodeWithText("开启共享").assertIsDisplayed().assertIsEnabled()
            configure(NetworkStep.LOOPBACK, "127.0.0.1", 17878) { it.host == "127.0.0.1" && !it.autoHost }
            configure(NetworkStep.AUTO, "", 17879) { it.autoHost && it.port == 17879 && it.host != "127.0.0.1" }
            configure(NetworkStep.RESTORE, "127.0.0.1", 17878) { it.host == "127.0.0.1" && !it.autoHost && it.port == 17878 }
            mark(NetworkStep.CARD)
            checkNoQrWhileVisible(hasText("开启后仅本机可访问")) {
                ui.onNodeWithText("开启共享").assertIsDisplayed().assertIsEnabled()
                ui.onNodeWithText("开启后仅本机可访问").assertIsDisplayed()
                ui.onNodeWithTag("copy-address").assertDoesNotExist()
            }
        }
        probeStorage()
        step(Phase.IMPORT) { importFixture() }
        var previous: String? = null
        var previousStop: PendingIntent? = null
        var baseline = 0
        repeat(5) { round ->
            cycle = round + 1
            val staleStop = previousStop
            step(Phase.START) {
                ui.onNodeWithText("开启共享").assertIsEnabled().performClick()
                await {
                    val notice = foreground ?: return@await false
                    state.running && !state.busy && notice.actions?.singleOrNull()?.actionIntent != null &&
                        notice.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == "文件传输台" &&
                        notice.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == "仅本机可访问 · $base"
                }
                ui.onNodeWithText("共享中").assertIsDisplayed()
                check(state.addresses == listOf(base))
                check(state.serviceId != null && !state.canStart)
                val stopAction = checkNotNull(foreground?.actions?.singleOrNull()?.actionIntent)
                previousStop?.let { stale ->
                    check(stale != stopAction)
                    try {
                        stale.send()
                    } catch (_: PendingIntent.CanceledException) {
                        // The framework can invalidate the old notification when it is removed.
                    }
                    ui.waitForIdle()
                }
                previousStop = stopAction
            }
            step(Phase.HEALTH) { request("/api/health") }
            step(Phase.QUICK_GUARD) {
                request("/api/dirs", status = 401)
                request("/api/config", status = 404)
            }
            if (round == 0) {
                step(Phase.SCREENSHOT) {
                    captureStep(CaptureStep.WAIT_CARD)
                    ui.waitUntil(timeoutMillis = 10_000) {
                        ui.onAllNodesWithTag("copy-address").fetchSemanticsNodes().isNotEmpty()
                    }
                    captureStep(CaptureStep.CARD)
                    checkNoQrWhileVisible(hasTestTag("copy-address"), ::assertLoopbackCard)
                    screenshot("compose")
                }
                val previousFiles = state.files
                step(Phase.VISITOR_SCREEN) {
                    ui.onNodeWithTag("visitor-settings").performClick()
                    ui.onNodeWithText("上传限制").assertIsDisplayed()
                    screenshot("visitor")
                }
                step(Phase.FEEDBACK_SCREEN) { checkSettingsFeedback() }
                step(Phase.FEEDBACK_DISMISS) {
                    dismissSettingsFeedback()
                    InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
                    captureStep(CaptureStep.NO_REPLAY)
                    ui.onAllNodes(isDialog()).assertCountEquals(0)
                    ui.onNodeWithText("停止共享").assertIsEnabled()
                    check(state.message == null)
                    ui.onAllNodes(hasAnyAncestor(hasTestTag("desk-snackbar")) and
                        SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)).assertCountEquals(0)
                    check(state.running && state.files == previousFiles && state.host == "127.0.0.1" && !state.autoHost)
                }
                step(Phase.RECOVERY_SCREEN) { checkRecoveryScreen() }
                checkImportCancellation()
                // Copy only after all first-cycle captures, never capture the clipboard overlay.
                step(Phase.LOOPBACK_UI) { copyLoopbackAddress() }
                checkVisitorAccess()
            }
            previous?.let { old ->
                step(Phase.OLD_TOKEN) { check(!JSONObject(request("$old/info").decodeToString()).getBoolean("valid")) }
            }
            val upload = step(Phase.UPLOAD_TOKEN) { token("inbox", "upload") }
            previous = upload
            val name = "inbound-$round.txt"
            if (round % 2 == 0) rawUpload(upload, name) else multipartUpload(upload, name)
            step(Phase.INBOX) { check(File(app.filesDir, "transit/desk-inbox/$name").readBytes().contentEquals(payload)) }
            val download = step(Phase.DOWNLOAD_TOKEN) { token(state.files.single().id, "download") }
            val url = step(Phase.DOWNLOAD_LEASE) {
                JSONObject(request("$download/download-lease", byteArrayOf()).decodeToString()).getString("url")
            }
            step(Phase.DOWNLOAD) { check(url.startsWith("/t/") && request(url).contentEquals(payload)) }
            step(Phase.INBOX_UI) { await { name in state.incoming && state.link == null } }
            // Keep incomplete requests open until destruction in cycles 3 and 5:
            // closing the client first would mask a host-side cancellation failure.
            val paused = if (round == 2 || round == 4) step(Phase.PAUSE_OPEN) { SocketChannel.open() } else null
            paused.use { socket ->
                if (socket != null) pauseUpload(socket, upload)
                if (round == 2) step(Phase.RECOVERY_UPLOAD) { checkUploadRecovery(upload) }
                val added = if (round == 2) step(Phase.LIVE_FILES) { addDuringUpload(name, upload) } else null
                if (round % 2 == 0) step(Phase.STOP_UI) {
                    ui.onNodeWithText("停止共享").assertIsEnabled().performClick()
                    if (round == 2) ui.onNodeWithText("等待传输完成").assertIsEnabled().performClick()
                } else if (round == 3) stopWhileImporting() else step(Phase.STOP_NOTIFICATION) {
                    step(Phase.RECOVERY_STOP) { checkStopDuringLoss(checkNotNull(staleStop)) }
                }
                if (round == 2) cancelDuringDrain()
                if (round == 4) step(Phase.IMMEDIATE_STOP) {
                    ui.onNodeWithText("立即停止").assertIsEnabled().performClick()
                }
                step(Phase.STOPPED) {
                    awaitStopped()
                    stopStep(StopStep.STARTABLE)
                    check(state.canStart)
                    check(!state.waitingForTransfers)
                    stopStep(StopStep.UI)
                    ui.onNodeWithText("开启共享").assertIsEnabled()
                    stopStep(StopStep.STATE)
                    check(state.error == null && state.addresses.isEmpty() && state.active == 0 && state.transfers.isEmpty())
                    check(state.sessions.isEmpty() && state.events.isEmpty() && state.host == "127.0.0.1" && !state.autoHost)
                    if (socket != null) {
                        stopStep(StopStep.SOCKET)
                        check(socket.isOpen && pausedName !in state.incoming)
                        check(!File(app.filesDir, "transit/desk-inbox/$pausedName").exists())
                    }
                    if (added != null) {
                        stopStep(StopStep.REMOVE)
                        desk.remove(added.id)
                        await { state.canStart && state.files.size == 1 && added !in state.files }
                        check(File(app.filesDir, "transit/desk-inbox/$name").readBytes().contentEquals(payload))
                    }
                }
            }
            step(Phase.GOROUTINES) {
                // Allow one-time runtime workers to warm up, then bound any residual growth.
                if (round == 0) baseline = Mobile.goroutines()
                await { Mobile.goroutines() <= baseline + 3 }
                report.appendText("cycle=$cycle upload=ok download=ok stopped=true goroutines=${Mobile.goroutines()}\n")
            }
        }
        report.appendText("completed=5\n")
        checkSharedCopy()
        val original = darkPreference()
        withCleanup({ step(Phase.RESTORE_THEME) { setAppearance(original) } }) {
            step(Phase.DARK_MODE) {
                setAppearance(false)
                setAppearance(true)
            }
            checkInboxExport()
        }
        step(Phase.SAF_FOLDER) { checkFolderAccess(app) }
        checkRecreatedPicker()
        checkChatRecovery()
        step(Phase.RECOVERY_NETWORK) { checkBindingUnavailable() }
        step(Phase.RECOVERY_LIMIT) { checkReadDeadline() }
    }
}
