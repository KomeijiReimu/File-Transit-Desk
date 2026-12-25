package desk.transit

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.Instrumentation
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.graphics.Bitmap
import android.net.Uri
import android.os.StatFs
import android.provider.MediaStore
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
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
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import mobile.Mobile
import org.json.JSONObject
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class QuickTransferTest {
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
    private val report get() = File(app.filesDir, "acceptance-checks.txt")
    private var cycle = 0
    private var currentPhase = Phase.READY

    private enum class Phase {
        READY, SCREENSHOT, IMPORT, START, HEALTH, QUICK_GUARD, OLD_TOKEN, UPLOAD_TOKEN,
        RAW_LEASE, RAW_UPLOAD, RAW_VALIDATE, RAW_RECEIPT, RAW_FAILURE_RECEIPT, MULTIPART, INBOX, DOWNLOAD_TOKEN, DOWNLOAD_LEASE,
        DOWNLOAD, INBOX_UI, STOP_UI, STOP_NOTIFICATION, STOPPED, GOROUTINES,
        PAUSE_OPEN, PAUSE_LEASE, PAUSE_SEND, PAUSE_REGISTER, DRAIN, CONFIRM_CANCEL,
        SHARE_SEND, SHARE_PENDING, SHARE_CONFIRM, SHARE_COPY, SHARE_CLEANUP,
        EXPORT_PICK, EXPORT_BYTES, EXPORT_CLEANUP,
    }

    private enum class Failure {
        HTTP_400_FORMAT, HTTP_400_STREAM, HTTP_400_READ, HTTP_400_SIZE, HTTP_400,
        HTTP_401, HTTP_403, HTTP_404, HTTP_409, HTTP_411, HTTP_413, HTTP_429, HTTP_5XX, HTTP_OTHER,
        NETWORK_TIMEOUT, IO, PERMISSION, JSON, ASSERTION, UNEXPECTED,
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
            val message = runCatching {
                val bytes = ByteArray(2048)
                val count = checkNotNull(connection.errorStream).use { it.read(bytes) }
                JSONObject(String(bytes, 0, count, Charsets.UTF_8)).optString("error")
            }.getOrNull()
            when (message) {
                "上传请求格式不正确，请重新选择文件后再试。" -> Failure.HTTP_400_FORMAT
                "上传请求流不可用，请使用直连后端上传。", "原始上传请求流不可用，请使用直连后端上传。" -> Failure.HTTP_400_STREAM
                "上传请求读取失败，请重试。" -> Failure.HTTP_400_READ
                "上传内容大小与票据不一致。" -> Failure.HTTP_400_SIZE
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

    private fun await(predicate: () -> Boolean) {
        ui.waitUntil(timeoutMillis = 30_000, condition = predicate)
        ui.waitForIdle()
    }

    private fun request(
        path: String, body: ByteArray? = null, type: String = "application/json",
        status: Int = 200, bearer: String? = null, phase: Phase = currentPhase,
    ): ByteArray {
        check(path.startsWith('/') && !path.startsWith("//"))
        val connection = URL(base + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5000
            connection.readTimeout = 10000
            connection.setRequestProperty("Connection", "close")
            if (bearer != null) connection.setRequestProperty("Authorization", "Bearer $bearer")
            if (body != null) {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.setRequestProperty("Content-Type", type)
                connection.outputStream.use { it.write(body) }
            }
            val code = connection.responseCode
            report.appendText("cycle=$cycle phase=$phase http=${code.takeIf { it in 100..599 } ?: 0}\n")
            if (code != status) throw HttpFailure(classify(connection))
            return if (status >= 400) byteArrayOf() else connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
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

    private fun pauseUpload(socket: SocketChannel, upload: String) {
        val size = 8 * 1024 * 1024
        val lease = step(Phase.PAUSE_LEASE) {
            val body = JSONObject().put("fileName", pausedName).put("fileSize", size)
                .put("operationId", "paused-$cycle").toString().toByteArray()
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
            await { state.running && state.transfers.any { it.fileName == pausedName && it.canCancel && it.total == size.toLong() } }
            ui.onNodeWithContentDescription("取消上传：$pausedName").assertIsEnabled()
        }
    }

    private fun cancelDuringDrain() {
        step(Phase.DRAIN) {
            await { state.draining && !state.busy && state.transfers.any { it.fileName == pausedName && it.canCancel } }
            check(!state.running && !state.canStart && state.serviceId != null)
            ui.onNodeWithText("停止服务").assertIsNotEnabled()
            ui.onNodeWithText("生成收件链接").assertIsNotEnabled()
            ui.onNodeWithContentDescription("取消上传：$pausedName").assertIsEnabled().performClick()
        }
        step(Phase.CONFIRM_CANCEL) {
            ui.onNodeWithText("取消上传？").assertIsDisplayed()
            check(state.draining && state.transfers.any { it.fileName == pausedName && it.canCancel })
            ui.onNodeWithText("取消上传").assertIsEnabled().performClick()
        }
    }

    private fun token(id: String, kind: String): String {
        desk.link(id)
        await { !state.busy && state.link != null }
        val link = checkNotNull(state.link)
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
            desk.include(listOf(uri))
            await { !state.busy && state.files.size == 1 }
        } finally {
            resolver.delete(uri, null, null)
        }
    }

    private fun checkRecoveryGuards() {
        val failed = DeskState(serviceId = "old", ready = false).releaseIfStopped("old")
        check(failed.serviceId == "old" && !failed.canStart)
        val running = failed.copy(ready = true, running = true).releaseIfStopped("old")
        check(running.serviceId == "old")
        val draining = running.copy(running = false, draining = true).releaseIfStopped("old")
        check(draining.serviceId == "old" && draining.canCancelUploads && !draining.canStart)
        val stopped = draining.copy(draining = false).releaseIfStopped("old")
        check(stopped.serviceId == null && stopped.canStart)
        val next = stopped.copy(serviceId = "next", starting = true)
        check(next.releaseIfStopped("old") == next)
        check(scanInbox { throw java.io.IOException() } == null)
        check(scanInbox { throw java.io.UncheckedIOException(java.io.IOException()) } == null)
        check(scanInbox { emptyList() } == emptyList<String>())
    }

    private fun createDownload(name: String): Uri = checkNotNull(
        app.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, "text/plain")
        }),
    )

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
                ui.onNodeWithText("导入其他应用分享的 1 个文件？").assertIsDisplayed()
                ui.onNodeWithText("确认导入").assertIsEnabled()
                check(state.canStart && state.files == before && copies().isEmpty())
            }
            step(Phase.SHARE_CONFIRM) {
                ui.onNodeWithText("确认导入").performClick()
                await { !state.busy && state.files.size == before.size + 1 }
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

    private fun checkInboxExport() {
        val name = "inbound-4.txt" // Only the fifth cycle's successfully verified synthetic upload.
        val destination = step(Phase.EXPORT_PICK) {
            check(state.canStart && name in state.incoming)
            createDownload("export-${UUID.randomUUID()}.txt")
        }
        try {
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
                    val list = ui.onNode(hasScrollToIndexAction())
                    list.performScrollToNode(hasText("收件箱"))
                    ui.onNodeWithText("收件箱").performClick()
                    list.performScrollToNode(hasContentDescription("导出：$name"))
                    ui.onNodeWithContentDescription("导出：$name").assertIsEnabled().performClick()
                    await {
                        picked.get() && app.contentResolver.query(destination, arrayOf(MediaStore.MediaColumns.SIZE), null, null, null)?.use {
                            it.moveToFirst() && it.getLong(0) == payload.size.toLong()
                        } == true
                    }
                    checkNotNull(app.contentResolver.openInputStream(destination)).use {
                        check(it.readBytes().contentEquals(payload))
                    }
                } finally {
                    instrumentation.removeMonitor(monitor)
                }
                check(File(app.filesDir, "transit/inbox/$name").readBytes().contentEquals(payload))
            }
        } finally {
            step(Phase.EXPORT_CLEANUP) { check(app.contentResolver.delete(destination, null, null) == 1) }
        }
    }

    @Test fun quickTransfer() {
        report.writeText("")
        step(Phase.READY) {
            checkRecoveryGuards()
            await { state.ready && !state.busy }
            check(!state.running && state.host == "127.0.0.1" && state.files.isEmpty())
            check(app.checkSelfPermission(Manifest.permission.INTERNET) == PERMISSION_GRANTED)
            check(app.checkSelfPermission(Manifest.permission.ACCESS_NETWORK_STATE) == PERMISSION_GRANTED)
            check(app.checkSelfPermission(Manifest.permission.NEARBY_WIFI_DEVICES) != PERMISSION_GRANTED)
            val version = Mobile.engineVersion()
            check(version.matches(Regex("3\\.[0-9]+\\.[0-9]+")))
            report.appendText("sqlite=$version\nloopback_without_nearby_permission=true\n")
        }
        step(Phase.SCREENSHOT) {
            ui.onNodeWithText("启动服务").assertIsDisplayed().assertIsEnabled()
            // Capture only the fresh, empty Compose root, before creating any tokens.
            val image = ui.onRoot().captureToImage().asAndroidBitmap()
            File(app.filesDir, "acceptance-compose.png").outputStream().use {
                check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        }
        probeStorage()
        step(Phase.IMPORT) { importFixture() }
        var previous: String? = null
        var previousStop: PendingIntent? = null
        var baseline = 0
        repeat(5) { round ->
            cycle = round + 1
            step(Phase.START) {
                ui.onNodeWithText("启动服务").assertIsEnabled().performClick()
                await {
                    val notice = foreground
                    state.running && !state.busy && notice?.actions?.singleOrNull()?.actionIntent != null &&
                        notice?.extras?.getCharSequence(Notification.EXTRA_TEXT)?.startsWith(base) == true
                }
                ui.onNodeWithText("服务运行中").assertIsDisplayed()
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
            step(Phase.QUICK_GUARD) { request("/api/dirs", status = 404) }
            previous?.let { old ->
                step(Phase.OLD_TOKEN) { check(!JSONObject(request("$old/info").decodeToString()).getBoolean("valid")) }
            }
            val upload = step(Phase.UPLOAD_TOKEN) { token("inbox", "upload") }
            previous = upload
            val name = "inbound-$round.txt"
            if (round % 2 == 0) rawUpload(upload, name) else multipartUpload(upload, name)
            step(Phase.INBOX) { check(File(app.filesDir, "transit/inbox/$name").readBytes().contentEquals(payload)) }
            val download = step(Phase.DOWNLOAD_TOKEN) { token(state.files.single().id, "download") }
            val url = step(Phase.DOWNLOAD_LEASE) {
                JSONObject(request("$download/download-lease", byteArrayOf()).decodeToString()).getString("url")
            }
            step(Phase.DOWNLOAD) { check(url.startsWith("/t/") && request(url).contentEquals(payload)) }
            step(Phase.INBOX_UI) { await { name in state.incoming && state.link == null } }
            // Keep the third cycle's incomplete request open until destruction:
            // closing the client first would mask a host-side cancellation failure.
            val paused = if (round == 2) step(Phase.PAUSE_OPEN) { SocketChannel.open() } else null
            paused.use { socket ->
                if (socket != null) pauseUpload(socket, upload)
                if (round % 2 == 0) step(Phase.STOP_UI) {
                    ui.onNodeWithText("停止服务").assertIsEnabled().performClick()
                } else step(Phase.STOP_NOTIFICATION) {
                    checkNotNull(foreground?.actions?.singleOrNull()?.actionIntent).send()
                }
                if (socket != null) cancelDuringDrain()
                step(Phase.STOPPED) {
                    await {
                        val snapshot = state
                        if (snapshot.serviceId != null) check(!snapshot.canStart)
                        !snapshot.running && !snapshot.stopping && !snapshot.busy && snapshot.serviceId == null &&
                            foreground == null && serviceGone()
                    }
                    check(state.canStart)
                    ui.onNodeWithText("启动服务").assertIsEnabled()
                    check(state.error == null && state.addresses.isEmpty() && state.active == 0 && state.transfers.isEmpty())
                    if (socket != null) {
                        check(socket.isOpen && pausedName !in state.incoming)
                        check(!File(app.filesDir, "transit/inbox/$pausedName").exists())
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
        checkInboxExport()
    }
}
