package desk.transit

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal const val Loopback = "127.0.0.1"

// Desk.link also uses the first advertised origin. Never encode a stale listener
// or an address that is no longer on a Wi-Fi interface. Loopback is copy-only.
internal val DeskState.currentAddress: String?
    get() {
        if (!ready || !running || starting || stopping || host.isBlank() || port !in 1..65535) return null
        if (host != Loopback && (networkHint != null || host !in interfaces)) return null
        val authority = if (':' in host) "[$host]:$port" else "$host:$port"
        return addresses.firstOrNull()?.takeIf { value ->
            val origin = value.trimEnd('/')
            origin == "http://$authority" || origin == "https://$authority"
        }
    }

internal val DeskState.canLink: Boolean
    get() = !busy && !importing && currentAddress != null

private typealias SheetContent = @Composable () -> Unit

// A dialog owns a separate composition. Keep the timeout and entrance animation
// with the original notice, not with whichever window currently displays it.
@Composable
private fun rememberDeskNotice(host: SnackbarHostState): DeskNotice {
    val data = host.currentSnackbarData
    val accessibility = LocalAccessibilityManager.current
    val motion = LocalField.current.motion
    val notice = remember(data) { DeskNotice(data, motion) }
    LaunchedEffect(notice) {
        if (data == null) return@LaunchedEffect
        if (motion) launch { notice.opacity.animateTo(1f, tween(150, easing = FlowEase)) }
        val duration = when (data.visuals.duration) {
            SnackbarDuration.Short -> 4_000L
            SnackbarDuration.Long -> 10_000L
            SnackbarDuration.Indefinite -> return@LaunchedEffect
        }
        val timeout = accessibility?.calculateRecommendedTimeoutMillis(
            originalTimeoutMillis = duration, containsIcons = true, containsText = true,
            containsControls = data.visuals.actionLabel != null || data.visuals.withDismissAction,
        ) ?: duration
        delay(timeout)
        data.dismiss()
    }
    return notice
}

@Composable
fun DeskScreen(state: DeskState, actions: DeskActions) {
    DeskTheme { appearance, applyAppearance ->
        val context = LocalContext.current
        val messages = remember { SnackbarHostState() }
        val notice = rememberDeskNotice(messages)
        val scope = rememberCoroutineScope()
        var settings by rememberSaveable { mutableStateOf<SettingsPage?>(null) }
        var addFiles by remember { mutableStateOf(false) }
        var exportFiles by remember { mutableStateOf(false) }
        var reviewExports by remember(state.pendingExports.isNotEmpty()) { mutableStateOf(false) }
        var tab by rememberSaveable { mutableStateOf(Folder.Files) }
        var selection by remember { mutableStateOf<FileSelection?>(null) }
        // A confirmation from an earlier listener must never control its replacement.
        val owner = state.serviceId
        var stopping by remember(owner, state.ready) { mutableStateOf(false) }
        var cancelId by remember(owner, state.ready) { mutableStateOf<String?>(null) }
        val openSettings = { settings = SettingsPage.Home }
        val connection: @Composable () -> Unit = {
            ConnectionCard(state, actions, network = { settings = SettingsPage.Network },
                stop = {
                    if (state.active > 0 || state.importProgress?.canCancel == true) stopping = true else actions.stop(owner)
                },
                copy = { value ->
                    val copied = copyLink(context, value)
                    scope.launch {
                        messages.currentSnackbarData?.dismiss()
                        messages.showSnackbar(when {
                            !copied -> "复制失败，请重试。"
                            state.host == Loopback -> "已复制本机地址"
                            else -> "已复制共享链接"
                        })
                    }
                },
            )
        }
        val cabinet: @Composable (Boolean) -> Unit = { stacked ->
            Cabinet(state, actions, tab, selectTab = { tab = it }, selectFile = { selection = it },
                add = { addFiles = true }, export = {
                    if (state.exportFolder == null || state.exportFolderIssue != null) settings = SettingsPage.Storage
                    else exportFiles = true
                }, reviewExports = { reviewExports = true }, cancel = { cancelId = it }, stacked = stacked) {
                DeskHeader(openSettings)
                connection()
                Spacer(Modifier.height(16.dp))
            }
        }
        LaunchedEffect(state.message) {
            val text = state.message ?: return@LaunchedEffect
            messages.showSnackbar(text, actionLabel = "关闭", duration = SnackbarDuration.Short)
            actions.clearMessage()
        }
        val upload = state.transfers.firstOrNull { it.id == cancelId && it.canCancel }
        val link = state.link
        val page = settings
        val file = selection
        // A single priority decision controls both the foreground dialog and its message slot.
        val sheet: SheetContent? = when {
            state.pending > 0 -> (@Composable {
                ImportSheet(state, actions) {
                    tab = Folder.Files
                    selection = null
                    settings = null
                    actions.acceptShare()
                }
            })
            owner != null && upload != null -> (@Composable {
                DeskSheet("取消上传？", dismiss = { cancelId = null }) {
                    if (upload.fileName.isNotBlank()) Hint(upload.fileName)
                    Hint("将尝试停止上传。未完成的文件需要重新上传。")
                    DeskButton("取消上传", Modifier.fillMaxWidth(), style = ButtonStyle.Destructive,
                        enabled = state.canCancelUploads) {
                        cancelId = null
                        actions.cancel(owner, upload.id)
                    }
                    DeskButton("继续上传", Modifier.fillMaxWidth(), style = ButtonStyle.Quiet) { cancelId = null }
                }
            })
            stopping && state.ready && state.running && !state.stopping -> (@Composable {
                DeskSheet("停止共享？", dismiss = { stopping = false }) {
                    val copying = state.importProgress?.canCancel == true
                    if (copying) Hint("停止共享时会尝试取消当前导入。")
                    if (state.active > 0) {
                        Hint("立即停止会中断 ${state.active} 项传输。")
                        DeskButton("等待传输完成", Modifier.fillMaxWidth(), enabled = !state.busy) {
                            stopping = false
                            tab = Folder.Transfers
                            actions.stop(owner)
                        }
                    } else if (!copying && !state.importing) Hint("当前没有进行中的传输。")
                    DeskButton("立即停止", Modifier.fillMaxWidth(), style = ButtonStyle.Warning, enabled = !state.busy) {
                        stopping = false
                        actions.stopNow(owner)
                    }
                }
            })
            link != null && state.running && !state.stopping -> (@Composable {
                key(link) { TemporaryLink(link, state, actions::dismissLink) }
            })
            state.importFolder != null -> (@Composable { ImportSelection(state, actions) })
            addFiles -> (@Composable { AddFiles(state, actions) { addFiles = false } })
            exportFiles -> (@Composable { ExportSelection(state, actions) { exportFiles = false } })
            reviewExports -> (@Composable {
                PendingExports(state, actions, dismiss = { reviewExports = false }, settings = {
                    reviewExports = false
                    settings = SettingsPage.Storage
                })
            })
            page != null -> (@Composable { SettingsSheet(page, state, actions, appearance, applyAppearance) { settings = it } })
            file != null -> (@Composable {
                FileSheet(file, state, actions, publish = {
                    selection = null
                    tab = Folder.Files
                    actions.shareIncoming(it)
                }, dismiss = { selection = null })
            })
            else -> null
        }
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
            Atmosphere()
            // Measure the live message first. Only the remaining safe area belongs to the scroll panes.
            Column(Modifier.fillMaxSize().safeDrawingPadding(), horizontalAlignment = Alignment.CenterHorizontally) {
                BoxWithConstraints(
                    Modifier.weight(1f).fillMaxWidth().testTag("desk-viewport").clipToBounds().padding(horizontal = 13.dp),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    if (maxWidth > 660.dp && LocalDensity.current.fontScale <= 1.45f) {
                        val beaconWidth = (minOf(maxWidth, 1160.dp) * .38f).coerceAtLeast(282.dp)
                        // A fixed header could consume the remaining height above a landscape keyboard.
                        val scrollHeader = maxHeight < 160.dp
                        Column(Modifier.widthIn(max = 1160.dp).fillMaxSize()) {
                            if (!scrollHeader) DeskHeader(openSettings)
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                                Column(Modifier.width(beaconWidth)
                                    .verticalScroll(rememberScrollState()).padding(bottom = 28.dp)) {
                                    if (scrollHeader) DeskHeader(openSettings)
                                    connection()
                                }
                                Box(Modifier.weight(1f)) { cabinet(false) }
                            }
                        }
                    } else {
                        Box(Modifier.widthIn(max = 442.dp).fillMaxSize()) {
                            cabinet(true)
                        }
                    }
                }
                DeskNoticeHost(if (sheet == null) notice else null, "desk-snackbar")
            }
        }
        if (sheet != null) {
            CompositionLocalProvider(LocalSheetNotice provides notice) { sheet() }
        }
    }
}

@Composable
private fun DeskHeader(settings: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 1.dp, vertical = 16.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Image(painterResource(R.drawable.desk_badge), null,
            Modifier.size(37.dp).shadow(8.dp, FieldShape, clip = false, ambientColor = Indigo, spotColor = Indigo))
        Text("文件传输台", Modifier.weight(1f).padding(horizontal = 10.dp).semantics { heading() },
            style = MaterialTheme.typography.titleLarge)
        DeskButton("设置", Modifier.testTag("visitor-settings"), Symbol.Settings, ButtonStyle.Glass, onClick = settings)
    }
}

@Composable
private fun ConnectionCard(
    state: DeskState, actions: DeskActions, network: () -> Unit, stop: () -> Unit, copy: (String) -> Unit,
) {
    val field = LocalField.current
    val colors = field.colors
    val sharing = state.ready && state.running && !state.stopping
    val address = state.currentAddress
    val local = state.host == Loopback
    val status = when {
        state.starting -> "正在开启"
        state.stopUnconfirmed || state.retrying -> "正在重试"
        state.stopping -> "正在停止"
        !state.ready -> if (state.error == null) "正在准备" else "未就绪"
        sharing -> "共享中"
        state.networkHint != null -> "未连接"
        else -> "未开启"
    }
    val signal = if (sharing) colors.primary else colors.onSurfaceVariant
    Column(Modifier.fillMaxWidth().pane(field).drawWithCache {
        val blue = halo(field.beam.copy(alpha = .26f), Offset(size.width * .08f, size.height * .18f), size.width * .71f)
        val violet = halo(field.haze.copy(alpha = .32f), Offset(size.width * 1.05f, size.height * .6f), size.width * .75f)
        onDrawBehind { if (!field.solid) { drawRect(blue); drawRect(violet) } }
    }.padding(17.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("局域网共享", Modifier.weight(1f).padding(end = 6.dp).semantics { heading() },
                style = MaterialTheme.typography.titleMedium)
            Row(Modifier.background(field.textured, CircleShape).border(1.dp, field.rim, CircleShape)
                .padding(horizontal = 11.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(7.dp).background(signal, CircleShape))
                Text(status, Modifier.padding(start = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = signal, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium)
            }
        }
        ConnectionScene(address.takeUnless { local })
        val title = when {
            state.stopUnconfirmed || state.retrying -> "共享可能仍在运行"
            state.waitingForTransfers -> "正在等待传输完成"
            state.stopping -> "正在停止共享"
            !state.ready -> if (state.error == null) "正在准备共享" else "无法读取共享状态"
            state.starting -> "正在开启共享"
            sharing && address == null -> "共享地址暂不可用"
            local -> if (sharing) "仅本机可访问" else "开启后仅本机可访问"
            address != null -> "同一网络下扫码连接"
            state.networkHint != null -> "局域网不可用"
            else -> "和附近的设备传文件"
        }
        Text(title, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        if (address != null) {
            if (local) {
                val hint = when {
                    state.active > 0 -> "传输完成后，可在网络设置中选择 Wi-Fi 地址。"
                    state.interfaces.none { it != Loopback } -> "要连接其他设备，请先连接 Wi-Fi，再更改网络设置。"
                    else -> "要连接其他设备，请在网络设置中选择 Wi-Fi 地址。"
                }
                Text(hint, Modifier.padding(top = 5.dp), style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            BoxWithConstraints(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                if (local && (maxWidth < 300.dp || LocalDensity.current.fontScale > 1.15f)) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        CopyAddress(address, local, copy)
                        DeskButton("网络设置", icon = Symbol.Wifi, style = ButtonStyle.Quiet, onClick = network)
                    }
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CopyAddress(address, local, copy, Modifier.weight(1f, fill = false))
                        if (local) DeskButton("网络设置", icon = Symbol.Wifi, style = ButtonStyle.Quiet, onClick = network)
                    }
                }
            }
            Spacer(Modifier.height(5.dp))
        } else {
            val hint = when {
                state.retrying && state.importProgress?.canCancel == true -> "停止共享时会尝试取消当前导入。"
                state.draining && state.active > 0 -> "还有 ${state.active} 项传输未结束。"
                state.stopping || !state.ready || state.starting -> null
                state.networkHint != null -> state.networkHint
                sharing -> "请刷新地址，或在网络设置中重新选择。"
                local -> "要连接其他设备，请在网络设置中选择 Wi-Fi 地址。"
                state.passwordRequired -> "开启共享后，同一网络中的设备需输入访问密码才能访问。"
                else -> "开启后，同一网络中的设备无需密码即可收发文件。"
            }
            if (hint != null) Text(hint, Modifier.padding(top = 5.dp), style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
            if (state.ready && !state.stopping && !state.starting && (local || sharing || state.networkHint != null)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    DeskButton("网络设置", icon = Symbol.Wifi, style = ButtonStyle.Quiet, onClick = network)
                    Tool("刷新地址和文件列表", Symbol.Refresh, !state.busy, onClick = actions::refresh)
                }
            } else Spacer(Modifier.height(14.dp))
        }
        state.error?.let { error ->
            Row(Modifier.fillMaxWidth().padding(bottom = 10.dp).background(colors.errorContainer, FieldShape),
                verticalAlignment = Alignment.CenterVertically) {
                Text(error, Modifier.weight(1f).padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodyMedium, color = colors.error)
                Tool("刷新", Symbol.Refresh, !state.busy, colors.error, actions::refresh)
            }
        }
        when {
            state.waitingForTransfers -> DeskButton("立即停止", Modifier.fillMaxWidth(), Symbol.Stop,
                ButtonStyle.Stop, enabled = !state.busy && state.serviceId != null) { actions.stopNow(state.serviceId) }
            state.stopping -> DeskButton(if (state.stopUnconfirmed) "等待确认" else "正在停止",
                Modifier.fillMaxWidth(), Symbol.Stop, ButtonStyle.Stop, enabled = false) {}
            state.retrying -> DeskButton("停止共享", Modifier.fillMaxWidth(), Symbol.Stop, ButtonStyle.Stop,
                enabled = !state.busy) { actions.stop(state.serviceId) }
            sharing -> DeskButton("停止共享", Modifier.fillMaxWidth(), Symbol.Stop, ButtonStyle.Stop,
                enabled = !state.busy, onClick = stop)
            else -> DeskButton("开启共享", Modifier.fillMaxWidth(), Symbol.Power, enabled = state.canStart) {
                actions.start(state.host, state.port)
            }
        }
    }
}

@Composable
private fun CopyAddress(address: String, local: Boolean, copy: (String) -> Unit, modifier: Modifier = Modifier) {
    val color = MaterialTheme.colorScheme.primary
    Row(modifier.testTag("copy-address").clip(FieldShape)
        .clickable(role = Role.Button, onClickLabel = if (local) "复制本机地址" else "复制共享链接") { copy(address) }
        .heightIn(min = 48.dp).padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(address.removePrefix("http://").removePrefix("https://").trimEnd('/'),
            Modifier.weight(1f, fill = false), color = color,
            style = MaterialTheme.typography.titleSmall, textAlign = TextAlign.Center)
        Glyph(Symbol.Copy, color, 16.dp)
    }
}

@Composable
private fun ImportSheet(state: DeskState, actions: DeskActions, accept: () -> Unit) {
    DeskSheet("导入其他应用分享的 ${state.pending} 个文件？", dismiss = actions::rejectShare) {
        Hint(when {
            state.stopping -> "共享停止后即可导入。"
            state.importing -> "正在导入其他文件，请稍候。"
            state.busy || state.storageBusy -> "正在处理其他操作，请稍后再导入。"
            else -> "文件会复制到应用内。${state.copyAccessHint}"
        })
        state.error?.let { Hint(it, error = true) }
        DeskButton("确认导入", Modifier.fillMaxWidth(), enabled = state.canImport, onClick = accept)
        DeskButton("不导入", Modifier.fillMaxWidth(), style = ButtonStyle.Quiet, onClick = actions::rejectShare)
    }
}

@Composable
private fun TemporaryLink(link: String, state: DeskState, dismiss: () -> Unit) {
    val context = LocalContext.current
    val address = state.currentAddress
    val current = address != null && link.startsWith(address.trimEnd('/') + "/")
    var copied by remember { mutableStateOf<Boolean?>(null) }
    DeskSheet("临时链接", dismiss = dismiss, secure = true) {
        if (!current) {
            Hint("共享地址已不可用。请检查网络设置后重新生成链接。", error = true)
            DeskButton("返回", Modifier.fillMaxWidth(), onClick = dismiss)
            return@DeskSheet
        }
        if (state.host == Loopback) {
            Hint("此链接仅限本机访问。要发送给其他设备，请在网络设置中选择 Wi-Fi 地址后重新生成链接。")
        } else {
            QrTile(link, "临时链接二维码", Modifier.align(Alignment.CenterHorizontally)
                .widthIn(max = 256.dp).fillMaxWidth().aspectRatio(1f))
            Hint("请只把二维码或链接发给信任的人。")
        }
        if (copied == false) Hint("复制失败，请重试。", error = true)
        DeskButton(if (copied == true) "已复制" else "复制链接", Modifier.fillMaxWidth()
            .semantics { liveRegion = LiveRegionMode.Polite }, Symbol.Copy) { copied = copyLink(context, link) }
    }
}

private fun copyLink(context: Context, value: String): Boolean = runCatching {
    val clip = ClipData.newPlainText("共享链接", value)
    clip.description.extras = PersistableBundle().apply {
        val sensitive = if (Build.VERSION.SDK_INT >= 33) ClipDescription.EXTRA_IS_SENSITIVE else "android.content.extra.IS_SENSITIVE"
        putBoolean(sensitive, true)
    }
    checkNotNull(context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(clip)
}.isSuccess
