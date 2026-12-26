package desk.transit

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.system.Os
import java.io.File
import java.io.InputStream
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

internal class PrivateFiles(context: Context, private val root: File) {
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

    private fun open(source: ShareSource): CopySource = when (source) {
        is ShareSource.Document -> {
            require(source.uri.scheme == ContentResolver.SCHEME_CONTENT)
            val selected = source.selected
            val (name, size) = if (selected == null) metadata(source.uri) else selected.name to selected.size
            val descriptor = runCatching { resolver.openFileDescriptor(source.uri, "r") }.getOrNull()
            val actual = descriptor?.regularSize()
            if (selected != null && (selected.uri != source.uri || actual != selected.size)) {
                descriptor?.close()
                throw StorageIssue("所选文件已改变，请重新选择。")
            }
            val input = if (descriptor != null) ParcelFileDescriptor.AutoCloseInputStream(descriptor)
                else checkNotNull(resolver.openInputStream(source.uri))
            CopySource(name, input, actual ?: size)
        }
        is ShareSource.Incoming -> {
            val path = inboxSource(source.name)
            val size = Files.size(path)
            CopySource(path.fileName.toString(), Files.newInputStream(path, NOFOLLOW_LINKS), size)
        }
    }

    private fun metadata(uri: Uri): Pair<String, Long?> {
        val data = runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) to (if (it.isNull(1)) null else it.getLong(1)) else null
            }
        }.getOrNull()
        val name = data?.first.orEmpty().replace(Regex("[\\p{Cc}\\p{Cf}/\\\\]"), "_").trim().trim('.').trim()
        val safe = name.takeIf { it.isNotBlank() && it.toByteArray().size <= 240 } ?: "文件-${UUID.randomUUID()}"
        return safe to data?.second?.takeIf { it >= 0 }
    }

    // A content URI can represent a pipe or a temporary grant. Even a seekable
    // descriptor is not a durable, canonical path the host can reopen safely.
    suspend fun importCopies(
        sources: List<ShareSource>, canDiscard: (String) -> Boolean, register: suspend (List<String>) -> Boolean,
    ) {
        require(sources.size in 1..100) { "每次可导入 1 至 100 个文件。" }
        val copies = mutableListOf<File>()
        try {
            check(outbox.toRealPath() == outbox)
            for (source in sources) {
                val (name, stream, size) = open(source)
                stream.use { input ->
                    var remaining = root.usableSpace - RESERVE
                    if (size != null && size > remaining) throw NoSpace()
                    val directory = Files.createDirectory(outbox.resolve(UUID.randomUUID().toString()))
                    val copy = directory.resolve(name).toFile()
                    copies.add(copy)
                    Files.newOutputStream(copy.toPath(), CREATE_NEW, NOFOLLOW_LINKS).use { output ->
                        val buf = ByteArray(128 * 1024)
                        var written = 0L
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            remaining -= n
                            if (remaining < 0) throw NoSpace()
                            output.write(buf, 0, n)
                            written += n
                        }
                        if (size != null && written != size) throw StorageIssue("文件大小已改变，请重新选择。")
                    }
                }
            }
        } catch (e: Exception) {
            for (file in copies) {
                file.delete()
                file.parentFile?.delete()
            }
            if (e is StorageIssue || e is CancellationException) throw e
            if (e.outOfSpace()) throw StorageIssue("手机可用空间不足，无法保存文件副本。")
            throw IllegalStateException("导入失败，请检查文件读取权限和手机可用空间。", e)
        }
        val names = copies.map { outbox.relativize(it.toPath()).toString() }
        if (!register(names)) {
            copies.forEachIndexed { index, copy ->
                if (canDiscard(names[index])) {
                    copy.delete()
                    copy.parentFile?.delete()
                }
            }
        }
    }
}
