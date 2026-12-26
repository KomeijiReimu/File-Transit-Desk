package desk.transit

import android.content.ContentProvider
import android.content.ContentValues
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.util.concurrent.CompletableFuture

// Only installed by -PemulatorTest=true. The instrumentation owns the write
// end so a real content read stays pending until the user presses Cancel.
class ImportFixtureProvider : ContentProvider() {
    companion object {
        val source: Uri = Uri.parse("content://desk.transit.importfixture/large")
        val writer = CompletableFuture<ParcelFileDescriptor>()
        const val NAME = "旅行视频.mp4"
        const val SIZE = 16L * 1024 * 1024
    }

    override fun onCreate() = true
    override fun getType(uri: Uri) = "video/mp4"
    override fun insert(uri: Uri, values: ContentValues?): Uri? = error("read only")
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = error("read only")
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = error("read only")

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): MatrixCursor {
        require(uri == source)
        val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        require(projection != null && projection.contentEquals(columns))
        return MatrixCursor(columns).apply { addRow(arrayOf<Any>(NAME, SIZE)) }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        require(uri == source && mode == "r" && !writer.isDone)
        val pipe = ParcelFileDescriptor.createPipe()
        check(writer.complete(pipe[1]))
        return pipe[0]
    }
}
