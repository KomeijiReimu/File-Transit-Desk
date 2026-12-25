package desk.transit

import android.Manifest
import android.app.Application
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.net.Uri
import android.os.Build
import java.net.InetAddress
import java.net.NetworkInterface
import java.io.File
import java.util.UUID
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
) {
    val canCancel get() = direction == "upload" && cancellable
}

data class DeskState(
    val ready: Boolean = false,
    val changing: Boolean = false,
    val serviceId: String? = null,
    val starting: Boolean = false,
    val running: Boolean = false,
    val draining: Boolean = false,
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
) {
    // A stopped Go listener does not mean Android has destroyed its service yet.
    val busy get() = changing || starting
    val stopping get() = draining || (serviceId != null && !starting && !running)
    val canStart get() = ready && !busy && !running && !stopping && serviceId == null
    val canCancelUploads get() = ready && !busy && serviceId != null && (running || draining)

    internal fun releaseIfStopped(owner: String): DeskState =
        if (serviceId == owner && ready && !running && !draining) copy(serviceId = null, starting = false) else this
}

interface DeskActions {
    fun start(host: String, port: Int)
    fun stop(owner: String?)
    fun cancel(owner: String, id: String)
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
private fun interfaces(): List<String>? = runCatching {
    NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }
        .flatMap { it.inetAddresses.toList() }
        .filterNot { it.isLoopbackAddress || it.isLinkLocalAddress || it.isAnyLocalAddress || it.isMulticastAddress }
        .mapNotNull { it.hostAddress?.substringBefore('%') }
}.getOrNull()

// Go compresses IPv6 addresses; Android's NetworkInterface generally does not.
private fun sameIP(a: String, b: String) = a == b || (':' in a && ':' in b &&
    runCatching { InetAddress.getByName(a) == InetAddress.getByName(b) }.getOrDefault(false))

class Desk(private val app: Application) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val operations = Mutex()
    private val client: Client by lazy { Mobile.open(app.filesDir.canonicalPath) }
    private val storage by lazy { PrivateFiles(app, File(app.filesDir.canonicalFile, "transit")) }
    private val current = MutableStateFlow(DeskState())
    val state = current.asStateFlow()

    fun message(text: String?) = current.update { it.copy(message = text) }
    fun dismissLink() = current.update { it.copy(link = null) }

    fun reserveService(): String? {
        val id = UUID.randomUUID().toString()
        while (true) {
            val state = current.value
            if (!state.canStart) return null
            if (current.compareAndSet(state, state.copy(serviceId = id, starting = true))) return id
        }
    }

    fun lanPermission(host: String): String? = when {
        host == "127.0.0.1" -> null
        Build.VERSION.SDK_INT >= 37 && app.applicationInfo.targetSdkVersion >= 37 -> "android.permission.ACCESS_LOCAL_NETWORK"
        Build.VERSION.SDK_INT == 36 -> Manifest.permission.NEARBY_WIFI_DEVICES
        else -> null
    }

    private fun networkIssue(host: String, available: List<String>): String? {
        val permission = lanPermission(host)
        return when {
            permission != null && app.checkSelfPermission(permission) != PERMISSION_GRANTED ->
                "没有局域网访问权限。请在系统设置中授权，或改用仅本机。"
            available.none { sameIP(host, it) } -> "所选 IP 地址已不可用，请重新选择网络。"
            else -> null
        }
    }

    private fun snapshot() {
        val root = JSONObject(client.snapshot())
        val settings = root.getJSONObject("settings")
        val resources = settings.optJSONArray("resources") ?: JSONArray()
        val files = List(resources.length()) { resources.getJSONObject(it) }
            .filter { it.getString("type") == "file" }
            .map { SharedFile(it.getString("id"), it.getString("name")) }
        val host = settings.getString("host")
        val available = (listOf("127.0.0.1") + (interfaces() ?: root.optJSONArray("interfaces").strings()))
            .filterNot { it == "::1" || it.startsWith("127.") && it != "127.0.0.1" }
            .map { if (sameIP(host, it)) host else it }.distinct()
        val issue = if (root.getBoolean("running")) networkIssue(host, available) else null
        if (issue != null) client.stop() // Serialized with Start and Stop by operations.
        val running = root.getBoolean("running") && issue == null
        val stopping = root.getBoolean("stopping") || issue != null
        val entries = root.getJSONArray("transfers")
        val transfers = List(entries.length()) { index ->
            val item = entries.getJSONObject(index)
            Transfer(item.getString("id"), item.getString("fileName"), item.getString("direction"),
                item.getLong("bytes"), item.getLong("total"), item.getBoolean("cancellable"))
        }
        val incoming = scanInbox { storage.listInbox() }
        current.update {
            it.copy(
                ready = true, running = running, draining = stopping, active = root.optInt("active"),
                starting = it.starting && !running && !stopping,
                message = if (issue != null) "传输服务已停止。$issue" else it.message,
                transfers = transfers,
                host = host, port = settings.getInt("port"),
                interfaces = available, addresses = if (running) root.optJSONArray("addresses").strings() else emptyList(),
                incoming = incoming ?: it.incoming, files = files,
                error = root.optString("error").takeUnless { text -> text.isBlank() || text == "null" }
                    ?: if (incoming == null) "暂时无法读取收件箱，请刷新重试。" else null,
                link = it.link?.takeIf { running && !stopping },
            )
        }
    }

    // Under operations: only a fresh, successful host read can release ownership.
    private fun observe(releaseOwner: String? = null) {
        try {
            snapshot()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            current.update { it.copy(ready = false, error = "暂时无法读取服务状态。", link = null) }
            return
        }
        if (releaseOwner != null) current.update { it.releaseIfStopped(releaseOwner) }
    }

    suspend fun poll(owner: String? = null) = withContext(Dispatchers.IO) {
        operations.withLock {
            if (owner != null && current.value.serviceId != owner) return@withLock
            observe()
        }
    }

    fun refresh() { scope.launch { poll() } }

    private suspend fun change(owner: String? = null, release: Boolean = false, action: () -> Unit) = withContext(Dispatchers.IO) {
        operations.withLock {
            if (owner != null && current.value.serviceId != owner) return@withLock
            current.update { it.copy(changing = true) }
            try {
                action()
            } catch (e: Exception) {
                message(e.message ?: "操作失败，请重试。")
            } finally {
                try {
                    observe(if (release) owner else null)
                } finally {
                    current.update { it.copy(changing = false) }
                }
            }
        }
    }

    suspend fun start(owner: String, host: String, port: Int) = change(owner) {
        networkIssue(host, current.value.interfaces)?.let { error(it) }
        client.configure(host, port)
        client.start()
    }

    // Capture ownership before dispatch. A delayed command must not stop the next host.
    fun stop(owner: String?, release: Boolean = false) = scope.launch {
        if (owner == null) return@launch
        change(owner, release) {
            dismissLink()
            client.stop()
        }
        // While alive, TransferService polls the host. After destruction this
        // job keeps draining uploads cancellable, even across failed reads.
        if (!release) return@launch
        var retryMs = 500L
        while (current.value.serviceId == owner) {
            delay(retryMs)
            operations.withLock {
                if (current.value.serviceId != owner) return@launch
                if (current.value.ready && current.value.running) runCatching { client.stop() }
                observe(owner)
                retryMs = if (current.value.ready && current.value.draining) 500L else minOf(8000L, retryMs * 2)
            }
        }
    }

    fun cancel(owner: String, id: String) {
        scope.launch {
            change(owner) {
                val state = current.value
                if ((state.running || state.draining) && state.transfers.any { it.id == id && it.canCancel }) {
                    client.cancel(id)
                }
            }
        }
    }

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
