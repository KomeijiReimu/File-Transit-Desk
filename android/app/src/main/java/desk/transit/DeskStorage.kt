package desk.transit

import android.text.format.Formatter
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun StorageSettings(state: DeskState, actions: DeskActions, close: () -> Unit, revoke: () -> Unit) {
    val folder = state.exportFolder
    if (folder != null) {
        Text(folder, style = MaterialTheme.typography.titleSmall)
        state.exportFolderIssue?.let { Hint(it, error = true) }
    }
    Hint("从收件箱导出时，文件会复制到这里，原件仍留在收件箱。")
    Hint("应用需要保留文件夹的读写权限。只想保存一次，可在文件详情中选择“另存为”。")
    DeskButton(if (folder == null) "选择导出文件夹" else "重新选择", Modifier.fillMaxWidth(), Symbol.Folder,
        enabled = !state.storageBusy) { close(); actions.chooseExportFolder() }
    if (folder != null || state.exportFolderIssue != null) {
        DeskButton("撤销授权", Modifier.fillMaxWidth(), style = ButtonStyle.Warning,
            enabled = !state.storageBusy, onClick = revoke)
    }
}

internal val DeskState.copyAccessHint: String
    get() {
        val whenAvailable = if (running && !stopping) "导入后" else "开启共享后"
        return when {
            host == Loopback -> "$whenAvailable，只有本机能下载副本。要让其他设备访问，请在网络设置中选择 Wi-Fi 地址。"
            networkHint != null || host.isBlank() -> "要让其他设备下载副本，请连接 Wi-Fi，在网络设置中确认地址后开启共享。"
            else -> "$whenAvailable，访客就能下载副本。"
        }
    }

@Composable
internal fun AddFiles(state: DeskState, actions: DeskActions, dismiss: () -> Unit) {
    DeskSheet("添加文件", dismiss) {
        Hint("文件会复制到应用内。${state.copyAccessHint}")
        DeskButton("选择文件", Modifier.fillMaxWidth(), Symbol.File, enabled = state.canImport) {
            dismiss(); actions.pick()
        }
        DeskButton("从文件夹选择", Modifier.fillMaxWidth(), Symbol.Folder, ButtonStyle.Tinted,
            enabled = state.canImport) { dismiss(); actions.pickFolder() }
    }
}

@Composable
internal fun ImportSelection(state: DeskState, actions: DeskActions) {
    val folder = state.importFolder ?: return
    DeskSheet("选择要导入的文件", dismiss = actions::dismissFolder) {
        Hint("这里只列出“$folder”本层可导入的文件。找不到文件时，可返回并改用“选择文件”。")
        Hint("勾选的文件会复制到应用内，原件会保留。")
        if (LocalSheetNotice.current == null) state.message?.let { Hint(it) }
        if (state.stopping) Hint("共享停止后即可导入。")
        key(folder, state.folderFiles) {
            BatchPicker(state.folderFiles, "导入并添加到共享文件", state.canImport,
                actions::dismissFolder, actions::importSelected)
        }
    }
}

@Composable
internal fun ExportSelection(state: DeskState, actions: DeskActions, dismiss: () -> Unit) {
    DeskSheet("选择要导出的文件", dismiss) {
        val folder = state.exportFolder
        if (folder == null || state.exportFolderIssue != null) {
            Hint(state.exportFolderIssue ?: "请先选择导出文件夹。", error = true)
            DeskButton("重新选择", Modifier.fillMaxWidth(), Symbol.Folder, enabled = !state.storageBusy) {
                dismiss(); actions.chooseExportFolder()
            }
        } else {
            Hint("文件会复制到“$folder”，收件箱里的原件会保留。")
            val files = remember(state.incoming) { state.incoming.map { FolderFile(it, it, null) } }
            BatchPicker(files, "导出到文件夹", state.ready && !state.storageBusy, dismiss) {
                dismiss(); actions.exportToFolder(it)
            }
        }
    }
}

@Composable
internal fun PendingExports(state: DeskState, actions: DeskActions, dismiss: () -> Unit, settings: () -> Unit) {
    val pending = state.pendingExports
    val incoming = remember(state.incoming) { state.incoming.toHashSet() }
    // Match exact inbox paths: a legacy subfolder can contain the same basename.
    val retry = remember(pending, incoming) { pending.filter { it in incoming } }
    val folder = state.exportFolder
    val authorized = folder != null && state.exportFolderIssue == null
    DeskSheet("未导出的文件（${pending.size}）", dismiss) {
        Group {
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 252.dp).testTag("pending-export-list")) {
                itemsIndexed(pending, key = { _, name -> name }) { index, name ->
                    if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}
                        .padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(name, style = MaterialTheme.typography.bodyMedium)
                        if (name in state.uncertainExports) {
                            Text("可能有不完整的副本", color = MaterialTheme.colorScheme.error,
                                style = MaterialTheme.typography.bodySmall)
                        }
                        if (state.ready && name !in incoming) {
                            Text("收件箱中已找不到此文件", color = MaterialTheme.colorScheme.error,
                                style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        }
        if (state.storageBusy) {
            Text("正在处理文件…", Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelMedium)
        }
        if (!authorized) {
            Hint(state.exportFolderIssue ?: "请先选择导出文件夹。", error = true)
            Hint("选好文件夹后，请回到收件箱重试。")
            DeskButton("导出文件夹设置", Modifier.fillMaxWidth().testTag("pending-export-settings"),
                Symbol.Folder, enabled = !state.storageBusy, onClick = settings)
        } else {
            Hint(when {
                !state.ready -> "暂时无法读取收件箱。"
                retry.isEmpty() -> "收件箱中没有可重试的文件。"
                else -> "文件会复制到“$folder”。"
            })
            if (retry.any { it in state.uncertainExports }) {
                Text("重试前请检查上次的保存位置，以免重复导出。",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }
            DeskButton("重试导出（${retry.size}）", Modifier.fillMaxWidth().testTag("retry-exports"), Symbol.Refresh,
                enabled = state.ready && !state.storageBusy && retry.size in 1..100) {
                dismiss()
                actions.exportToFolder(retry)
            }
        }
        Text("未导出记录仅在本次应用运行期间保留。清除记录不会删除原件。",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        DeskButton("清除未导出记录", Modifier.fillMaxWidth().testTag("dismiss-pending-exports"),
            style = ButtonStyle.Quiet, enabled = !state.storageBusy) {
            dismiss()
            actions.dismissPendingExports()
        }
    }
}

@Composable
private fun BatchPicker(
    files: List<FolderFile>, action: String, enabled: Boolean, cancel: () -> Unit, confirm: (List<String>) -> Unit,
) {
    // Import IDs are one-use provider selection keys. Do not save them across process restarts.
    var selected by remember { mutableStateOf(emptySet<String>()) }
    val choices = remember(files, selected) { files.mapNotNull { it.id.takeIf(selected::contains) } }
    val context = LocalContext.current
    val field = LocalField.current
    val colors = field.colors
    Text("已选 ${choices.size} 个，最多 100 个", Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        style = MaterialTheme.typography.labelMedium, color = colors.primary)
    Group {
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 340.dp)) {
            items(files, key = { it.id }) { item ->
                val checked = item.id in selected
                val allowed = checked || choices.size < 100
                Row(Modifier.fillMaxWidth().background(if (checked) field.tinted else Color.Transparent)
                    .toggleable(checked, enabled = allowed, role = Role.Checkbox) {
                        selected = if (it) selected + item.id else selected - item.id
                    }.heightIn(min = 60.dp).padding(start = 14.dp, end = 10.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(end = 8.dp)) {
                        Text(item.name, style = MaterialTheme.typography.bodyMedium, maxLines = 3, overflow = TextOverflow.Ellipsis)
                        item.size?.let {
                            Text(Formatter.formatShortFileSize(context, it), color = colors.onSurfaceVariant,
                                style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    Checkbox(checked, onCheckedChange = null, enabled = allowed)
                }
            }
        }
    }
    DeskButton(action, Modifier.fillMaxWidth(), enabled = enabled && choices.size in 1..100) { confirm(choices) }
    DeskButton("取消", Modifier.fillMaxWidth(), style = ButtonStyle.Quiet, onClick = cancel)
}
