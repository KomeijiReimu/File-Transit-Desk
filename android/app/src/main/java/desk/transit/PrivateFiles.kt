package desk.transit

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.CancellationSignal
import android.os.OperationCanceledException
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.util.UUID
import java.util.concurrent.CancellationException

// Files.walk can fail both when opening the stream and during lazy iteration.
// A failed listing is not an empty inbox or a failed host observation.
internal fun scanInbox(scan: () -> List<String>): List<String>? = try {
    scan()
} catch (e: CancellationException) {
    throw e
} catch (_: Exception) {
    null
}

internal sealed interface ShareSource {
    data class Document(val uri: Uri, val selected: FolderEntry? = null) : ShareSource
    data class Incoming(val name: String) : ShareSource
}

private data class CopySource(val name: String, val stream: InputStream, val size: Long?)
private const val RESERVE = 64L * 1024 * 1024
private const val PROGRESS_INTERVAL_MS = 150L
internal const val IMPORT_CANCEL_INCOMPLETE = "已取消导入，部分临时副本可能仍占用手机空间。"
private const val IMPORT_INCOMPLETE = "无法确认导入结果，请先查看共享文件，再决定是否重新导入。"

private fun Path.identity(directory: Boolean): Pair<Long, Long> {
    val stat = Os.lstat(toString())
    check(if (directory) OsConstants.S_ISDIR(stat.st_mode) else OsConstants.S_ISREG(stat.st_mode))
    return stat.st_dev to stat.st_ino
}

// A failed CREATE_NEW does not confer ownership of an existing file. Also
// refuse to remove replacements, symlinks or unexpected directory contents.
private class StagedCopy(val path: Path, val relative: String) {
    var directoryId: Pair<Long, Long>? = null
    var fileId: Pair<Long, Long>? = null

    fun discard(): Boolean {
        val directory = path.parent
        if (Files.notExists(directory, NOFOLLOW_LINKS)) return true
        if (directory.toRealPath() != directory || directory.identity(true) != directoryId) return false
        if (!Files.notExists(path, NOFOLLOW_LINKS)) {
            if (path.identity(false) != fileId) return false
            Files.delete(path)
        }
        Files.delete(directory) // never recursive
        return true
    }
}

internal class PrivateFiles(
    context: Context, private val root: File, private val elapsed: () -> Long = SystemClock::elapsedRealtime,
) {
    private val resolver = context.contentResolver
    private val inbox get() = File(root, "desk-inbox").toPath()
    private val legacy get() = File(root, "inbox").toPath()
    private val outbox get() = File(root, "outbox").toPath()

    fun listInbox(): List<String> = list(inbox) + list(legacy)

    private fun list(directory: Path): List<String> {
        check(Files.isDirectory(directory, NOFOLLOW_LINKS) && directory.toRealPath() == directory)
        return Files.walk(directory, 64).use { entries ->
            entries.iterator().asSequence()
                .filter { Files.isRegularFile(it, NOFOLLOW_LINKS) }
                .filterNot { it.fileName.toString().let { name -> name.startsWith(".upload-") && name.endsWith(".tmp") } }
                .map {
                    val name = directory.relativize(it).toString()
                    when {
                        directory == legacy -> "旧收件箱/$name"
                        '/' in name -> "收件箱/$name"
                        else -> name
                    }
                }.sorted().toList()
        }
    }

    private fun inboxSource(name: String): Path {
        val (directory, relative) = when {
            name.startsWith("旧收件箱/") -> legacy to name.removePrefix("旧收件箱/")
            name.startsWith("收件箱/") -> inbox to name.removePrefix("收件箱/")
            else -> inbox to name.also { require('/' !in it) }
        }
        val source = directory.resolve(relative)
        val file = source.fileName.toString()
        require(!file.startsWith(".upload-") || !file.endsWith(".tmp"))
        require(!relative.startsWith('/') && source.startsWith(directory) && source.normalize() == source &&
            source.toRealPath() == source && Files.isRegularFile(source, NOFOLLOW_LINKS))
        return source
    }

    fun export(name: String, destination: Uri, isCurrent: () -> Boolean = { true }) {
        require(destination.scheme == ContentResolver.SCHEME_CONTENT)
        val file = inboxSource(name)
        val bytes = Files.size(file)
        Files.newInputStream(file, NOFOLLOW_LINKS).use { input ->
            // Pin the source before opening (and potentially truncating) the
            // destination. Never reopen a replacement by name after provider I/O.
            if (!isCurrent()) throw StorageIssue("收件箱已更新，请重新选择文件。")
            val descriptor = checkNotNull(resolver.openFileDescriptor(destination, "wt"))
            ParcelFileDescriptor.AutoCloseOutputStream(descriptor).use { output ->
                // Only a local, seekable descriptor can give a meaningful free
                // space estimate. Pipes and remote stores can fail on close.
                val local = descriptor.regularSize() != null
                if (local) {
                    val fs = runCatching { Os.fstatvfs(descriptor.fileDescriptor) }.getOrNull()
                    if (fs != null && fs.f_frsize > 0 && bytes > 0 && (bytes - 1) / fs.f_frsize >= fs.f_bavail) {
                        throw NoSpace()
                    }
                }
                if (!isCurrent()) throw StorageIssue("收件箱已更新，请重新选择文件。")
                check(input.copyTo(output, 128 * 1024) == bytes)
                output.flush()
                if (local) check(descriptor.statSize == bytes)
                if (descriptor.canDetectErrors()) descriptor.checkError()
            }
        }
    }

    private fun open(source: ShareSource, signal: CancellationSignal): CopySource = when (source) {
        is ShareSource.Document -> {
            require(source.uri.scheme == ContentResolver.SCHEME_CONTENT)
            val selected = source.selected
            val (name, size) = if (selected == null) metadata(source.uri, signal) else selected.name to selected.size
            signal.throwIfCanceled()
            val descriptor = try {
                resolver.openFileDescriptor(source.uri, "r", signal)
            } catch (_: java.io.FileNotFoundException) {
                // A provider can return only a subrange of an asset.
                null
            }
            val actual = descriptor?.regularSize()
            if (selected != null && (selected.uri != source.uri || actual != selected.size)) {
                descriptor?.close()
                signal.throwIfCanceled()
                throw StorageIssue("所选文件已改变，请重新选择。")
            }
            val input = if (descriptor != null) ParcelFileDescriptor.AutoCloseInputStream(descriptor) else {
                signal.throwIfCanceled()
                val asset = checkNotNull(resolver.openAssetFileDescriptor(source.uri, "r", signal))
                try {
                    asset.createInputStream()
                } catch (e: Exception) {
                    asset.close()
                    throw e
                }
            }
            CopySource(name, input, actual ?: size)
        }
        is ShareSource.Incoming -> {
            val path = inboxSource(source.name)
            val size = Files.size(path)
            signal.throwIfCanceled()
            CopySource(path.fileName.toString(), Files.newInputStream(path, NOFOLLOW_LINKS), size)
        }
    }

    private fun metadata(uri: Uri, signal: CancellationSignal): Pair<String, Long?> {
        val data = try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null, signal)?.use {
                if (it.moveToFirst()) it.getString(0) to (if (it.isNull(1)) null else it.getLong(1)) else null
            }
        } catch (e: Exception) {
            if (e is CancellationException || e is OperationCanceledException) throw e
            null // Metadata is optional for an individually picked file.
        }
        signal.throwIfCanceled()
        val name = data?.first.orEmpty().replace(Regex("[\\p{Cc}\\p{Cf}/\\\\]"), "_").trim().trim('.').trim()
        val safe = name.takeIf { it.isNotBlank() && it.toByteArray().size <= 240 } ?: "文件-${UUID.randomUUID()}"
        return safe to data?.second?.takeIf { it >= 0 }
    }

    private fun copyChunks(
        input: InputStream, output: OutputStream, buffer: ByteArray, size: Long?, available: Long,
        signal: CancellationSignal, report: (Long) -> Unit,
    ): Long {
        var written = 0L
        var last = elapsed()
        while (true) {
            signal.throwIfCanceled()
            val n = try {
                input.read(buffer)
            } catch (e: IOException) {
                // Closing a blocked read on cancel may surface as I/O failure.
                signal.throwIfCanceled()
                throw e
            }
            signal.throwIfCanceled()
            if (n < 0) break
            if (n > available - written) throw NoSpace()
            signal.throwIfCanceled()
            output.write(buffer, 0, n)
            signal.throwIfCanceled()
            written += n
            val now = elapsed()
            if (now - last >= PROGRESS_INTERVAL_MS && written != size) {
                report(written)
                last = now
            }
        }
        if (size != null && written != size) throw StorageIssue("文件大小已改变，请重新选择。")
        return written
    }

    // A content URI can represent a pipe or a temporary grant. Even a seekable
    // descriptor is not a durable, canonical path the host can reopen safely.
    suspend fun importCopies(
        sources: List<ShareSource>, canDiscard: (String) -> Boolean,
        signal: CancellationSignal = CancellationSignal(),
        progress: (Int, String, Long, Long?) -> Unit = { _, _, _, _ -> },
        register: suspend (List<String>) -> Boolean,
    ) {
        require(sources.size in 1..100) { "每次可导入 1 至 100 个文件。" }
        val copies = mutableListOf<StagedCopy>()
        var registering = false
        fun discard(): Boolean {
            var complete = true
            for (copy in copies) {
                val removed = runCatching {
                    (!registering || canDiscard(copy.relative)) && copy.discard()
                }.getOrDefault(false)
                if (!removed) complete = false // Still check each remaining copy.
            }
            return complete
        }
        try {
            signal.throwIfCanceled()
            check(outbox.toRealPath() == outbox)
            val buffer = ByteArray(128 * 1024)
            for ((index, source) in sources.withIndex()) {
                signal.throwIfCanceled()
                val (name, stream, size) = open(source, signal)
                stream.use { input ->
                    signal.setOnCancelListener { runCatching { input.close() } }
                    try {
                        signal.throwIfCanceled()
                        require(name.isNotBlank() && name != "." && name != ".." && '/' !in name)
                        progress(index + 1, name, 0L, size)
                        signal.throwIfCanceled()
                        val remaining = root.usableSpace - RESERVE
                        if (size != null && size > remaining) throw NoSpace()
                        val directory = outbox.resolve(UUID.randomUUID().toString())
                        val copy = StagedCopy(directory.resolve(name), "${directory.fileName}/$name")
                        Files.createDirectory(directory)
                        copies.add(copy)
                        copy.directoryId = directory.identity(true)
                        signal.throwIfCanceled()
                        val written = Files.newOutputStream(copy.path, CREATE_NEW, NOFOLLOW_LINKS).use { output ->
                            copy.fileId = copy.path.identity(false)
                            copyChunks(input, output, buffer, size, remaining, signal) { bytes ->
                                progress(index + 1, name, bytes, size)
                            }
                        }
                        signal.throwIfCanceled()
                        progress(index + 1, name, written, size)
                    } finally {
                        signal.setOnCancelListener(null)
                    }
                }
            }
            val names = copies.map { it.relative }
            signal.throwIfCanceled()
            // After this point even an exception may mean publication committed.
            registering = true
            if (register(names)) return
        } catch (e: Throwable) {
            val canceled = e is OperationCanceledException && (signal.isCanceled || registering)
            if (!discard()) {
                if (canceled) throw OperationCanceledException(IMPORT_CANCEL_INCOMPLETE)
                if (!registering) throw StorageIssue("导入失败，部分临时副本可能仍占用手机空间。").apply { initCause(e) }
                throw StorageIssue(IMPORT_INCOMPLETE).apply { initCause(e) }
            }
            if (registering || canceled || e is StorageIssue || e is CancellationException || e !is Exception) throw e
            if (e.outOfSpace()) throw StorageIssue("手机可用空间不足，无法保存文件副本。")
            throw IllegalStateException("导入失败，请检查文件读取权限和手机可用空间。", e)
        }
        if (!discard()) throw StorageIssue(IMPORT_INCOMPLETE)
    }
}
