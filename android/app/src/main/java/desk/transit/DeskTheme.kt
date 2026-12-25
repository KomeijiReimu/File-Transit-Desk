package desk.transit

import android.animation.ValueAnimator
import android.app.Activity
import android.content.Context
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.LifecycleResumeEffect

private val Day = lightColorScheme(
    primary = Color(0xFF3652DD), onPrimary = Color.White,
    primaryContainer = Color(0xFFDFE6FF), onPrimaryContainer = Color(0xFF3533DB),
    secondary = Color(0xFF6454D8), background = Color(0xFFE7ECFF),
    surface = Color(0xFFFBFCFF), onSurface = Color(0xFF172141),
    onSurfaceVariant = Color(0xFF536281), outlineVariant = Color(0x1A172141),
    error = Color(0xFFB52E52), errorContainer = Color(0xFFFFE5ED),
    inverseSurface = Color(0xFF172141), inverseOnSurface = Color(0xFFFBFCFF),
)

private val Night = darkColorScheme(
    primary = Color(0xFFABBDFF), onPrimary = Color(0xFF122464),
    primaryContainer = Color(0xFF323E76), onPrimaryContainer = Color(0xFFC1C6FF),
    secondary = Color(0xFFD1B6FF), background = Color(0xFF080C1C),
    surface = Color(0xFF141C34), onSurface = Color(0xFFF1F3FF),
    onSurfaceVariant = Color(0xFFB6C0E3), outlineVariant = Color(0x1EDAE2FF),
    error = Color(0xFFFF99AC), errorContainer = Color(0xFF541F37),
    inverseSurface = Color(0xFFF1F3FF), inverseOnSurface = Color(0xFF141C34),
)

// Use the system typeface and scaled text throughout, including counters and addresses.
private fun type(size: Int, height: Int, weight: FontWeight) = TextStyle(
    fontSize = size.sp, lineHeight = height.sp, fontWeight = weight, fontFeatureSettings = "tnum",
)

private val DeskType = Typography(
    titleLarge = type(20, 28, FontWeight.Bold), titleMedium = type(18, 25, FontWeight.Bold),
    titleSmall = type(16, 23, FontWeight.SemiBold), bodyLarge = type(16, 24, FontWeight.Normal),
    bodyMedium = type(15, 22, FontWeight.Normal), bodySmall = type(13, 20, FontWeight.Normal),
    labelLarge = type(15, 22, FontWeight.SemiBold), labelMedium = type(14, 21, FontWeight.Medium),
    labelSmall = type(12, 18, FontWeight.SemiBold),
)

internal val FlowEase = CubicBezierEasing(.17f, .75f, .18f, 1f)
internal val FlowSpring = CubicBezierEasing(.22f, 1.42f, .3f, 1f)
internal val Blue = Color(0xFF476FFD)
internal val Indigo = Color(0xFF493CE4)
internal val Glow = Color(0xFF8876FF)
internal val PaneShape = RoundedCornerShape(25.dp)
internal val FieldShape = RoundedCornerShape(14.dp)

internal data class Appearance(val dark: Boolean?, val still: Boolean, val solid: Boolean)

internal class LightField(val dark: Boolean, val motion: Boolean, val solid: Boolean) {
    val colors = if (dark) Night else Day
    val beam = Color(if (dark) 0xFF2953C0 else 0xFF73ACFF)
    val haze = Color(if (dark) 0xFF6B38C8 else 0xFFA799FF)
    val prism = Color(if (dark) 0xFF7835A1 else 0xFFF1BDF8)
    val glint = Color(if (dark) 0x49EBF0FF else 0xEBFFFFFF)
    val rim = Color(if (dark) 0x27D8E5FF else 0xDBFFFFFF)
    val tinted = Color(if (dark) 0x21A3B6FF else 0x143652DD)
    val textured = Color(if (dark) 0x0CCEDBFF else 0x9EFBFCFF)
    val raised = Color(if (dark) 0xFF242D49 else 0xFFFBFCFF)
    val glass = colors.surface.copy(alpha = if (solid) 1f else if (dark) .79f else .69f)
    val shadow = Color(if (dark) 0xFF020313 else 0xFF2E4190)
    val edge = Brush.linearGradient(listOf(glint, rim, rim, glint.copy(alpha = if (dark) .18f else .72f)))
}

internal val LocalField = staticCompositionLocalOf { LightField(false, false, false) }

internal typealias ChangeAppearance = (Appearance) -> Unit

@Composable
internal fun DeskTheme(content: @Composable (Appearance, ChangeAppearance) -> Unit) {
    val context = LocalContext.current
    val prefs = remember(context) { context.getSharedPreferences("desk.appearance", Context.MODE_PRIVATE) }
    var preference by remember(prefs) {
        mutableStateOf(Appearance(
            if (prefs.contains("dark")) prefs.getBoolean("dark", false) else null,
            prefs.getBoolean("still", false), prefs.getBoolean("solid", false),
        ))
    }
    val dark = preference.dark ?: isSystemInDarkTheme()
    var animate by remember { mutableStateOf(ValueAnimator.areAnimatorsEnabled()) }
    LifecycleResumeEffect(context) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) { animate = ValueAnimator.areAnimatorsEnabled() }
        }
        animate = ValueAnimator.areAnimatorsEnabled()
        context.contentResolver.registerContentObserver(
            Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, observer,
        )
        onPauseOrDispose {
            context.contentResolver.unregisterContentObserver(observer)
            animate = false
        }
    }
    LaunchedEffect(context, dark) {
        val window = (context as? Activity)?.window ?: return@LaunchedEffect
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }
    val field = remember(dark, animate, preference) { LightField(dark, animate && !preference.still, preference.solid) }
    MaterialTheme(colorScheme = field.colors, typography = DeskType) {
        CompositionLocalProvider(LocalField provides field, LocalContentColor provides field.colors.onSurface) {
            content(preference) { next ->
                preference = next
                val edit = prefs.edit().putBoolean("still", next.still).putBoolean("solid", next.solid)
                if (next.dark == null) edit.remove("dark") else edit.putBoolean("dark", next.dark)
                edit.apply()
            }
        }
    }
}

internal enum class ButtonStyle { Primary, Destructive, Stop, Tinted, Glass, Quiet, Warning }

@Composable
internal fun DeskButton(
    label: String,
    modifier: Modifier = Modifier,
    icon: Symbol? = null,
    style: ButtonStyle = ButtonStyle.Primary,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val field = LocalField.current
    val colors = field.colors
    val strong = style == ButtonStyle.Primary || style == ButtonStyle.Destructive
    val large = strong || style == ButtonStyle.Stop
    val shape = if (large) RoundedCornerShape(17.dp) else FieldShape
    val color = when (style) {
        ButtonStyle.Primary, ButtonStyle.Destructive -> Color.White
        ButtonStyle.Warning, ButtonStyle.Stop -> colors.error
        ButtonStyle.Tinted -> colors.onPrimaryContainer
        ButtonStyle.Glass -> colors.onSurface
        ButtonStyle.Quiet -> colors.primary
    }
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val focused by source.collectIsFocusedAsState()
    val scale by animateFloatAsState(
        if (pressed) .965f else 1f,
        if (field.motion) tween(if (pressed) 90 else 240, easing = FlowSpring) else snap(), label = "按压",
    )
    val surface = when (style) {
        ButtonStyle.Primary, ButtonStyle.Destructive -> {
            val start = if (style == ButtonStyle.Primary) Blue else Color(0xFFC73860)
            val end = if (style == ButtonStyle.Primary) Indigo else Color(0xFFA31F41)
            Modifier.shadow(9.dp, shape, false, start, end).clip(shape)
                .drawWithCache {
                    // The 117° beam is independent of the button's aspect ratio.
                    val direction = Offset(.891f, .454f)
                    val reach = direction.x * size.width + direction.y * size.height
                    val beam = Brush.linearGradient(listOf(start, end), end = direction * reach)
                    onDrawBehind { drawRect(beam) }
                }
                .background(Brush.verticalGradient(listOf(Color(0x18FFFFFF), Color.Transparent, Color(0x141A125F))))
                .border(1.dp, Brush.verticalGradient(listOf(Color(0x80FFFFFF), Color(0x20FFFFFF))), shape)
        }
        ButtonStyle.Stop -> Modifier.clip(shape).background(field.raised).border(1.dp, field.edge, shape)
        ButtonStyle.Tinted -> Modifier.clip(shape).background(field.tinted).border(1.dp, colors.primary.copy(alpha = .14f), shape)
        ButtonStyle.Glass -> Modifier.clip(shape).background(field.textured).border(1.dp, field.edge, shape)
        else -> Modifier.clip(shape)
    }
    Row(
        modifier.graphicsLayer { scaleX = scale; scaleY = scale; alpha = if (enabled) 1f else .5f }
            .then(surface).then(if (focused) Modifier.border(3.dp, colors.primary, shape) else Modifier)
            .clickable(source, ripple(), enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = if (large) 50.dp else 48.dp).padding(horizontal = 10.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(if (large) 8.dp else 5.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) Glyph(icon, color, if (large) 20.dp else 18.dp)
        Text(label, color = color, textAlign = TextAlign.Center,
            style = if (large) DeskType.titleSmall else DeskType.labelMedium)
    }
}

@Composable
internal fun Tool(
    label: String, icon: Symbol, enabled: Boolean = true,
    tint: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    onClick: () -> Unit,
) {
    IconButton(onClick, Modifier.size(48.dp).semantics { contentDescription = label }, enabled = enabled) {
        Glyph(icon, tint, 20.dp, Modifier.alpha(if (enabled) 1f else .44f))
    }
}

internal fun Modifier.pane(field: LightField): Modifier =
    shadow(18.dp, PaneShape, clip = false, ambientColor = field.shadow, spotColor = field.shadow)
        .clip(PaneShape).background(field.glass)
        .background(Brush.linearGradient(0f to field.textured, .46f to Color.Transparent))
        .border(1.dp, field.edge, PaneShape)

internal fun halo(color: Color, center: Offset, radius: Float) = Brush.radialGradient(
    listOf(color, color.copy(alpha = 0f)), center, radius,
)
