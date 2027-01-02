package com.teyrin.companion.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.ui.graphics.Color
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
import kotlin.math.nextDown
import kotlinx.coroutines.delay

private const val DROPPED_TAG_SENTINEL = "\uFDD0"
private const val INLINE_CODE_MASK_START = "\uFDD1"
private const val INLINE_CODE_MASK_END = "\uFDD2"

private val PLACEHOLDER_SOURCE_TAG_REGEX = Regex(
    """^(?:id|source_?id|<[^>]*>|tag|example|placeholder)$""",
    RegexOption.IGNORE_CASE,
)
private val DOUBLE_BRACKET_SOURCE_OR_CITE_REGEX = Regex(
    """\[\[(source|cite):([^\]]*)\]\]""",
    RegexOption.IGNORE_CASE,
)
private val SINGLE_BRACKET_SOURCE_TAG_REGEX = Regex(
    """(?<!\[)\[source:([^\s\]]*)\](?!\]|\()""",
    RegexOption.IGNORE_CASE,
)
private val BARE_SOURCE_TAG_REGEX = Regex(
    """(?<!\[)\[source\](?!\]|\()""",
    RegexOption.IGNORE_CASE,
)
private val PARTIAL_TRAILING_DOUBLE_TAG_REGEX = Regex(
    """\[\[(?:source|cite):(?:(?!\]\])[^\r\n])*$""",
    RegexOption.IGNORE_CASE,
)
private val PARTIAL_TRAILING_SINGLE_SOURCE_REGEX = Regex(
    """(?<!\[)\[source:[^\s\]\r\n]*$""",
    RegexOption.IGNORE_CASE,
)
private val PARTIAL_CITATION_PREFIXES = listOf("[[source:", "[[cite:")
private val INLINE_CODE_MASK_TOKEN_REGEX = Regex("""\uFDD1(\d+)\uFDD2""")

internal fun stripPrivateTagSentinels(input: String): String {
    if (
        !input.contains(DROPPED_TAG_SENTINEL) &&
        !input.contains(INLINE_CODE_MASK_START) &&
        !input.contains(INLINE_CODE_MASK_END)
    ) {
        return input
    }
    return input
        .replace(DROPPED_TAG_SENTINEL, "")
        .replace(INLINE_CODE_MASK_START, "")
        .replace(INLINE_CODE_MASK_END, "")
}

internal fun hasPartialTrailingSourceOrCitePrefix(input: String): Boolean {
    if (input.isEmpty()) return false
    if (PARTIAL_TRAILING_DOUBLE_TAG_REGEX.containsMatchIn(input)) return true
    if (PARTIAL_TRAILING_SINGLE_SOURCE_REGEX.containsMatchIn(input)) return true
    if (input.endsWith("[source", ignoreCase = true) && !input.endsWith("[[source", ignoreCase = true)) {
        return true
    }
    for (prefix in PARTIAL_CITATION_PREFIXES) {
        val maxLen = minOf(input.length, prefix.length - 1)
        for (len in maxLen downTo 2) {
            if (input.regionMatches(input.length - len, prefix, 0, len, ignoreCase = true)) {
                return true
            }
        }
    }
    return false
}

private fun stripTrailingPartialSourceOrCiteInProse(
    prose: String,
    includeShortPrefixes: Boolean,
): String {
    if (prose.isEmpty()) return prose
    PARTIAL_TRAILING_DOUBLE_TAG_REGEX.find(prose)?.let { m ->
        return prose.substring(0, m.range.first)
    }
    PARTIAL_TRAILING_SINGLE_SOURCE_REGEX.find(prose)?.let { m ->
        return prose.substring(0, m.range.first)
    }
    if (!includeShortPrefixes) return prose
    if (prose.endsWith("[source", ignoreCase = true) && !prose.endsWith("[[source", ignoreCase = true)) {
        return prose.substring(0, prose.length - 7)
    }
    for (prefix in PARTIAL_CITATION_PREFIXES) {
        val maxLen = minOf(prose.length, prefix.length - 1)
        for (len in maxLen downTo 2) {
            if (prose.regionMatches(prose.length - len, prefix, 0, len, ignoreCase = true)) {
                return prose.substring(0, prose.length - len)
            }
        }
    }
    return prose
}

private fun cleanupDroppedTagSentinels(text: String): String {
    if (!text.contains(DROPPED_TAG_SENTINEL)) return text
    return text
        .replace(Regex(""",[ \t]*(?:\uFDD0[, \t]*)+(?=[.!?;:)\]])"""), "")
        .replace(Regex("""[ \t]*(?:\uFDD0[ \t]*)+(?=[.,!?;:)\]])"""), "")
        .replace(Regex("""(?<=[(\[])[ \t]*(?:\uFDD0[ \t]*)+"""), "")
        .replace(Regex("""(^|\n)[ \t]*(?:\uFDD0[ \t]*)+"""), "$1")
        .replace(Regex("""[ \t]*(?:\uFDD0[ \t]*)+($|\n)"""), "$1")
        .replace(Regex("""([ \t])(?:\uFDD0[ \t]*)+"""), " ")
        .replace(Regex("""(?:\uFDD0[ \t]*)+([ \t])"""), " ")
        .replace(Regex("""\uFDD0+"""), "")
}

internal fun maskInlineCodeSpans(
    segment: String,
    preserveUnclosedAtEnd: Boolean,
): Pair<String, List<String>> {
    if (!segment.contains('`')) return segment to emptyList()
    val saved = mutableListOf<String>()
    val sb = StringBuilder(segment.length)
    var i = 0
    while (i < segment.length) {
        val c = segment[i]
        if (c == '\\' && i + 1 < segment.length && segment[i + 1] == '`') {
            sb.append(c).append(segment[i + 1])
            i += 2
            continue
        }
        if (c == '`') {
            var tickLen = 1
            while (i + tickLen < segment.length && segment[i + tickLen] == '`') tickLen += 1
            val closeStart = findClosingBacktickRun(segment, i + tickLen, tickLen)
            if (closeStart >= 0) {
                val end = closeStart + tickLen
                val idx = saved.size
                saved.add(segment.substring(i, end))
                sb.append(INLINE_CODE_MASK_START).append(idx).append(INLINE_CODE_MASK_END)
                i = end
                continue
            }
            if (preserveUnclosedAtEnd && segment.indexOf('\n', i + tickLen) < 0) {
                val idx = saved.size
                saved.add(segment.substring(i))
                sb.append(INLINE_CODE_MASK_START).append(idx).append(INLINE_CODE_MASK_END)
                break
            }
            sb.append(segment, i, i + tickLen)
            i += tickLen
            continue
        }
        sb.append(c)
        i += 1
    }
    return sb.toString() to saved
}

internal fun unmaskInlineCodeSpans(masked: String, saved: List<String>): String {
    if (saved.isEmpty() || !masked.contains(INLINE_CODE_MASK_START)) return masked
    return INLINE_CODE_MASK_TOKEN_REGEX.replace(masked) { m ->
        val idx = m.groupValues[1].toIntOrNull()
        if (idx != null && idx in saved.indices) saved[idx] else ""
    }
}

internal fun sanitizeProseSourceAndCiteTags(
    prose: String,
    validIds: Set<String>,
    isAtEndOfInput: Boolean,
    isStreaming: Boolean,
): String {
    var out = DOUBLE_BRACKET_SOURCE_OR_CITE_REGEX.replace(prose) { m ->
        val tag = m.groupValues[2].trim()
        val isPlaceholder = tag.isEmpty() || PLACEHOLDER_SOURCE_TAG_REGEX.matches(tag)
        if (!isPlaceholder && tag in validIds) {
            "[[cite:$tag]]"
        } else {
            DROPPED_TAG_SENTINEL
        }
    }
    out = SINGLE_BRACKET_SOURCE_TAG_REGEX.replace(out) { m ->
        val tag = m.groupValues[1].trim()
        val isPlaceholder = tag.isEmpty() || PLACEHOLDER_SOURCE_TAG_REGEX.matches(tag)
        if (!isPlaceholder && tag in validIds) {
            "[[cite:$tag]]"
        } else {
            DROPPED_TAG_SENTINEL
        }
    }
    out = BARE_SOURCE_TAG_REGEX.replace(out, DROPPED_TAG_SENTINEL)
    out = cleanupDroppedTagSentinels(out)
    if (isAtEndOfInput) {
        out = stripTrailingPartialSourceOrCiteInProse(out, includeShortPrefixes = isStreaming)
    }
    return out
}

/**
 * Strips an incomplete trailing `[[source:...`, `[[cite:...`, `[source:...`, or streaming prefix
 * outside fenced code blocks and inline code spans so raw tag fragments never flicker during streaming.
 */
internal fun stripIncompleteTrailingCitation(input: String): String {
    if (input.isEmpty() || !hasPartialTrailingSourceOrCitePrefix(input)) return input
    var cursor = 0
    var lastFenceEnd = 0
    var activeFence: Pair<Char, Int>? = null
    while (cursor < input.length) {
        val nl = input.indexOf('\n', cursor)
        val lineEnd = if (nl >= 0) nl + 1 else input.length
        val rawLine = input.substring(cursor, if (nl >= 0) nl else input.length).trimEnd('\r')
        val trimmed = rawLine.trim()
        val current = activeFence
        if (current == null) {
            val open = matchOpeningCodeFence(trimmed)
            if (open != null) {
                activeFence = open.first to open.second
            }
        } else if (isClosingCodeFence(trimmed, current.first, current.second)) {
            activeFence = null
            lastFenceEnd = lineEnd
        }
        cursor = lineEnd
    }
    // If the stream is currently inside an unclosed fenced code block, preserve code byte-for-byte.
    if (activeFence != null) return input

    val prefix = input.substring(0, lastFenceEnd)
    val tail = input.substring(lastFenceEnd)
    val (maskedTail, savedInline) = maskInlineCodeSpans(
        segment = stripPrivateTagSentinels(tail),
        preserveUnclosedAtEnd = true,
    )
    if (savedInline.isEmpty() && tail != input) {
        return prefix + stripTrailingPartialSourceOrCiteInProse(tail, includeShortPrefixes = true)
    }
    if (savedInline.isEmpty()) {
        return stripTrailingPartialSourceOrCiteInProse(input, includeShortPrefixes = true)
    }
    val strippedTail = stripTrailingPartialSourceOrCiteInProse(maskedTail, includeShortPrefixes = true)
    return prefix + unmaskInlineCodeSpans(strippedTail, savedInline)
}

/**
 * Defense-in-depth sanitizer matching Desktop Wave 7 Smaller Point #7:
 * - Strips placeholder `[[source:ID]]`, `[source:ID]`, `[source]`, `[[cite:ID]]`, and any
 *   unverified `[[source:<tag>]]` / `[[cite:<tag>]]` not matching a real [CitationDto] in [citations].
 * - Converts verified `[[source:<id>]]` tags into `[[cite:<id>]]` so they render as clickable domain pills.
 * - Hides trailing incomplete `[[source:...` / `[[cite:...` tags during live streaming.
 * - Preserves fenced code blocks and inline backtick code spans byte-for-byte untouched.
 */
internal fun sanitizeUnverifiedSourceTagsOutsideCode(
    content: String,
    citations: List<CitationDto> = emptyList(),
    isStreaming: Boolean = false,
): String {
    if (content.isEmpty()) return content
    if (
        !content.contains("[[source:", ignoreCase = true) &&
        !content.contains("[[cite:", ignoreCase = true) &&
        !content.contains("[source:", ignoreCase = true) &&
        !content.contains("[source]", ignoreCase = true) &&
        !(isStreaming && hasPartialTrailingSourceOrCitePrefix(content))
    ) {
        return content
    }

    val validIds = citations.mapNotNullTo(mutableSetOf()) { it.id.trim().takeIf(String::isNotEmpty) }
    val out = StringBuilder(content.length)
    var cursor = 0
    var proseStart = 0
    var fenceStart = -1
    var activeFence: Pair<Char, Int>? = null

    fun flushProse(start: Int, end: Int, isAtEnd: Boolean) {
        if (end <= start) return
        val slice = content.substring(start, end)
        val (masked, savedInline) = maskInlineCodeSpans(
            segment = stripPrivateTagSentinels(slice),
            preserveUnclosedAtEnd = isAtEnd && isStreaming,
        )
        val sanitized = sanitizeProseSourceAndCiteTags(
            prose = masked,
            validIds = validIds,
            isAtEndOfInput = isAtEnd,
            isStreaming = isStreaming,
        )
        out.append(unmaskInlineCodeSpans(sanitized, savedInline))
    }

    while (cursor < content.length) {
        val nl = content.indexOf('\n', cursor)
        val lineEnd = if (nl >= 0) nl + 1 else content.length
        val rawLine = content.substring(cursor, if (nl >= 0) nl else content.length).trimEnd('\r')
        val trimmed = rawLine.trim()
        val current = activeFence
        if (current == null) {
            val open = matchOpeningCodeFence(trimmed)
            if (open != null) {
                flushProse(proseStart, cursor, isAtEnd = false)
                fenceStart = cursor
                activeFence = open.first to open.second
            }
        } else if (isClosingCodeFence(trimmed, current.first, current.second)) {
            out.append(content, fenceStart, lineEnd)
            activeFence = null
            fenceStart = -1
            proseStart = lineEnd
        }
        cursor = lineEnd
    }

    if (activeFence != null && fenceStart >= 0) {
        // Unclosed fenced code block at EOF: preserve literal code byte-for-byte.
        out.append(content, fenceStart, content.length)
    } else {
        flushProse(proseStart, content.length, isAtEnd = true)
    }
    return out.toString()
}

internal sealed interface RichCardRenderDecision {
    data class Weather(val card: WeatherCardModel) : RichCardRenderDecision
    data class Gallery(val card: GalleryCardModel) : RichCardRenderDecision
    data class Bars(val card: BarsCardModel) : RichCardRenderDecision
    data class GeneratedImage(val card: GeneratedImageCardModel) : RichCardRenderDecision
    data class StreamingPlaceholder(val kind: String) : RichCardRenderDecision
    data class Chart(val card: ChartCardModel) : RichCardRenderDecision
    data class Products(val card: ProductCardsModel) : RichCardRenderDecision
    data class Places(val card: MapCardModel) : RichCardRenderDecision
    data class HiddenInvalidRichCard(val kind: String) : RichCardRenderDecision
    data class StandardCodeBlock(val language: String, val code: String) : RichCardRenderDecision
}

internal fun resolveRichCardRenderDecision(
    language: String,
    code: String,
    closed: Boolean = true,
    isStreaming: Boolean = false,
    trustedMedia: Boolean = false,
): RichCardRenderDecision {
    val kind = canonicalRichCardKind(language)
        ?: return RichCardRenderDecision.StandardCodeBlock(language, code)
    return when (kind) {
        "teyrin-weather" -> {
            val parsed = parseWeatherCard(code)
            when {
                parsed != null -> RichCardRenderDecision.Weather(parsed)
                isStreaming -> RichCardRenderDecision.StreamingPlaceholder(kind)
                else -> RichCardRenderDecision.HiddenInvalidRichCard(kind)
            }
        }
        "teyrin-gallery" -> {
            val parsed = parseGalleryCard(code)
            when {
                parsed != null -> RichCardRenderDecision.Gallery(parsed)
                isStreaming -> RichCardRenderDecision.StreamingPlaceholder(kind)
                else -> RichCardRenderDecision.HiddenInvalidRichCard(kind)
            }
        }
        "teyrin-bars" -> {
            val parsed = parseBarsCard(code)
            when {
                parsed != null -> RichCardRenderDecision.Bars(parsed)
                isStreaming -> RichCardRenderDecision.StreamingPlaceholder(kind)
                else -> RichCardRenderDecision.HiddenInvalidRichCard(kind)
            }
        }
        "teyrin-generated-image" -> {
            val parsed = parseGeneratedImageCard(code)
            when {
                parsed != null -> RichCardRenderDecision.GeneratedImage(parsed)
                isStreaming -> RichCardRenderDecision.StreamingPlaceholder(kind)
                else -> RichCardRenderDecision.HiddenInvalidRichCard(kind)
            }
        }
        "teyrin-chart", "teyrin-cards", "teyrin-map" ->
            when (kind) {
                "teyrin-chart" -> parseChartCard(code)?.let(RichCardRenderDecision::Chart)
                "teyrin-cards" -> parseProductCards(code, trustedMedia)?.let(RichCardRenderDecision::Products)
                else -> parseMapCard(code)?.let(RichCardRenderDecision::Places)
            } ?: if (isStreaming) {
                RichCardRenderDecision.StreamingPlaceholder(kind)
            } else {
                RichCardRenderDecision.HiddenInvalidRichCard(kind)
            }
        else -> RichCardRenderDecision.StandardCodeBlock(language, code)
    }
}

@Composable
fun MarkdownContent(
    text: String,
    citations: List<CitationDto> = emptyList(),
    modifier: Modifier = Modifier,
    isStreaming: Boolean = false,
    onOpenSources: (() -> Unit)? = null,
    trustedMedia: Boolean = false,
) {
    val sanitizedText = remember(text, citations, isStreaming) {
        sanitizeUnverifiedSourceTagsOutsideCode(
            content = text,
            citations = citations,
            isStreaming = isStreaming,
        )
    }
    val blocks = remember(sanitizedText) { parseMarkdownBlocks(sanitizedText) }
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
                    isStreaming = isStreaming,
                    onOpenSources = onOpenSources,
                )
                is MarkdownBlock.Paragraph -> InlineMarkdownText(
                    text = block.text,
                    citations = citations,
                    style = type.bodyLarge,
                    isStreaming = isStreaming,
                    onOpenSources = onOpenSources,
                )
                is MarkdownBlock.Divider -> HorizontalDivider(color = sem.border)
                is MarkdownBlock.Table -> MarkdownTable(
                    headers = block.headers,
                    rows = block.rows,
                    citations = citations,
                    isStreaming = isStreaming,
                    onOpenSources = onOpenSources,
                )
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
                    InlineMarkdownText(
                        text = block.text,
                        citations = citations,
                        style = type.bodyLarge.copy(color = muted),
                        modifier = Modifier.weight(1f),
                        isStreaming = isStreaming,
                        onOpenSources = onOpenSources,
                    )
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
                            InlineMarkdownText(
                                text = entry.text,
                                citations = citations,
                                style = type.bodyLarge,
                                modifier = Modifier.weight(1f),
                                isStreaming = isStreaming,
                                onOpenSources = onOpenSources,
                            )
                        }
                    }
                }
                is MarkdownBlock.CodeBlock -> {
                    val decision = remember(block.language, block.code, block.closed, isStreaming, trustedMedia) {
                        resolveRichCardRenderDecision(
                            language = block.language,
                            code = block.code,
                            closed = block.closed,
                            isStreaming = isStreaming,
                            trustedMedia = trustedMedia,
                        )
                    }
                    when (decision) {
                        is RichCardRenderDecision.Weather -> WeatherForecastCard(decision.card)
                        is RichCardRenderDecision.Gallery -> ImageGalleryCard(decision.card)
                        is RichCardRenderDecision.Bars -> BarsComparisonCard(decision.card)
                        is RichCardRenderDecision.GeneratedImage -> GeneratedImageCard(decision.card)
                        is RichCardRenderDecision.Chart -> AnswerChartCard(decision.card)
                        is RichCardRenderDecision.Products -> ProductCardsBlock(decision.card)
                        is RichCardRenderDecision.Places -> AnswerPlacesCard(decision.card)
                        is RichCardRenderDecision.StreamingPlaceholder -> RichCardPlaceholder(decision.kind)
                        is RichCardRenderDecision.HiddenInvalidRichCard -> Unit
                        is RichCardRenderDecision.StandardCodeBlock -> CodeBlockCard(decision.language, decision.code)
                    }
                }
            }
        }
    }
}

private const val MEASURED_TABLE_ROWS = 40

/** Legacy header-count rule kept for existing callers/tests. */
internal fun shouldRenderTableAsStackedCards(headerCount: Int): Boolean = headerCount >= 3

private val NUMERIC_CELL_REGEX = Regex(
    """^(?:[+\-−]?(?:£|\$|€|GBP\s*|USD\s*|EUR\s*)?\d[\d,]*(?:\.\d+)?%?|\bBest\b|—|-)$""",
    RegexOption.IGNORE_CASE,
)

internal fun isRightAlignedTableColumn(rows: List<List<String>>, column: Int): Boolean {
    val nonEmpty = rows.mapNotNull { row -> row.getOrNull(column)?.trim()?.takeIf { it.isNotEmpty() } }
    if (nonEmpty.isEmpty()) return false
    val numericCount = nonEmpty.count { NUMERIC_CELL_REGEX.matches(it) }
    return numericCount * 2 >= nonEmpty.size && numericCount >= 1
}

/**
 * Width-aware stacking decision: keeps compact 3–4 column numeric comparisons
 * (e.g. `Quote | Total | Extra`) aligned side-by-side when they fit comfortably,
 * and switches to stacked cards whenever wide prose, 5+ columns, or enlarged text
 * would crowd the viewport.
 */
internal fun shouldStackTableForWidth(
    naturalWidthsDp: List<Float>,
    availableWidthDp: Float,
    gapDp: Float,
    maxCellChars: Int,
): Boolean {
    val colCount = naturalWidthsDp.size
    if (colCount <= 2) return false
    if (colCount >= 5) return true
    if (maxCellChars > 42) return true
    val totalGap = gapDp * (colCount - 1)
    val usable = (availableWidthDp - totalGap).coerceAtLeast(0f)
    if (usable / colCount < 52f) return true
    val naturalTotal = naturalWidthsDp.sum() + totalGap
    return naturalTotal > availableWidthDp * 1.05f
}

/**
 * Allocates proportional column widths strictly within [availableWidthDp] for 1–2 column tables
 * so cell text wraps cleanly inside narrow phone screens with zero right-edge clipping or
 * float-rounding overflow.
 */
internal fun computeCompactTableColumnWidthsDp(
    naturalWidthsDp: List<Float>,
    availableWidthDp: Float,
    gapDp: Float,
): List<Float> {
    if (naturalWidthsDp.isEmpty()) return emptyList()
    val safeAvailable = availableWidthDp.takeIf { it.isFinite() && it > 0f } ?: 0f
    val safeGap = gapDp.takeIf { it.isFinite() && it >= 0f } ?: 0f
    if (naturalWidthsDp.size == 1) {
        return listOf(safeAvailable)
    }
    val totalGap = (safeGap * (naturalWidthsDp.size - 1)).coerceAtMost(safeAvailable)
    val usable = (safeAvailable - totalGap).coerceAtLeast(0f)
    if (usable <= 0f) {
        return List(naturalWidthsDp.size) { 0f }
    }
    val minFloor = minOf(44f, usable / naturalWidthsDp.size)
    val clampedNatural = naturalWidthsDp.map { raw ->
        (raw.takeIf { it.isFinite() && it > 0f } ?: minFloor).coerceAtLeast(minFloor)
    }
    val naturalSum = clampedNatural.sum()

    fun finalizeStrictFit(prefixWidths: List<Float>): List<Float> {
        val normalizedPrefix = prefixWidths.map { it.coerceAtLeast(0f) }
        val usedPrefix = normalizedPrefix.sum()
        var last = (usable - usedPrefix).coerceAtLeast(0f)
        while (
            last > 0f &&
            (usedPrefix + totalGap + last > safeAvailable || usedPrefix + last + totalGap > safeAvailable)
        ) {
            last = last.nextDown()
        }
        return normalizedPrefix + last
    }

    if (naturalSum <= usable) {
        val spare = (usable - naturalSum) / clampedNatural.size
        return finalizeStrictFit(clampedNatural.dropLast(1).map { it + spare })
    }
    if (clampedNatural.size == 2) {
        val minCol = (usable * 0.28f).coerceAtMost(110f).coerceAtLeast(minFloor)
        // When column 2 contains multi-word prose (e.g. "Choose Neon for | Why"), reserve a
        // generous readable share for column 2 (at least 48% of usable width, up to 72%).
        val col1MinReadable = if (clampedNatural[1] > usable * 0.55f) {
            maxOf(minCol, (usable * 0.48f).coerceAtMost((usable - minCol).coerceAtLeast(minCol)))
        } else {
            minCol
        }
        val maxCol0 = (usable - col1MinReadable).coerceAtLeast(minCol)
        val w0 = (usable * (clampedNatural[0] / naturalSum)).coerceIn(minCol, maxCol0)
        return finalizeStrictFit(listOf(w0))
    }
    val scale = usable / naturalSum
    val scaledPrefix = clampedNatural.dropLast(1).map { (it * scale).coerceAtLeast(minFloor) }
    return finalizeStrictFit(scaledPrefix)
}

/**
 * Clamps inline code chip and citation pill background bounds strictly inside `[0f, containerWidthPx]`
 * so pill outsets at line starts or right column edges never bleed or clip outside their cell.
 */
internal fun clampInlinePillBoundsPx(
    rawLeft: Float,
    rawRight: Float,
    outsetPx: Float,
    minWidthPx: Float,
    containerWidthPx: Float,
): Pair<Float, Float> {
    val maxW = containerWidthPx.takeIf { it.isFinite() && it > 0f } ?: 0f
    if (maxW <= 0f) return 0f to 0f
    val safeOutset = outsetPx.takeIf { it.isFinite() && it >= 0f } ?: 0f
    val lo = minOf(rawLeft, rawRight)
    val hi = maxOf(rawLeft, rawRight)
    val clampedRight = (hi + safeOutset).coerceIn(0f, maxW)
    var clampedLeft = (lo - safeOutset).coerceIn(0f, clampedRight)
    val targetMinWidth = (minWidthPx.takeIf { it.isFinite() && it > 0f } ?: 0f).coerceAtMost(maxW)
    if (clampedRight - clampedLeft < targetMinWidth) {
        clampedLeft = (clampedRight - targetMinWidth).coerceAtLeast(0f)
    }
    val width = (clampedRight - clampedLeft).coerceIn(0f, maxW - clampedLeft)
    return clampedLeft to width
}

/**
 * Renders 1–2 column tables proportionally within viewport width (using `Modifier.weight(1f)` on the
 * final column for zero sub-pixel rounding overflow) and renders 3+ column tables as clean stacked
 * row cards for narrow phone screens.
 */
@Composable
private fun MarkdownTable(
    headers: List<String>,
    rows: List<List<String>>,
    citations: List<CitationDto>,
    isStreaming: Boolean = false,
    onOpenSources: (() -> Unit)? = null,
) {
    if (headers.isEmpty()) return
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val density = LocalDensity.current
    val measurer = rememberTextMeasurer()
    val headerStyle = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold)
    val cellStyle = MaterialTheme.typography.bodyMedium

    val gap = 14.dp
    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val available = maxWidth
        val measured = remember(headers, rows, citations, available, density, headerStyle, cellStyle) {
            fun natural(text: String, style: TextStyle): Float = with(density) {
                val displayText = buildInlineAnnotatedString(
                    text = text,
                    citations = citations,
                    primaryColor = Color.Unspecified,
                    codeBg = Color.Unspecified,
                    citeBg = Color.Unspecified,
                ).text
                measurer.measure(displayText, style, maxLines = 1).size.width.toDp().value + 6f
            }
            val naturalWidths = headers.mapIndexed { column, header ->
                val widest = rows.take(MEASURED_TABLE_ROWS).maxOfOrNull { natural(it.getOrElse(column) { "" }, cellStyle) } ?: 0f
                maxOf(natural(header, headerStyle), widest)
            }
            val maxCellChars = rows.take(MEASURED_TABLE_ROWS).maxOfOrNull { row ->
                row.maxOfOrNull { it.trim().length } ?: 0
            } ?: 0
            val stack = shouldStackTableForWidth(
                naturalWidthsDp = naturalWidths,
                availableWidthDp = available.value,
                gapDp = gap.value,
                maxCellChars = maxCellChars,
            )
            val widths = computeCompactTableColumnWidthsDp(
                naturalWidthsDp = naturalWidths,
                availableWidthDp = available.value,
                gapDp = gap.value,
            ).map { it.dp }
            stack to widths
        }
        val useStackedCards = measured.first
        val widths = measured.second

        if (useStackedCards) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                for (row in rows) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(scheme.surface)
                            .border(1.dp, sem.border, RoundedCornerShape(14.dp))
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        headers.forEachIndexed { column, header ->
                            val cellValue = row.getOrElse(column) { "" }.trim()
                            if (cellValue.isEmpty()) return@forEachIndexed
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                InlineMarkdownText(
                                    text = header,
                                    citations = citations,
                                    style = MaterialTheme.typography.labelMedium.copy(
                                        fontWeight = FontWeight.SemiBold,
                                        color = scheme.onSurfaceVariant,
                                    ),
                                    modifier = Modifier.fillMaxWidth(),
                                    isStreaming = isStreaming,
                                    onOpenSources = onOpenSources,
                                )
                                InlineMarkdownText(
                                    text = cellValue,
                                    citations = citations,
                                    style = cellStyle,
                                    modifier = Modifier.fillMaxWidth(),
                                    isStreaming = isStreaming,
                                    onOpenSources = onOpenSources,
                                )
                            }
                        }
                    }
                }
            }
            return@BoxWithConstraints
        }

        val rightAligned = remember(headers, rows) {
            headers.indices.map { col -> isRightAlignedTableColumn(rows, col) }
        }

        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(gap),
            ) {
                headers.forEachIndexed { column, header ->
                    val cellModifier = if (column == headers.lastIndex) {
                        Modifier.weight(1f)
                    } else {
                        Modifier.width(widths[column])
                    }
                    val alignedHeaderStyle = if (rightAligned[column]) {
                        headerStyle.copy(textAlign = androidx.compose.ui.text.style.TextAlign.End)
                    } else {
                        headerStyle
                    }
                    InlineMarkdownText(
                        text = header,
                        citations = citations,
                        style = alignedHeaderStyle,
                        modifier = cellModifier,
                        isStreaming = isStreaming,
                        onOpenSources = onOpenSources,
                    )
                }
            }
            for (row in rows) {
                HorizontalDivider(color = sem.border, modifier = Modifier.fillMaxWidth())
                Row(
                    modifier = Modifier.fillMaxWidth().padding(vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(gap),
                ) {
                    headers.indices.forEach { column ->
                        val cell = row.getOrElse(column) { "" }
                        val cellModifier = if (column == headers.lastIndex) {
                            Modifier.weight(1f)
                        } else {
                            Modifier.width(widths[column])
                        }
                        val alignedCellStyle = if (rightAligned[column]) {
                            cellStyle.copy(textAlign = androidx.compose.ui.text.style.TextAlign.End)
                        } else {
                            cellStyle
                        }
                        InlineMarkdownText(
                            text = cell,
                            citations = citations,
                            style = alignedCellStyle,
                            modifier = cellModifier,
                            isStreaming = isStreaming,
                            onOpenSources = onOpenSources,
                        )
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
    isStreaming: Boolean = false,
    onOpenSources: (() -> Unit)? = null,
) {
    val uriHandler = LocalUriHandler.current
    val scheme = MaterialTheme.colorScheme
    val chipColor = scheme.surfaceVariant
    val citePillColor = scheme.surfaceVariant.copy(alpha = 0.85f)
    val annotated = remember(text, citations, scheme, isStreaming, onOpenSources) {
        buildInlineAnnotatedString(
            text = text,
            citations = citations,
            primaryColor = scheme.primary,
            codeBg = scheme.surfaceVariant,
            citeBg = citePillColor,
            citeTextColor = scheme.onSurfaceVariant,
            onOpenUrl = { url -> runCatching { uriHandler.openUri(url) } },
            onOpenCitationGroup = onOpenSources?.let { open -> { _ -> open() } },
            isStreaming = isStreaming,
        )
    }
    val codeRanges = remember(annotated) {
        annotated.getStringAnnotations(INLINE_CODE_TAG, 0, annotated.length).map { it.start until it.end }
    }
    val citeRanges = remember(annotated) {
        annotated.getStringAnnotations(INLINE_CITE_TAG, 0, annotated.length).map { it.start until it.end }
    }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }

    Text(
        text = annotated,
        style = if (style.color.alpha > 0f && style.color != scheme.onSurface) style else style.copy(color = scheme.onSurface),
        softWrap = true,
        onTextLayout = { layout = if (codeRanges.isNotEmpty() || citeRanges.isNotEmpty()) it else null },
        modifier = modifier.drawBehind {
            val result = layout ?: return@drawBehind
            if (size.width <= 0f) return@drawBehind
            // A layout can briefly belong to the previous text while a reply is streaming in.
            val length = result.layoutInput.text.length
            val outset = 3.5.dp.toPx()
            val codeRadius = CornerRadius(5.dp.toPx())
            val fontPx = style.fontSize.toPx()
            for (range in codeRanges) {
                if (range.isEmpty() || range.last >= length) continue
                for (line in result.getLineForOffset(range.first)..result.getLineForOffset(range.last)) {
                    val from = maxOf(range.first, result.getLineStart(line))
                    val to = minOf(range.last, result.getLineEnd(line, visibleEnd = true) - 1)
                    if (to < from) continue
                    val boxFrom = result.getBoundingBox(from)
                    val boxTo = result.getBoundingBox(to)
                    val (left, pillWidth) = clampInlinePillBoundsPx(
                        rawLeft = minOf(boxFrom.left, boxTo.left),
                        rawRight = maxOf(boxFrom.right, boxTo.right),
                        outsetPx = outset,
                        minWidthPx = 0f,
                        containerWidthPx = size.width,
                    )
                    if (pillWidth <= 0f) continue
                    val baseline = result.getLineBaseline(line)
                    drawRoundRect(
                        color = chipColor,
                        topLeft = Offset(left, baseline - fontPx * 0.98f),
                        size = Size(pillWidth, fontPx * 1.3f),
                        cornerRadius = codeRadius,
                    )
                }
            }
            val citeOutset = 2.dp.toPx()
            val citeHeight = fontPx * 1.24f
            val citeRadius = CornerRadius(citeHeight / 2f)
            for (range in citeRanges) {
                if (range.isEmpty() || range.last >= length) continue
                for (line in result.getLineForOffset(range.first)..result.getLineForOffset(range.last)) {
                    val from = maxOf(range.first, result.getLineStart(line))
                    val to = minOf(range.last, result.getLineEnd(line, visibleEnd = true) - 1)
                    if (to < from) continue
                    val boxFrom = result.getBoundingBox(from)
                    val boxTo = result.getBoundingBox(to)
                    val (left, pillWidth) = clampInlinePillBoundsPx(
                        rawLeft = minOf(boxFrom.left, boxTo.left),
                        rawRight = maxOf(boxFrom.right, boxTo.right),
                        outsetPx = citeOutset,
                        minWidthPx = citeHeight,
                        containerWidthPx = size.width,
                    )
                    if (pillWidth <= 0f) continue
                    val baseline = result.getLineBaseline(line)
                    drawRoundRect(
                        color = citePillColor,
                        topLeft = Offset(left, baseline - fontPx * 0.94f),
                        size = Size(pillWidth, citeHeight),
                        cornerRadius = citeRadius,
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
