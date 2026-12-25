package desk.transit

import android.text.format.Formatter
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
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

@Composable
internal fun AddFiles(state: DeskState, actions: DeskActions, dismiss: () -> Unit) {
    DeskSheet("添加文件", dismiss) {
        Hint(if (state.running) "文件会复制到应用内。导入后，访客就能下载副本。"
            else "文件会复制到应用内。开启共享后，访客就能下载副本。")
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
        state.message?.let { Hint(it) }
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
