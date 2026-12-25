package desk.transit

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asComposePath
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.graphics.PathParser

// Stroke geometry in the same 24-unit grid as the other clients. Refresh follows
// Lucide refresh-cw, and Message follows message-circle (via Better Icons).
internal enum class Symbol(val path: String) {
    Settings("M3 6.5h3m5 0h10M3 17.5h10m5 0h3M11 6.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm7 11a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z"),
    Arrows("M3.5 8.5h17m-5-5 5 5-5 5M20.5 15.5h-17m5 5-5-5 5-5"),
    Power("M12 2v10M6.2 5.7a9 9 0 1 0 11.6 0"),
    Stop("M7 5h10q2 0 2 2v10q0 2-2 2H7q-2 0-2-2V7q0-2 2-2Z"),
    Refresh("M3 12a9 9 0 0 1 9-9a9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5m5 4a9 9 0 0 1-9 9a9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5"),
    Copy("M7 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2M11 9h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z"),
    Plus("M4 12h16M12 4v16"), Close("M5.5 5.5l13 13m0-13-13 13"), Check("m4 12 5 5 11-11"),
    Next("m9.5 5.5 6.5 6.5-6.5 6.5"), Back("m14.5 5.5-6.5 6.5 6.5 6.5"),
    Search("M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5L21 21"),
    Sort("M4 6h11M4 12h7M4 18h4m10-8v10m-3-3 3 3 3-3"), More("M5 12h.1m6.9 0h.1m6.9 0h.1"),
    Upload("M12 15V3m-5 5 5-5 5 5M3 15v3a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"),
    Download("M12 3v12m-5-5 5 5 5-5M3 15v3a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"),
    Inbox("M3 12.5h4l2 3.5h6l2-3.5h4M3 12.5l3.2-8h11.6l3.2 8v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"),
    File("M6.5 2.5h7.8l5.2 5.2v11.8a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2Zm7.5 0v6h5.5M8 13h8m-8 4h5"),
    Folder("M3 7V6a2 2 0 0 1 2-2h5l2.7 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18"),
    Archive("M4 8h16v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM3 3h18v5H3ZM10 12h4"),
    Photo("M4.5 4h15q1.5 0 1.5 1.5v13q0 1.5-1.5 1.5h-15Q3 20 3 18.5v-13Q3 4 4.5 4ZM3 17l5-4.5 4 3 4.5-5 4.5 4M10 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z"),
    Video("M10 7v10l7-5ZM21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z"),
    Audio("M9 17.5V5l11-2v12.5M9 17.5a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Zm11-2a3.5 3 0 1 1-7 0 3.5 3 0 1 1 7 0Z"),
    Link("m10.5 6 2-2a5.3 5.3 0 0 1 7.5 7.5l-3 3a5.3 5.3 0 0 1-7.5 0M13.5 18l-2 2A5.3 5.3 0 0 1 4 12.5l3-3a5.3 5.3 0 0 1 7.5 0"),
    Lock("M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm1 0V7a5 5 0 0 1 10 0v3m-5 4v3"),
    Wifi("M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0m-11 4a6 6 0 0 1 8 0m-4 3h.01"),
    Trash("M3 6h18M9 6V3h6v3m-10 0 1.2 13a2 2 0 0 0 2 2h7.6a2 2 0 0 0 2-2L19 6m-9 4v7m4-7v7"),
    Edit("m4 15 12.5-12.5 5 5L9 20l-6 1Zm9.5-9.5 5 5"),
    Disk("M3 14 6 4h12l3 10m-18 0h18v6H3Zm4 3h.01m3 0H10"),
    User("M16.5 7.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4.5 21v-2a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v2"),
    Message("M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092a10 10 0 1 0-4.777-4.719"),
    Eye("M2 12c5-10 15-10 20 0-5 10-15 10-20 0Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z"),
    Hide("M2 12c5-10 15-10 20 0-5 10-15 10-20 0Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM3 3l18 18"),
    Sun("M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"),
    Moon("M20.8 14.1A9.2 9.2 0 0 1 10 3.2a9.1 9.1 0 1 0 10.8 10.9Z"),
}

@Composable
internal fun Glyph(icon: Symbol, color: Color, size: Dp = 20.dp, modifier: Modifier = Modifier) {
    val path = remember(icon) { requireNotNull(PathParser.createPathFromPathData(icon.path)).asComposePath() }
    Canvas(modifier.size(size)) {
        scale(this.size.width / 24f, pivot = Offset.Zero) {
            if (icon == Symbol.Stop) drawPath(path, color)
            else drawPath(path, color, style = Stroke(
                if (icon == Symbol.More) 3.8f else 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            ))
        }
    }
}

private enum class FileKind(val glyph: Symbol?, val light: Color, val dark: Color) {
    Document(Symbol.File, Color(0xFF97B9FF), Color(0xFF4163DC)),
    Video(Symbol.Video, Color(0xFFBD95FF), Color(0xFF7855D6)),
    Archive(Symbol.Archive, Color(0xFFFFD38C), Color(0xFFD68135)),
    Pdf(null, Color(0xFFFF9E96), Color(0xFFEA445D)),
    Photo(Symbol.Photo, Color(0xFF78B8FF), Color(0xFF4460CE)),
    Audio(Symbol.Audio, Color(0xFFFF9FC8), Color(0xFFBB447C)),
}

@Composable
internal fun FileArtwork(name: String) {
    val kind = when (name.substringAfterLast('.', "").lowercase()) {
        "pdf" -> FileKind.Pdf
        "jpg", "jpeg", "gif", "png", "webp", "heic", "avif" -> FileKind.Photo
        "mp3", "wav", "m4a", "flac", "ogg" -> FileKind.Audio
        "mov", "mp4", "avi", "mkv", "webm" -> FileKind.Video
        "zip", "rar", "7z", "tar", "gz" -> FileKind.Archive
        else -> FileKind.Document
    }
    val shape = RoundedCornerShape(9.dp)
    val sheet = Modifier.shadow(4.dp, shape, false, kind.dark, kind.dark)
        .background(Brush.linearGradient(listOf(kind.light, kind.dark)), shape)
        .border(1.dp, Color(0xA0FFFFFF), shape)
    Box(Modifier.size(40.dp, 42.dp), contentAlignment = Alignment.Center) {
        Box(Modifier.offset(2.dp, (-2).dp).rotate(9f).size(30.dp, 36.dp).then(sheet))
        Box(Modifier.offset((-2).dp, 2.dp).rotate(-4f).size(33.dp, 36.dp).then(sheet)
            .background(Brush.linearGradient(listOf(Color(0x7FFFFFFF), Color.Transparent, Color(0x35FFFFFF))), shape),
            Alignment.Center) {
            if (kind.glyph != null) Glyph(kind.glyph, Color.White)
            else Text("PDF", color = Color.White, style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Bold, fontSize = 10.sp, maxLines = 1)
        }
    }
}
