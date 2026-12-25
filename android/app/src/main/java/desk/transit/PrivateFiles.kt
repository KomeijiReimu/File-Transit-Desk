package desk.transit

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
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

internal class PrivateFiles(context: Context, private val root: File) {
    private val resolver = context.contentResolver
    private val inbox get() = File(root, "inbox").toPath()
    private val outbox get() = File(root, "outbox").toPath()

    fun listInbox(): List<String> {
        check(Files.isDirectory(inbox, NOFOLLOW_LINKS))
        return Files.walk(inbox, 64).use { entries ->
            entries.iterator().asSequence()
                .filter { Files.isRegularFile(it, NOFOLLOW_LINKS) }
                .filterNot { it.fileName.toString().let { name -> name.startsWith(".upload-") && name.endsWith(".tmp") } }
                .map { inbox.relativize(it).toString() }.sorted().toList()
        }
    }

    fun export(name: String, destination: Uri) {
        require(destination.scheme == ContentResolver.SCHEME_CONTENT)
        val source = inbox.resolve(name).normalize()
        require(source.startsWith(inbox) && source.toRealPath() == source && Files.isRegularFile(source, NOFOLLOW_LINKS))
        Files.newInputStream(source, NOFOLLOW_LINKS).use { input ->
            checkNotNull(resolver.openOutputStream(destination, "wt")).use { input.copyTo(it) }
        }
    }

    private fun displayName(uri: Uri): String {
        val name = runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
        }.getOrNull().orEmpty().replace(Regex("[\\p{Cc}\\p{Cf}/\\\\]"), "_").trim().trim('.').trim()
        return name.takeIf { it.isNotBlank() && it.toByteArray().size <= 240 } ?: "文件-${UUID.randomUUID()}"
    }

    fun importCopies(uris: List<Uri>, register: (List<String>) -> Unit) {
        require(uris.size in 1..100) { "每次可导入 1 至 100 个文件。" }
        val copies = mutableListOf<File>()
        try {
            check(outbox.toRealPath() == outbox)
            for (uri in uris) {
                require(uri.scheme == ContentResolver.SCHEME_CONTENT)
                val name = displayName(uri)
                val directory = Files.createDirectory(outbox.resolve(UUID.randomUUID().toString()))
                val copy = directory.resolve(name).toFile()
                copies.add(copy)
                checkNotNull(resolver.openInputStream(uri)).use { input ->
                    Files.newOutputStream(copy.toPath()).use { output ->
                        val buf = ByteArray(128 * 1024)
                        var remaining = root.usableSpace - 64L * 1024 * 1024
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            remaining -= n
                            if (remaining < 0) throw java.io.IOException("空间不足")
                            output.write(buf, 0, n)
                        }
                    }
                }
            }
            register(copies.map { outbox.relativize(it.toPath()).toString() })
        } catch (e: Exception) {
            for (file in copies) {
                file.delete()
                file.parentFile?.delete()
            }
            throw IllegalStateException("导入失败，请检查文件读取权限和手机可用空间。", e)
        }
    }
}
