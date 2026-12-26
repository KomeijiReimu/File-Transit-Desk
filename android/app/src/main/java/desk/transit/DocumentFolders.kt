package desk.transit

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.IOException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CancellationException

data class FolderFile(val id: String, val name: String, val size: Long?)

internal data class FolderStatus(val name: String? = null, val issue: String? = null)
internal data class FolderEntry(val uri: Uri, val name: String, val size: Long, val modified: Long?)
internal data class FolderSelection(
    val tree: Uri, val name: String, val entries: Map<String, FolderEntry>, val truncated: Boolean,
) {
    val files get() = entries.map { (id, file) -> FolderFile(id, file.name, file.size) }
}

internal class StorageIssue(message: String) : IOException(message)
internal class NoSpace : IOException()

internal fun Throwable.outOfSpace() = generateSequence(this) { it.cause }.any {
    it is NoSpace || it is ErrnoException && it.errno == OsConstants.ENOSPC
}

internal fun ParcelFileDescriptor.regularSize(): Long? = try {
    val stat = Os.fstat(fileDescriptor)
    if (OsConstants.S_ISREG(stat.st_mode) && Os.lseek(fileDescriptor, 0, OsConstants.SEEK_CUR) == 0L)
        stat.st_size.takeIf { it >= 0 } else null
} catch (_: ErrnoException) {
    null
}

internal fun exportName(original: String, used: Set<String>): String {
    val dot = original.lastIndexOf('.').takeIf { it > 0 } ?: original.length
    for (index in 0..used.size) {
        val suffix = if (index == 0) "" else " ($index)"
        val ending = suffix + original.substring(dot)
        var stem = original.substring(0, dot)
        while (stem.isNotEmpty() && (stem + ending).toByteArray().size > 255) {
            stem = stem.dropLast(if (stem.last().isLowSurrogate()) 2 else 1)
        }
        if (stem.isEmpty()) break
        val candidate = stem + ending
        if (candidate.lowercase(Locale.ROOT) !in used) return candidate
    }
    throw StorageIssue("文件名过长，请使用另存为。")
}

internal const val EXPORT_LIMIT = 100
internal const val INCOMPLETE_EXPORT = "保存位置可能留有不完整文件，请检查后重试。"
internal data class ExportResult(
    val summary: String, val unfinished: List<String>, val uncertain: Set<String> = emptySet(),
)

private class UnconfirmedDocument(val original: Exception) : IOException(original)

// Only a fresh child in this tree is eligible for rollback. A failed create
// can still have side effects, but it gives us no safe target to delete.
internal fun writeNewDocument(
    tree: Uri, ids: MutableSet<String>, create: () -> Uri?, delete: (Uri) -> Boolean, write: (Uri) -> Unit,
) {
    val uri = try {
        val target = checkNotNull(create())
        check(target.scheme == ContentResolver.SCHEME_CONTENT && target.authority == tree.authority &&
            DocumentsContract.isTreeUri(target) &&
            DocumentsContract.getTreeDocumentId(target) == DocumentsContract.getTreeDocumentId(tree))
        val id = DocumentsContract.getDocumentId(target)
        check(id.isNotBlank() && id != DocumentsContract.getTreeDocumentId(tree) &&
            target == DocumentsContract.buildDocumentUriUsingTree(tree, id) && ids.add(id))
        target
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        throw UnconfirmedDocument(e)
    }
    try {
        write(uri)
    } catch (e: Exception) {
        val removed = runCatching { delete(uri) }.getOrDefault(false)
        if (removed || e is CancellationException) throw e
        throw UnconfirmedDocument(e)
    }
}

private fun exportFailure(total: Int, unfinished: List<String>, error: Exception, uncertain: Set<String> = emptySet()): ExportResult {
    if (error is CancellationException) throw error
    val reason = when {
        error.outOfSpace() -> "导出位置空间不足。"
        error is SecurityException -> "请重新授权导出文件夹。"
        error is StorageIssue -> error.message
        else -> null
    } ?: if (uncertain.isNotEmpty()) "" else "请检查文件和导出位置。"
    val warning = if (uncertain.isNotEmpty()) INCOMPLETE_EXPORT else ""
    return ExportResult("已导出 ${total - unfinished.size} 个，剩余 ${unfinished.size} 个未导出。$reason$warning", unfinished, uncertain)
}

internal fun exportBatch(names: List<String>, copy: (String) -> Unit): ExportResult {
    require(names.size in 1..EXPORT_LIMIT)
    // Keep the source names, not the collision-adjusted destination names.
    // Remove only confirmed writes, including a successful provider close.
    val unfinished = names.toMutableSet()
    require(unfinished.size == names.size)
    var failure: Exception? = null
    val uncertain = mutableSetOf<String>()
    for (name in names) {
        try {
            copy(name)
            unfinished.remove(name)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (e is UnconfirmedDocument) uncertain.add(name)
            val cause = (e as? UnconfirmedDocument)?.original ?: e
            val abort = cause.outOfSpace() || cause is SecurityException
            if (abort || failure == null || cause is StorageIssue) failure = cause
            if (abort) break
        }
    }
    return if (failure == null) ExportResult("已导出 ${names.size} 个文件。", emptyList())
        else exportFailure(names.size, unfinished.toList(), failure, uncertain)
}

private const val READ = Intent.FLAG_GRANT_READ_URI_PERMISSION
private const val WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION
private const val PERSIST = Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
private const val RESELECT = "导出文件夹已不可用，请重新选择。"
private const val IMPORT_LIMIT = 200
private const val EXPORT_SCAN_LIMIT = 10000
private val unsafeName = Regex("[\\p{Cc}\\p{Cf}/\\\\]")

// Only tree URIs obtained through the system picker enter this class. A
// document ID is opaque: never parse it as a filesystem path or join it to one.
internal class DocumentFolders(context: Context) {
    private val resolver = context.contentResolver
    private val prefs = context.getSharedPreferences("document-folders", Context.MODE_PRIVATE)
    private val saved get() = prefs.getString("tree", null)?.let(Uri::parse)

    private fun root(tree: Uri): Uri {
        require(tree.scheme == ContentResolver.SCHEME_CONTENT && !tree.authority.isNullOrEmpty() &&
            DocumentsContract.isTreeUri(tree) && tree.pathSegments.size == 2)
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    }

    private fun folderName(tree: Uri, writable: Boolean): String {
        val columns = arrayOf(Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS)
        return checkNotNull(resolver.query(root(tree), columns, null, null, null)).use { rows ->
            check(rows.moveToFirst() && rows.getString(1) == Document.MIME_TYPE_DIR)
            if (writable && rows.getInt(2) and Document.FLAG_DIR_SUPPORTS_CREATE == 0) {
                throw StorageIssue("此文件夹不支持新建文件，请选择其他位置。")
            }
            rows.getString(0).orEmpty().replace(unsafeName, "_").take(120).ifBlank { "所选文件夹" }
        }
    }

    private fun held(tree: Uri): Int {
        val grant = resolver.persistedUriPermissions.firstOrNull { it.uri == tree } ?: return 0
        return (if (grant.isReadPermission) READ else 0) or (if (grant.isWritePermission) WRITE else 0)
    }

    private fun release(tree: Uri) {
        val modes = held(tree)
        if (modes != 0) resolver.releasePersistableUriPermission(tree, modes)
    }

    private fun releasePrevious() {
        val previous = prefs.getString("release", null)?.let(Uri::parse) ?: return
        if (previous != saved) release(previous)
        check(prefs.edit().remove("release").commit())
    }

    fun status(): FolderStatus {
        // Retry a release if replacement committed just before process death.
        runCatching { releasePrevious() }
        val tree = saved ?: return FolderStatus()
        return try {
            check(held(tree) == (READ or WRITE))
            FolderStatus(folderName(tree, true))
        } catch (_: Exception) {
            FolderStatus(prefs.getString("name", "所选文件夹"), RESELECT)
        }
    }

    fun remember(tree: Uri, flags: Int) {
        val modes = READ or WRITE
        if (flags and (modes or PERSIST) != (modes or PERSIST)) {
            throw StorageIssue("此位置无法长期读写，请换一个文件夹或使用另存为。")
        }
        val name = folderName(tree, true)
        releasePrevious()
        val old = saved
        val oldName = prefs.getString("name", null)
        val before = held(tree)
        try {
            resolver.takePersistableUriPermission(tree, modes)
            check(held(tree) == modes)
            check(prefs.edit().putString("tree", tree.toString()).putString("name", name)
                .putString("release", old?.takeIf { it != tree }?.toString()).commit())
        } catch (_: Exception) {
            // A failed commit may still have changed SharedPreferences in memory.
            prefs.edit().putString("tree", old?.toString()).putString("name", oldName).remove("release").commit()
            val added = modes and before.inv()
            if (added != 0) runCatching { resolver.releasePersistableUriPermission(tree, added) }
            throw StorageIssue("无法记住此文件夹，请换一个位置或使用另存为。")
        }
        try {
            releasePrevious()
        } catch (_: Exception) {
            throw StorageIssue("已保存新位置。旧文件夹的授权暂时无法撤销，请刷新重试。")
        }
    }

    fun forget() {
        releasePrevious()
        saved?.let { release(it) }
        check(prefs.edit().clear().commit())
    }

    private fun children(tree: Uri, columns: Array<String>, signal: CancellationSignal? = null, visit: (Cursor) -> Unit) {
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        signal?.throwIfCanceled()
        checkNotNull(resolver.query(uri, columns, null, null, null, signal)).use { rows ->
            signal?.throwIfCanceled()
            if (rows.extras.getBoolean(DocumentsContract.EXTRA_LOADING) || rows.extras.containsKey(DocumentsContract.EXTRA_ERROR)) {
                throw StorageIssue("暂时无法读取完整的文件列表，请稍后再试。")
            }
            visit(rows)
        }
    }

    fun select(tree: Uri, flags: Int): FolderSelection {
        if (flags and (READ or PERSIST) != (READ or PERSIST)) {
            throw StorageIssue("此位置只提供临时授权，请改用文件选择器导入。")
        }
        val name = folderName(tree, false)
        val files = linkedMapOf<String, FolderEntry>()
        val truncated = scan(tree) { uri, title, declared, modified ->
            val size = runCatching { resolver.openFileDescriptor(uri, "r")?.use { it.regularSize() } }.getOrNull()
            if (size != null && (declared == null || declared == size)) {
                files[UUID.randomUUID().toString()] = FolderEntry(uri, title, size, modified)
            }
        }
        if (files.isEmpty()) {
            val scope = if (truncated) "在前 $IMPORT_LIMIT 项中" else ""
            throw StorageIssue("${scope}未找到可直接读取的文件，请改用文件选择器导入。")
        }
        return FolderSelection(tree, name, files, truncated)
    }

    // Re-list before copying; a stale selection must not follow a renamed,
    // moved, replaced or newly virtual document. Never accept a URI from UI.
    fun selected(selection: FolderSelection, ids: List<String>, signal: CancellationSignal? = null): List<ShareSource.Document> {
        require(ids.size in 1..100 && ids.distinct().size == ids.size)
        val requested = ids.map { checkNotNull(selection.entries[it]) }.associateBy { it.uri }
        val found = mutableListOf<ShareSource.Document>()
        scan(selection.tree, signal) { uri, title, size, modified ->
            val old = requested[uri] ?: return@scan
            if (old.name == title && old.modified == modified && (size == null || old.size == size)) {
                found.add(ShareSource.Document(uri, old))
            }
        }
        if (found.size != ids.size) throw StorageIssue("所选文件已改变，请重新选择。")
        return found
    }

    private fun scan(tree: Uri, signal: CancellationSignal? = null, visit: (Uri, String, Long?, Long?) -> Unit): Boolean {
        val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
            Document.COLUMN_FLAGS, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED)
        val seen = mutableSetOf<String>()
        var count = 0
        children(tree, columns, signal) { rows ->
            while (rows.moveToNext() && ++count <= IMPORT_LIMIT) {
                signal?.throwIfCanceled()
                val id = rows.getString(0)?.takeIf { it.isNotEmpty() } ?: continue
                check(seen.add(id))
                val title = rows.getString(1) ?: continue
                val mime = rows.getString(2) ?: continue
                if (mime.isBlank() || mime == Document.MIME_TYPE_DIR || rows.isNull(3) ||
                    rows.getInt(3) and (Document.FLAG_VIRTUAL_DOCUMENT or Document.FLAG_PARTIAL) != 0 ||
                    title.isBlank() || title != title.trim() || title == "." || title == ".." ||
                    title.toByteArray().size > 240 || unsafeName.containsMatchIn(title)) continue
                val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                visit(uri, title, if (rows.isNull(4)) null else rows.getLong(4), if (rows.isNull(5)) null else rows.getLong(5))
            }
        }
        return count > IMPORT_LIMIT
    }

    fun export(names: List<String>, storage: PrivateFiles, isCurrent: (String) -> Boolean = { true }): ExportResult {
        require(names.size in 1..EXPORT_LIMIT && names.distinct().size == names.size)
        val used = mutableSetOf<String>()
        val ids = mutableSetOf<String>()
        val tree = try {
            val target = saved ?: throw StorageIssue("请先选择导出文件夹。")
            if (held(target) != (READ or WRITE)) throw StorageIssue(RESELECT)
            folderName(target, true)
            children(target, arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME)) { rows ->
                while (rows.moveToNext()) {
                    if (ids.size >= EXPORT_SCAN_LIMIT) throw StorageIssue("文件夹中的项目太多，请换一个位置或使用另存为。")
                    check(ids.add(checkNotNull(rows.getString(0))))
                    used.add(checkNotNull(rows.getString(1)).lowercase(Locale.ROOT))
                }
            }
            target
        } catch (e: Exception) {
            return exportFailure(names.size, names.toList(), e)
        }
        return exportBatch(names) { name ->
            if (!isCurrent(name)) throw StorageIssue("收件箱已更新，请重新选择文件。")
            val filename = exportName(name.substringAfterLast('/').replace(unsafeName, "_"), used)
            val parent = root(tree)
            writeNewDocument(tree, ids,
                create = { DocumentsContract.createDocument(resolver, parent, "application/octet-stream", filename) },
                delete = { DocumentsContract.deleteDocument(resolver, it) },
            ) { uri ->
                used.add(filename.lowercase(Locale.ROOT))
                if (!isCurrent(name)) throw StorageIssue("收件箱已更新，请重新选择文件。")
                storage.export(name, uri) { isCurrent(name) }
            }
        }
    }
}
