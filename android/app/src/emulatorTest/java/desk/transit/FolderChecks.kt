package desk.transit

import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.database.MatrixCursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.OperationCanceledException
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.nio.file.Files
import java.util.concurrent.FutureTask
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield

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
        if (uri.lastPathSegment == "stream") {
            rows.addRow(arrayOf<Any?>("stream.txt", null))
        } else if (uri.lastPathSegment == "children") {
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
        if (uri.lastPathSegment == "stream") {
            val pipe = ParcelFileDescriptor.createPipe()
            ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]).use { it.write(sample.readBytes()) }
            return pipe[0]
        }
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
        val restored = DocumentFolders(restarted)
        val invalid = restored.status()
        check(invalid.name == "Fixture" && invalid.issue != null)
        val names = listOf("sample.txt", "旧收件箱/sample.txt")
        val storage = PrivateFiles(context, root)
        val revoked = restored.export(names, storage)
        check(revoked.unfinished == names && checkNotNull(invalid.issue) in revoked.summary)
        val pending = DeskState(incoming = names, exporting = names).finishExports(revoked)
        check(pending.pendingExports == names && pending.exporting.isEmpty())
        restored.forget()
        check(DocumentFolders(restarted).status() == FolderStatus())
        val missing = restored.export(names, storage)
        check(missing.unfinished == names && "请先选择导出文件夹" in missing.summary)
        val read = Intent.FLAG_GRANT_READ_URI_PERMISSION
        check(runCatching { folders.remember(uri, read or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) }.exceptionOrNull() is StorageIssue)
        check(runCatching { folders.select(uri, read) }.exceptionOrNull() is StorageIssue)
        val selection = folders.select(uri, read or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        val item = selection.files.single()
        check(item.name == "approved.txt" && item.size == sample.length() && !selection.truncated)
        check(runCatching { folders.selected(selection, listOf("child")) }.isFailure)
        val sources = folders.selected(selection, listOf(item.id))
        val stopped = CancellationSignal().apply { cancel() }
        check(runCatching { folders.selected(selection, listOf(item.id), stopped) }.exceptionOrNull() is OperationCanceledException)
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
        checkImportCopies(context, root, outbox)
        check(outbox.list()?.isEmpty() == true && sample.readText() == "fixture")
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
    checkExportRecovery()
    checkDocumentCleanup()
    checkStorageSerialization()
    checkFilePickerRetention()
}

private fun checkFilePickerRetention() {
    // Exercise the real ViewModel store with a different owner after rotation.
    // Keep failed checks on the instrumentation thread, not the app main loop.
    val checks = FutureTask<Unit> {
        fun owner(store: ViewModelStore) = object : ViewModelStoreOwner {
            override val viewModelStore = store
        }
        fun picker(store: ViewModelStore) = ViewModelProvider(owner(store))[FilePickerState::class.java]
        val retained = ViewModelStore()
        val separate = ViewModelStore()
        try {
            val original = DeskState(ready = true, running = true, serviceId = "service", managementId = "first")
            val changed = original.copy(managementId = "second")
            val first = picker(retained)
            val request = checkNotNull(first.begin(original.importTarget))
            val recreated = picker(retained)
            check(recreated.restore("stale-key") == request)
            check(recreated.key == request && recreated.begin(changed.importTarget) == null)
            val other = picker(separate)
            // A fresh process has only the registry key. onResume must not
            // detach the callback before a delayed result can be rejected.
            check(other.restore(request) == request && other.key == request)
            check(picker(separate).restore(null) == request)
            check(other.consume(request) == null && other.key == null)

            // A new choice can abandon the orphan even if it never returns.
            check(other.restore(request) == request)
            val otherRequest = checkNotNull(other.begin(changed.importTarget))
            check(otherRequest != request && other.key == otherRequest)
            check(other.consume(request) == null && recreated.consume(otherRequest) == null)
            val result = checkNotNull(recreated.consume(request))
            check(original.sameImportTarget(result) && !changed.sameImportTarget(result))
            check(recreated.consume(request) == null && other.consume(otherRequest) == changed.importTarget)

            // Both an empty result and a failed launch consume their own slot.
            val stopped = ImportTarget(null, false, null)
            repeat(2) {
                val next = checkNotNull(recreated.begin(stopped))
                check(recreated.consume(request) == null && recreated.consume(next) == stopped)
                check(recreated.key == null)
            }
            val abandoned = checkNotNull(recreated.begin(original.importTarget))
            retained.clear()
            check(recreated.consume(abandoned) == null && picker(retained).consume(abandoned) == null)
        } finally {
            retained.clear()
            separate.clear()
        }
    }
    InstrumentationRegistry.getInstrumentation().runOnMainSync(checks)
    checks.get()
}

private fun checkImportCopies(context: Context, root: File, outbox: File) = runBlocking {
    val inbox = File(root, "desk-inbox")
    check(inbox.mkdir())
    val original = File(inbox, "large.bin")
    val content = ByteArray(3 * 128 * 1024 + 17) { (it % 251).toByte() }
    original.writeBytes(content)
    val sentinel = File(outbox, "unrelated.txt").apply { writeText("keep") }
    val source = ShareSource.Incoming(original.name)
    val stream = ShareSource.Document(Uri.parse("content://desk.transit.fixture/document/stream"))
    var ticks = 0L
    // Advance a deterministic clock per chunk. No sleeping or provider timing.
    val storage = PrivateFiles(context, root) { ticks += 80L; ticks }
    fun checkIsolated() {
        check(original.readBytes().contentEquals(content) && sentinel.readText() == "keep")
        check(outbox.list()?.toList() == listOf(sentinel.name))
    }
    try {
        val known = mutableListOf<Long>()
        val unknown = mutableListOf<Long>()
        val verified = mutableListOf<String>()
        storage.importCopies(listOf(source, stream), { verified.add(it) }, progress = { index, name, bytes, size ->
            when (index) {
                1 -> { check(name == original.name && size == content.size.toLong()); known.add(bytes) }
                2 -> { check(name == "stream.txt" && size == null); unknown.add(bytes) }
                else -> error("unexpected index")
            }
        }) { names ->
            check(File(outbox, names.first()).readBytes().contentEquals(content))
            check(File(outbox, names.last()).readText() == "fixture")
            false
        }
        check(verified.size == 2 && known.first() == 0L && known.last() == content.size.toLong())
        check(known.size >= 3 && known.zipWithNext().all { (a, b) -> a < b })
        check(unknown.first() == 0L && unknown.last() == 7L)
        checkIsolated()

        for (atEnd in listOf(false, true)) {
            val signal = CancellationSignal()
            var entered = false
            var checked = false
            val canceled = runCatching {
                storage.importCopies(listOf(source, source), { checked = true; true }, signal,
                    progress = { index, _, bytes, size ->
                        if (index == 2 && bytes > 0 && (bytes == size) == atEnd) signal.cancel()
                    }) { entered = true; true }
            }.exceptionOrNull()
            check(canceled is OperationCanceledException && canceled.message != IMPORT_CANCEL_INCOMPLETE)
            check(signal.isCanceled && !entered && !checked)
            checkIsolated()
        }

        // A nonempty staging directory is not ours to remove recursively.
        val signal = CancellationSignal()
        var extra: File? = null
        try {
            val stopped = runCatching {
                storage.importCopies(listOf(source), { error("unexpected discard check") }, signal,
                    progress = { _, _, bytes, _ ->
                        if (bytes > 0) {
                            val directory = checkNotNull(outbox.listFiles()).single { it.isDirectory }
                            extra = File(directory, "other.txt").apply { writeText("keep") }
                            signal.cancel()
                        }
                    }) { error("unexpected publication") }
            }.exceptionOrNull()
            check(stopped is OperationCanceledException && stopped.message == IMPORT_CANCEL_INCOMPLETE)
            check(checkNotNull(extra).readText() == "keep")
        } finally {
            extra?.delete()
            extra?.parentFile?.delete()
        }
        checkIsolated()

        val refused = java.io.IOException("rejected")
        val thrown = runCatching {
            storage.importCopies(listOf(source), { true }) { throw refused }
        }.exceptionOrNull()
        check(thrown === refused)
        checkIsolated()
        val ordinary = runCatching {
            storage.importCopies(listOf(source), { true }, progress = { _, _, _, _ -> throw NoSpace() }) { true }
        }.exceptionOrNull()
        check(ordinary is StorageIssue && "空间不足" in ordinary.message.orEmpty())
        checkIsolated()

        // Even a throwing registration may have published some of the copies.
        // The fourth path is replaced while its original inode is still alive.
        val held = File(root, "moved.bin")
        val names = mutableListOf<String>()
        val checks = mutableListOf<String>()
        try {
            val failure = runCatching {
                storage.importCopies(List(4) { source }, { name ->
                    checks.add(name)
                    when (name) {
                        names[0] -> false
                        names[1] -> throw java.io.IOException()
                        else -> true
                    }
                }) { copies ->
                    names.addAll(copies)
                    val replaced = File(outbox, names[3])
                    Files.move(replaced.toPath(), held.toPath())
                    replaced.writeText("replacement")
                    throw refused
                }
            }.exceptionOrNull()
            check(failure is StorageIssue && checks == names && checks.size == 4)
            for (name in names.take(2)) check(File(outbox, name).readBytes().contentEquals(content))
            check(!File(outbox, names[2]).exists() && File(outbox, names[3]).readText() == "replacement")
        } finally {
            held.delete()
            for (name in names) {
                val file = File(outbox, name)
                file.delete()
                file.parentFile?.delete()
            }
        }
        checkIsolated()
        for (cancel in listOf(false, true)) {
            val retained = mutableListOf<String>()
            try {
                val failure = runCatching {
                    storage.importCopies(listOf(source), { false }) { copies ->
                        retained.addAll(copies)
                        if (cancel) throw OperationCanceledException()
                        false
                    }
                }.exceptionOrNull()
                if (cancel) check(failure is OperationCanceledException && failure.message == IMPORT_CANCEL_INCOMPLETE)
                else check(failure is StorageIssue)
                check(File(outbox, retained.single()).readBytes().contentEquals(content))
            } finally {
                for (name in retained) {
                    val file = File(outbox, name)
                    file.delete()
                    file.parentFile?.delete()
                }
            }
            checkIsolated()
        }
    } finally {
        sentinel.delete()
        original.delete()
        inbox.delete()
    }
}

private fun checkDocumentCleanup() {
    val tree = DocumentsContract.buildTreeDocumentUri("desk.transit.fixture", "parent")
    fun child(id: String) = DocumentsContract.buildDocumentUriUsingTree(tree, id)
    val names = listOf("one.txt", "two.txt", "three.txt")
    val warning = "保存位置可能留有不完整文件，请检查后重试。"
    for (failure in listOf(NoSpace(), SecurityException())) {
        val attempts = mutableListOf<String>()
        val deleted = mutableListOf<Uri>()
        val result = exportBatch(names) { name ->
            attempts.add(name)
            writeNewDocument(tree, mutableSetOf(), create = { child(name) }, delete = {
                deleted.add(it)
                if (failure is NoSpace) throw SecurityException()
                false
            }) { throw failure }
        }
        check(attempts == names.take(1) && deleted == listOf(child(names.first())))
        check(result.unfinished == names && warning in result.summary)
        check(result.uncertain == setOf(names.first())) // Never mark the unattempted tail.
        check(if (failure is NoSpace) "空间不足" in result.summary else "重新授权" in result.summary)
    }

    val existing = mutableSetOf("prior")
    val targets = listOf(null, child("prior"), child("parent"), Uri.parse("content://elsewhere/document/1"))
    for (target in targets) {
        var touched = false
        val result = exportBatch(names.take(1)) {
            writeNewDocument(tree, existing, create = { target }, delete = { touched = true; true }) { touched = true }
        }
        check(!touched && result.unfinished == names.take(1) && warning in result.summary)
    }
    val deleted = mutableListOf<Uri>()
    val partial = exportBatch(names) { name ->
        writeNewDocument(tree, existing, create = { child(name) }, delete = { deleted.add(it) }) {
            if (name == names.first()) throw StorageIssue("无法读取文件。")
        }
    }
    check(deleted == listOf(child(names.first())) && partial.unfinished == names.take(1))
    check("无法读取文件。" in partial.summary && warning !in partial.summary && partial.uncertain.isEmpty())
    val uncertain = exportBatch(names) { name ->
        if (name == names.first()) writeNewDocument(tree, existing, create = { throw java.io.IOException() },
            delete = { deleted.add(it) }) {}
        if (name == names.last()) throw NoSpace()
    }
    check(deleted.size == 1 && uncertain.unfinished == listOf(names.first(), names.last()))
    check(warning in uncertain.summary && "空间不足" in uncertain.summary)
    check(uncertain.uncertain == setOf(names.first()))
    val pending = DeskState(incoming = names, exporting = names).finishExports(uncertain)
    val retry = pending.copy(exporting = pending.pendingExports)
        .finishExports(exportBatch(pending.pendingExports) { throw SecurityException() })
    check(retry.uncertainExports == setOf(names.first()) && warning in retry.message.orEmpty())
    check(retry.withInbox(null).uncertainExports == retry.uncertainExports)
    check(retry.withInbox(names.drop(1)).withInbox(names).uncertainExports.isEmpty())
    check(retry.clearExports().uncertainExports.isEmpty() && retry.clearExports().pendingExports.isEmpty())
    val success = retry.copy(exporting = names.take(1)).finishExports(exportBatch(names.take(1)) {})
    check(success.uncertainExports.isEmpty() && success.pendingExports == listOf(names.last()))
}

private fun checkStorageSerialization() = runBlocking {
    val names = listOf("one.txt", "two.txt")
    val state = MutableStateFlow(DeskState(ready = true, incoming = names, pendingExports = names,
        uncertainExports = names.toSet()))
    val work = StorageWork(this, state)
    fun choose() = checkNotNull(work.selectSaveAs(names.first()))
    val selected = choose()
    val rejected = exportBatch(names) { throw SecurityException() }
    val order = mutableListOf<String>()
    // Hold the provider lock so that a picker result arrives after the batch
    // reserved its slot but before it could write or publish any failures.
    work.mutex.lock()
    val save = try {
        work.folder(names, refresh = { order.add("refresh") }) {
            order.add("batch")
            state.update { it.finishExports(rejected) }
        }
        val queued = work.saveAs(selected) { order.add("save") }
        yield()
        check(state.value.storageBusy && !queued.isCompleted && order.isEmpty())
        queued
    } finally {
        work.mutex.unlock()
    }
    save.join()
    check(order == listOf("batch", "refresh", "save"))
    check(state.value.pendingExports == names.drop(1) && !state.value.storageBusy)
    check(state.value.uncertainExports == setOf(names.last()) && state.value.saveSources.isEmpty())
    check(state.value.message == "已导出 one.txt。")

    // A new request immediately after the acknowledgement must be accepted.
    val next = work.folder(names, refresh = {}) { state.update { it.finishExports(rejected) } }
    check(state.value.storageBusy)
    checkNotNull(next).join()
    check(!state.value.storageBusy && state.value.pendingExports.toSet() == names.toSet())
    val failedSave = work.saveAs(choose()) { throw NoSpace() }
    check(state.value.storageBusy)
    check(work.folder(names, refresh = {}) { order.add("overlap") } == null)
    failedSave.join()
    check(!state.value.storageBusy && state.value.pendingExports.toSet() == names.toSet())
    check("目标文件可能不完整" in state.value.message.orEmpty())

    // A later upload with the same name has its own failed export. Neither a
    // picker callback nor an already queued write may take over that record.
    fun replaceSource() {
        state.update { it.withInbox(names.drop(1)) }
        state.update { it.withInbox(names).copy(pendingExports = names, uncertainExports = names.toSet()) }
    }
    fun checkReplacement() {
        check(!state.value.storageBusy && state.value.saveSources.isEmpty())
        check(state.value.pendingExports == names && state.value.uncertainExports == names.toSet())
    }
    var writes = 0
    val stalePicker = choose()
    replaceSource()
    work.saveAs(stalePicker) { writes++ }.join()
    check(writes == 0)
    checkReplacement()

    val waiting = choose()
    work.mutex.lock()
    val queued = try {
        checkNotNull(work.folder(names, refresh = {}) { state.update { it.finishExports(rejected) } })
        val job = work.saveAs(waiting) { writes++ }
        yield()
        check(state.value.storageBusy && !job.isCompleted)
        replaceSource()
        job
    } finally {
        work.mutex.unlock()
    }
    queued.join()
    check(writes == 0)
    checkReplacement()

    // Invalidation after the source was opened still forbids clearing the new record.
    work.saveAs(choose()) { replaceSource() }.join()
    checkReplacement()
    val unrelated = choose()
    state.update { it.withInbox(names.take(1)).withInbox(names) }
    work.saveAs(unrelated) { writes++ }.join()
    check(writes == 1 && state.value.pendingExports.isEmpty() && state.value.uncertainExports.isEmpty())
}

private fun checkExportRecovery() {
    val names = listOf("one.txt", "旧收件箱/one.txt", "two.txt", "收件箱/sub/two.txt", "three.txt")
    val failed = listOf(names[1], names[3])
    val attempts = mutableListOf<String>()
    val partial = exportBatch(names) {
        attempts.add(it)
        if (it in failed) throw java.io.IOException()
    }
    check(attempts == names && partial.unfinished == failed && "已导出 3 个" in partial.summary)
    val initial = DeskState(incoming = names, exporting = names).finishExports(partial)
    check(initial.pendingExports == failed && initial.message == partial.summary)

    val other = listOf(names.first())
    val unrelated = initial.copy(exporting = other).finishExports(exportBatch(other) {})
    check(unrelated.pendingExports == failed)
    attempts.clear()
    val retry = exportBatch(unrelated.pendingExports) { attempts.add(it) }
    check(attempts == failed && retry.unfinished.isEmpty())
    check(unrelated.copy(exporting = failed).finishExports(retry).pendingExports.isEmpty())

    for (abort in listOf(NoSpace(), SecurityException())) {
        attempts.clear()
        val stopped = exportBatch(names) {
            attempts.add(it)
            if (it == names[0]) throw java.io.IOException()
            if (it == names[2]) throw abort
        }
        check(attempts == names.take(3) && stopped.unfinished == names - names[1])
        check("已导出 1 个" in stopped.summary && "4 个未导出" in stopped.summary)
        check(if (abort is NoSpace) "空间不足" in stopped.summary else "重新授权" in stopped.summary)
    }

    // A temporary scan failure does not clear retries. A confirmed removal
    // invalidates even an in-flight retry if a new file reuses the old name.
    check(initial.withInbox(null).pendingExports == failed)
    val refreshed = initial.copy(exporting = failed).withInbox(names - failed.first()).withInbox(names)
    check(refreshed.pendingExports == failed.drop(1) && refreshed.exporting == failed.drop(1))
    val rejected = exportBatch(failed) { throw SecurityException() }
    check(refreshed.finishExports(rejected).pendingExports == failed.drop(1))

    val full = List(EXPORT_LIMIT) { "old-$it.txt" }
    val overflow = DeskState(incoming = full + other, pendingExports = full, exporting = other)
        .finishExports(exportBatch(other) { throw NoSpace() })
    check(overflow.pendingExports == full && overflow.message.orEmpty().contains("列表已满"))
}
