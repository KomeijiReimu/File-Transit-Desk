package desk.transit

import android.Manifest
import android.app.Application
import android.content.Context
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.OperationCanceledException
import android.os.SystemClock
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.io.File
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import mobile.Client
import mobile.Mobile
import org.json.JSONArray
import org.json.JSONObject

data class SharedFile(val id: String, val name: String, val disabled: Boolean = false, val size: Long? = null)

data class DeskSession(val name: String, val method: String, val lastSeenAt: String, val expiresAt: String)
data class DeskEvent(val action: String, val ip: String, val createdAt: String, val detail: String, val actionLabel: String)
data class DeskMessage(val id: Long, val author: String, val body: String, val mine: Boolean)
enum class MessageRead { Unread, Loaded, Failed }

// The receipt belongs to this send, not to a shared "last sent" slot. Separate
// activities can submit identical text to the same visitor store.
class MessageSubmission(val generation: String, val body: String) {
    val id = UUID.randomUUID().toString()
}

internal fun exchangeMessages(
    submission: MessageSubmission?, receipt: CompletableDeferred<String?>,
    send: (String) -> Unit, read: () -> List<DeskMessage>,
): List<DeskMessage>? {
    // Resolve the send before starting a potentially slow or failed read.
    // Keep propagating a rejected send to change() for its error handling.
    try {
        if (submission != null) send(submission.body)
    } catch (failure: Throwable) {
        receipt.complete(null)
        throw failure
    }
    receipt.complete(submission?.id)
    return try {
        read()
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
}

internal data class ImportTarget(val serviceId: String?, val running: Boolean, val managementId: String?)

enum class ImportPhase { Preparing, Copying, Cancelling, Publishing }

data class ImportProgress(
    val id: String = UUID.randomUUID().toString(),
    val phase: ImportPhase = ImportPhase.Preparing,
    val index: Int = 0, val count: Int = 0,
    val name: String = "", val bytes: Long = 0, val size: Long? = null,
    internal val signal: CancellationSignal = CancellationSignal(),
) {
    val canCancel get() = phase == ImportPhase.Preparing || phase == ImportPhase.Copying
}

// The UI claims cancellation synchronously, even if the provider takes time
// to stop. Publication competes for the same state under the host lock.
internal fun MutableStateFlow<DeskState>.claimImport(id: String, phase: ImportPhase): ImportProgress? {
    require(phase == ImportPhase.Cancelling || phase == ImportPhase.Publishing)
    while (true) {
        val state = value
        val task = state.importProgress ?: return null
        if (task.id != id || !task.canCancel) return null
        val next = task.copy(phase = phase)
        if (compareAndSet(state, state.copy(importProgress = next))) return next
    }
}

data class Transfer(
    val id: String, val fileName: String, val direction: String,
    val bytes: Long, val total: Long, val cancellable: Boolean,
    val bestEffort: Boolean = false, val averageBps: Long = 0,
) {
    val canCancel get() = direction == "upload" && cancellable
}

data class DeskState(
    val ready: Boolean = false,
    internal val retryUntilMs: Long? = null,
    val changing: Boolean = false,
    val serviceId: String? = null,
    val starting: Boolean = false,
    val running: Boolean = false,
    val draining: Boolean = false,
    val waitingForTransfers: Boolean = false,
    val active: Int = 0,
    val transfers: List<Transfer> = emptyList(),
    val host: String = "",
    val autoHost: Boolean = true,
    val port: Int = 17878,
    val networkHint: String? = null,
    val passwordRequired: Boolean = false,
    val visitorChat: Boolean = false,
    val messages: List<DeskMessage> = emptyList(),
    val messageRead: MessageRead = MessageRead.Unread,
    internal val managementId: String? = null,
    val uploadMaxMB: Int = 102400,
    val uploadMaxFileMB: Int = 102400,
    val importProgress: ImportProgress? = null,
    val interfaces: List<String> = emptyList(),
    val addresses: List<String> = emptyList(),
    val incoming: List<String> = emptyList(),
    val inboxReadFailed: Boolean = false,
    val exportFolder: String? = null,
    val exportFolderIssue: String? = null,
    val storageBusy: Boolean = false,
    val importFolder: String? = null,
    val folderFiles: List<FolderFile> = emptyList(),
    val files: List<SharedFile> = emptyList(),
    val sessions: List<DeskSession> = emptyList(),
    val events: List<DeskEvent> = emptyList(),
    val activityError: String? = null,
    val error: String? = null,
    val message: String? = null,
    val link: String? = null,
    val pending: Int = 0,
    val pendingExports: List<String> = emptyList(),
    val uncertainExports: Set<String> = emptySet(),
    internal val exporting: List<String> = emptyList(),
    // Picker token -> original relative name, retained only in this process.
    internal val saveSources: Map<String, String> = emptyMap(),
) {
    // A stopped Go listener does not mean Android has destroyed its service yet.
    val importing get() = importProgress != null
    val busy get() = changing || starting || importProgress?.phase == ImportPhase.Publishing
    val stopping get() = draining || (serviceId != null && !starting && !running)
    val stopUnconfirmed get() = !ready && stopping
    val retrying get() = !ready && retryUntilMs != null && running && !stopping && serviceId != null
    val canStart get() = ready && !busy && !importing && !running && !stopping && serviceId == null
    val canEdit get() = ready && !busy && !importing && !stopping && active == 0
    val canImport get() = ready && !busy && !importing && !storageBusy && !stopping &&
        (!running || (serviceId != null && managementId != null))
    val canCancelUploads get() = ready && !busy && serviceId != null && (running || draining)
    internal val messageGeneration get() = managementId.takeIf { visitorChat && running && !stopping }

    // An Apply restart may keep the Android service, and chat may be disabled.
    // Bind copies to the actual host generation, not just the notification owner.
    internal val importTarget get() = ImportTarget(serviceId, running, managementId)
    internal fun sameImportTarget(target: ImportTarget): Boolean = ready && !stopping && !starting && importTarget == target

    internal fun releaseIfStopped(owner: String): DeskState =
        if (serviceId == owner && ready && !running && !draining) copy(serviceId = null, starting = false) else this

    // A failed scan is not an empty inbox. Once a successful scan drops a name,
    // a later file with that name must not inherit a retry or an in-flight job.
    internal fun withInbox(names: List<String>?): DeskState = if (names == null) {
        if (inboxReadFailed) this else copy(inboxReadFailed = true)
    } else copy(
        incoming = names,
        inboxReadFailed = false,
        pendingExports = pendingExports.filter { it in names },
        uncertainExports = uncertainExports.filterTo(mutableSetOf()) { it in names },
        exporting = exporting.filter { it in names },
        saveSources = saveSources.filterValues { it in names },
    )

    internal fun withMessages(generation: String, items: List<DeskMessage>?): DeskState = when {
        generation != messageGeneration -> this
        items == null -> copy(messageRead = MessageRead.Failed)
        else -> copy(messages = items, messageRead = MessageRead.Loaded)
    }

    internal fun clearExports() = copy(pendingExports = emptyList(), uncertainExports = emptySet())

    internal fun finishExports(result: ExportResult): DeskState {
        val pending = pendingExports.toMutableSet()
        for (name in exporting) {
            if (name in result.unfinished) pending.add(name) else pending.remove(name)
        }
        // One in-memory pickerful, never persisted or retried automatically.
        val extra = pending.size - EXPORT_LIMIT
        val notice = if (extra > 0) " 待重试列表已满，另有 $extra 个文件需重新选择。" else ""
        val kept = pending.take(EXPORT_LIMIT)
        val uncertain = (uncertainExports + result.uncertain.intersect(exporting)).intersect(kept)
        // A failed preflight cannot disprove an earlier incomplete write.
        val warning = if (result.uncertain.isEmpty() && exporting.any { it in uncertain }) INCOMPLETE_EXPORT else ""
        return copy(pendingExports = kept, uncertainExports = uncertain, exporting = emptyList(),
            message = result.summary + warning + notice)
    }
}

interface DeskActions {
    fun start(host: String, port: Int)
    fun stop(owner: String?)
    fun stopNow(owner: String?)
    fun setPassword(password: String)
    fun setVisitorChat(enabled: Boolean)
    fun sendMessage(submission: MessageSubmission): Deferred<String?>
    fun refreshMessages()
    fun setLimits(totalMB: Int, fileMB: Int)
    fun setNetwork(host: String, port: Int)
    fun toggle(id: String, enabled: Boolean)
    fun rename(id: String, name: String)
    fun shareIncoming(name: String)
    fun cancelImport(id: String)
    fun cancel(owner: String, id: String)
    fun refresh()
    fun pick()
    fun pickFolder()
    fun importSelected(ids: List<String>)
    fun dismissFolder()
    fun chooseExportFolder()
    fun forgetExportFolder()
    fun exportToFolder(names: List<String>)
    fun dismissPendingExports() {}
    fun remove(id: String)
    fun export(name: String)
    fun link(id: String)
    fun dismissLink()
    fun acceptShare()
    fun rejectShare()
    fun clearMessage()
}

open class DeskApplication : Application() {
    internal open fun createDesk() = Desk(this)
    val desk by lazy { createDesk() }

    override fun onCreate() {
        super.onCreate()
        desk.refresh()
    }
}

private fun JSONArray?.strings() = if (this == null) emptyList() else List(length()) { getString(it) }
private fun <T> JSONArray?.objects(convert: (JSONObject) -> T): List<T> =
    if (this == null) emptyList() else List(length()) { convert(getJSONObject(it)) }

internal const val NO_WIFI = "没有可用的局域网地址。请连接 Wi-Fi 后刷新，或选择仅本机。"
private const val LOOPBACK = "127.0.0.1"

// VPNs and cellular networks can also have private addresses. Only trust a
// Wi-Fi link reported by Android, including LANs without Internet access.
@Suppress("DEPRECATION")
internal fun Application.interfaces(): List<String> = runCatching {
    val manager = checkNotNull(getSystemService(ConnectivityManager::class.java))
    val networks = (listOfNotNull(manager.activeNetwork) + manager.allNetworks).distinct()
    networks.flatMap { network ->
        val caps = manager.getNetworkCapabilities(network)
        if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) return@flatMap emptyList()
        manager.getLinkProperties(network)?.linkAddresses.orEmpty().map { it.address }
    }.filter { address ->
        address is Inet4Address && address.isSiteLocalAddress ||
            address is Inet6Address && (address.address[0].toInt() and 0xfe) == 0xfc
    }.sortedBy { it is Inet6Address }.mapNotNull { it.hostAddress?.substringBefore('%') }.distinct()
}.getOrDefault(emptyList()) + LOOPBACK

// Go compresses IPv6 addresses; Android's NetworkInterface generally does not.
private fun sameIP(a: String, b: String) = a == b || (':' in a && ':' in b &&
    runCatching { InetAddress.getByName(a) == InetAddress.getByName(b) }.getOrDefault(false))

// Reserve synchronously before dispatching provider I/O. A picker result can
// arrive while an earlier batch owns the slot but hasn't acquired the mutex yet.
internal class StorageWork(private val scope: CoroutineScope, private val current: MutableStateFlow<DeskState>) {
    val mutex = Mutex()

    private fun reserve(exports: List<String>, waitForSlot: Boolean = false): Boolean {
        while (true) {
            val state = current.value
            if (state.storageBusy) {
                if (waitForSlot) return false
                if (current.compareAndSet(state, state.copy(message = "正在处理文件，请稍后再试。"))) return false
                continue
            }
            if (!state.incoming.containsAll(exports)) {
                current.update { it.copy(message = "收件箱已更新，请重新选择文件。") }
                return false
            }
            if (current.compareAndSet(state, state.copy(storageBusy = true, exporting = exports))) return true
        }
    }

    fun folder(exports: List<String>, refresh: () -> Unit, action: () -> Unit): Job? {
        if (!reserve(exports)) return null
        return scope.launch {
            try {
                mutex.withLock {
                    try {
                        action()
                    } finally {
                        refresh()
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val reason = (e as? StorageIssue)?.message ?: "文件夹操作失败，请重试。"
                current.update { it.copy(message = reason) }
            } finally {
                current.update { it.copy(storageBusy = false, exporting = emptyList()) }
            }
        }
    }

    fun selectSaveAs(name: String): String? {
        val token = UUID.randomUUID().toString()
        while (true) {
            val state = current.value
            if (state.storageBusy || !state.ready || name !in state.incoming || state.saveSources.size >= EXPORT_LIMIT) return null
            if (current.compareAndSet(state, state.copy(saveSources = state.saveSources + (token to name)))) return token
        }
    }

    fun cancelSaveAs(token: String) = current.update { it.copy(saveSources = it.saveSources - token) }

    fun saveAs(token: String, write: (String) -> Unit): Job {
        val reserved = reserve(emptyList(), waitForSlot = true)
        return scope.launch {
            // Unlike a disabled button, a returned URI may already be a real
            // document. Wait for the preceding job; never discard or delete it.
            if (!reserved) {
                do {
                    current.first { !it.storageBusy }
                } while (!reserve(emptyList(), waitForSlot = true))
            }
            var saved = false
            var failure: String? = null
            try {
                mutex.withLock {
                    val name = current.value.saveSources[token] ?: return@launch
                    write(name)
                }
                saved = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val reason = if (e.outOfSpace()) "保存位置空间不足。" else "另存为失败。"
                failure = "${reason}目标文件可能不完整，请检查后重试。"
            } finally {
                // The success notice must never be visible before the next
                // export is allowed to reserve the slot.
                current.update { state ->
                    val name = state.saveSources[token]
                    val released = state.copy(storageBusy = false, saveSources = state.saveSources - token)
                    when {
                        name == null -> released.copy(message = "无法确认原文件，目标文件可能不完整。请检查保存位置后重新选择。")
                        saved -> released.copy(message = "已导出 $name。", pendingExports = state.pendingExports - name,
                            uncertainExports = state.uncertainExports - name)
                        else -> released.copy(message = failure ?: state.message)
                    }
                }
            }
        }
    }
}

internal fun bindingIssue(host: String, available: List<String>, permitted: Boolean): String? = when {
    host.isBlank() || (host != LOOPBACK && available == listOf(LOOPBACK)) -> NO_WIFI
    !permitted -> "没有局域网访问权限。请在系统设置中授权，或改用仅本机。"
    available.none { sameIP(host, it) } -> "所选 IP 地址已不可用，请重新选择网络。"
    else -> null
}

internal const val SNAPSHOT_RETRY = "暂时无法读取共享状态，正在重试。"
internal const val STOP_UNCONFIRMED = "暂时无法确认共享是否已停止，正在重试。"
internal const val POLL_MS = 1_500L
internal const val SNAPSHOT_GRACE_MS = 3 * POLL_MS

// Owned by operations. Only the last confirmed listener can earn a grace
// period. Neither an extra refresh nor another failed poll starts a new one.
internal fun DeskState.retryDeadline(owner: String?, now: Long): Long? {
    if (owner == null || owner != serviceId || starting || !running || stopping || waitingForTransfers) return null
    if (ready) return now + SNAPSHOT_GRACE_MS
    return retryUntilMs?.takeIf { now < it }
}

class Desk internal constructor(
    private val app: Application,
    private val readSnapshot: (Client) -> String = { it.snapshot() },
    private val availableAddresses: () -> List<String> = { app.interfaces() },
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val operations = Mutex()
    private var confirmedOwner: String? = null
    private var closingOwner: String? = null
    private val client: Client by lazy { Mobile.open(app.filesDir.canonicalPath) }
    private val storage by lazy { PrivateFiles(app, File(app.filesDir.canonicalFile, "transit")) }
    private val folders by lazy { DocumentFolders(app) }
    @Volatile private var selection: FolderSelection? = null
    private val network by lazy { app.getSharedPreferences("network", Context.MODE_PRIVATE) }
    private val current = MutableStateFlow(DeskState())
    private val storageWork = StorageWork(scope, current)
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
        host == LOOPBACK -> null
        Build.VERSION.SDK_INT >= 37 && app.applicationInfo.targetSdkVersion >= 37 -> "android.permission.ACCESS_LOCAL_NETWORK"
        Build.VERSION.SDK_INT == 36 -> Manifest.permission.NEARBY_WIFI_DEVICES
        else -> null
    }

    private fun networkIssue(host: String, available: List<String>): String? {
        val permission = lanPermission(host)
        return bindingIssue(host, available, permission == null || app.checkSelfPermission(permission) == PERMISSION_GRANTED)
    }

    private fun snapshot() {
        val root = JSONObject(readSnapshot(client))
        val settings = root.getJSONObject("settings")
        val sizes = root.optJSONObject("sizes")
        val files = settings.optJSONArray("resources").objects { it }
            .filter { it.getString("type") == "file" }
            .map { item ->
                val id = item.getString("id")
                SharedFile(id, item.getString("name"), item.optBoolean("disabled"), sizes?.optLong(id, -1L)?.takeIf { it >= 0 })
            }
        val bound = settings.getString("host")
        // The Go listener always uses a concrete IP. Remember which bind was
        // resolved automatically without treating an explicit loopback as LAN.
        val auto = settings.getBoolean("autoHost") || (bound != LOOPBACK &&
            network.getString("automaticAddress", null)?.let { sameIP(bound, it) } == true)
        val available = availableAddresses().map { if (sameIP(bound, it)) bound else it }
        val host = when {
            root.getBoolean("running") || root.getBoolean("stopping") || !auto -> bound
            else -> available.firstOrNull { it != LOOPBACK }.orEmpty()
        }
        val issue = if (root.getBoolean("running")) networkIssue(host, available) else null
        val prior = current.value
        val expired = prior.retryUntilMs?.let { SystemClock.elapsedRealtime() >= it } == true
        val close = issue != null || (root.getBoolean("running") &&
            (expired || prior.draining || (closingOwner != null && closingOwner == prior.serviceId)))
        if (close) stopHost()
        val running = root.getBoolean("running") && !close
        val stopping = root.getBoolean("stopping") || close
        val chat = settings.optBoolean("visitorChat")
        val managementId = root.optString("managementId").takeIf { !stopping && it.isNotBlank() }
        val generation = managementId.takeIf { running && chat }
        val activity = root.optJSONObject("activity").takeIf { running }
        val sessions = activity?.optJSONArray("sessions").objects {
            DeskSession(it.optString("name"), it.optString("method"), it.optString("lastSeenAt"), it.optString("expiresAt"))
        }
        val events = activity?.optJSONArray("events").objects {
            DeskEvent(it.optString("action"), it.optString("ip"), it.optString("createdAt"), it.optString("detail"),
                it.optString("actionLabel"))
        }
        val entries = root.getJSONArray("transfers")
        val transfers = List(entries.length()) { index ->
            val item = entries.getJSONObject(index)
            Transfer(item.getString("id"), item.getString("fileName"), item.getString("direction"),
                item.getLong("bytes"), item.getLong("total"), item.getBoolean("cancellable"),
                item.optBoolean("bestEffort"), item.optLong("averageBps"))
        }
        val incoming = scanInbox { storage.listInbox() }
        current.update {
            val sameChat = generation != null && generation == it.messageGeneration
            it.withInbox(incoming).copy(
                ready = true, retryUntilMs = null, running = running, draining = stopping, active = root.optInt("active"),
                waitingForTransfers = root.optBoolean("waitingForTransfers"),
                starting = it.starting && !running && !stopping,
                message = if (issue != null) "正在停止共享。$issue" else it.message,
                transfers = transfers,
                host = host, autoHost = auto, port = settings.getInt("port"),
                networkHint = when {
                    host.isEmpty() -> NO_WIFI
                    host !in available -> "所选 IP 地址已不可用，请在网络设置中重新选择。"
                    else -> null
                },
                passwordRequired = settings.getString("access") == "password",
                visitorChat = chat, managementId = managementId,
                messages = if (sameChat) it.messages else emptyList(),
                messageRead = if (sameChat) it.messageRead else MessageRead.Unread,
                uploadMaxMB = settings.getInt("uploadMaxMB"), uploadMaxFileMB = settings.getInt("uploadMaxFileMB"),
                interfaces = available, addresses = if (running) root.optJSONArray("addresses").strings() else emptyList(),
                files = files,
                sessions = sessions, events = events,
                activityError = root.optString("activityError").takeIf { text -> running && text.isNotBlank() },
                error = root.optString("error").takeUnless { text -> text.isBlank() || text == "null" }
                    ?: if (incoming == null) "暂时无法读取收件箱，请刷新重试。" else null,
                link = if (running && !stopping && managementId == it.managementId) it.link else null,
            )
        }
    }

    // Under operations. Clear presentation and capabilities, not the bound
    // interface or owner needed to police the listener while reads are down.
    private fun unreadable() {
        val before = current.value
        val owner = before.serviceId
        val deadline = before.retryDeadline(confirmedOwner, SystemClock.elapsedRealtime())
        val networkOK = deadline != null && runCatching {
            networkIssue(before.host, availableAddresses()) == null
        }.getOrDefault(false)
        val retry = deadline?.takeIf { networkOK && SystemClock.elapsedRealtime() < it }
        if (owner != null && retry == null && closingOwner != owner) {
            // Don't let an unconfirmed start or an expired read take down the
            // foreground service first. Stop closes admission, not active uploads.
            runCatching { stopHost() }
        }
        current.update {
            it.copy(ready = false, retryUntilMs = retry, running = retry != null,
                starting = false, draining = owner != null && retry == null, waitingForTransfers = false,
                error = when {
                    retry != null -> SNAPSHOT_RETRY
                    owner != null -> STOP_UNCONFIRMED
                    else -> "暂时无法读取共享状态，请刷新重试。"
                },
                active = 0, transfers = emptyList(), addresses = emptyList(), interfaces = emptyList(), link = null,
                sessions = emptyList(), events = emptyList(), activityError = null,
                messages = emptyList(), messageRead = MessageRead.Unread, managementId = null)
        }
    }

    // Under operations: only a fresh, successful host read can release ownership.
    private fun observe(releaseOwner: String? = null) {
        try {
            val until = current.value.retryUntilMs
            if (until != null && SystemClock.elapsedRealtime() >= until) stopHost()
            snapshot()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            unreadable()
            return
        }
        // Also handle a listener that stopped independently. Cancel before
        // releasing its owner, never an offline import that starts afterward.
        val observed = current.value
        confirmedOwner = observed.serviceId.takeIf { observed.running && !observed.stopping && observed.managementId != null }
        closingOwner = observed.serviceId.takeIf { observed.draining }
        if (observed.stopping) observed.importProgress?.let { cancelImport(it.id) }
        if (releaseOwner != null) current.update { it.releaseIfStopped(releaseOwner) }
    }

    suspend fun poll(owner: String? = null) = withContext(Dispatchers.IO) {
        operations.withLock {
            if (owner != null && current.value.serviceId != owner) return@withLock
            observe()
        }
    }

    fun refresh() {
        scope.launch { poll() }
        scope.launch { storageWork.mutex.withLock { refreshFolder() } }
    }

    private fun refreshFolder() {
        val status = folders.status()
        current.update { it.copy(exportFolder = status.name, exportFolderIssue = status.issue) }
    }

    // A document provider can be remote or temporarily unavailable. Never
    // hold the host operations mutex while calling it, including at startup.
    private fun folderWork(exports: List<String> = emptyList(), action: () -> Unit) {
        storageWork.folder(exports, ::refreshFolder, action)
    }

    fun rememberFolder(uri: Uri, flags: Int) = folderWork {
        folders.remember(uri, flags)
        message("已保存导出位置。")
    }

    fun forgetExportFolder() = folderWork {
        folders.forget()
        message("已撤销文件夹授权。")
    }

    fun exportToFolder(names: List<String>) {
        if (names.size !in 1..EXPORT_LIMIT) {
            message("请从收件箱选择 1 至 $EXPORT_LIMIT 个文件。")
            return
        }
        val requested = names.distinct()
        folderWork(requested) {
            val result = folders.export(requested, storage) { it in current.value.exporting }
            current.update { it.finishExports(result) }
        }
    }

    fun dismissPendingExports() {
        current.update { it.clearExports() }
    }

    fun selectFolder(uri: Uri, flags: Int) = folderWork {
        val result = folders.select(uri, flags)
        selection = result
        current.update { it.copy(importFolder = result.name, folderFiles = result.files) }
        if (result.truncated) message("此文件夹项目较多，只检查了前 200 项。")
    }

    fun dismissFolder() {
        selection = null
        current.update { it.copy(importFolder = null, folderFiles = emptyList()) }
    }

    fun importSelected(ids: List<String>) {
        val pending = selection ?: return
        val requested = ids.toList()
        if (requested.size !in 1..100) {
            message("请选择 1 至 100 个文件。")
            return
        }
        // Reserve before querying the provider, not after a potentially slow
        // re-list, so the selection cannot be applied to a replacement service.
        val started = importFiles { signal ->
            try {
                storageWork.mutex.withLock { folders.selected(pending, requested, signal) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                signal.throwIfCanceled()
                if (e is StorageIssue || e is OperationCanceledException) throw e
                throw StorageIssue("无法读取所选文件，请重新选择。")
            }
        }
        if (started) dismissFolder()
    }

    private suspend fun change(owner: String? = null, release: Boolean = false, action: () -> Unit): Boolean = withContext(Dispatchers.IO) {
        operations.withLock {
            if (owner != null && current.value.serviceId != owner) return@withLock false
            current.update { it.copy(changing = true) }
            try {
                action()
                true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                message(e.message ?: "操作失败，请重试。")
                false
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
        check(current.value.starting && current.value.ready) { "请刷新共享状态后再开启。" }
        networkIssue(host, availableAddresses())?.let { error(it) }
        val state = current.value
        bind(host, port, state.autoHost && sameIP(state.host, host))
        client.start()
    }

    private fun bind(host: String, port: Int, automatic: Boolean) {
        client.configure(host, port)
        val selected = host.takeIf { automatic && it != LOOPBACK }
        if (!network.edit().putString("automaticAddress", selected).commit()) {
            message("未能保存网络偏好，请在下次开启前确认地址。")
        }
    }

    fun setNetwork(host: String, port: Int) = edit {
        val automatic = host.isEmpty()
        val state = current.value
        if (automatic && !state.running) {
            client.configureAuto(port)
        } else {
            val available = availableAddresses()
            val address = if (automatic) available.firstOrNull { it != LOOPBACK }.orEmpty() else host
            if (state.running) networkIssue(address, available)?.let { error(it) }
            check(available.any { sameIP(address, it) }) { "所选 IP 地址已不可用，请重新选择。" }
            bind(address, port, automatic)
        }
    }

    // Serialized with Start and publication by operations. Once Stop succeeds,
    // cancellation must not depend on a subsequent status read succeeding.
    private fun stopHost(immediate: Boolean = false) {
        confirmedOwner = null
        if (immediate) client.stopNow() else client.stop()
        closingOwner = current.value.serviceId
        current.value.importProgress?.let { cancelImport(it.id) }
    }

    // Capture ownership before dispatch. A delayed command must not stop the next host.
    fun stop(owner: String?, release: Boolean = false, immediate: Boolean = false) = scope.launch {
        if (owner == null) return@launch
        change(owner, release) {
            dismissLink()
            if (immediate) current.update { it.copy(waitingForTransfers = false) }
            stopHost(immediate)
        }
        // While alive, TransferService polls the host. After destruction this
        // job keeps draining uploads cancellable, even across failed reads.
        if (!release) return@launch
        var retryMs = 500L
        while (current.value.serviceId == owner) {
            delay(retryMs)
            operations.withLock {
                if (current.value.serviceId != owner) return@launch
                if (current.value.running || (!current.value.ready && closingOwner != owner)) runCatching { stopHost() }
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
        // Explicit confirmation (ACTION_SEND) targets the current instance.
        includePicked(uris, current.value.importTarget)
    }

    internal fun includePicked(uris: List<Uri>, target: ImportTarget?): Boolean {
        if (uris.isEmpty()) return false
        if (target == null) {
            message("未导入文件，请重新选择。")
            return false
        }
        val sources = uris.distinct().map { ShareSource.Document(it) }
        return importFiles(target) { sources }
    }
    fun shareIncoming(name: String) { importFiles { listOf(ShareSource.Incoming(name)) } }

    fun cancelImport(id: String) {
        val task = current.claimImport(id, ImportPhase.Cancelling) ?: return
        // A provider's cancel/close callback may itself block. Never run it on the UI thread.
        scope.launch { task.signal.cancel() }
    }

    private fun importFiles(
        target: ImportTarget = current.value.importTarget,
        resolve: suspend (CancellationSignal) -> List<ShareSource>,
    ): Boolean {
        val task = ImportProgress()
        while (true) {
            val state = current.value
            if (!state.canImport || !state.sameImportTarget(target)) {
                message(when {
                    state.stopping -> "共享正在停止，请稍后再导入。"
                    state.busy || state.storageBusy || state.importing -> "请等当前操作结束后再导入。"
                    else -> "共享状态已改变，请重新导入。"
                })
                return false
            }
            if (current.compareAndSet(state, state.copy(importProgress = task))) break
        }
        scope.launch {
            try {
                // Provider reads can block. Only hold the operation lock when
                // publishing; Stop and cancellation must remain available.
                task.signal.throwIfCanceled()
                val sources = resolve(task.signal)
                storage.importCopies(sources, client::canDiscardCopy, task.signal, { index, name, bytes, size ->
                    current.update { state ->
                        val active = state.importProgress
                        if (active == null || active.id != task.id || !active.canCancel) state
                        else state.copy(importProgress = active.copy(phase = ImportPhase.Copying,
                            index = index, count = sources.size, name = name, bytes = bytes, size = size))
                    }
                }) { copies ->
                    operations.withLock {
                        observe()
                        if (current.claimImport(task.id, ImportPhase.Publishing) == null) throw OperationCanceledException()
                        check(current.value.sameImportTarget(target)) { "共享状态已改变，请重新导入。" }
                        try {
                            client.include(JSONArray(copies).toString())
                        } finally {
                            observe()
                        }
                        message(if (sources.first() is ShareSource.Incoming) "已将副本加入共享。" else "已导入 ${sources.size} 个文件。")
                        true
                    }
                }
            } catch (e: OperationCanceledException) {
                message(when {
                    e.message == IMPORT_CANCEL_INCOMPLETE -> IMPORT_CANCEL_INCOMPLETE
                    current.value.importProgress?.phase == ImportPhase.Cancelling -> "已取消导入。"
                    else -> "文件读取中断，请重新导入。"
                })
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                message(e.message ?: "导入失败，请重试。")
            } finally {
                current.update { if (it.importProgress?.id == task.id) it.copy(importProgress = null) else it }
            }
        }
        return true
    }

    private fun edit(action: () -> Unit) {
        scope.launch {
            change {
                check(current.value.ready && !current.value.stopping && !current.value.importing) { "请等当前操作结束后再试。" }
                check(current.value.active == 0) { "请等当前传输结束后再修改。" }
                // Apply may bind a new listener, even under the same Android owner.
                confirmedOwner = null
                action()
                dismissLink() // Applying settings replaces the temporary-link store.
            }
        }
    }

    fun remove(id: String) = edit { client.remove(id) }
    fun toggle(id: String, enabled: Boolean) = edit { client.toggle(id, enabled) }
    fun rename(id: String, name: String) = edit { client.rename(id, name) }
    fun setPassword(password: String) = edit {
        client.setPassword(password)
        message(if (password.isEmpty()) "已取消访问密码。" else "已设置访问密码。")
    }
    fun setVisitorChat(enabled: Boolean) = edit { client.setVisitorChat(enabled) }
    fun sendMessage(submission: MessageSubmission) = loadMessages(submission)
    fun refreshMessages() { loadMessages(null) }

    private fun loadMessages(submission: MessageSubmission?): Deferred<String?> {
        val state = current.value
        val receipt = CompletableDeferred<String?>()
        scope.launch {
            val owner = state.serviceId ?: return@launch
            val generation = state.messageGeneration ?: return@launch
            change(owner) {
                // An Apply restart can keep the foreground service ID while
                // replacing the entire visitor store. Never rebind a send.
                check(current.value.messageGeneration == generation &&
                    (submission == null || submission.generation == generation)) { "共享已重新开启，请刷新消息。" }
                val items = exchangeMessages(submission, receipt, { client.sendMessage(generation, it) }) {
                    JSONArray(client.messages(generation)).objects {
                        DeskMessage(it.getLong("id"), it.getString("author"), it.getString("body"), it.getBoolean("mine"))
                    }
                }
                if (submission != null && items == null) message("消息已发送。")
                current.update { it.withMessages(generation, items) }
            }
        }.invokeOnCompletion { receipt.complete(null) } // No owner, stale generation or cancelled before launch.
        return receipt
    }
    fun setLimits(totalMB: Int, fileMB: Int) = edit {
        client.setLimits(totalMB, fileMB)
        message("已更新上传限制。")
    }

    fun selectSaveAs(name: String) = storageWork.selectSaveAs(name)
    fun cancelSaveAs(token: String) = storageWork.cancelSaveAs(token)

    fun export(token: String, uri: Uri) {
        storageWork.saveAs(token) { name ->
            storage.export(name, uri) { current.value.saveSources[token] == name }
        }
    }

    fun link(id: String) {
        scope.launch {
            change {
                val base = checkNotNull(current.value.addresses.firstOrNull()) { "请先开启共享。" }
                val path = client.link(id)
                current.update { it.copy(link = base.trimEnd('/') + path) }
            }
        }
    }
}
