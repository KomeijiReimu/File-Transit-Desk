package desk.transit

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Paint
import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin
import kotlin.random.Random

// Read the clock only in a layer or draw pass, never in list composition or measurement.
@Composable
private fun clock(period: Int): State<Float> {
    if (!LocalField.current.motion) return remember { mutableFloatStateOf(0f) }
    return rememberInfiniteTransition(label = "光场").animateFloat(
        0f, (PI * 2).toFloat(), infiniteRepeatable(tween(period, easing = LinearEasing)), label = "相位",
    )
}

@Composable
internal fun Atmosphere() {
    val field = LocalField.current
    if (field.solid) return
    val phase by clock(32_000)
    val grain = remember {
        val random = Random(57)
        val pixels = IntArray(128 * 128) { 0x09000000 or (random.nextInt(256) * 0x010101) }
        val bitmap = Bitmap.createBitmap(pixels, 128, 128, Bitmap.Config.ARGB_8888).asImageBitmap()
        ShaderBrush(ImageShader(bitmap, TileMode.Repeated, TileMode.Repeated))
    }
    Spacer(Modifier.fillMaxSize().drawWithCache {
        val w = size.width
        val h = size.height
        val strength = if (field.dark) .43f else .58f
        val blue = halo(field.beam.copy(alpha = strength), Offset(.14f * w, 0f), h * .48f)
        val haze = halo(field.haze.copy(alpha = strength), Offset(.24f * w, h), h * .51f)
        val prism = halo(field.prism.copy(alpha = strength), Offset(.96f * w, .14f * h), h * .49f)
        // The three low-frequency fields diffuse behind the translucent panels. The
        // two crests use the original 1600 × 1000 drawing, center-cropped on phones.
        val crest = Path().apply {
            moveTo(-185f, 683f); cubicTo(340f, 324f, 463f, 1143f, 1160f, 854f)
            cubicTo(1857f, 565f, 1584f, 59f, 1832f, 223f)
            lineTo(1832f, 1210f); lineTo(-200f, 1210f); close()
        }
        val reflection = Path().apply {
            moveTo(412f, -80f); cubicTo(941f, 256f, 1373f, -73f, 1446f, 363f)
            cubicTo(1519f, 799f, 1758f, 818f, 1840f, 785f)
            lineTo(1840f, -250f); lineTo(422f, -250f); close()
        }
        val edge = if (field.dark) Color(0xFF98B0EE) else Color.White
        val surf = Brush.linearGradient(
            0f to field.prism.copy(alpha = .36f), .42f to edge.copy(alpha = .58f),
            .72f to field.haze.copy(alpha = .25f), 1f to field.beam.copy(alpha = .48f),
            end = Offset(1280f, 900f),
        )
        val zoom = maxOf(w / 1600f, h / 1000f)
        val opacity = if (field.dark) .37f else .92f
        onDrawBehind {
            val drift = (1f - cos(phase)) * .5f
            translate(.13f * w * drift, .12f * h * drift) {
                drawRect(blue, Offset(-w, -h), Size(3 * w, 3 * h))
            }
            translate(w * .08f * sin(phase), -h * .09f * drift) {
                drawRect(haze, Offset(-w, -h), Size(3 * w, 3 * h))
                drawRect(prism, Offset(-w, -h), Size(3 * w, 3 * h))
            }
            translate((w - 1600 * zoom) / 2, (h - 1000 * zoom) / 2) {
                scale(zoom, pivot = Offset.Zero) {
                    drawPath(reflection, surf, alpha = opacity * .45f)
                    translate(top = -55f * drift) {
                        drawPath(crest, surf, alpha = opacity)
                        drawPath(crest, edge, alpha = opacity * .6f, style = Stroke(2f))
                        translate(top = 18f) { drawPath(crest, edge, alpha = opacity * .4f, style = Stroke(1f)) }
                    }
                }
            }
            drawRect(grain)
        }
    })
}

@Composable
internal fun ConnectionScene(address: String?) {
    val field = LocalField.current
    val active = address != null
    val phase = clock(14_400)
    val unfold by animateFloatAsState(
        if (active) 1f else 0f, if (field.motion) tween(720, easing = LinearEasing) else snap(), label = "折射",
    )
    BoxWithConstraints(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        val width = maxWidth
        val height by animateDpAsState(
            if (active) (width * .63f).coerceIn(185.dp, 248.dp) else (width * .51f).coerceIn(142.dp, 211.dp),
            if (field.motion) tween(380, easing = FlowEase) else snap(), label = "连接区高度",
        )
        Box(Modifier.fillMaxWidth().height(height), contentAlignment = Alignment.Center) {
            Orbit(field)
            val lens = Modifier.size(minOf(width, height)).graphicsLayer {
                val t = unfold
                val tilt = sin(phase.value - .75f)
                val scale = when {
                    !active -> if (t > .34f) .93f + (t - .34f) * .95f else 1f - .07f * t / .34f
                    t < .26f -> 1f - .18f * t / .26f
                    t < .78f -> .82f + .66f * FlowEase.transform((t - .26f) / .52f)
                    else -> 1.48f - .2f * (t - .78f) / .22f
                } * 1.05f
                scaleX = scale; scaleY = scale
                rotationZ = tilt * 10f * (1f - t) + if (active) {
                    if (t < .26f) -18f * t / .26f else -18f + 43f * FlowEase.transform((t - .26f) / .74f)
                } else 28f * t
                translationY = size.height * .022f * tilt
            }
            Image(painterResource(R.drawable.desk_refraction), null,
                lens.graphicsLayer { alpha = .16f + .28f * unfold; translationY = 10.dp.toPx() * (1f - unfold) })
            if (!active || unfold < 1f) {
                LiquidRing(lens.graphicsLayer { alpha = 1f - ((unfold - .4f) / .6f).coerceIn(0f, 1f) }, phase)
            }
            Pearls(field, phase, active)
            if (address != null) {
                QrTile(address, "局域网共享二维码", Modifier.size(minOf(width * .73f, height * .88f, 264.dp) + 12.dp))
            }
        }
    }
}

@Composable
private fun Orbit(field: LightField) {
    Spacer(Modifier.fillMaxSize().drawWithCache {
        val origin = Offset(size.width / 2, size.height / 2)
        val pool = halo(field.beam.copy(alpha = .32f), origin, size.width * .46f)
        val shade = halo(Indigo.copy(alpha = .26f), origin, size.width * .37f)
        val dash = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 4.dp.toPx()))
        onDrawBehind {
            scale(1f, .55f) { drawCircle(pool, size.width * .46f) }
            translate(top = size.height * .36f) { scale(1f, .16f) { drawCircle(shade, size.width * .37f) } }
            val w = min(size.width * .98f, size.height * 1.15f)
            rotate(-23f) {
                drawOval(field.colors.primary.copy(alpha = .2f), center - Offset(w * .5f, w * .2f),
                    Size(w, w * .4f), style = Stroke(1.dp.toPx()))
            }
            rotate(-39f) {
                drawOval(field.colors.primary.copy(alpha = .14f), center - Offset(w * .45f, w * .23f),
                    Size(w * .9f, w * .46f), style = Stroke(.8.dp.toPx(), pathEffect = dash))
            }
        }
    })
}

// The 656px texture is the baked liquid opticalSurface. A two-column mesh
// interpolates the horizontal wave and stretch without 328 canvas calls/frame.
@Composable
private fun LiquidRing(modifier: Modifier, phase: State<Float>) {
    val resources = LocalContext.current.resources
    val surface = remember(resources) { requireNotNull(BitmapFactory.decodeResource(resources, R.drawable.desk_liquid)) }
    val paint = remember { Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG) }
    val strips = 64
    val mesh = remember { FloatArray(4 * (strips + 1)) }
    Spacer(modifier.graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }.drawWithCache {
        val w = size.width
        val diagonal = Offset(w, .58f * w)
        val shine = Brush.linearGradient(
            .35f to Color.Transparent, .49f to Color(0x99FFFFFF), .51f to Color(0x55FFFFFF),
            .61f to Color.Transparent, start = Offset(0f, .046f * w), end = diagonal + Offset(0f, .046f * w),
        )
        onDrawBehind {
            val t = phase.value
            for (i in 0..strips) {
                val y = i * 656f / strips
                val dx = 12f * sin(.012f * y + 3f * t) + 8f * cos(.019f * y - 2f * t)
                val stretch = 14f * sin(y * .016f - 2f * t)
                mesh[4 * i] = (dx - stretch) * w / 656f
                mesh[4 * i + 1] = y * w / 656f
                mesh[4 * i + 2] = w + (dx + stretch) * w / 656f
                mesh[4 * i + 3] = mesh[4 * i + 1]
            }
            drawIntoCanvas { it.nativeCanvas.drawBitmapMesh(surface, 1, strips, mesh, 0, null, 0, paint) }
            val shift = .34f * sin(2f * t)
            translate(w * shift, .58f * w * shift) {
                drawRect(shine, Offset(-w, -w), Size(3f * w, 3f * w), blendMode = BlendMode.SrcAtop)
            }
        }
    })
}

@Composable
private fun Pearls(field: LightField, phase: State<Float>, active: Boolean) {
    Canvas(Modifier.fillMaxSize()) {
        val w = size.width
        val h = size.height
        val alpha = if (active) .67f else 1f
        fun bead(x: Float, y: Float, r: Float, delay: Float) {
            val bob = (1f - cos(phase.value + delay)) / 2f
            val center = Offset(x * w + 7.dp.toPx() * bob, y * h - 12.dp.toPx() * bob)
            val radius = r * w * (1f + bob * .12f)
            val reflection = Brush.radialGradient(
                0f to Color(0x44FFFFFF), .36f to field.beam, .76f to Indigo, 1f to Color.White,
                center = center - Offset(.23f, .16f) * radius, radius = 1.36f * radius,
            )
            drawCircle(reflection, radius, center, alpha)
            drawCircle(halo(Color.White, center - Offset(.32f, .58f) * radius, radius * .42f), radius, center, alpha)
            drawCircle(halo(Color(0xD8FFFFFF), center + Offset(.22f, .56f) * radius, radius * .66f), radius, center, alpha)
            drawCircle(Color.White, radius, center, alpha * .6f, Stroke(1.dp.toPx()))
        }
        bead(.16f, .29f, .03f, 0f); bead(.85f, .69f, .024f, 1.4f); bead(.30f, .87f, .015f, 2.2f)
        fun glint(x: Float, y: Float, r: Float) {
            val at = Offset(x * w, y * h)
            val radius = w * r * (1f + .2f * sin(phase.value * 2))
            val star = Path().apply {
                moveTo(0f, -radius); lineTo(.24f * radius, -.24f * radius); lineTo(radius, 0f)
                lineTo(.24f * radius, .24f * radius); lineTo(0f, radius); lineTo(-.24f * radius, .24f * radius)
                lineTo(-radius, 0f); lineTo(-.24f * radius, -.24f * radius); close()
            }
            translate(at.x, at.y) { drawPath(star, field.colors.primary.copy(alpha = .53f)) }
        }
        glint(.27f, .19f, .024f); glint(.81f, .81f, .017f)
    }
}

@Composable
internal fun QrTile(link: String, label: String, modifier: Modifier) = key(link) {
    val motion = LocalField.current.motion
    val qr by produceState<Result<ImageBitmap>?>(null) {
        value = withContext(Dispatchers.Default) { runCatching { qrBitmap(link) } }
    }
    val bitmap = qr?.getOrNull()
    val reveal by animateFloatAsState(
        if (bitmap == null) 0f else 1f,
        if (motion) tween(476, delayMillis = 104, easing = FlowEase) else snap(), label = "二维码",
    )
    if (qr?.isFailure == true) {
        Text("无法生成二维码，请复制链接。", modifier.background(LocalField.current.raised, FieldShape).padding(12.dp),
            style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
    } else if (bitmap != null) {
        // Keep the code on an independent, opaque, motionless plane after reveal.
        Image(bitmap, label, modifier.graphicsLayer { alpha = reveal; translationY = 10.dp.toPx() * (1 - reveal) }
            .shadow(16.dp, RoundedCornerShape(13), clip = false)
            .background(Color(0x44FFFFFF), RoundedCornerShape(13)).border(1.dp, LocalField.current.rim, RoundedCornerShape(13))
            .padding(6.dp).clip(RoundedCornerShape(10)).background(Color.White),
            filterQuality = FilterQuality.None)
    }
}

private fun qrBitmap(link: String): ImageBitmap {
    val matrix = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 1, 1,
        mapOf(EncodeHintType.CHARACTER_SET to "UTF-8", EncodeHintType.MARGIN to 4))
    val pixels = IntArray(matrix.width * matrix.height) { i ->
        if (matrix[i % matrix.width, i / matrix.width]) 0xFF101733.toInt() else android.graphics.Color.WHITE
    }
    return Bitmap.createBitmap(pixels, matrix.width, matrix.height, Bitmap.Config.ARGB_8888).asImageBitmap()
}
