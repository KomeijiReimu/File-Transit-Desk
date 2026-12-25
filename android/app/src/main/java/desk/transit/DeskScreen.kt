package desk.transit

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import android.os.PersistableBundle
import android.text.format.Formatter
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import androidx.core.view.WindowCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val LocalHost = "127.0.0.1"

private val Day = lightColorScheme(
    primary = Color(0xFF384DC7), onPrimary = Color.White,
    primaryContainer = Color(0xFFDFE6FF), onPrimaryContainer = Color(0xFF263B9A),
    secondary = Color(0xFF6742C0), background = Color(0xFFEEF3FF),
    surface = Color(0xFFFCFDFF), onSurface = Color(0xFF171E42),
    onSurfaceVariant = Color(0xFF515D80), outlineVariant = Color.White,
    error = Color(0xFFA62049), errorContainer = Color(0xFFFFE5ED),
)

private val Night = darkColorScheme(
    primary = Color(0xFFB4C4FF), onPrimary = Color(0xFF122464),
    primaryContainer = Color(0xFF323E76), onPrimaryContainer = Color(0xFFDEE6FF),
    secondary = Color(0xFFD1B6FF), background = Color(0xFF0B1024),
    surface = Color(0xFF1A2140), onSurface = Color(0xFFF2F5FF),
    onSurfaceVariant = Color(0xFFB8C2E3), outlineVariant = Color(0x4DAFC0FF),
    error = Color(0xFFFFB4C8), errorContainer = Color(0xFF541F37),
)

@Composable
fun DeskScreen(state: DeskState, actions: DeskActions) {
    val context = LocalContext.current
    val prefs = remember(context) { context.getSharedPreferences("desk.appearance", Context.MODE_PRIVATE) }
    var preference by remember(prefs) {
        mutableStateOf(if (prefs.contains("dark")) prefs.getBoolean("dark", false) else null)
    }
    val dark = preference ?: isSystemInDarkTheme()
    LaunchedEffect(context, dark) {
        val window = (context as? Activity)?.window ?: return@LaunchedEffect
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }
    MaterialTheme(colorScheme = if (dark) Night else Day) {
        val colors = MaterialTheme.colorScheme
        Box(
            Modifier.fillMaxSize().background(colors.background).drawWithCache {
                val blue = Brush.radialGradient(
                    listOf(Color(0x504F88FF), Color.Transparent),
                    center = Offset(size.width * .04f, 0f), radius = size.maxDimension * .58f,
                )
                val violet = Brush.radialGradient(
                    listOf(Color(0x529069FF), Color.Transparent),
                    center = Offset(size.width, size.height * .45f), radius = size.maxDimension * .62f,
                )
                onDrawBehind { drawRect(blue); drawRect(violet) }
            }.safeDrawingPadding(),
            contentAlignment = Alignment.TopCenter,
        ) {
            Column(Modifier.widthIn(max = 720.dp).fillMaxSize().padding(horizontal = 16.dp)) {
                DeskHeader(dark, state, actions::refresh) {
                    preference = !dark
                    prefs.edit().putBoolean("dark", !dark).apply()
                }
                DeskContent(state, actions)
            }
            val messages = remember { SnackbarHostState() }
            LaunchedEffect(state.message) {
                val text = state.message ?: return@LaunchedEffect
                messages.showSnackbar(text, actionLabel = "关闭", duration = SnackbarDuration.Short)
                actions.clearMessage()
            }
            SnackbarHost(messages, Modifier.align(Alignment.BottomCenter))
        }
    }
}

@Composable
private fun DeskHeader(dark: Boolean, state: DeskState, refresh: () -> Unit, toggle: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(
            painterResource(R.drawable.ic_transfer), contentDescription = null, tint = Color.White,
            modifier = Modifier.size(42.dp).background(
                Brush.linearGradient(listOf(Color(0xFF3878F8), Color(0xFF7843D9))),
                RoundedCornerShape(14.dp),
            ).padding(7.dp),
        )
        Text(
            "文件传输台", Modifier.weight(1f).padding(start = 10.dp), color = colors.onSurface,
            fontSize = 21.sp, fontWeight = FontWeight.Bold,
        )
        Glass(radius = 26) {
            Row {
                IconButton(
                    onClick = refresh, enabled = !state.busy && !state.stopping,
                    modifier = Modifier.semantics { contentDescription = "刷新地址和文件列表" },
                ) {
                    if (state.busy) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    } else {
                        val tint = colors.onSurface.copy(alpha = if (state.stopping) .38f else 1f)
                        Canvas(Modifier.size(22.dp)) {
                            val u = size.width / 24f
                            val tip = Offset(18 * u, 6 * u)
                            drawArc(tint, 0f, 315f, false, Offset(3.5f * u, 3.5f * u),
                                Size(17 * u, 17 * u), style = Stroke(2 * u, cap = StrokeCap.Round))
                            drawLine(tint, Offset(12 * u, 6 * u), tip, 2 * u, StrokeCap.Round)
                            drawLine(tint, Offset(18 * u, u), tip, 2 * u, StrokeCap.Round)
                        }
                    }
                }
                IconButton(
                    onClick = toggle,
                    modifier = Modifier.semantics { contentDescription = if (dark) "切换到浅色" else "切换到深色" },
                ) {
                    Canvas(Modifier.size(20.dp)) {
                        drawCircle(colors.onSurface, style = Stroke(1.8.dp.toPx()))
                        drawArc(colors.onSurface, if (dark) 90f else -90f, 180f, true)
                    }
                }
            }
        }
    }
}

@Composable
private fun Glass(radius: Int = 22, content: @Composable BoxScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(radius.dp)
    val fill = Brush.linearGradient(listOf(colors.surface.copy(alpha = .91f), colors.surface.copy(alpha = .55f)))
    val rim = Brush.linearGradient(listOf(colors.outlineVariant, colors.primary.copy(alpha = .12f)))
    Box(Modifier.clip(shape).background(fill).border(1.dp, rim, shape), content = content)
}

@Composable
private fun DeskContent(state: DeskState, actions: DeskActions) {
    val hosts = remember(state.interfaces) {
        (listOf(LocalHost) + state.interfaces).filterNot { it.isBlank() || it == "0.0.0.0" || it == "::" }.distinct()
    }
    var host by rememberSaveable(state.host) { mutableStateOf(state.host.ifBlank { LocalHost }) }
    var port by rememberSaveable(state.port) { mutableStateOf(state.port) }
    var inbox by rememberSaveable { mutableStateOf(false) }
    var editing by rememberSaveable(state.running, state.pending) { mutableStateOf(false) }
    var removeId by rememberSaveable(state.running, state.pending) { mutableStateOf<String?>(null) }
    val owner = state.serviceId
    var cancelId by remember(owner) { mutableStateOf<String?>(null) }
    val idle = state.ready && !state.busy && !state.stopping
    val serving = state.running || state.stopping
    val canEdit = idle && !serving
    val currentHost = if (serving) state.host else host
    val local = currentHost == LocalHost || currentHost == "::1"

    LazyColumn(
        Modifier.fillMaxSize(), contentPadding = PaddingValues(top = 6.dp, bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "service") {
            ServiceCard(
                state, currentHost, if (serving) state.port else port, local, host in hosts,
                edit = { editing = true }, start = { actions.start(host, port) }, stop = { actions.stop(state.serviceId) },
                pick = { inbox = false; actions.pick() },
                receive = { inbox = true; actions.link("inbox") },
            )
        }
        if (serving && state.transfers.isNotEmpty()) {
            item(key = "transfers") {
                Text("当前传输", Modifier.padding(start = 6.dp, top = 4.dp).semantics { heading() },
                    color = MaterialTheme.colorScheme.onSurface, fontWeight = FontWeight.SemiBold)
            }
            items(state.transfers, key = { "transfer:$owner:${it.id}" }) { transfer ->
                TransferRow(transfer, enabled = state.canCancelUploads) { cancelId = transfer.id }
            }
        }
        item(key = "folders") { FolderTabs(inbox, state.files.size, state.incoming.size) { inbox = it } }
        if (state.ready) {
            val empty = if (inbox) state.incoming.isEmpty() else state.files.isEmpty()
            item(key = "hint") { FolderHint(inbox, serving, empty) }
            if (inbox) {
                items(state.incoming, key = { "in:$it" }) { name ->
                    FileRow(name, "导出", idle) { actions.export(name) }
                }
            } else {
                items(state.files, key = { "file:${it.id}" }) { file ->
                    if (serving) {
                        FileRow(file.name, "生成下载链接", idle && state.running) { actions.link(file.id) }
                    } else {
                        FileRow(file.name, "移除", canEdit) { removeId = file.id }
                    }
                }
            }
        }
    }

    val link = state.link
    val removal = removeId?.let { id -> state.files.firstOrNull { it.id == id } }
    val upload = state.transfers.firstOrNull { it.id == cancelId && it.canCancel }
    when {
        owner != null && upload != null && serving -> AlertDialog(
            onDismissRequest = { cancelId = null },
            title = { Text("取消上传？") },
            text = { Text("取消后，发送方需要重新上传“${upload.fileName.ifBlank { "未命名文件" }}”。", Modifier.verticalScroll(rememberScrollState())) },
            confirmButton = {
                TextButton(onClick = { cancelId = null; actions.cancel(owner, upload.id) }, enabled = state.canCancelUploads) {
                    Text("取消上传", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { cancelId = null }) { Text("继续上传") } },
        )
        state.pending > 0 -> SharePrompt(state, actions) { inbox = false; actions.acceptShare() }
        link != null && state.running && !state.stopping -> key(link) {
            LinkDialog(link, local, actions::dismissLink)
        }
        editing && !serving -> NetworkDialog(hosts, host, port, state.busy, actions::refresh,
            dismiss = { editing = false },
            apply = { ip, number -> host = ip; port = number; editing = false },
        )
        removal != null && !serving -> AlertDialog(
            onDismissRequest = { removeId = null },
            title = { Text("移除文件？") },
            text = { Text("将删除应用内的“${removal.name}”副本，不影响原文件。", Modifier.verticalScroll(rememberScrollState())) },
            confirmButton = {
                TextButton(onClick = { removeId = null; actions.remove(removal.id) }, enabled = canEdit) {
                    Text("移除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { removeId = null }) { Text("取消") } },
        )
    }
}

@Composable
private fun ServiceCard(
    state: DeskState, host: String, port: Int, local: Boolean, available: Boolean,
    edit: () -> Unit, start: () -> Unit, stop: () -> Unit, pick: () -> Unit, receive: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val serving = state.running || state.stopping
    val enabled = state.ready && !state.busy && !state.stopping
    val valid = available && port in 1..65535
    val status = when {
        state.starting -> "正在启动"
        state.stopping -> "正在停止"
        state.running -> "服务运行中"
        !state.ready -> if (state.error == null) "正在准备" else "服务未就绪"
        else -> "服务已停止"
    }
    val signal by animateColorAsState(
        when {
            state.stopping -> colors.secondary
            state.running -> colors.primary
            else -> colors.onSurfaceVariant.copy(alpha = .65f)
        }, label = "服务状态",
    )
    Glass(radius = 28) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(22.dp).background(signal.copy(alpha = .15f), CircleShape), Alignment.Center) {
                    Box(Modifier.size(10.dp).background(signal, CircleShape))
                }
                Text(
                    status, Modifier.weight(1f).padding(start = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = colors.onSurface, fontWeight = FontWeight.Bold, fontSize = 19.sp,
                )
                if (serving) {
                    Text(if (state.active > 0) "${state.active} 项传输中" else "暂无传输",
                        color = colors.primary, style = MaterialTheme.typography.labelLarge)
                } else {
                    TextButton(onClick = edit, enabled = enabled) { Text("网络设置") }
                }
            }
            if (state.ready || serving) {
                val ip = if (':' in host) "[$host]" else host
                val addresses = if (serving && state.addresses.isNotEmpty()) state.addresses else listOf("$ip:$port")
                Text(
                    addresses.joinToString("\n"), color = colors.onSurface, fontFamily = FontFamily.Monospace,
                    fontSize = 16.sp, lineHeight = 23.sp, fontWeight = FontWeight.Medium,
                )
                val hint = when {
                    !serving && !available -> "此 IP 地址已不可用，请在网络设置中重新选择。"
                    !serving && !valid -> "请在网络设置中输入有效端口。"
                    local -> "仅限本机，其他设备无法访问。"
                    else -> "请在可信的局域网内使用。"
                }
                Text(hint, color = if (!serving && !valid) colors.error else colors.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium)
            }
            state.error?.let { error ->
                Text(
                    error, Modifier.fillMaxWidth().background(colors.errorContainer, RoundedCornerShape(14.dp))
                        .padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = colors.error, style = MaterialTheme.typography.bodyMedium,
                )
            }
            Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                val primary = ButtonDefaults.buttonColors()
                val secondary = ButtonDefaults.filledTonalButtonColors(
                    containerColor = colors.primaryContainer, contentColor = colors.onPrimaryContainer,
                )
                val button = Modifier.weight(1f).heightIn(min = 48.dp)
                val padding = PaddingValues(horizontal = 8.dp, vertical = 12.dp)
                Button(
                    onClick = if (serving) stop else start, modifier = button, contentPadding = padding,
                    enabled = if (serving) !state.stopping && !state.busy else enabled && valid,
                    colors = if (serving) secondary else primary,
                ) { Text(if (serving) "停止服务" else "启动服务") }
                Button(
                    onClick = if (serving) receive else pick, modifier = button, contentPadding = padding,
                    enabled = enabled, colors = if (serving) primary else secondary,
                ) { Text(if (serving) "生成收件链接" else "导入文件") }
            }
        }
    }
}

@Composable
private fun TransferRow(transfer: Transfer, enabled: Boolean, cancel: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val name = transfer.fileName.ifBlank { "未命名文件" }
    val upload = transfer.direction == "upload"
    val canCancel = transfer.canCancel
    val tint = if (upload) colors.primary else colors.secondary
    val bytes = transfer.bytes.coerceAtLeast(0L)
    val transferred = Formatter.formatShortFileSize(context, bytes)
    val total = transfer.total
    val progress = if (total > 0L) (bytes.toDouble() / total).coerceIn(0.0, 1.0) else null
    val detail = if (progress == null) "已传输 $transferred · 总大小未知" else {
        val percent = if (bytes >= total) 100 else (progress * 100).roundToInt().coerceAtMost(99)
        "$percent%  ·  $transferred / ${Formatter.formatShortFileSize(context, total)}"
    }
    Glass(radius = 18) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)
            .padding(top = 14.dp, bottom = if (canCancel) 4.dp else 14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(if (upload) "上传" else "下载", color = tint, style = MaterialTheme.typography.labelLarge,
                    modifier = Modifier.background(tint.copy(alpha = .12f), RoundedCornerShape(8.dp))
                        .padding(horizontal = 8.dp, vertical = 4.dp))
                Text(name, Modifier.weight(1f).padding(start = 10.dp), color = colors.onSurface,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            val bar = Modifier.fillMaxWidth().padding(top = 12.dp)
            val track = tint.copy(alpha = .14f)
            if (progress == null) {
                LinearProgressIndicator(modifier = bar, color = tint, trackColor = track)
            } else {
                LinearProgressIndicator(progress = { progress.toFloat() }, modifier = bar, color = tint, trackColor = track)
            }
            Row(Modifier.padding(top = if (canCancel) 0.dp else 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(detail, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                    color = colors.onSurfaceVariant)
                if (canCancel) {
                    TextButton(onClick = cancel, enabled = enabled,
                        modifier = Modifier.semantics { contentDescription = "取消上传：$name" }) { Text("取消") }
                }
            }
        }
    }
}

@Composable
private fun FolderTabs(inbox: Boolean, files: Int, incoming: Int, select: (Boolean) -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().padding(top = 4.dp).background(colors.onSurface.copy(alpha = .07f), CircleShape)
            .padding(4.dp).selectableGroup(),
    ) {
        listOf("已导入" to files, "收件箱" to incoming).forEachIndexed { index, (title, count) ->
            val selected = inbox == (index == 1)
            val surface by animateColorAsState(if (selected) colors.surface else Color.Transparent, label = "文件夹")
            val tint = if (selected) colors.primary else colors.onSurfaceVariant
            Row(
                Modifier.weight(1f).clip(CircleShape).background(surface).selectable(
                    selected = selected, role = Role.Tab, onClick = { select(index == 1) },
                ).heightIn(min = 48.dp).padding(6.dp),
                horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(title, color = tint, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.width(8.dp))
                Text(count.toString(), color = tint, fontSize = 14.sp, fontFamily = FontFamily.Monospace)
            }
        }
    }
}

@Composable
private fun FolderHint(inbox: Boolean, serving: Boolean, empty: Boolean) {
    val colors = MaterialTheme.colorScheme
    val hint = when {
        inbox && !empty -> "导出文件时，可以选择保存位置。"
        inbox && serving -> "把收件链接发给对方，收到的文件会出现在这里。"
        inbox -> "启动服务后，生成收件链接发给对方。"
        serving -> "停止服务后才能导入、移除文件或更改网络设置。"
        empty -> "导入文件后，应用会在本机保存副本。"
        else -> "这里是应用内的文件副本。启动服务后可生成下载链接。"
    }
    if (empty) {
        Glass {
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 28.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(Modifier.size(62.dp), Alignment.Center) {
                    Icon(painterResource(R.drawable.ic_transfer), null, Modifier.size(54.dp).rotate(-14f),
                        tint = colors.secondary.copy(alpha = .24f))
                    Icon(painterResource(R.drawable.ic_transfer), null, Modifier.size(48.dp).rotate(9f), tint = colors.primary)
                }
                Text(if (inbox) "还没收到文件" else "还没导入文件", color = colors.onSurface, fontWeight = FontWeight.SemiBold)
                Text(hint, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium,
                    textAlign = TextAlign.Center)
            }
        }
    } else {
        Text(hint, Modifier.padding(horizontal = 6.dp), color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun FileRow(name: String, label: String, enabled: Boolean, click: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Glass(radius = 18) {
        Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(painterResource(R.drawable.ic_transfer), null, Modifier.size(26.dp), tint = colors.secondary)
            Text(name, Modifier.weight(1f).padding(horizontal = 10.dp), color = colors.onSurface,
                style = MaterialTheme.typography.bodyLarge)
            TextButton(onClick = click, enabled = enabled, modifier = Modifier.widthIn(max = 136.dp)) {
                Text(label, Modifier.clearAndSetSemantics { contentDescription = "$label：$name" })
            }
        }
    }
}

@Composable
private fun NetworkDialog(
    hosts: List<String>, host: String, port: Int, busy: Boolean, refresh: () -> Unit,
    dismiss: () -> Unit, apply: (String, Int) -> Unit,
) {
    var selected by rememberSaveable { mutableStateOf(host) }
    var input by rememberSaveable { mutableStateOf(port.toString()) }
    val number = input.toIntOrNull()?.takeIf { it in 1..65535 }
    AlertDialog(
        onDismissRequest = dismiss, title = { Text("网络设置") },
        text = {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("绑定 IP 地址", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                    TextButton(onClick = refresh, enabled = !busy) { Text("刷新") }
                }
                Column(Modifier.selectableGroup()) {
                    hosts.forEach { ip ->
                        Row(
                            Modifier.fillMaxWidth().selectable(
                                selected = selected == ip, role = Role.RadioButton, enabled = !busy,
                                onClick = { selected = ip },
                            ).heightIn(min = 48.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = selected == ip, onClick = null, enabled = !busy)
                            Text(if (ip == LocalHost) "$ip（仅本机）" else ip, Modifier.padding(start = 10.dp))
                        }
                    }
                }
                if (selected !in hosts) {
                    Text("原地址已不可用，请重新选择。", color = MaterialTheme.colorScheme.error)
                } else if (hosts.size == 1) {
                    Text("未找到其他地址。连接局域网后，请刷新。")
                }
                OutlinedTextField(
                    value = input, onValueChange = { value ->
                        if (value.length <= 5 && value.all { it in '0'..'9' }) input = value
                    },
                    modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
                    label = { Text("端口") }, singleLine = true, isError = number == null,
                    supportingText = { if (number == null) Text("请输入 1 到 65535 之间的端口号。") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
                )
            }
        },
        confirmButton = {
            Button(enabled = !busy && selected in hosts && number != null,
                onClick = { number?.let { apply(selected, it) } }) { Text("确定") }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("取消") } },
    )
}

@Composable
private fun SharePrompt(state: DeskState, actions: DeskActions, accept: () -> Unit) {
    val serving = state.running || state.stopping
    AlertDialog(
        onDismissRequest = actions::rejectShare,
        title = { Text("导入其他应用分享的 ${state.pending} 个文件？") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(when {
                    state.stopping -> "正在停止服务，停止后可确认导入。"
                    serving && state.active > 0 -> "还有 ${state.active} 项传输正在进行。请先停止服务，再确认导入。"
                    serving -> "请先停止服务，再确认导入。"
                    else -> "导入后，本应用会在本机保存文件副本。"
                })
                state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            Button(
                onClick = if (serving) ({ actions.stop(state.serviceId) }) else accept,
                enabled = !state.busy && !state.stopping && (serving || state.ready),
            ) { Text(if (serving) "停止服务" else "确认导入") }
        },
        dismissButton = { TextButton(onClick = actions::rejectShare) { Text("不导入") } },
    )
}

@Composable
private fun LinkDialog(link: String, local: Boolean, dismiss: () -> Unit) {
    val context = LocalContext.current
    var copied by remember { mutableStateOf<Boolean?>(null) }
    val qr by produceState<Result<ImageBitmap>?>(null) {
        value = withContext(Dispatchers.Default) { runCatching { qrBitmap(link) } }
    }
    AlertDialog(
        onDismissRequest = dismiss, title = { Text("临时链接") },
        properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
        text = {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                val bitmap = qr?.getOrNull()
                if (qr?.isFailure == true) {
                    Text("无法生成二维码，请复制链接。")
                } else {
                    Box(
                        Modifier.widthIn(max = 248.dp).fillMaxWidth().aspectRatio(1f)
                            .background(Color.White, RoundedCornerShape(18.dp)).padding(8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (bitmap == null) CircularProgressIndicator(color = Day.primary)
                        else Image(bitmap, "临时链接二维码", Modifier.fillMaxSize(), filterQuality = FilterQuality.None)
                    }
                }
                Text(if (local) "仅限本机，其他设备扫码也无法访问。" else "只将二维码或链接发给你信任的人。",
                    textAlign = TextAlign.Center)
                if (copied == false) Text("复制失败，请重试。", color = MaterialTheme.colorScheme.error)
            }
        },
        confirmButton = {
            Button(onClick = { copied = runCatching { copyLink(context, link) }.isSuccess }) {
                Text(if (copied == true) "已复制" else "复制链接", Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("关闭") } },
    )
}

private fun copyLink(context: Context, link: String) {
    val clip = ClipData.newPlainText("临时链接", link)
    clip.description.extras = PersistableBundle().apply {
        val sensitive = if (Build.VERSION.SDK_INT >= 33) ClipDescription.EXTRA_IS_SENSITIVE else "android.content.extra.IS_SENSITIVE"
        putBoolean(sensitive, true)
    }
    checkNotNull(context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(clip)
}

private fun qrBitmap(link: String): ImageBitmap {
    val matrix = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 1, 1,
        mapOf(EncodeHintType.CHARACTER_SET to "UTF-8", EncodeHintType.MARGIN to 4))
    val pixels = IntArray(matrix.width * matrix.height) { i ->
        if (matrix[i % matrix.width, i / matrix.width]) android.graphics.Color.BLACK else android.graphics.Color.WHITE
    }
    return Bitmap.createBitmap(pixels, matrix.width, matrix.height, Bitmap.Config.ARGB_8888).asImageBitmap()
}
