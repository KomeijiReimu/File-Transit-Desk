package desk.transit

import android.app.Application
import android.net.Uri
import java.net.NetworkInterface
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import mobile.Client
import mobile.Mobile
import org.json.JSONArray
import org.json.JSONObject

data class SharedFile(val id: String, val name: String)

data class Transfer(
    val id: String, val fileName: String, val direction: String,
    val bytes: Long, val total: Long, val cancellable: Boolean,
)

data class DeskState(
    val ready: Boolean = false,
    val busy: Boolean = false,
    val running: Boolean = false,
    val stopping: Boolean = false,
    val active: Int = 0,
    val transfers: List<Transfer> = emptyList(),
    val host: String = "127.0.0.1",
    val port: Int = 17878,
    val interfaces: List<String> = emptyList(),
    val addresses: List<String> = emptyList(),
    val incoming: List<String> = emptyList(),
    val files: List<SharedFile> = emptyList(),
    val error: String? = null,
    val message: String? = null,
    val link: String? = null,
    val pending: Int = 0,
)

interface DeskActions {
    fun start(host: String, port: Int)
    fun stop()
    fun cancel(id: String)
    fun refresh()
    fun pick()
    fun remove(id: String)
    fun export(name: String)
    fun link(id: String)
    fun dismissLink()
    fun acceptShare()
    fun rejectShare()
    fun clearMessage()
}

class DeskApplication : Application() {
    val desk by lazy { Desk(this) }

    override fun onCreate() {
        super.onCreate()
        desk.refresh()
    }
}

private fun JSONArray?.strings() = if (this == null) emptyList() else List(length()) { getString(it) }

// On Android, netlink access may be restricted even with INTERNET permission.
private fun interfaces(): List<String> = runCatching {
    NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }
        .flatMap { it.inetAddresses.toList() }
        .filterNot { it.isLoopbackAddress || it.isLinkLocalAddress || it.isAnyLocalAddress || it.isMulticastAddress }
        .mapNotNull { it.hostAddress?.substringBefore('%') }
}.getOrDefault(emptyList())

class Desk(private val app: Application) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val operations = Mutex()
    private val client: Client by lazy { Mobile.open(app.filesDir.canonicalPath) }
    private val storage by lazy { PrivateFiles(app, File(app.filesDir.canonicalFile, "transit")) }
    private val current = MutableStateFlow(DeskState())
    val state = current.asStateFlow()

    fun message(text: String?) = current.update { it.copy(message = text) }
    fun dismissLink() = current.update { it.copy(link = null) }

    private fun snapshot() {
        val root = JSONObject(client.snapshot())
        val settings = root.getJSONObject("settings")
        val resources = settings.optJSONArray("resources") ?: JSONArray()
        val files = List(resources.length()) { resources.getJSONObject(it) }
            .filter { it.getString("type") == "file" }
            .map { SharedFile(it.getString("id"), it.getString("name")) }
        val running = root.getBoolean("running")
        val stopping = root.optBoolean("stopping")
        val entries = root.getJSONArray("transfers")
        val transfers = List(entries.length()) { index ->
            val item = entries.getJSONObject(index)
            Transfer(item.getString("id"), item.getString("fileName"), item.getString("direction"),
                item.getLong("bytes"), item.getLong("total"), item.getBoolean("cancellable"))
        }
        val available = (listOf("127.0.0.1") + interfaces() + root.optJSONArray("interfaces").strings())
            .filterNot { it == "::1" || it.startsWith("127.") && it != "127.0.0.1" }.distinct()
        val incoming = storage.listInbox()
        current.update {
            it.copy(
                ready = true, running = running, stopping = stopping, active = root.optInt("active"),
                transfers = transfers,
                host = settings.getString("host"), port = settings.getInt("port"),
                interfaces = available, addresses = root.optJSONArray("addresses").strings(),
                incoming = incoming, files = files,
                error = root.optString("error").takeUnless { text -> text.isBlank() || text == "null" },
                link = it.link?.takeIf { running && !stopping },
            )
        }
    }

    suspend fun poll() = withContext(Dispatchers.IO) {
        operations.withLock {
            runCatching { snapshot() }.onFailure { e ->
                current.update { it.copy(ready = false, error = e.message ?: "无法读取服务状态。") }
            }
        }
    }

    fun refresh() { scope.launch { poll() } }

    private suspend fun change(action: () -> Unit) = withContext(Dispatchers.IO) {
        operations.withLock {
            current.update { it.copy(busy = true) }
            try {
                action()
            } catch (e: Exception) {
                message(e.message ?: "操作失败，请重试。")
            } finally {
                try {
                    snapshot()
                } catch (e: Exception) {
                    current.update { it.copy(ready = false, error = e.message ?: "无法读取服务状态。") }
                }
                current.update { it.copy(busy = false) }
            }
        }
    }

    suspend fun start(host: String, port: Int) = change {
        check(host in current.value.interfaces) { "所选网络已断开，请刷新后重新选择。" }
        client.configure(host, port)
        client.start()
    }

    // This job survives service teardown, including a dataSync timeout.
    fun stop() = scope.launch {
        dismissLink()
        change { client.stop() }
        // A system timeout can destroy the foreground service before drain finishes.
        while (current.value.stopping && current.value.ready) {
            delay(500)
            poll()
        }
    }

    fun cancel(id: String) { scope.launch { change { client.cancel(id) } } }

    fun include(uris: List<Uri>) {
        scope.launch {
            change {
                check(!current.value.running && !current.value.stopping) { "请先停止传输服务。" }
                storage.importCopies(uris) { client.include(JSONArray(it).toString()) }
                message("已导入 ${uris.size} 个文件。")
            }
        }
    }

    fun remove(id: String) { scope.launch { change { client.remove(id) } } }

    fun export(name: String, uri: Uri) {
        // A slow or remote document provider must not block Stop or status updates.
        scope.launch {
            try {
                storage.export(name, uri)
                message("已导出 $name。")
            } catch (_: Exception) {
                message("导出失败，请检查文件和保存位置后重试。")
            }
        }
    }

    fun link(id: String) {
        scope.launch {
            change {
                val base = checkNotNull(current.value.addresses.firstOrNull()) { "请先启动传输服务。" }
                val path = client.link(id)
                current.update { it.copy(link = base.trimEnd('/') + path) }
            }
        }
    }
}
