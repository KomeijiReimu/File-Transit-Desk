package desk.transit

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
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

    private fun await(predicate: () -> Boolean) {
        ui.waitUntil(timeoutMillis = 30_000, condition = predicate)
        ui.waitForIdle()
    }

    private fun request(path: String, body: ByteArray? = null, type: String = "application/json", status: Int = 200): ByteArray {
        check(path.startsWith('/') && !path.startsWith("//"))
        val connection = URL(base + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5000
            connection.readTimeout = 10000
            connection.setRequestProperty("Connection", "close")
            if (body != null) {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.setRequestProperty("Content-Type", type)
                connection.outputStream.use { it.write(body) }
            }
            check(connection.responseCode == status) { "HTTP ${connection.responseCode}, expected $status" }
            return if (status >= 400) byteArrayOf() else connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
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

    @Test fun quickTransfer() {
        await { state.ready && !state.busy }
        check(!state.running && state.host == "127.0.0.1" && state.files.isEmpty())
        check(app.checkSelfPermission(Manifest.permission.INTERNET) == PERMISSION_GRANTED)
        check(app.checkSelfPermission(Manifest.permission.ACCESS_NETWORK_STATE) == PERMISSION_GRANTED)
        check(app.checkSelfPermission(Manifest.permission.NEARBY_WIFI_DEVICES) != PERMISSION_GRANTED)
        val version = Mobile.engineVersion()
        check(version.startsWith("3."))
        val report = File(app.filesDir, "acceptance-checks.txt")
        report.writeText("sqlite=$version\nloopback_without_nearby_permission=true\n")

        ui.onNodeWithText("启动服务").assertIsDisplayed().assertIsEnabled()
        // Capture only the fresh, empty Compose root, before creating any tokens.
        val image = ui.onRoot().captureToImage().asAndroidBitmap()
        File(app.filesDir, "acceptance-compose.png").outputStream().use {
            check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
        importFixture()
        var previous: String? = null
        var baseline = 0
        repeat(5) { round ->
            ui.onNodeWithText("启动服务").assertIsEnabled().performClick()
            await { state.running && !state.busy && foreground != null }
            ui.onNodeWithText("服务运行中").assertIsDisplayed()
            check(state.addresses == listOf(base))
            request("/api/health")
            request("/api/dirs", status = 404)
            previous?.let { check(!JSONObject(request("$it/info").decodeToString()).getBoolean("valid")) }
            val upload = token("inbox", "upload")
            previous = upload
            val name = "inbound-$round.txt"
            val multipart = ("--fixture\r\nContent-Disposition: form-data; name=\"file\"; filename=\"$name\"\r\n" +
                "Content-Type: text/plain\r\n\r\n").toByteArray() + payload + "\r\n--fixture--\r\n".toByteArray()
            request("$upload/upload", multipart, "multipart/form-data; boundary=fixture")
            check(File(app.filesDir, "transit/inbox/$name").readBytes().contentEquals(payload))
            val download = token(state.files.single().id, "download")
            val url = JSONObject(request("$download/download-lease", byteArrayOf()).decodeToString()).getString("url")
            check(url.startsWith("/t/") && request(url).contentEquals(payload))
            await { name in state.incoming && state.link == null }
            if (round % 2 == 0) ui.onNodeWithText("停止服务").assertIsEnabled().performClick()
            else checkNotNull(foreground?.actions?.singleOrNull()?.actionIntent).send()
            await { !state.running && !state.stopping && !state.busy && foreground == null }
            check(state.error == null && state.addresses.isEmpty() && state.active == 0 && state.transfers.isEmpty())
            // Allow one-time runtime workers to warm up, then bound any residual growth.
            if (round == 0) baseline = Mobile.goroutines()
            await { Mobile.goroutines() <= baseline + 3 }
            report.appendText("cycle=${round + 1} upload=ok download=ok stopped=true goroutines=${Mobile.goroutines()}\n")
        }
        report.appendText("completed=5\n")
    }
}
