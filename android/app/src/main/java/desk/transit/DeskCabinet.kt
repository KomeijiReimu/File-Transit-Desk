package desk.transit

import android.text.format.Formatter
import androidx.compose.animation.core.*
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.progressSemantics
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.text.Collator
import java.util.Locale

internal enum class Folder(val label: String) { Files("共享文件"), Inbox("收件箱"), Transfers("传输") }
internal data class FileSelection(val name: String, val sharedId: String? = null, val pause: Boolean = false)

internal fun DeskState.inboxReadHint(query: String): String? = when {
    !inboxReadFailed -> null
    incoming.isEmpty() -> "请刷新收件箱，确认是否收到文件。"
    query.isNotBlank() -> "搜索范围仅限上次读取的文件，结果可能不完整。"
    else -> "文件列表可能已过时，请刷新收件箱。"
}

@Composable
internal fun Cabinet(
    state: DeskState, actions: DeskActions, tab: Folder, selectTab: (Folder) -> Unit,
    selectFile: (FileSelection) -> Unit, add: () -> Unit, export: () -> Unit, reviewExports: () -> Unit,
    cancel: (String) -> Unit, stacked: Boolean,
    introduction: @Composable () -> Unit,
) {
    val field = LocalField.current
    val list = rememberLazyListState()
    var query by rememberSaveable(tab) { mutableStateOf("") }
    var byName by rememberSaveable { mutableStateOf(false) }
    val visible = remember(tab, query, byName, state.files, state.incoming) {
        val entries = when (tab) {
            Folder.Files -> state.files.asReversed()
            Folder.Inbox -> state.incoming.map { SharedFile("", it) }
            Folder.Transfers -> emptyList()
        }
        val filtered = entries.filter { it.name.contains(query.trim(), ignoreCase = true) }
        if (byName) {
            val collator = Collator.getInstance(Locale.SIMPLIFIED_CHINESE)
            filtered.sortedWith { a, b -> collator.compare(a.name, b.name) }
        } else filtered
    }
    val focus = LocalFocusManager.current
    val tasks = state.transfers.takeIf { state.running || state.draining }.orEmpty()
    val localImport = state.importProgress
    val taskCount = tasks.size + if (localImport != null) 1 else 0
    val inboxIssue = if (tab == Folder.Inbox) state.inboxReadHint(query) else null
    LazyColumn(Modifier.fillMaxSize().cabinetGlass(field, list, stacked), state = list) {
        if (stacked) item("connection") { Column { introduction() } }
        item("tabs") {
            Column(Modifier.padding(horizontal = 17.dp)) {
                FolderTabs(tab, state) { next ->
                    focus.clearFocus()
                    selectTab(next)
                }
                if (tab == Folder.Transfers) {
                    Row(Modifier.fillMaxWidth().padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        val summary = when {
                            localImport != null -> "$taskCount 项任务进行中"
                            tasks.isEmpty() -> "当前传输"
                            else -> "$taskCount 项传输中"
                        }
                        Text(summary, Modifier.weight(1f),
                            style = MaterialTheme.typography.labelMedium, color = field.colors.onSurfaceVariant)
                        Tool("刷新传输", Symbol.Refresh, !state.busy, onClick = actions::refresh)
                    }
                } else {
                    FileToolbar(tab, state, actions, add, export, query, { query = it }, byName) { byName = it }
                    if (inboxIssue != null) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(inboxIssue, Modifier.weight(1f), color = MaterialTheme.colorScheme.error,
                                style = MaterialTheme.typography.bodySmall)
                            // While sharing, the toolbar's refresh slot is used by the inbox link.
                            if (state.running && !state.stopping) {
                                Tool("刷新收件箱", Symbol.Refresh, !state.busy, onClick = actions::refresh)
                            }
                        }
                    }
                    if (state.storageBusy) {
                        Text("正在处理文件…",
                            Modifier.padding(vertical = 9.dp).semantics { liveRegion = LiveRegionMode.Polite },
                            color = field.colors.primary, style = MaterialTheme.typography.labelMedium)
                        if (field.motion) LinearProgressIndicator(Modifier.fillMaxWidth())
                    }
                }
            }
        }
        if (localImport != null) {
            item("import:${localImport.id}") {
                ImportRow(localImport) { actions.cancelImport(localImport.id) }
            }
        }
        if (tab == Folder.Inbox && state.pendingExports.isNotEmpty()) {
            item("pending-exports") {
                Row(Modifier.fillMaxWidth().padding(horizontal = 17.dp, vertical = 6.dp)
                    .testTag("pending-exports").clip(FieldShape).background(field.tinted)
                    .semantics { liveRegion = LiveRegionMode.Polite }
                    .clickable(role = Role.Button, onClickLabel = "查看未导出的文件") {
                        focus.clearFocus()
                        reviewExports()
                    }.heightIn(min = 52.dp).padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Glyph(Symbol.Download, field.colors.primary, 19.dp)
                    Text("${state.pendingExports.size} 个文件未导出", Modifier.weight(1f),
                        style = MaterialTheme.typography.labelLarge)
                    Text("查看", color = field.colors.primary, style = MaterialTheme.typography.labelMedium)
                    Glyph(Symbol.Next, field.colors.primary, 16.dp)
                }
            }
        }
        // Keep live uploads actionable on every tab, including while the listener drains.
        items(tasks, key = { "task:${state.serviceId}:${it.id}" }) { task ->
            TransferRow(task, state.canCancelUploads, compact = tab != Folder.Transfers,
                details = { selectTab(Folder.Transfers) }, cancel = { cancel(task.id) })
        }
        if (tab != Folder.Transfers) {
            itemsIndexed(visible, key = { _, item -> if (tab == Folder.Inbox) "in:${item.name}" else "file:${item.id}" }) { index, item ->
                FileRow(item, tab == Folder.Inbox, index > 0, state, actions) { pause ->
                    selectFile(FileSelection(item.name, item.id.takeIf { tab == Folder.Files }, pause))
                }
            }
        }
        val empty = if (tab == Folder.Transfers) taskCount == 0 else visible.isEmpty()
        if (empty && inboxIssue == null) {
            item("empty") { EmptyShelf(tab, query, state) }
        }
        item("end") { Spacer(Modifier.fillMaxWidth().height(16.dp)) }
        item("safe-bottom") { Spacer(Modifier.height(30.dp)) }
    }
}

// Paint one continuous pane behind virtualised rows rather than a separate
// translucent rectangle per file. The visible item offsets are read only on draw.
private fun Modifier.cabinetGlass(field: LightField, list: LazyListState, stacked: Boolean) = drawWithCache {
    val r = CornerRadius(25.dp.toPx())
    val stroke = Stroke(1.dp.toPx())
    val sheen = Brush.linearGradient(0f to field.textured, .45f to Color.Transparent)
    onDrawBehind {
        val visible = list.layoutInfo.visibleItemsInfo
        val first = visible.firstOrNull() ?: return@onDrawBehind
        val top = when {
            stacked && first.key == "connection" -> (first.offset + first.size).toFloat()
            first.key == "tabs" -> first.offset.toFloat()
            else -> -2f * r.x
        }
        val last = visible.last()
        val bottom = when (last.key) {
            "safe-bottom" -> last.offset.toFloat()
            "end" -> (last.offset + last.size).toFloat()
            else -> size.height + r.y * 2f
        }
        if (top >= size.height || top >= bottom) return@onDrawBehind
        val start = Offset(0f, top)
        val bounds = Size(size.width, bottom - top)
        drawRoundRect(field.shadow.copy(alpha = .04f), start + Offset(0f, 5.dp.toPx()), bounds, r)
        drawRoundRect(field.glass, start, bounds, r)
        drawRoundRect(sheen, start, bounds, r)
        drawRoundRect(field.edge, start, bounds, r, style = stroke)
    }
}

@Composable
private fun FolderTabs(selected: Folder, state: DeskState, select: (Folder) -> Unit) {
    val field = LocalField.current
    val colors = field.colors
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val compact = maxWidth < 315.dp
        HorizontalDivider(Modifier.align(Alignment.BottomCenter), color = colors.outlineVariant)
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(),
            horizontalArrangement = Arrangement.spacedBy(if (compact) 14.dp else 24.dp)) {
            for (tab in Folder.entries) {
                val current = tab == selected
                val count = when (tab) {
                    Folder.Files -> state.files.size
                    Folder.Inbox -> state.incoming.size
                    Folder.Transfers -> state.active + if (state.importProgress != null) 1 else 0
                }
                val tag = if (tab == Folder.Inbox) Modifier.testTag("inbox-tab") else Modifier
                val width by animateFloatAsState(if (current) 1f else 0f,
                    if (field.motion) tween(380, easing = FlowEase) else snap(), label = "选中标签")
                Box(tag.widthIn(min = 48.dp).selectable(current, role = Role.Tab) { select(tab) }) {
                    Row(Modifier.heightIn(min = 56.dp).padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(if (compact) 4.dp else 6.dp)) {
                        Text(tab.label, color = if (current) colors.onSurface else colors.onSurfaceVariant,
                            style = if (compact) MaterialTheme.typography.bodyMedium else MaterialTheme.typography.titleSmall,
                            fontWeight = if (current) FontWeight.Bold else FontWeight.Medium)
                        if (count > 0) Text(count.toString(), Modifier.defaultMinSize(if (compact) 18.dp else 22.dp)
                            .background(if (current) field.tinted else colors.outlineVariant, RoundedCornerShape(8.dp))
                            .padding(horizontal = 4.dp, vertical = 2.dp), color = if (current) colors.primary else colors.onSurfaceVariant,
                            textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall)
                    }
                    Spacer(Modifier.matchParentSize().drawWithCache {
                        val brush = Brush.horizontalGradient(listOf(Blue, Glow))
                        onDrawBehind {
                            val h = 3.dp.toPx()
                            drawRoundRect(brush, Offset(0f, size.height - h), Size(size.width * width, h), CornerRadius(h))
                        }
                    })
                }
            }
        }
    }
}

@Composable
private fun FileToolbar(
    tab: Folder, state: DeskState, actions: DeskActions, add: () -> Unit, export: () -> Unit,
    query: String, search: (String) -> Unit,
    byName: Boolean, sort: (Boolean) -> Unit,
) {
    val field = LocalField.current
    var expanded by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    BoxWithConstraints(Modifier.fillMaxWidth().padding(top = 13.dp, bottom = 5.dp)) {
        val compact = maxWidth < 285.dp || LocalDensity.current.fontScale > 1.25f
        val linkIconOnly = compact || maxWidth < 385.dp
        val files = tab == Folder.Files
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            SearchBox(Modifier.weight(1f), query, search, compact)
            Box {
                Tool("排序", Symbol.Sort) { focus.clearFocus(); expanded = true }
                DropdownMenu(expanded, { expanded = false }, shape = FieldShape, containerColor = field.raised) {
                    listOf(false, true).forEach { name ->
                        DropdownMenuItem(
                            text = { Text(if (name) "按名称排序" else if (files) "最近添加" else "默认顺序") },
                            trailingIcon = { if (byName == name) Glyph(Symbol.Check, field.colors.primary) },
                            onClick = { sort(name); expanded = false },
                        )
                    }
                }
            }
            if (files) {
                if (compact) Tool("添加文件", Symbol.Plus, state.canImport, field.colors.primary, add)
                else DeskButton("添加文件", icon = Symbol.Plus, style = ButtonStyle.Tinted,
                    enabled = state.canImport, onClick = add)
            } else if (state.running && !state.stopping) {
                if (linkIconOnly) Tool("生成收件链接", Symbol.Link, state.canLink, field.colors.primary) { actions.link("inbox") }
                else DeskButton("生成收件链接", icon = Symbol.Link, style = ButtonStyle.Tinted,
                    enabled = state.canLink) { actions.link("inbox") }
            } else Tool("刷新收件箱", Symbol.Refresh, !state.busy, onClick = actions::refresh)
            if (!files) {
                val authorized = state.exportFolder != null && state.exportFolderIssue == null
                Tool(if (authorized) "导出到文件夹" else "导出文件夹设置", Symbol.Folder,
                    !state.storageBusy && (!authorized || state.incoming.isNotEmpty()), field.colors.primary, export)
            }
        }
    }
}

@Composable
private fun SearchBox(modifier: Modifier, value: String, search: (String) -> Unit, compact: Boolean) {
    val field = LocalField.current
    val colors = field.colors
    val focus = LocalFocusManager.current
    var focused by remember { mutableStateOf(false) }
    BasicTextField(value, search, modifier.onFocusChanged { focused = it.isFocused }
        .semantics { contentDescription = "搜索文件" }.background(field.textured, FieldShape)
        .border(if (focused) 2.dp else 1.dp, if (focused) colors.primary else colors.outlineVariant, FieldShape),
        singleLine = true, textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
        cursorBrush = SolidColor(colors.primary), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
    ) { input ->
        Row(Modifier.heightIn(min = 48.dp).padding(start = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            if (!compact && value.isEmpty()) Glyph(Symbol.Search, colors.onSurfaceVariant, 17.dp, Modifier.padding(end = 7.dp))
            Box(Modifier.weight(1f).padding(end = 3.dp), contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty()) Text("搜索文件", Modifier.clearAndSetSemantics {}, color = colors.onSurfaceVariant,
                    style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                input()
            }
            if (value.isNotEmpty()) Tool("清空搜索", Symbol.Close) { search("") }
        }
    }
}

@Composable
private fun EmptyShelf(tab: Folder, query: String, state: DeskState) {
    val colors = MaterialTheme.colorScheme
    val (icon, label) = when {
        !state.ready -> Symbol.Refresh to if (state.error == null) "正在读取…" else "暂时无法读取"
        query.isNotBlank() -> Symbol.Search to "没有找到匹配的文件"
        tab == Folder.Inbox -> Symbol.Inbox to "还没有收到文件"
        tab == Folder.Transfers -> Symbol.Arrows to "暂无进行中的传输"
        else -> Symbol.Folder to "暂无共享文件"
    }
    Column(Modifier.fillMaxWidth().heightIn(min = 165.dp).padding(20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically)) {
        Glyph(icon, colors.primary, 32.dp)
        Text(label, color = colors.onSurfaceVariant, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium)
        if (state.ready && query.isBlank() && tab == Folder.Files) {
            Text("添加文件后，应用会在本机保存副本。", color = colors.onSurfaceVariant,
                textAlign = TextAlign.Center, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
private fun FileRow(
    item: SharedFile, inbox: Boolean, divider: Boolean, state: DeskState, actions: DeskActions, details: (Boolean) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val name = item.name
    val size = item.size?.let { Formatter.formatShortFileSize(context, it) }
    val detail = when {
        inbox -> if ('/' in name) name.substringBeforeLast('/') else "已接收"
        item.disabled -> if (size != null) "已暂停共享 · $size" else "已暂停共享"
        else -> size ?: "本机副本"
    }
    Column(Modifier.fillMaxWidth().padding(start = 17.dp, end = 10.dp)) {
        if (divider) HorizontalDivider(Modifier.padding(end = 7.dp), color = colors.outlineVariant)
        Row(Modifier.fillMaxWidth().heightIn(min = 68.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).clip(FieldShape).clickable(role = Role.Button, onClickLabel = "查看文件详情") { details(false) }
                .heightIn(min = 58.dp).padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                FileArtwork(name)
                Column(Modifier.weight(1f).padding(start = 10.dp, end = 4.dp)) {
                    Text(name.substringAfterLast('/'), style = MaterialTheme.typography.labelLarge,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(detail, Modifier.padding(top = 2.dp), color = colors.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall, maxLines = if (item.disabled) Int.MAX_VALUE else 1,
                        overflow = TextOverflow.Ellipsis)
                }
            }
            if (inbox) {
                Tool("导出：$name", Symbol.Download, state.ready && !state.busy && !state.storageBusy, colors.primary) {
                    actions.export(name)
                }
            } else {
                DeskSwitch("共享：$name", checked = !item.disabled, enabled = state.canEdit) { enabled ->
                    if (!enabled && state.running) details(true) else actions.toggle(item.id, enabled)
                }
            }
            Tool("更多操作：$name", Symbol.More) { details(false) }
        }
    }
}

@Composable
internal fun DeskSwitch(label: String, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    Box(Modifier.size(48.dp).alpha(if (enabled) 1f else .5f).clip(FieldShape)
        .semantics { contentDescription = label }
        .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = onChange), Alignment.Center) {
        SwitchTrack(checked)
    }
}

@Composable
internal fun SwitchTrack(checked: Boolean) {
    val field = LocalField.current
    val offset by animateFloatAsState(if (checked) 16f else 0f,
        if (field.motion) tween(300, easing = FlowSpring) else snap(), label = "开关")
    Box(Modifier.size(39.dp, 23.dp)
        .background(if (checked) Blue else field.colors.onSurfaceVariant.copy(alpha = .35f), CircleShape)
        .padding(3.dp)) {
        Box(Modifier.graphicsLayer { translationX = offset.dp.toPx() }.size(17.dp).shadow(2.dp, CircleShape)
            .background(Brush.verticalGradient(listOf(Color.White, Color(0xFFEDF0FC))), CircleShape))
    }
}

@Composable
private fun ImportRow(task: ImportProgress, cancel: () -> Unit) {
    val field = LocalField.current
    val canCancel = task.canCancel
    val phase = when (task.phase) {
        ImportPhase.Preparing -> "正在准备导入…"
        ImportPhase.Copying -> "正在导入"
        ImportPhase.Cancelling -> "正在取消导入…"
        ImportPhase.Publishing -> "正在添加到共享文件…"
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 17.dp, vertical = 5.dp)
        .testTag("import-progress").background(field.tinted, FieldShape).padding(horizontal = 12.dp, vertical = 10.dp)) {
        val stacked = maxWidth < 250.dp || LocalDensity.current.fontScale > 1.25f
        val cancelButton: @Composable () -> Unit = {
            DeskButton("取消导入", Modifier.testTag("cancel-import"), style = ButtonStyle.Warning, onClick = cancel)
        }
        Column(Modifier.fillMaxWidth()) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(Modifier.weight(1f)) {
                    // Announce only stage changes. File and byte counts remain available on focus.
                    Text(phase, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        color = field.colors.primary, style = MaterialTheme.typography.labelLarge)
                    if (task.phase == ImportPhase.Copying) {
                        val position = if (task.count > 1) "第 ${task.index} / ${task.count} 个 · " else ""
                        Text(position + task.name, style = MaterialTheme.typography.bodyMedium,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        val context = LocalContext.current
                        val copied = Formatter.formatShortFileSize(context, task.bytes)
                        val total = task.size?.let { " / ${Formatter.formatShortFileSize(context, it)}" }.orEmpty()
                        Text("已复制 $copied$total", color = field.colors.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall)
                    }
                }
                if (canCancel && !stacked) cancelButton()
            }
            val bar = Modifier.fillMaxWidth().padding(top = 6.dp).height(5.dp).clip(CircleShape)
            val size = task.size
            if (task.phase == ImportPhase.Copying && size != null && size > 0L) {
                val fraction = (task.bytes.toDouble() / size).coerceIn(0.0, 1.0).toFloat()
                Box(bar.progressSemantics(fraction).background(field.colors.outlineVariant)) {
                    Spacer(Modifier.fillMaxHeight().fillMaxWidth(fraction).background(Brush.horizontalGradient(listOf(Blue, Glow))))
                }
            } else if (field.motion && (task.phase != ImportPhase.Copying || size == null)) {
                LinearProgressIndicator(bar)
            }
            if (canCancel && stacked) Box(Modifier.align(Alignment.End)) { cancelButton() }
        }
    }
}

@Composable
private fun TransferRow(task: Transfer, enabled: Boolean, compact: Boolean, details: () -> Unit, cancel: () -> Unit) {
    val context = LocalContext.current
    val field = LocalField.current
    val name = task.fileName.ifBlank { "未命名文件" }
    val bytes = task.bytes.coerceAtLeast(0L)
    val sent = Formatter.formatShortFileSize(context, bytes)
    val direction = if (task.direction == "upload") "接收" else "发送"
    val progress = if (!task.bestEffort && task.total > 0L) (bytes.toDouble() / task.total).coerceIn(0.0, 1.0) else null
    val detail = if (task.bestEffort) {
        if (task.total > 0L) "正在发送 · 本次传输 ${Formatter.formatShortFileSize(context, task.total)}" else "正在发送"
    } else if (progress == null) "$direction · 已传输 $sent · 总大小未知" else {
        val percent = if (bytes >= task.total) 100 else (progress * 100).toInt().coerceAtMost(99)
        "$direction · $percent% · $sent / ${Formatter.formatShortFileSize(context, task.total)}"
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 17.dp, vertical = 5.dp)
        .background(if (compact) field.tinted else Color.Transparent, FieldShape),
        verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).clip(FieldShape)
            .then(if (compact) Modifier.clickable(role = Role.Button, onClickLabel = "查看传输", onClick = details) else Modifier)
            .padding(horizontal = if (compact) 10.dp else 0.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            if (compact) Glyph(Symbol.Arrows, field.colors.primary, 18.dp) else FileArtwork(name)
            Column(Modifier.weight(1f).padding(start = 10.dp)) {
                Text(name, style = MaterialTheme.typography.labelLarge, maxLines = if (compact) 1 else 2,
                    overflow = TextOverflow.Ellipsis)
                Text(detail, color = field.colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                if (!compact && !task.bestEffort && task.averageBps > 0L) {
                    val remaining = if (task.total > bytes) {
                        val seconds = 1L + (task.total - bytes - 1L) / task.averageBps
                        " · 预计还需 ${android.text.format.DateUtils.formatElapsedTime(seconds)}"
                    } else ""
                    Text("平均 ${Formatter.formatShortFileSize(context, task.averageBps)}/s$remaining",
                        color = field.colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                }
                val bar = Modifier.fillMaxWidth().padding(top = 5.dp).height(5.dp).clip(CircleShape)
                if (progress != null) {
                    val value by animateFloatAsState(progress.toFloat(),
                        if (field.motion) tween(160, easing = LinearEasing) else snap(), label = "传输进度")
                    Box(bar.progressSemantics(progress.toFloat()).background(field.colors.outlineVariant)) {
                        Spacer(Modifier.fillMaxHeight().fillMaxWidth(value).background(Brush.horizontalGradient(listOf(Blue, Glow))))
                    }
                } else if (field.motion) LinearProgressIndicator(bar)
            }
        }
        if (task.canCancel) Tool("取消上传：$name", Symbol.Close, enabled, field.colors.error, cancel)
    }
}
