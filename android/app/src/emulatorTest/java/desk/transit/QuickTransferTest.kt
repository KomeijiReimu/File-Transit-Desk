package desk.transit

import android.Manifest
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.graphics.Bitmap
import android.provider.MediaStore
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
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

    private enum class Phase {
        READY, SCREENSHOT, IMPORT, START, HEALTH, QUICK_GUARD, OLD_TOKEN, UPLOAD_TOKEN,
        RAW_LEASE, RAW_UPLOAD, RAW_RECEIPT, MULTIPART, INBOX, DOWNLOAD_TOKEN, DOWNLOAD_LEASE,
        DOWNLOAD, INBOX_UI, STOP_UI, STOP_NOTIFICATION, STOPPED, GOROUTINES,
    }

    private enum class Failure {
        HTTP_400_FORMAT, HTTP_400_STREAM, HTTP_400_READ, HTTP_400_SIZE, HTTP_400,
        HTTP_401, HTTP_403, HTTP_404, HTTP_409, HTTP_411, HTTP_413, HTTP_429, HTTP_5XX, HTTP_OTHER,
        NETWORK_TIMEOUT, IO, PERMISSION, JSON, ASSERTION, UNEXPECTED,
    }

    private class HttpFailure(val category: Failure) : Exception()

    // Never attach raw failures as causes: HTTP, JSON and Compose exceptions can
    // include credentials, private paths or a complete semantics tree.
    private fun <T> step(phase: Phase, action: () -> T): T {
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
        status: Int = 200, bearer: String? = null,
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
            if (connection.responseCode != status) throw HttpFailure(classify(connection))
            return if (status >= 400) byteArrayOf() else connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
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
        val finalName = step(Phase.RAW_UPLOAD) {
            val bytes = request(ticket.getString("rawUploadUrl"), payload, "application/octet-stream",
                bearer = ticket.getString("lease"))
            val response = JSONObject(bytes.decodeToString())
            verifyUpload(response, name)
            response.getString("fileName").also { check(it == name) }
        }
        step(Phase.RAW_RECEIPT) {
            val receipt = JSONObject(request("/t/upload-operation", bearer = ticket.getString("operationToken")).decodeToString())
            check(receipt.getString("state") == "completed" && receipt.getString("fileName") == finalName)
        }
    }

    private fun multipartUpload(upload: String, name: String) = step(Phase.MULTIPART) {
        val multipart = ("--fixture\r\nContent-Disposition: form-data; name=\"file\"; filename=\"$name\"\r\n" +
            "Content-Type: text/plain\r\n\r\n").toByteArray() + payload + "\r\n--fixture--\r\n".toByteArray()
        val bytes = request("$upload/upload", multipart, "multipart/form-data; boundary=fixture")
        verifyUpload(JSONObject(bytes.decodeToString()), name)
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

    @Test fun quickTransfer() {
        report.writeText("")
        step(Phase.READY) {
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
            if (round % 2 == 0) step(Phase.STOP_UI) {
                ui.onNodeWithText("停止服务").assertIsEnabled().performClick()
            } else step(Phase.STOP_NOTIFICATION) {
                checkNotNull(foreground?.actions?.singleOrNull()?.actionIntent).send()
            }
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
            }
            step(Phase.GOROUTINES) {
                // Allow one-time runtime workers to warm up, then bound any residual growth.
                if (round == 0) baseline = Mobile.goroutines()
                await { Mobile.goroutines() <= baseline + 3 }
                report.appendText("cycle=$cycle upload=ok download=ok stopped=true goroutines=${Mobile.goroutines()}\n")
            }
        }
        report.appendText("completed=5\n")
    }
}
