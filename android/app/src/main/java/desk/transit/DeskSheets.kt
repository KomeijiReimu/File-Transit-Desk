package desk.transit

import android.text.format.Formatter
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy

internal class DeskNotice(val data: SnackbarData?, motion: Boolean) {
    val opacity = Animatable(if (motion) 0f else 1f)
    val scroll = ScrollState(0)
    var presented = false
}

// Null when a sheet is used independently of DeskScreen.
internal val LocalSheetNotice = compositionLocalOf<DeskNotice?> { null }

@Composable
internal fun DeskNoticeHost(notice: DeskNotice?, tag: String) {
    BoxWithConstraints(Modifier.fillMaxWidth().testTag(tag), contentAlignment = Alignment.BottomCenter) {
        val data = notice?.data ?: return@BoxWithConstraints
        val announce = remember(notice) { !notice.presented }
        SideEffect { notice.presented = true }
        // After system bars and IME, reserve at least half of the space for the controls.
        Snackbar(data, Modifier.heightIn(max = maxHeight / 2).graphicsLayer { alpha = notice.opacity.value }
            .semantics {
                if (announce) liveRegion = LiveRegionMode.Polite
                dismiss { data.dismiss(); true }
            }.verticalScroll(notice.scroll),
            actionOnNewLine = maxWidth < 310.dp || LocalDensity.current.fontScale > 1.3f)
    }
}

// A real window isolates accessibility focus. Its scroll pane and foreground
// notice share the space above the keyboard without overlapping each other.
@Composable
internal fun DeskSheet(
    title: String,
    dismiss: () -> Unit,
    back: (() -> Unit)? = null,
    secure: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val field = LocalField.current
    val notice = LocalSheetNotice.current
    Dialog(
        onDismissRequest = back ?: dismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false, decorFitsSystemWindows = false,
            securePolicy = if (secure) SecureFlagPolicy.SecureOn else SecureFlagPolicy.Inherit,
        ),
    ) {
        val enter = remember(field.motion) { Animatable(if (field.motion) 0f else 1f) }
        LaunchedEffect(enter) { if (field.motion) enter.animateTo(1f, tween(380, easing = FlowEase)) }
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val wide = maxWidth > 600.dp
            val shape = if (wide) PaneShape else RoundedCornerShape(topStart = 27.dp, topEnd = 27.dp)
            val close by rememberUpdatedState(dismiss)
            Spacer(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures { close() } })
            Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top))
                .padding(top = 12.dp), contentAlignment = if (wide) Alignment.Center else Alignment.BottomCenter) {
                Column(Modifier.widthIn(max = 460.dp).fillMaxWidth().graphicsLayer {
                    translationY = 22.dp.toPx() * (1f - enter.value)
                    alpha = enter.value
                }.clip(shape).background(field.colors.surface.copy(alpha = if (field.solid) 1f else .97f))
                    .border(1.dp, field.edge, shape).pointerInput(Unit) { detectTapGestures { } }
                    .navigationBarsPadding().imePadding().semantics { paneTitle = title }) {
                    Column(Modifier.weight(1f, fill = false).fillMaxWidth().testTag("sheet-viewport").clipToBounds()
                        .verticalScroll(rememberScrollState()).padding(start = 18.dp, end = 18.dp, top = 12.dp,
                            bottom = if (notice?.data == null) 24.dp else 8.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            if (back != null) Tool("返回", Symbol.Back, onClick = back)
                            Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleMedium)
                            Tool("关闭", Symbol.Close, onClick = dismiss)
                        }
                        content()
                    }
                    if (notice != null) DeskNoticeHost(notice, "sheet-snackbar")
                }
            }
        }
    }
}

@Composable
internal fun Hint(text: String, error: Boolean = false) {
    val colors = MaterialTheme.colorScheme
    Text(text, if (error) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier,
        color = if (error) colors.error else colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
}

@Composable
internal fun Group(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val shape = RoundedCornerShape(19.dp)
    val field = LocalField.current
    Column(modifier.fillMaxWidth().clip(shape).background(field.textured).border(1.dp, field.colors.outlineVariant, shape),
        content = content)
}

@Composable
internal fun SheetRow(
    icon: Symbol, label: String, value: String? = null, enabled: Boolean = true,
    selected: Boolean? = null, warning: Boolean = false, onClick: () -> Unit,
) {
    val field = LocalField.current
    val colors = field.colors
    val tint = if (warning) colors.error else colors.primary
    val action = if (selected == null) Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
        else Modifier.selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
    Row(Modifier.fillMaxWidth().background(if (selected == true) field.tinted else Color.Transparent)
        .graphicsLayer { alpha = if (enabled) 1f else .52f }.then(action).heightIn(min = 58.dp)
        .padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Glyph(icon, tint, 19.dp)
        val ink = if (selected == true || warning) tint else colors.onSurface
        if (value != null && LocalDensity.current.fontScale > 1.2f) {
            Column(Modifier.weight(1f)) {
                Text(label, style = MaterialTheme.typography.labelLarge, color = ink)
                Text(value, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            }
        } else {
            Text(label, if (value == null) Modifier.weight(1f) else Modifier,
                style = MaterialTheme.typography.labelLarge, color = ink)
            if (value != null) Text(value, Modifier.weight(1f), color = colors.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.End,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (selected == null) Glyph(Symbol.Next, colors.onSurfaceVariant, 16.dp)
        else if (selected) Glyph(Symbol.Check, colors.primary)
    }
}

@Composable
internal fun Field(
    label: String, value: String, number: Boolean = false, password: Boolean = false,
    issue: String? = null, change: (String) -> Unit,
) {
    var reveal by remember { mutableStateOf(false) }
    val field = LocalField.current
    val colors = field.colors
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, style = MaterialTheme.typography.labelLarge)
        OutlinedTextField(
            value, change, modifier = Modifier.fillMaxWidth().semantics { contentDescription = label },
            singleLine = true, shape = FieldShape, isError = issue != null,
            textStyle = MaterialTheme.typography.bodyLarge,
            colors = OutlinedTextFieldDefaults.colors(
                unfocusedBorderColor = colors.outlineVariant, unfocusedContainerColor = field.textured,
                focusedContainerColor = field.raised, unfocusedTextColor = colors.onSurface, focusedTextColor = colors.onSurface,
            ),
            keyboardOptions = KeyboardOptions(
                keyboardType = when {
                    number -> KeyboardType.Number
                    password -> KeyboardType.Password
                    else -> KeyboardType.Text
                }, imeAction = ImeAction.Done,
            ),
            visualTransformation = if (password && !reveal) PasswordVisualTransformation() else VisualTransformation.None,
            trailingIcon = if (!password) null else ({
                Tool(if (reveal) "隐藏密码" else "显示密码", if (reveal) Symbol.Hide else Symbol.Eye) { reveal = !reveal }
            }),
        )
        if (issue != null) Hint(issue, error = true)
    }
}

private enum class FilePage(val title: String) {
    Details("文件详情"), Rename("修改显示名称"), Remove("移出共享列表？"), Publish("添加到共享文件？"),
    Pause("暂停共享这个文件？"),
}

internal val DeskState.restartNotice: String
    get() = if (visitorChat) "本次共享的消息会清空，临时链接将失效。" else "之前生成的临时链接将失效。"

@Composable
internal fun FileSheet(
    selection: FileSelection, state: DeskState, actions: DeskActions, publish: (String) -> Unit, dismiss: () -> Unit,
) {
    val context = LocalContext.current
    val id = selection.sharedId
    val shared = state.files.firstOrNull { it.id == id }
    val name = shared?.name ?: selection.name
    val missing = if (id == null) name !in state.incoming else shared == null
    var page by remember(selection) { mutableStateOf(if (selection.pause) FilePage.Pause else FilePage.Details) }
    val back: (() -> Unit)? = if (page == FilePage.Details || page == FilePage.Pause) null else ({ page = FilePage.Details })
    DeskSheet(page.title, dismiss, back) {
        if (missing) {
            Hint("找不到这个文件，请刷新后重试。", error = true)
            return@DeskSheet
        }
        Row(Modifier.fillMaxWidth().padding(bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            FileArtwork(name)
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(name, style = MaterialTheme.typography.titleSmall)
                shared?.size?.let {
                    Text(Formatter.formatShortFileSize(context, it), color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        when (page) {
            FilePage.Details -> if (shared == null) {
                DeskButton("另存为", Modifier.fillMaxWidth(), Symbol.Download, enabled = state.ready && !state.busy && !state.storageBusy) {
                    dismiss(); actions.export(name)
                }
                if (state.exportFolder != null) {
                    DeskButton("导出到文件夹", Modifier.fillMaxWidth(), Symbol.Folder, ButtonStyle.Tinted,
                        enabled = !state.storageBusy && state.exportFolderIssue == null) {
                        dismiss(); actions.exportToFolder(listOf(name))
                    }
                    Hint(state.exportFolderIssue ?: "保存到“${state.exportFolder}”，收件箱会保留原件。",
                        error = state.exportFolderIssue != null)
                }
                DeskButton("添加到共享文件", Modifier.fillMaxWidth(), Symbol.Plus, ButtonStyle.Quiet,
                    enabled = state.canImport) { page = FilePage.Publish }
            } else {
                Group {
                    SheetRow(Symbol.Edit, "修改显示名称", enabled = state.canEdit && !shared.disabled) {
                        page = FilePage.Rename
                    }
                    if (state.running && !state.stopping) {
                        HorizontalDivider()
                        SheetRow(Symbol.Link, "生成下载链接", enabled = !shared.disabled && state.canLink) {
                            dismiss(); actions.link(shared.id)
                        }
                    }
                    HorizontalDivider()
                    SheetRow(Symbol.Trash, "移出共享列表", enabled = state.canEdit, warning = true) { page = FilePage.Remove }
                }
                if (shared.disabled) Hint("恢复共享后可修改显示名称或生成下载链接。")
                if (state.active > 0) Hint("传输中可以添加文件，传完后可修改或移出现有文件。")
            }
            FilePage.Rename -> {
                var draft by remember(name) { mutableStateOf(name) }
                val trimmed = draft.trim()
                val issue = when {
                    trimmed.isEmpty() -> "请输入文件名。"
                    trimmed.toByteArray().size > 240 -> "文件名过长，请缩短后重试。"
                    trimmed == "." || trimmed == ".." || trimmed.any { it == '/' || it == '\\' || it.isISOControl() } ->
                        "文件名不能包含路径或控制字符。"
                    else -> null
                }
                Field("共享时显示为", draft, issue = issue) { draft = it }
                DeskButton("保存", Modifier.fillMaxWidth(), enabled = state.canEdit && shared?.disabled == false &&
                    issue == null && trimmed != name) {
                    if (shared != null) { dismiss(); actions.rename(shared.id, trimmed) }
                }
            }
            FilePage.Remove -> {
                Hint("将删除应用内的共享副本，原文件会保留。")
                if (state.running) Hint(state.restartNotice)
                DeskButton("移出列表", Modifier.fillMaxWidth(), style = ButtonStyle.Destructive, enabled = state.canEdit) {
                    if (shared != null) { dismiss(); actions.remove(shared.id) }
                }
            }
            FilePage.Pause -> {
                Hint("文件会保留在共享列表，稍后可以恢复共享。")
                if (state.running) Hint(state.restartNotice)
                DeskButton("暂停共享", Modifier.fillMaxWidth(), enabled = state.canEdit && shared?.disabled == false) {
                    if (shared != null) { dismiss(); actions.toggle(shared.id, false) }
                }
            }
            FilePage.Publish -> {
                Hint("原文件会保留在收件箱。${state.copyAccessHint}")
                DeskButton("添加到共享文件", Modifier.fillMaxWidth(), enabled = state.canImport) { publish(name) }
            }
        }
    }
}
