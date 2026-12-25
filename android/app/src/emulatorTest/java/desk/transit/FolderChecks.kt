package desk.transit

import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.runBlocking

// In-process fixture only: no exported component or real document grant.
private class FixtureProvider(private val sample: File) : ContentProvider() {
    var renamed = false
    override fun onCreate() = true
    override fun getType(uri: Uri) = "text/plain"
    override fun insert(uri: Uri, values: ContentValues?): Uri? = error("unexpected insert")
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = error("unexpected delete")
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = error("unexpected update")

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): MatrixCursor {
        val rows = MatrixCursor(checkNotNull(projection))
        if (uri.lastPathSegment == "children") {
            check(DocumentsContract.getDocumentId(uri) == "parent")
            fun entry(id: String, title: String, type: String?, flags: Int = 0) {
                rows.addRow(arrayOf<Any?>(id, title, type, flags, sample.length(), 1234L))
            }
            entry("child", if (renamed) "changed.txt" else "approved.txt", "text/plain")
            entry("dir", "nested", Document.MIME_TYPE_DIR)
            entry("cloud", "not-ready.txt", "text/plain", Document.FLAG_PARTIAL)
            entry("virtual", "converted.txt", "text/plain", Document.FLAG_VIRTUAL_DOCUMENT)
            entry("unknown", "unknown", null)
            entry("path", "../unsafe", "text/plain")
            entry("denied", "unreadable.txt", "text/plain")
        } else {
            check(DocumentsContract.getDocumentId(uri) == "parent")
            rows.addRow(arrayOf<Any>("Fixture", Document.MIME_TYPE_DIR, Document.FLAG_DIR_SUPPORTS_CREATE))
        }
        return rows
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (DocumentsContract.getDocumentId(uri) != "child") throw SecurityException()
        return ParcelFileDescriptor.open(sample, ParcelFileDescriptor.MODE_READ_ONLY)
    }
}

internal fun checkFolderAccess(app: Context) {
    val root = Files.createTempDirectory(app.cacheDir.canonicalFile.toPath(), "saf-").toFile()
    val sample = File(root, "sample")
    val outbox = File(root, "outbox")
    try {
        check(outbox.mkdir())
        sample.writeText("fixture")
        val provider = FixtureProvider(sample)
        val resolver = ContentResolver.wrap(provider)
        val context = object : ContextWrapper(app) {
            override fun getContentResolver() = resolver
        }
        val folders = DocumentFolders(context)
        val uri = DocumentsContract.buildTreeDocumentUri("desk.transit.fixture", "parent")
        // A saved URI without a surviving platform grant must never be used.
        // Isolate preferences; do not modify any real grants or app settings.
        val settings = app.getSharedPreferences("acceptance-saf", Context.MODE_PRIVATE)
        val restarted = object : ContextWrapper(app) {
            override fun getSharedPreferences(name: String?, mode: Int) = settings
        }
        check(settings.edit().putString("tree", uri.toString()).putString("name", "Fixture").commit())
        val invalid = DocumentFolders(restarted).status()
        check(invalid.name == "Fixture" && invalid.issue != null)
        DocumentFolders(restarted).forget()
        check(DocumentFolders(restarted).status() == FolderStatus())
        val read = Intent.FLAG_GRANT_READ_URI_PERMISSION
        check(runCatching { folders.remember(uri, read or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) }.exceptionOrNull() is StorageIssue)
        check(runCatching { folders.select(uri, read) }.exceptionOrNull() is StorageIssue)
        val selection = folders.select(uri, read or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        val item = selection.files.single()
        check(item.name == "approved.txt" && item.size == sample.length() && !selection.truncated)
        check(runCatching { folders.selected(selection, listOf("child")) }.isFailure)
        val sources = folders.selected(selection, listOf(item.id))
        var registered = false
        runBlocking {
            PrivateFiles(context, root).importCopies(sources, { true }) { copies ->
                val copy = File(outbox, copies.single())
                check(copy.name == item.name && copy.readText() == sample.readText())
                registered = true
                false // Simulate rejected publication; remove only the staged copy.
            }
        }
        check(registered && outbox.list()?.isEmpty() == true && sample.readText() == "fixture")
        provider.renamed = true
        check(runCatching { folders.selected(selection, listOf(item.id)) }.exceptionOrNull() is StorageIssue)
        val pipe = ParcelFileDescriptor.createPipe()
        try {
            check(pipe[0].regularSize() == null)
        } finally {
            pipe.forEach { it.close() }
        }
    } finally {
        sample.delete()
        outbox.delete()
        root.delete()
    }
    check(exportName("Copy.TXT", setOf("copy.txt", "copy (1).txt")) == "Copy (2).TXT")
    check(exportName("报告", setOf("报告")) == "报告 (1)")
    var attempts = 0
    val summary = exportBatch(listOf("one", "two", "three", "four")) {
        attempts++
        if (it == "two") throw java.io.IOException()
        if (it == "three") throw NoSpace()
    }
    check(attempts == 3 && "已导出 1 个" in summary && "3 个未导出" in summary && "空间不足" in summary)
}
