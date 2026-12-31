package com.teyrin.companion.ui.theme

import android.app.Activity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat

enum class ThemeMode {
    SYSTEM,
    LIGHT,
    DARK,
}

@Immutable
data class TeyrinSemanticColors(
    val success: Color,
    val successContainer: Color,
    val warning: Color,
    val warningContainer: Color,
    val thinkingBackground: Color,
    val codeBackground: Color,
    val codeInk: Color,
    val border: Color,
    /** Behind lists of white cards, as behind the desktop's list of chats. */
    val sidebar: Color,
)

private val LightSemanticColors = TeyrinSemanticColors(
    success = TeyrinSuccessLight,
    successContainer = TeyrinSuccessContainerLight,
    warning = TeyrinWarningLight,
    warningContainer = TeyrinWarningContainerLight,
    thinkingBackground = TeyrinThinkingBgLight,
    codeBackground = TeyrinCodeBgLight,
    codeInk = TeyrinCodeInkLight,
    border = TeyrinBorderLight,
    sidebar = TeyrinSidebarLight,
)

private val DarkSemanticColors = TeyrinSemanticColors(
    success = TeyrinSuccessDark,
    successContainer = TeyrinSuccessContainerDark,
    warning = TeyrinWarningDark,
    warningContainer = TeyrinWarningContainerDark,
    thinkingBackground = TeyrinThinkingBgDark,
    codeBackground = TeyrinCodeBgDark,
    codeInk = TeyrinCodeInkDark,
    border = TeyrinBorderDark,
    sidebar = TeyrinSidebarDark,
)

val LocalTeyrinColors = staticCompositionLocalOf { LightSemanticColors }

private val LightColorScheme = lightColorScheme(
    primary = TeyrinPrimaryLight,
    onPrimary = TeyrinOnPrimaryLight,
    primaryContainer = TeyrinPrimaryContainerLight,
    onPrimaryContainer = TeyrinOnPrimaryContainerLight,
    secondary = TeyrinSecondaryLight,
    onSecondary = TeyrinOnPrimaryLight,
    background = TeyrinCanvasLight,
    onBackground = TeyrinInkLight,
    surface = TeyrinSurfaceLight,
    onSurface = TeyrinInkLight,
    surfaceVariant = TeyrinSurfaceSunkenLight,
    onSurfaceVariant = TeyrinMutedLight,
    outline = TeyrinControlOutlineLight,
    error = TeyrinErrorLight,
    errorContainer = TeyrinErrorContainerLight,
    onSecondaryContainer = TeyrinInkLight,
    secondaryContainer = TeyrinSurfaceSunkenLight,
    tertiary = TeyrinPrimaryLight,
    onTertiary = TeyrinOnPrimaryLight,
    tertiaryContainer = TeyrinPrimaryContainerLight,
    onTertiaryContainer = TeyrinOnPrimaryContainerLight,
    // Material fills any role left out with its own purple-tinted greys, which showed in sheets and menus.
    surfaceTint = TeyrinSurfaceLight,
    surfaceBright = TeyrinSurfaceLight,
    surfaceDim = TeyrinCanvasLight,
    surfaceContainerLowest = TeyrinCanvasLight,
    surfaceContainerLow = TeyrinSurfaceLight,
    surfaceContainer = TeyrinSurfaceLight,
    surfaceContainerHigh = TeyrinSurfaceLight,
    surfaceContainerHighest = TeyrinSurfaceSunkenLight,
    outlineVariant = TeyrinBorderLight,
    onError = TeyrinOnPrimaryLight,
    onErrorContainer = TeyrinErrorLight,
    inverseSurface = TeyrinInkLight,
    inverseOnSurface = TeyrinCanvasLight,
    inversePrimary = TeyrinPrimaryDark,
)

private val DarkColorScheme = darkColorScheme(
    primary = TeyrinPrimaryDark,
    onPrimary = TeyrinOnPrimaryDark,
    primaryContainer = TeyrinPrimaryContainerDark,
    onPrimaryContainer = TeyrinOnPrimaryContainerDark,
    secondary = TeyrinSecondaryDark,
    onSecondary = TeyrinOnPrimaryDark,
    background = TeyrinCanvasDark,
    onBackground = TeyrinInkDark,
    surface = TeyrinSurfaceDark,
    onSurface = TeyrinInkDark,
    surfaceVariant = TeyrinSurfaceSunkenDark,
    onSurfaceVariant = TeyrinMutedDark,
    outline = TeyrinControlOutlineDark,
    error = TeyrinErrorDark,
    errorContainer = TeyrinErrorContainerDark,
    onSecondaryContainer = TeyrinInkDark,
    secondaryContainer = TeyrinSurfaceSunkenDark,
    tertiary = TeyrinPrimaryDark,
    onTertiary = TeyrinOnPrimaryDark,
    tertiaryContainer = TeyrinPrimaryContainerDark,
    onTertiaryContainer = TeyrinOnPrimaryContainerDark,
    // Material fills any role left out with its own purple-tinted greys, which showed in sheets and menus.
    surfaceTint = TeyrinSurfaceDark,
    surfaceBright = TeyrinSurfaceDark,
    surfaceDim = TeyrinCanvasDark,
    surfaceContainerLowest = TeyrinCanvasDark,
    surfaceContainerLow = TeyrinSurfaceDark,
    surfaceContainer = TeyrinSurfaceDark,
    surfaceContainerHigh = TeyrinSurfaceDark,
    surfaceContainerHighest = TeyrinSurfaceSunkenDark,
    outlineVariant = TeyrinBorderDark,
    onError = TeyrinCanvasDark,
    onErrorContainer = TeyrinErrorDark,
    inverseSurface = TeyrinInkDark,
    inverseOnSurface = TeyrinCanvasDark,
    inversePrimary = TeyrinPrimaryLight,
)

private val TeyrinShapes = Shapes(
    extraSmall = RoundedCornerShape(12.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(22.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

@Composable
fun TeyrinTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val colorScheme = if (darkTheme) DarkColorScheme else LightColorScheme
    val semantic = if (darkTheme) DarkSemanticColors else LightSemanticColors

    // Clock and battery icons must follow the theme chosen in the app, not the phone's own.
    val view = LocalView.current
    val window = (view.context as? Activity)?.window
    if (window != null) {
        SideEffect {
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !darkTheme
                isAppearanceLightNavigationBars = !darkTheme
            }
        }
    }

    // Text drawn outside a Surface or Scaffold would otherwise default to black in the dark theme.
    CompositionLocalProvider(
        LocalTeyrinColors provides semantic,
        LocalContentColor provides colorScheme.onBackground,
    ) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = Typography,
            shapes = TeyrinShapes,
            content = content,
        )
    }
}
