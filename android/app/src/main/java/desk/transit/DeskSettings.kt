package desk.transit

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.launch

internal enum class SettingsPage(val title: String) {
    Home("设置"), Password("访问密码"), ClearPassword("移除访问密码？"), Limits("上传限制"),
    Network("局域网"), Appearance("外观"), Activity("最近访问"), Storage("导出文件夹"), Revoke("撤销文件夹授权？"),
    Messages("消息"),
}

internal fun DeskState.sharedStatusHint(page: SettingsPage): String? = when {
    ready || (page != SettingsPage.Messages && page != SettingsPage.Activity && page != SettingsPage.Network) -> null
    error == null -> "正在读取共享状态…"
    else -> "暂时无法读取共享状态。"
}

internal val DeskState.recentAccessSummary: String
    get() = sharedStatusHint(SettingsPage.Activity) ?: when {
        !running -> "共享未开启"
        activityError != null -> "读取失败"
        else -> "${sessions.size} 个有效会话"
    }

@Composable
private fun SharedStatus(state: DeskState, actions: DeskActions, status: String) {
    Hint(status, error = state.error != null)
    if (state.error != null) {
        DeskButton("刷新共享状态", Modifier.fillMaxWidth(), Symbol.Refresh, ButtonStyle.Quiet,
            enabled = !state.busy, onClick = actions::refresh)
    }
}

@Composable
internal fun SettingsSheet(
    page: SettingsPage, state: DeskState, actions: DeskActions, preference: Appearance,
    applyAppearance: ChangeAppearance, navigate: (SettingsPage?) -> Unit,
) {
    val close = { navigate(null) }
    val parent = when (page) {
        SettingsPage.Home -> null
        SettingsPage.ClearPassword -> SettingsPage.Password
        SettingsPage.Revoke -> SettingsPage.Storage
        else -> SettingsPage.Home
    }
    val back: (() -> Unit)? = if (parent == null) null else ({ navigate(parent) })
    key(page) {
        DeskSheet(page.title, close, back, secure = page == SettingsPage.Password || page == SettingsPage.Activity ||
            page == SettingsPage.Messages) {
            when (page) {
                SettingsPage.Home -> {
                    Group {
                        SheetRow(Symbol.Lock, "访问密码", if (state.passwordRequired) "已设置" else "未设置") {
                            navigate(SettingsPage.Password)
                        }
                        HorizontalDivider()
                        Preference("允许访客发送消息", state.visitorChat, enabled = state.canEdit,
                            icon = Symbol.Message, change = actions::setVisitorChat)
                        if (state.visitorChat || state.running) {
                            Column(Modifier.padding(start = 14.dp, end = 14.dp, bottom = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                if (state.visitorChat) Hint(ChatNotice)
                                if (state.running) Text("更改此设置会重启共享。${state.restartNotice}",
                                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        if (state.ready && state.running && state.visitorChat && !state.stopping) {
                            HorizontalDivider()
                            SheetRow(Symbol.Message, "查看消息") { navigate(SettingsPage.Messages) }
                        }
                        HorizontalDivider()
                        val mb = state.uploadMaxFileMB
                        val limit = if (mb >= 1024 && mb % 1024 == 0) "${mb / 1024} GB" else "$mb MB"
                        SheetRow(Symbol.Upload, "上传限制", "每个文件最多 $limit") { navigate(SettingsPage.Limits) }
                        HorizontalDivider()
                        SheetRow(Symbol.Folder, "导出文件夹", when {
                            state.exportFolderIssue != null -> "文件夹不可用"
                            else -> state.exportFolder ?: "未选择"
                        }) { navigate(SettingsPage.Storage) }
                    }
                    Group {
                        SheetRow(Symbol.Wifi, "局域网", when {
                            !state.ready -> "状态未知"
                            state.networkHint != null -> "未连接"
                            state.autoHost -> "自动选择"
                            state.host == Loopback -> "仅本机"
                            else -> state.host
                        }) { navigate(SettingsPage.Network) }
                        HorizontalDivider()
                        SheetRow(Symbol.User, "最近访问", state.recentAccessSummary) { navigate(SettingsPage.Activity) }
                        HorizontalDivider()
                        SheetRow(Symbol.Sun, "外观", when (preference.dark) {
                            true -> "深色"
                            false -> "浅色"
                            null -> "跟随系统"
                        }) { navigate(SettingsPage.Appearance) }
                    }
                    DeskButton("刷新地址和文件列表", Modifier.fillMaxWidth(), Symbol.Refresh, ButtonStyle.Quiet,
                        enabled = !state.busy) { actions.refresh(); close() }
                }
                SettingsPage.Password -> PasswordSettings(state, actions, close) { navigate(SettingsPage.ClearPassword) }
                SettingsPage.ClearPassword -> {
                    Hint(if (state.host == Loopback) "移除后，打开共享页面无需密码。当前网络设置仅允许本机访问。"
                        else "移除后，能连接到共享地址的设备无需密码即可收发文件。")
                    EditHint(state)
                    DeskButton("移除密码", Modifier.fillMaxWidth(), style = ButtonStyle.Destructive,
                        enabled = state.canEdit && state.passwordRequired) {
                        actions.setPassword(""); close()
                    }
                }
                SettingsPage.Limits -> LimitSettings(state, actions, close)
                SettingsPage.Network -> {
                    val status = state.sharedStatusHint(page)
                    if (status == null) NetworkSettings(state, actions, close) else SharedStatus(state, actions, status)
                }
                SettingsPage.Appearance -> AppearanceSettings(preference, applyAppearance)
                SettingsPage.Activity -> RecentAccess(state, actions)
                SettingsPage.Messages -> {
                    var retained by remember { mutableStateOf(MessageEditor(null)) }
                    val editor = retained.forSnapshot(state)
                    // Use the new editor immediately, but retain only committed compositions.
                    if (editor !== retained) SideEffect { retained = editor }
                    key(editor) { Messages(state, actions, editor) }
                }
                SettingsPage.Storage -> StorageSettings(state, actions, close) { navigate(SettingsPage.Revoke) }
                SettingsPage.Revoke -> {
                    Hint("撤销授权后，已导出的文件会保留。下次导出到这个文件夹时，需要重新选择。")
                    DeskButton("撤销授权", Modifier.fillMaxWidth(), style = ButtonStyle.Destructive,
                        enabled = !state.storageBusy) { actions.forgetExportFolder(); close() }
                }
            }
        }
    }
}

@Composable
private fun PasswordSettings(state: DeskState, actions: DeskActions, close: () -> Unit, remove: () -> Unit) {
    // Never persist a draft password in the saved instance state.
    var password by remember { mutableStateOf("") }
    Hint(if (state.running) "保存后，访客需输入密码才能访问。" else "开启共享后，访客需输入密码才能访问。")
    val issue = when {
        password.isNotEmpty() && password.isBlank() -> "密码不能全是空格。"
        password.toByteArray().size > 1024 -> "密码过长，请缩短到 1024 字节以内。"
        else -> null
    }
    Field(if (state.passwordRequired) "新密码" else "设置密码", password, password = true, issue = issue) { password = it }
    EditHint(state)
    DeskButton("保存密码", Modifier.fillMaxWidth(), enabled = state.canEdit && password.isNotBlank() && issue == null) {
        actions.setPassword(password); close()
    }
    if (state.passwordRequired) DeskButton("移除密码", Modifier.fillMaxWidth(), style = ButtonStyle.Warning,
        enabled = state.canEdit, onClick = remove)
}

@Composable
private fun EditHint(state: DeskState) {
    when {
        state.stopping -> Hint("共享停止后即可修改。")
        state.active > 0 -> Hint("还有 ${state.active} 项传输，传完后即可修改。")
        state.importing -> Hint("文件导入完成后即可修改。")
        state.running -> Hint("保存会重启共享。${state.restartNotice}")
    }
}

@Composable
private fun LimitSettings(state: DeskState, actions: DeskActions, close: () -> Unit) {
    var total by rememberSaveable { mutableStateOf(state.uploadMaxMB.toString()) }
    var single by rememberSaveable { mutableStateOf(state.uploadMaxFileMB.toString()) }
    val totalMB = total.toIntOrNull()?.takeIf { it in 1..102400 }
    val fileMB = single.toIntOrNull()?.takeIf { it in 1..102400 }
    val fileIssue = when {
        fileMB == null -> "请输入 1 到 102400 之间的整数。"
        totalMB != null && fileMB > totalMB -> "单个文件不能超过每次上传的总大小。"
        else -> null
    }
    Field("每次上传总大小（MB）", total, number = true,
        issue = if (totalMB == null) "请输入 1 到 102400 之间的整数。" else null) { total = it }
    Field("单个文件大小（MB）", single, number = true, issue = fileIssue) { single = it }
    EditHint(state)
    DeskButton("保存限制", Modifier.fillMaxWidth(), enabled = state.canEdit && totalMB != null && fileIssue == null) {
        if (totalMB != null && fileMB != null) { actions.setLimits(totalMB, fileMB); close() }
    }
}

@Composable
private fun NetworkSettings(state: DeskState, actions: DeskActions, close: () -> Unit) {
    var host by rememberSaveable { mutableStateOf(if (state.autoHost) "" else state.host) }
    var port by rememberSaveable { mutableStateOf(state.port.toString()) }
    val number = port.toIntOrNull()?.takeIf { it in 1..65535 }
    val available = host.isEmpty() || host in state.interfaces
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text("共享地址", Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
        DeskButton("刷新", icon = Symbol.Refresh, style = ButtonStyle.Quiet, enabled = !state.busy, onClick = actions::refresh)
    }
    Group(Modifier.selectableGroup()) {
        SheetRow(Symbol.Wifi, "自动选择 Wi-Fi 地址", selected = host.isEmpty()) { host = "" }
        state.interfaces.forEach { ip ->
            HorizontalDivider()
            SheetRow(if (ip == Loopback) Symbol.Lock else Symbol.Wifi, if (ip == Loopback) "仅本机" else ip,
                value = if (ip == Loopback) ip else null, selected = ip == host) { host = ip }
        }
    }
    when {
        !available -> Hint("所选地址已不可用，请重新选择。", error = true)
        host == Loopback -> Hint("其他设备无法访问仅本机的共享。")
        state.interfaces.none { it != Loopback } -> Hint(NO_WIFI)
    }
    Field("端口", port, number = true, issue = if (number == null) "请输入 1 到 65535 之间的端口号。" else null) {
        port = it
    }
    if (state.running && state.canEdit) Hint("更改地址或端口会重启共享，其他设备需要使用新地址重新连接。${state.restartNotice}")
    else EditHint(state)
    DeskButton("保存网络设置", Modifier.fillMaxWidth(), enabled = state.canEdit && available && number != null) {
        if (number != null) { actions.setNetwork(host, number); close() }
    }
}

@Composable
private fun AppearanceSettings(preference: Appearance, change: ChangeAppearance) {
    Group(Modifier.selectableGroup()) {
        SheetRow(Symbol.Settings, "跟随系统", selected = preference.dark == null) { change(preference.copy(dark = null)) }
        HorizontalDivider()
        SheetRow(Symbol.Sun, "浅色", selected = preference.dark == false) { change(preference.copy(dark = false)) }
        HorizontalDivider()
        SheetRow(Symbol.Moon, "深色", selected = preference.dark == true) { change(preference.copy(dark = true)) }
    }
    Group {
        Preference("减少动态效果", preference.still) { change(preference.copy(still = it)) }
        HorizontalDivider()
        Preference("降低透明度", preference.solid) { change(preference.copy(solid = it)) }
    }
}

@Composable
private fun Preference(
    label: String, checked: Boolean, enabled: Boolean = true, icon: Symbol? = null, change: (Boolean) -> Unit,
) {
    Row(Modifier.fillMaxWidth().alpha(if (enabled) 1f else .58f)
        .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = change)
        .heightIn(min = 58.dp).padding(horizontal = 14.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (icon != null) Glyph(icon, MaterialTheme.colorScheme.primary, 19.dp)
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
        SwitchTrack(checked)
    }
}

private const val ChatNotice = "本次共享的访客都能看到消息，停止共享后清空。"

internal val DeskState.messageListHint: String?
    get() = when {
        messageRead == MessageRead.Failed && messages.isEmpty() -> "暂时无法读取消息，请刷新重试。"
        messageRead == MessageRead.Failed -> "消息刷新失败，以下消息可能不是最新的。"
        messages.isNotEmpty() -> null
        messageRead == MessageRead.Unread -> "正在读取消息…"
        else -> "还没有消息。"
    }

internal data class MessageDraft(val text: String = "", val pending: String? = null) {
    fun finish(submission: MessageSubmission, receipt: String?, generation: String?): MessageDraft = when {
        pending != submission.id || generation != submission.generation -> this
        receipt == submission.id -> MessageDraft()
        else -> copy(pending = null)
    }
}

internal class MessageEditor(val generation: String?) {
    var draft by mutableStateOf(MessageDraft())

    // A failed snapshot has no authority to end or replace the previous chat.
    fun forSnapshot(state: DeskState): MessageEditor =
        if (state.ready && state.messageGeneration != generation) MessageEditor(state.messageGeneration) else this

    fun finish(submission: MessageSubmission, receipt: String?) {
        draft = draft.finish(submission, receipt, generation)
    }
}

@Composable
private fun Messages(state: DeskState, actions: DeskActions, editor: MessageEditor) {
    // Pending receipts outlive the temporary status panel, not the editor or page.
    val scope = rememberCoroutineScope()
    val status = state.sharedStatusHint(SettingsPage.Messages)
    if (status != null) {
        SharedStatus(state, actions, status)
        return
    }
    val generation = editor.generation
    if (generation == null) {
        Hint("当前共享未开放消息。")
        return
    }
    val field = LocalField.current
    val list = rememberLazyListState()
    val messages = remember(state.messages) { state.messages.sortedByDescending { it.id } }
    var scrollAfter by remember { mutableStateOf<Long?>(null) }
    LaunchedEffect(Unit) { actions.refreshMessages() }
    LaunchedEffect(scrollAfter, messages.firstOrNull()?.id, state.messageRead, state.busy) {
        val previous = scrollAfter ?: return@LaunchedEffect
        if (state.messageRead == MessageRead.Loaded && messages.any { it.mine && it.id > previous }) {
            list.scrollToItem(0)
            scrollAfter = null
        } else if (!state.busy && state.messageRead == MessageRead.Failed) {
            scrollAfter = null
        }
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(ChatNotice, Modifier.weight(1f), color = field.colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
        Tool("刷新消息", Symbol.Refresh, !state.busy, onClick = actions::refreshMessages)
    }
    state.messageListHint?.let { Hint(it, error = state.messageRead == MessageRead.Failed) }
    if (messages.isNotEmpty()) {
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 320.dp), state = list, reverseLayout = true,
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            items(messages, key = { it.id }) { message ->
                Box(Modifier.fillMaxWidth(), contentAlignment = if (message.mine) Alignment.CenterEnd else Alignment.CenterStart) {
                    Column(Modifier.fillMaxWidth(.86f).background(if (message.mine) field.tinted else field.textured, FieldShape)
                        .padding(horizontal = 13.dp, vertical = 10.dp)) {
                        Text(if (message.mine) "你" else "访客", color = field.colors.primary, style = MaterialTheme.typography.labelSmall)
                        Text(message.body, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
    if (LocalSheetNotice.current == null) state.message?.let { Hint(it) }
    // Any edit detaches the previous submission, even if the text is changed back.
    OutlinedTextField(editor.draft.text, { editor.draft = MessageDraft(it) }, modifier = Modifier.fillMaxWidth().semantics { contentDescription = "消息内容" },
        maxLines = 4, shape = FieldShape, placeholder = { Text("输入消息") })
    DeskButton("发送", Modifier.fillMaxWidth(), enabled = editor.draft.text.isNotBlank() && editor.draft.pending == null && !state.busy) {
        if (editor.draft.pending != null || editor.draft.text.isBlank()) return@DeskButton
        val submission = MessageSubmission(generation, editor.draft.text.trim())
        editor.draft = editor.draft.copy(pending = submission.id)
        val result = actions.sendMessage(submission)
        // This Compose scope is disposed when the message generation changes.
        scope.launch {
            val receipt = result.await()
            editor.finish(submission, receipt)
            if (receipt == submission.id) scrollAfter = messages.firstOrNull()?.id
        }
    }
}

private val timeFormat = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss")
private fun localTime(value: String): String = runCatching {
    OffsetDateTime.parse(value).atZoneSameInstant(ZoneId.systemDefault()).format(timeFormat)
}.getOrDefault(value)

@Composable
private fun RecentAccess(state: DeskState, actions: DeskActions) {
    val status = state.sharedStatusHint(SettingsPage.Activity)
    if (status != null) {
        SharedStatus(state, actions, status)
        return
    }
    if (!state.running || state.stopping) {
        Hint("开启共享后可查看有效会话和最近的访问记录。")
        return
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text("有效会话", Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleSmall)
        DeskButton("刷新", icon = Symbol.Refresh, style = ButtonStyle.Quiet, enabled = !state.busy, onClick = actions::refresh)
    }
    if (state.activityError != null) {
        Hint(state.activityError, error = true)
        return
    }
    if (state.sessions.isEmpty()) Hint("暂无有效会话。") else Group {
        state.sessions.forEachIndexed { index, entry ->
            if (index > 0) HorizontalDivider()
            val label = when (entry.method) {
                "visitor" -> "访客访问"
                "password" -> "密码访问"
                else -> entry.method
            }
            ActivityRow(listOf(entry.name, label).filter(String::isNotBlank).distinct().joinToString(" · "),
                "上次访问 ${localTime(entry.lastSeenAt)}\n到期时间 ${localTime(entry.expiresAt)}")
        }
    }
    Text("访问记录", Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
    Hint("IP 地址只表示访问时的网络地址，不能用来识别访客。")
    if (state.events.isEmpty()) Hint("暂无访问记录。") else Group {
        state.events.forEachIndexed { index, event ->
            if (index > 0) HorizontalDivider()
            val action = event.actionLabel.takeIf { it.isNotBlank() && it != event.action } ?: "访问记录"
            val source = if (event.ip.isBlank()) "" else " · 来源 IP：${event.ip}"
            ActivityRow(action, "${localTime(event.createdAt)}$source", event.detail.takeUnless { it == action }.orEmpty())
        }
    }
}

@Composable
private fun ActivityRow(title: String, time: String, detail: String = "") {
    Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, style = MaterialTheme.typography.labelLarge)
        Text(time, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (detail.isNotBlank()) Text(detail, style = MaterialTheme.typography.bodyMedium)
    }
}
