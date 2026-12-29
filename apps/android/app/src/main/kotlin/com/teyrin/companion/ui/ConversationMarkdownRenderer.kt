package com.teyrin.companion.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CitationDto
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import kotlinx.coroutines.delay

@Composable
fun MarkdownContent(
    text: String,
    citations: List<CitationDto> = emptyList(),
    modifier: Modifier = Modifier,
) {
    val blocks = remember(text) { parseMarkdownBlocks(text) }
    val sem = LocalTeyrinColors.current
    val type = MaterialTheme.typography
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        blocks.forEachIndexed { index, block ->
            when (block) {
                is MarkdownBlock.Heading -> InlineMarkdownText(
                    text = block.text,
                    citations = citations,
                    style = when (block.level) {
                        1 -> type.headlineSmall
                        2 -> type.titleLarge
                        else -> type.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                    },
                    modifier = Modifier
                        .padding(top = if (index > 0) 6.dp else 0.dp)
                        .semantics { heading() },
                )
                is MarkdownBlock.Paragraph -> InlineMarkdownText(block.text, citations, type.bodyLarge)
                is MarkdownBlock.Divider -> HorizontalDivider(color = sem.border)
                is MarkdownBlock.Table -> MarkdownTable(block.headers, block.rows, citations)
                is MarkdownBlock.Quote -> Row(
                    modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Min),
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Spacer(
                        Modifier
                            .width(3.dp)
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(2.dp))
                            .background(sem.border),
                    )
                    InlineMarkdownText(block.text, citations, type.bodyLarge.copy(color = muted))
                }
                is MarkdownBlock.BulletList -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    for (entry in block.entries) {
                        Row(modifier = Modifier.fillMaxWidth().padding(start = (entry.depth * 20).dp)) {
                            Text(
                                text = entry.marker,
                                style = type.bodyLarge,
                                color = muted,
                                maxLines = 1,
                                modifier = Modifier.widthIn(min = 24.dp).padding(end = 8.dp),
                            )
                            InlineMarkdownText(entry.text, citations, type.bodyLarge, Modifier.weight(1f))
                        }
                    }
                }
                is MarkdownBlock.CodeBlock -> {
                    when (block.language.trim().lowercase()) {
                        "teyrin-weather" -> {
                            val parsed = remember(block.code) { parseWeatherCard(block.code) }
                            if (parsed != null) WeatherForecastCard(parsed)
                            else RichCardPlaceholder(block.language)
                        }
                        "teyrin-gallery" -> {
                            val parsed = remember(block.code) { parseGalleryCard(block.code) }
                            if (parsed != null) ImageGalleryCard(parsed)
                            else RichCardPlaceholder(block.language)
                        }
                        "teyrin-bars" -> {
                            val parsed = remember(block.code) { parseBarsCard(block.code) }
                            if (parsed != null) BarsComparisonCard(parsed)
                            else RichCardPlaceholder(block.language)
                        }
                        else -> CodeBlockCard(block.language, block.code)
                    }
                }
            }
        }
    }
}

private const val MEASURED_TABLE_ROWS = 40

/** Sizes each column to its content once, so headers and cells always line up. */
@Composable
private fun MarkdownTable(
    headers: List<String>,
    rows: List<List<String>>,
    citations: List<CitationDto>,
) {
    val sem = LocalTeyrinColors.current
    val density = LocalDensity.current
    val measurer = rememberTextMeasurer()
    val headerStyle = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold)
    val cellStyle = MaterialTheme.typography.bodyMedium
    val gap = 18.dp

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val available = maxWidth
        val widths: List<Dp> = remember(headers, rows, available, density, headerStyle, cellStyle) {
            fun natural(text: String, style: TextStyle) = with(density) {
                measurer.measure(text.replace("*", "").replace("`", ""), style, maxLines = 1).size.width.toDp() + 6.dp
            }
            val fitted = headers.mapIndexed { column, header ->
                val widest = rows.take(MEASURED_TABLE_ROWS).maxOfOrNull { natural(it[column], cellStyle) } ?: 0.dp
                maxOf(natural(header, headerStyle), widest).coerceIn(44.dp, 230.dp)
            }
            val used = fitted.fold(0.dp) { sum, width -> sum + width } + gap * (headers.size - 1)
            val spare = (available - used) / headers.size.coerceAtLeast(1)
            if (spare > 0.dp) fitted.map { it + spare } else fitted
        }
        val total = widths.fold(0.dp) { sum, width -> sum + width } + gap * (headers.size - 1)

        Column(modifier = Modifier.horizontalScroll(rememberScrollState())) {
            Row(
                modifier = Modifier.padding(bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(gap),
            ) {
                headers.forEachIndexed { column, header ->
                    InlineMarkdownText(header, citations, headerStyle, Modifier.width(widths[column]))
                }
            }
            for (row in rows) {
                HorizontalDivider(color = sem.border, modifier = Modifier.width(total))
                Row(
                    modifier = Modifier.padding(vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(gap),
                ) {
                    row.forEachIndexed { column, cell ->
                        InlineMarkdownText(cell, citations, cellStyle, Modifier.width(widths[column]))
                    }
                }
            }
        }
    }
}

@Composable
private fun InlineMarkdownText(
    text: String,
    citations: List<CitationDto>,
    style: TextStyle,
    modifier: Modifier = Modifier,
) {
    val uriHandler = LocalUriHandler.current
    val scheme = MaterialTheme.colorScheme
    val chipColor = scheme.surfaceVariant
    val annotated = remember(text, citations, scheme) {
        buildInlineAnnotatedString(
            text = text,
            citations = citations,
            primaryColor = scheme.primary,
            codeBg = scheme.surfaceVariant,
            citeBg = scheme.primaryContainer,
            onOpenUrl = { url -> runCatching { uriHandler.openUri(url) } },
        )
    }
    val codeRanges = remember(annotated) {
        annotated.getStringAnnotations(INLINE_CODE_TAG, 0, annotated.length).map { it.start until it.end }
    }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }

    Text(
        text = annotated,
        style = if (style.color.alpha > 0f && style.color != scheme.onSurface) style else style.copy(color = scheme.onSurface),
        onTextLayout = { if (codeRanges.isNotEmpty()) layout = it },
        modifier = modifier.drawBehind {
            val result = layout ?: return@drawBehind
            // A layout can briefly belong to the previous text while a reply is streaming in.
            val length = result.layoutInput.text.length
            val outset = 3.5.dp.toPx()
            val radius = CornerRadius(5.dp.toPx())
            for (range in codeRanges) {
                if (range.isEmpty() || range.last >= length) continue
                for (line in result.getLineForOffset(range.first)..result.getLineForOffset(range.last)) {
                    val from = maxOf(range.first, result.getLineStart(line))
                    val to = minOf(range.last, result.getLineEnd(line, visibleEnd = true) - 1)
                    if (to < from) continue
                    val left = result.getBoundingBox(from).left - outset
                    val right = result.getBoundingBox(to).right + outset
                    val baseline = result.getLineBaseline(line)
                    val fontPx = style.fontSize.toPx()
                    drawRoundRect(
                        color = chipColor,
                        topLeft = Offset(left, baseline - fontPx * 0.98f),
                        size = Size(right - left, fontPx * 1.3f),
                        cornerRadius = radius,
                    )
                }
            }
        },
    )
}

@Composable
private fun CodeBlockCard(language: String, code: String) {
    val sem = LocalTeyrinColors.current
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_800)
            copied = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(sem.codeBackground),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = language.ifBlank { "Code" },
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClickLabel = "Copy code") {
                        copyToClipboard(context, "Teyrin code", code)
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        copied = true
                    }
                    .heightIn(min = 44.dp)
                    .padding(horizontal = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = if (copied) "Copied" else "Copy",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Text(
            text = code,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            color = sem.codeInk,
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(start = 16.dp, end = 16.dp, bottom = 16.dp),
        )
    }
}

internal fun copyToClipboard(context: Context, label: String, text: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
    clipboard?.setPrimaryClip(ClipData.newPlainText(label, text))
}
