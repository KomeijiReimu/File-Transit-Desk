package desk.transit

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Process
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts.*
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.IntentCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import java.util.UUID
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

// A non-exported Activity gives a tile tap a visible, permission-aware launch
// path. An external SEND intent must never be able to start a listener.
class TileStartActivity : MainActivity()

// Activity-scoped and deliberately not backed by SavedStateHandle. The registry
// may restore a request key in another process, but never its publication target.
internal class FilePickerState : ViewModel() {
    var key: String? = null
        private set
    private var target: ImportTarget? = null

    fun restore(savedKey: String?): String? {
        // After process death keep listening through onResume, but only to
        // reject the old result. Never reconstruct a target from the key.
        if (key == null) key = savedKey
        return key
    }

    fun begin(original: ImportTarget): String? {
        // An explicit new selection may supersede a key with no live target.
        if (target != null) return null
        val request = "pick-${UUID.randomUUID()}"
        target = original
        key = request
        return request
    }

    fun consume(request: String): ImportTarget? {
        if (key != request) return null
        key = null
        return target.also { target = null }
    }

    override fun onCleared() {
        key = null
        target = null
    }
}

open class MainActivity : ComponentActivity(), DeskActions {
    private val desk get() = (application as DeskApplication).desk
    private var pending by mutableStateOf<List<Uri>>(emptyList())
    private var exportToken: String? = null
    private var requestedHost: String? = null
    private var requestedPort = 0
    private var networkOwner: String? = null

    private val pickerState by lazy { ViewModelProvider(this)[FilePickerState::class.java] }
    private var picker: ActivityResultLauncher<Array<String>>? = null

    init {
        // Keep the old auto-numbered result slot reserved. An outstanding file
        // result from an older version must not reach the tree or save launchers.
        registerForActivityResult(OpenMultipleDocuments()) { desk.includePicked(it, null) }
    }

    private fun attachPicker(key: String): ActivityResultLauncher<Array<String>> {
        picker?.unregister()
        // OpenMultipleDocuments doesn't echo a nonce. Use a fresh registry key
        // per launch so a late delivery cannot consume the next selection.
        return activityResultRegistry.register(key, OpenMultipleDocuments()) { uris ->
            desk.includePicked(uris, pickerState.consume(key))
        }.also { picker = it }
    }
    private val importTree = registerForActivityResult(StartActivityForResult()) { result ->
        val data = result.data
        if (result.resultCode == RESULT_OK && data != null) data.data?.let {
            if (data.flags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION == 0) {
                desk.message("此位置只提供临时授权，请直接选择要导入的文件。")
                pick()
            } else desk.selectFolder(it, data.flags)
        }
    }
    private val exportTree = registerForActivityResult(StartActivityForResult()) { result ->
        val data = result.data
        if (result.resultCode == RESULT_OK && data != null) data.data?.let { desk.rememberFolder(it, data.flags) }
    }
    private val saver = registerForActivityResult(CreateDocument("application/octet-stream")) { uri ->
        val token = exportToken
        exportToken = null
        when {
            uri == null -> token?.let { desk.cancelSaveAs(it) }
            token != null -> desk.export(token, uri)
            else -> desk.message("无法确认原文件，目标文件可能不完整。请检查保存位置后重新选择。")
        }
    }
    private val permissionRequest = registerForActivityResult(RequestMultiplePermissions()) {
        val host = requestedHost ?: return@registerForActivityResult
        requestedHost = null
        val owner = networkOwner
        networkOwner = null
        val lan = desk.lanPermission(host)
        if (lan != null && checkSelfPermission(lan) != PERMISSION_GRANTED) {
            desk.message("未获局域网访问权限。请在系统设置中授权，或改用仅本机。")
        } else if (owner != null) {
            if (desk.state.value.serviceId == owner) desk.setNetwork(host, requestedPort)
        } else {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PERMISSION_GRANTED) {
                desk.message("通知已关闭，可在应用内停止共享。")
            }
            launchService(host, requestedPort)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val request = pickerState.restore(savedInstanceState?.getString("pickerKey"))
        if (request != null) attachPicker(request)
        if (savedInstanceState != null) {
            exportToken = savedInstanceState.getString("exportToken")
            requestedHost = savedInstanceState.getString("requestedHost")
            requestedPort = savedInstanceState.getInt("requestedPort")
            networkOwner = savedInstanceState.getString("networkOwner")
            pending = savedInstanceState.getStringArrayList("pending").orEmpty().map(Uri::parse)
        } else if (this is TileStartActivity) {
            lifecycleScope.launch {
                desk.state.first { it.ready || it.error != null }
                lifecycle.withResumed {
                    val state = desk.state.value
                    if (state.canStart) start(state.host, state.port)
                    else if (state.stopping) desk.message("共享正在停止，请稍后再开启。")
                }
            }
        } else if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
            receive(intent)
        }
        setContent {
            val state by desk.state.collectAsStateWithLifecycle()
            DeskScreen(state.copy(pending = pending.size), this)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("pickerKey", pickerState.key)
        outState.putString("exportToken", exportToken)
        outState.putString("requestedHost", requestedHost)
        outState.putInt("requestedPort", requestedPort)
        outState.putString("networkOwner", networkOwner)
        outState.putStringArrayList("pending", ArrayList(pending.map { it.toString() }))
        super.onSaveInstanceState(outState)
    }

    override fun onResume() {
        super.onResume()
        if (pickerState.key == null) {
            picker?.unregister()
            picker = null
        }
        desk.refresh()
    }

    override fun onDestroy() {
        picker?.unregister()
        if (isFinishing) exportToken?.let { desk.cancelSaveAs(it) }
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
    }

    private fun receive(source: Intent) {
        if (source.action != Intent.ACTION_SEND && source.action != Intent.ACTION_SEND_MULTIPLE) return
        // Only consume explicitly granted content URIs. Never dereference a
        // file:// path, absolute filename, text extra, or nested Intent.
        pending = runCatching {
            val values = when (source.action) {
                Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(source, Intent.EXTRA_STREAM, Uri::class.java))
                else -> IntentCompat.getParcelableArrayListExtra(source, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            }.ifEmpty {
                source.clipData?.let { clip -> List(clip.itemCount) { clip.getItemAt(it).uri }.filterNotNull() }.orEmpty()
            }.distinct()
            require(values.size in 1..100 && values.sumOf { it.toString().length } < 64000)
            require(values.all {
                it.scheme == "content" && checkUriPermission(it, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) == PERMISSION_GRANTED
            })
            values
        }.getOrElse {
            desk.message("无法读取分享内容。请用文件选择器导入，每次最多 100 个文件。")
            emptyList()
        }
    }

    override fun start(host: String, port: Int) {
        if (requestedHost != null) return
        if (host.isBlank()) {
            desk.message(NO_WIFI)
            desk.refresh()
            return
        }
        val missing = buildList {
            desk.lanPermission(host)?.let { add(it) }
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        }.filter { checkSelfPermission(it) != PERMISSION_GRANTED }
        if (missing.isEmpty()) launchService(host, port) else {
            requestedHost = host
            requestedPort = port
            permissionRequest.launch(missing.toTypedArray())
        }
    }

    override fun setNetwork(host: String, port: Int) {
        if (requestedHost != null) return
        val state = desk.state.value
        val lan = desk.lanPermission(host)
        if (state.running && state.serviceId != null && lan != null && checkSelfPermission(lan) != PERMISSION_GRANTED) {
            requestedHost = host
            requestedPort = port
            networkOwner = state.serviceId
            permissionRequest.launch(arrayOf(lan))
        } else desk.setNetwork(host, port)
    }

    private fun launchService(host: String, port: Int) {
        lifecycleScope.launch {
            lifecycle.withResumed {
                val owner = desk.reserveService()
                if (owner == null) {
                    desk.message("暂时无法开启共享，请稍后再试。")
                    return@withResumed
                }
                try {
                    checkNotNull(startForegroundService(Intent(this@MainActivity, TransferService::class.java)
                        .putExtra("serviceId", owner).putExtra("host", host).putExtra("port", port)))
                } catch (_: RuntimeException) {
                    desk.stop(owner, release = true)
                    desk.message("系统未允许开启共享，请在应用前台重试。")
                }
            }
        }
    }

    override fun stop(owner: String?) { desk.stop(owner) }
    override fun stopNow(owner: String?) { desk.stop(owner, immediate = true) }
    override fun setPassword(password: String) = desk.setPassword(password)
    override fun setVisitorChat(enabled: Boolean) = desk.setVisitorChat(enabled)
    override fun sendMessage(submission: MessageSubmission) = desk.sendMessage(submission)
    override fun refreshMessages() = desk.refreshMessages()
    override fun setLimits(totalMB: Int, fileMB: Int) = desk.setLimits(totalMB, fileMB)
    override fun cancel(owner: String, id: String) = desk.cancel(owner, id)
    override fun cancelImport(id: String) = desk.cancelImport(id)
    override fun refresh() = desk.refresh()
    override fun pick() {
        val state = desk.state.value
        val request = if (state.canImport) pickerState.begin(state.importTarget) else null
        if (request == null) {
            desk.message("暂时无法导入文件，请稍后再试。")
            return
        }
        runCatching { attachPicker(request).launch(arrayOf("*/*")) }.onFailure {
            pickerState.consume(request)
            picker?.unregister()
            picker = null
            desk.message("无法打开文件选择器。")
        }
    }
    private fun chooseTree(writable: Boolean) {
        if (desk.state.value.storageBusy) return
        val request = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                Intent.FLAG_GRANT_PREFIX_URI_PERMISSION,
        )
        if (writable) request.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        runCatching { (if (writable) exportTree else importTree).launch(request) }
            .onFailure {
                desk.message(if (writable) "无法打开文件夹选择器，请在文件详情中选择“另存为”。"
                    else "无法打开文件夹选择器，请改用“选择文件”。")
            }
    }
    override fun pickFolder() = chooseTree(false)
    override fun chooseExportFolder() = chooseTree(true)
    override fun forgetExportFolder() = desk.forgetExportFolder()
    override fun exportToFolder(names: List<String>) = desk.exportToFolder(names)
    override fun dismissPendingExports() = desk.dismissPendingExports()
    override fun importSelected(ids: List<String>) = desk.importSelected(ids)
    override fun dismissFolder() = desk.dismissFolder()
    override fun export(name: String) {
        if (exportToken != null || desk.state.value.storageBusy) {
            desk.message("正在处理文件，请稍后再试。")
            return
        }
        val token = desk.selectSaveAs(name)
        if (token == null) {
            desk.message("暂时无法另存为，请刷新收件箱后重试。")
            return
        }
        exportToken = token
        runCatching { saver.launch(name.substringAfterLast('/')) }.onFailure {
            exportToken = null
            desk.cancelSaveAs(token)
            desk.message("无法选择保存位置。")
        }
    }
    override fun remove(id: String) = desk.remove(id)
    override fun toggle(id: String, enabled: Boolean) = desk.toggle(id, enabled)
    override fun rename(id: String, name: String) = desk.rename(id, name)
    override fun shareIncoming(name: String) = desk.shareIncoming(name)
    override fun link(id: String) = desk.link(id)
    override fun dismissLink() = desk.dismissLink()
    override fun acceptShare() {
        desk.include(pending)
        rejectShare()
    }
    override fun rejectShare() { pending = emptyList() }
    override fun clearMessage() = desk.message(null)
}
