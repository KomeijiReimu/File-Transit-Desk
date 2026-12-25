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
import androidx.activity.result.contract.ActivityResultContracts.*
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.IntentCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

// A non-exported Activity gives a tile tap a visible, permission-aware launch
// path. An external SEND intent must never be able to start a listener.
class TileStartActivity : MainActivity()

open class MainActivity : ComponentActivity(), DeskActions {
    private val desk get() = (application as DeskApplication).desk
    private var pending by mutableStateOf<List<Uri>>(emptyList())
    private var exportName: String? = null
    private var requestedHost: String? = null
    private var requestedPort = 0

    private val picker = registerForActivityResult(OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) desk.include(uris.distinct())
    }
    private val saver = registerForActivityResult(CreateDocument("application/octet-stream")) { uri ->
        val name = exportName
        exportName = null
        if (uri != null && name != null) desk.export(name, uri)
    }
    private val permissionRequest = registerForActivityResult(RequestMultiplePermissions()) {
        val host = requestedHost ?: return@registerForActivityResult
        requestedHost = null
        val lan = desk.lanPermission(host)
        if (lan != null && checkSelfPermission(lan) != PERMISSION_GRANTED) {
            desk.message("未获局域网访问权限。请在系统设置中授权，或改用仅本机。")
        } else {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PERMISSION_GRANTED) {
                desk.message("通知已关闭，可在应用内停止传输。")
            }
            launchService(host, requestedPort)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState != null) {
            exportName = savedInstanceState.getString("exportName")
            requestedHost = savedInstanceState.getString("requestedHost")
            requestedPort = savedInstanceState.getInt("requestedPort")
            pending = savedInstanceState.getStringArrayList("pending").orEmpty().map(Uri::parse)
        } else if (this is TileStartActivity) {
            lifecycleScope.launch {
                desk.state.first { it.ready || it.error != null }
                lifecycle.withResumed {
                    val state = desk.state.value
                    if (state.canStart) start(state.host, state.port)
                    else if (state.stopping) desk.message("服务正在停止，请稍后再启动。")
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
        outState.putString("exportName", exportName)
        outState.putString("requestedHost", requestedHost)
        outState.putInt("requestedPort", requestedPort)
        outState.putStringArrayList("pending", ArrayList(pending.map { it.toString() }))
        super.onSaveInstanceState(outState)
    }

    override fun onResume() {
        super.onResume()
        desk.refresh()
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

    private fun launchService(host: String, port: Int) {
        lifecycleScope.launch {
            lifecycle.withResumed {
                val owner = desk.reserveService()
                if (owner == null) {
                    desk.message("暂时无法启动，请查看当前服务状态。")
                    return@withResumed
                }
                try {
                    checkNotNull(startForegroundService(Intent(this@MainActivity, TransferService::class.java)
                        .putExtra("serviceId", owner).putExtra("host", host).putExtra("port", port)))
                } catch (_: RuntimeException) {
                    desk.stop(owner, release = true)
                    desk.message("系统未允许启动传输服务，请在应用前台重试。")
                }
            }
        }
    }

    override fun stop(owner: String?) { desk.stop(owner) }
    override fun cancel(owner: String, id: String) = desk.cancel(owner, id)
    override fun refresh() = desk.refresh()
    override fun pick() {
        runCatching { picker.launch(arrayOf("*/*")) }.onFailure { desk.message("无法打开文件选择器。") }
    }
    override fun export(name: String) {
        exportName = name
        runCatching { saver.launch(name.substringAfterLast('/')) }.onFailure { desk.message("无法选择保存位置。") }
    }
    override fun remove(id: String) = desk.remove(id)
    override fun link(id: String) = desk.link(id)
    override fun dismissLink() = desk.dismissLink()
    override fun acceptShare() {
        desk.include(pending)
        rejectShare()
    }
    override fun rejectShare() { pending = emptyList() }
    override fun clearMessage() = desk.message(null)
}
