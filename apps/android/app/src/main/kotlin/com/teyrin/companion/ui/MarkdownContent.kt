package com.teyrin.companion.ui

import java.net.URI
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.em
import com.teyrin.companion.data.CitationDto

data class MarkdownListEntry(val text: String, val depth: Int, val marker: String)

sealed interface MarkdownBlock {
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class Paragraph(val text: String) : MarkdownBlock
    data class CodeBlock(val language: String, val code: String, val closed: Boolean = true) : MarkdownBlock
    data class BulletList(val entries: List<MarkdownListEntry>) : MarkdownBlock {
        val items: List<String> get() = entries.map { it.text }
    }
    data class Quote(val text: String) : MarkdownBlock
    data class Table(val headers: List<String>, val rows: List<List<String>>) : MarkdownBlock
    data class Divider(val raw: String = "---") : MarkdownBlock
}

/** Marks inline code so the renderer can draw a rounded chip behind it. */
internal const val INLINE_CODE_TAG = "inline-code"

/** Marks a grouped inline domain citation pill so the renderer draws a calm rounded capsule behind it. */
internal const val INLINE_CITE_TAG = "inline-cite"

private const val BULLET = "•"
private const val MAX_LIST_DEPTH = 4
private const val MAX_INLINE_NESTING = 4
private val HORIZONTAL_RULE_PATTERN = Regex("^([-*_]\\s*){3,}$")
private val HEADING_PATTERN = Regex("^(#{1,6})\\s+(.+)$")
private val LIST_ITEM_PATTERN = Regex("^(\\s*)([-*+]|\\d{1,9}[.)])\\s+(.+)$")
private val TABLE_SEP_CELL_PATTERN = Regex("^:?-{2,}:?$")
private val INLINE_HTML_BR_REGEX = Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE)
private val CITE_CLUSTER_BEFORE_PUNCT_REGEX = Regex(
    """\s*((?:\[\[cite:[^\]\s]+\]\](?:[\s,]*\[\[cite:[^\]\s]+\]\])*))([.,;:!?]+(?:["'”’)\]]*)?)""",
)
private val ADJACENT_CITE_GAP_REGEX = Regex("""\]\][\s,]+\[\[cite:""")
private val STRAY_SPACE_BEFORE_PUNCT_REGEX = Regex("""\s+([.,;:!?])""")

internal fun shortCitationDomain(citation: CitationDto): String {
    val raw = citation.locator.trim()
    if (isWebUrl(raw)) {
        val host = runCatching { URI(raw).host?.lowercase()?.removePrefix("www.")?.trimEnd('.') }.getOrNull()
        if (!host.isNullOrBlank()) return host
    }
    return citation.title.trim().take(24).ifBlank { "source" }
}

internal fun formatGroupedCitationLabel(group: List<CitationDto>): String {
    if (group.isEmpty()) return ""
    val unique = group.distinctBy { it.locator.trim().ifEmpty { it.id } }
    val primary = shortCitationDomain(unique.first())
    return if (unique.size == 1) primary else "$primary +${unique.size - 1}"
}

/**
 * Normalises inline `[[cite:...]]` and `[[source:...]]` markers outside inline code spans:
 * 1. Converts verified `[[source:id]]` markers to `[[cite:id]]` and strips placeholder/unknown
 *    `[[source:...]]`, `[source:ID]`, `[source]`, and unknown `[[cite:...]]` markers cleanly
 *    (never leaving stray `" ."` before punctuation or touching `` `inline code` ``).
 * 2. Moves citation clusters sitting before sentence/clause punctuation (`foo [[cite:a]] [[cite:b]].`)
 *    cleanly AFTER the punctuation (`foo. [[cite:a]][[cite:b]]`).
 * 3. Collapses spaces/commas between adjacent markers so they render as ONE calm domain pill.
 */
internal fun normalizeCitationPlacement(
    text: String,
    citations: List<CitationDto>,
    isStreaming: Boolean = false,
): String {
    if (
        !text.contains("[[cite:", ignoreCase = true) &&
        !text.contains("[[source:", ignoreCase = true) &&
        !text.contains("[source:", ignoreCase = true) &&
        !text.contains("[source]", ignoreCase = true) &&
        !(isStreaming && hasPartialTrailingSourceOrCitePrefix(text))
    ) {
        return text
    }
    val validIds = citations.mapNotNullTo(mutableSetOf()) { it.id.trim().takeIf(String::isNotEmpty) }
    val (masked, savedInlineCode) = maskInlineCodeSpans(
        segment = stripPrivateTagSentinels(text),
        preserveUnclosedAtEnd = isStreaming,
    )
    var out = sanitizeProseSourceAndCiteTags(
        prose = masked,
        validIds = validIds,
        isAtEndOfInput = true,
        isStreaming = isStreaming,
    )
    // Collapse whitespace/commas between adjacent valid citation markers.
    out = ADJACENT_CITE_GAP_REGEX.replace(out, "]][[cite:")
    // Move citation clusters immediately before punctuation to cleanly sit AFTER punctuation.
    out = CITE_CLUSTER_BEFORE_PUNCT_REGEX.replace(out) { m ->
        val cluster = m.groupValues[1].trim()
        val punct = m.groupValues[2]
        "$punct $cluster"
    }
    // Clean up any stray space before punctuation left behind after unknown-citation removal.
    out = STRAY_SPACE_BEFORE_PUNCT_REGEX.replace(out, "$1")
        .replace(Regex(" {2,}"), " ")
    return unmaskInlineCodeSpans(out, savedInlineCode)
}

private fun isTableSeparatorLine(line: String): Boolean {
    val trimmed = line.trim()
    if (!trimmed.contains('|') || !trimmed.contains('-')) return false
    val cells = splitTableCells(trimmed)
    return cells.isNotEmpty() && cells.all { TABLE_SEP_CELL_PATTERN.matches(it) }
}

private fun splitTableCells(line: String): List<String> {
    var trimmed = line.trim()
    if (trimmed.startsWith('|')) trimmed = trimmed.substring(1)
    if (trimmed.endsWith('|')) trimmed = trimmed.substring(0, trimmed.length - 1)
    return trimmed.split('|').map { it.trim() }
}

private fun isWebUrl(url: String) = url.startsWith("https://") || url.startsWith("http://")

/**
 * Builds styled inline text. Only http(s) targets become links, because replies can quote
 * untrusted pages. [onOpenUrl] is null when links should not be tappable (for example in tests).
 * Adjacent `[[cite:...]]` markers collapse into ONE calm rounded domain pill (`alnwickcastle.com +1`)
 * placed cleanly after punctuation.
 */
fun buildInlineAnnotatedString(
    text: String,
    citations: List<CitationDto>,
    primaryColor: Color,
    codeBg: Color,
    citeBg: Color,
    codeColor: Color = primaryColor,
    citeTextColor: Color = primaryColor,
    onOpenUrl: ((String) -> Unit)? = null,
    onOpenCitationGroup: ((List<CitationDto>) -> Unit)? = null,
    isStreaming: Boolean = false,
): AnnotatedString = buildAnnotatedString {
    val normalized = normalizeCitationPlacement(text, citations, isStreaming = isStreaming)
    appendInline(
        normalized,
        0,
        InlineStyle(citations, primaryColor, codeBg, citeBg, codeColor, citeTextColor, onOpenUrl, onOpenCitationGroup),
    )
}

private class InlineStyle(
    val citations: List<CitationDto>,
    val primary: Color,
    val codeBg: Color,
    val citeBg: Color,
    val codeColor: Color,
    val citeTextColor: Color,
    val onOpenUrl: ((String) -> Unit)?,
    val onOpenCitationGroup: ((List<CitationDto>) -> Unit)?,
) {
    fun link(url: String) = LinkAnnotation.Url(
        url = url,
        styles = TextLinkStyles(SpanStyle(color = primary)),
        linkInteractionListener = onOpenUrl?.let { open -> { _ -> open(url) } },
    )

    fun citationLink(group: List<CitationDto>, primaryUrl: String) = LinkAnnotation.Url(
        url = primaryUrl,
        styles = TextLinkStyles(SpanStyle(color = citeTextColor)),
        linkInteractionListener = {
            if (group.size > 1 && onOpenCitationGroup != null) {
                onOpenCitationGroup.invoke(group)
            } else {
                onOpenUrl?.invoke(primaryUrl)
            }
        },
    )
}

private fun AnnotatedString.Builder.appendInline(text: String, nesting: Int, style: InlineStyle) {
    // Finds "marker … marker" with real content that is not padded by spaces ("2 * 3 * 4" is maths).
    fun closing(marker: String, from: Int): Int {
        if (nesting >= MAX_INLINE_NESTING || !text.startsWith(marker, from)) return -1
        val start = from + marker.length
        if (start >= text.length || text[start].isWhitespace()) return -1
        val end = text.indexOf(marker, start + 1)
        return if (end > start && !text[end - 1].isWhitespace()) end else -1
    }

    var i = 0
    while (i < text.length) {
        val c = text[i]
        if (c == '\\' && i + 1 < text.length && text[i + 1] in "\\`*_[]()#+-.!|~>") {
            append(text[i + 1])
            i += 2
            continue
        }
        if (text.startsWith("[[cite:", i)) {
            val group = mutableListOf<CitationDto>()
            var cursor = i
            while (cursor < text.length && text.startsWith("[[cite:", cursor)) {
                val end = text.indexOf("]]", cursor + 7)
                if (end <= cursor + 7) break
                val id = text.substring(cursor + 7, end).trim()
                style.citations.firstOrNull { it.id == id }?.let { group.add(it) }
                cursor = end + 2
                // Consume adjacent spaces/commas if another [[cite:...]] immediately follows.
                var peek = cursor
                while (peek < text.length && (text[peek].isWhitespace() || text[peek] == ',')) {
                    peek += 1
                }
                if (peek < text.length && text.startsWith("[[cite:", peek)) {
                    cursor = peek
                } else {
                    break
                }
            }
            if (cursor > i) {
                val uniqueGroup = group.distinctBy { it.locator.trim().ifEmpty { it.id } }
                if (uniqueGroup.isNotEmpty()) {
                    val pillText = formatGroupedCitationLabel(uniqueGroup)
                    val chip = SpanStyle(
                        color = style.citeTextColor,
                        fontSize = 0.76.em,
                        fontWeight = FontWeight.Medium,
                    )
                    // Ensure a single separating space before the pill when attached to a word/punctuation.
                    if (length > 0 && !toAnnotatedString().last().isWhitespace()) {
                        append(' ')
                    }
                    val firstWebUrl = uniqueGroup.firstOrNull { isWebUrl(it.locator) }?.locator
                    pushStringAnnotation(INLINE_CITE_TAG, uniqueGroup.joinToString(",") { it.id })
                    val paddedLabel = "\u00A0$pillText\u00A0"
                    if (firstWebUrl != null) {
                        withLink(style.citationLink(uniqueGroup, firstWebUrl)) {
                            withStyle(chip) { append(paddedLabel) }
                        }
                    } else {
                        withStyle(chip) { append("\u00A0Unverified\u00A0") }
                    }
                    pop()
                }
                i = cursor
                continue
            }
        }
        if (c == '`') {
            var tickLen = 1
            while (i + tickLen < text.length && text[i + tickLen] == '`') tickLen += 1
            val closeStart = findClosingBacktickRun(text, i + tickLen, tickLen)
            if (closeStart >= 0) {
                val rawCode = text.substring(i + tickLen, closeStart)
                val displayCode = if (
                    rawCode.length >= 2 &&
                    rawCode.first() == ' ' &&
                    rawCode.last() == ' ' &&
                    rawCode.any { it != ' ' }
                ) {
                    rawCode.substring(1, rawCode.length - 1)
                } else {
                    rawCode
                }
                if (displayCode.isNotEmpty()) {
                    pushStringAnnotation(INLINE_CODE_TAG, "")
                    withStyle(
                        SpanStyle(fontFamily = FontFamily.Monospace, color = style.codeColor, fontSize = 0.88.em),
                    ) { append(displayCode) }
                    pop()
                }
                i = closeStart + tickLen
                continue
            } else {
                append(text.substring(i, i + tickLen))
                i += tickLen
                continue
            }
        }
        if (c == '<') {
            val brMatch = INLINE_HTML_BR_REGEX.matchAt(text, i)
            if (brMatch != null) {
                append('\n')
                i = brMatch.range.last + 1
                while (i < text.length && (text[i] == ' ' || text[i] == '\t')) i += 1
                continue
            }
        }
        val boldEnd = closing("**", i)
        if (boldEnd > 0) {
            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                appendInline(text.substring(i + 2, boldEnd), nesting + 1, style)
            }
            i = boldEnd + 2
            continue
        }
        val strikeEnd = closing("~~", i)
        if (strikeEnd > 0) {
            withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                appendInline(text.substring(i + 2, strikeEnd), nesting + 1, style)
            }
            i = strikeEnd + 2
            continue
        }
        if (c == '*' && !text.startsWith("**", i)) {
            val end = closing("*", i)
            if (end > 0) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    appendInline(text.substring(i + 1, end), nesting + 1, style)
                }
                i = end + 1
                continue
            }
        }
        if (c == '[') {
            val closeBracket = text.indexOf(']', i + 1)
            if (closeBracket > i + 1 && text.getOrNull(closeBracket + 1) == '(') {
                val closeParen = text.indexOf(')', closeBracket + 2)
                if (closeParen > closeBracket + 2) {
                    val label = text.substring(i + 1, closeBracket)
                    val url = text.substring(closeBracket + 2, closeParen).trim()
                    if (isWebUrl(url)) withLink(style.link(url)) { append(label) } else append(label)
                    i = closeParen + 1
                    continue
                }
            }
        }
        append(c)
        i += 1
    }
}

internal fun matchOpeningCodeFence(trimmedLine: String): Triple<Char, Int, String>? {
    if (trimmedLine.length < 3) return null
    val fenceChar = trimmedLine[0]
    if (fenceChar != '`' && fenceChar != '~') return null
    var fenceLen = 0
    while (fenceLen < trimmedLine.length && trimmedLine[fenceLen] == fenceChar) {
        fenceLen += 1
    }
    if (fenceLen < 3) return null
    val info = trimmedLine.substring(fenceLen).trim()
    // In CommonMark, a backtick code fence info string cannot contain backticks on the same line
    // (e.g. ```[[source:ID]]``` on one line is an inline code span, not a fenced block).
    if (fenceChar == '`' && info.contains('`')) return null
    return Triple(fenceChar, fenceLen, info)
}

internal fun isClosingCodeFence(trimmedLine: String, fenceChar: Char, minFenceLen: Int): Boolean =
    trimmedLine.length >= minFenceLen && trimmedLine.all { it == fenceChar }

internal fun findClosingBacktickRun(text: String, searchFrom: Int, tickLen: Int): Int {
    var pos = searchFrom
    while (pos <= text.length - tickLen) {
        // Inline code spans cannot cross a blank line (paragraph boundary).
        if (text[pos] == '\n') {
            var k = pos + 1
            while (k < text.length && (text[k] == ' ' || text[k] == '\t' || text[k] == '\r')) k += 1
            if (k < text.length && text[k] == '\n') return -1
        }
        if (text[pos] == '`') {
            var run = 1
            while (pos + run < text.length && text[pos + run] == '`') run += 1
            if (run == tickLen) return pos
            pos += run
            continue
        }
        pos += 1
    }
    return -1
}

private fun startsNewBlock(lines: List<String>, index: Int): Boolean {
    val next = lines[index].trim()
    return next.isEmpty() || matchOpeningCodeFence(next) != null || next.startsWith(">") ||
        HEADING_PATTERN.matches(next) || LIST_ITEM_PATTERN.matches(next) ||
        HORIZONTAL_RULE_PATTERN.matches(next) ||
        (next.contains('|') && index + 1 < lines.size && isTableSeparatorLine(lines[index + 1]))
}

/**
 * Splits a reply into blocks. Every pass of the loop consumes at least one line, so text that
 * looks like a block but is not one (a lone "#" while a heading is still arriving) cannot hang it.
 */
fun parseMarkdownBlocks(raw: String): List<MarkdownBlock> {
    if (raw.isBlank()) return emptyList()
    val lines = raw.replace("\r\n", "\n").split('\n')
    val blocks = mutableListOf<MarkdownBlock>()
    var i = 0

    while (i < lines.size) {
        val trimmed = lines[i].trim()

        if (trimmed.isEmpty()) {
            i += 1
            continue
        }

        val openingFence = matchOpeningCodeFence(trimmed)
        if (openingFence != null) {
            val (fenceChar, fenceLen, info) = openingFence
            val indent = lines[i].length - lines[i].trimStart().length
            val codeLines = mutableListOf<String>()
            i += 1
            while (i < lines.size && !isClosingCodeFence(lines[i].trim(), fenceChar, fenceLen)) {
                val line = lines[i]
                val leading = line.length - line.trimStart().length
                codeLines.add(line.substring(minOf(indent, leading)))
                i += 1
            }
            val closed = i < lines.size
            if (closed) i += 1
            blocks.add(MarkdownBlock.CodeBlock(info, codeLines.joinToString("\n"), closed = closed))
            continue
        }

        if (HORIZONTAL_RULE_PATTERN.matches(trimmed)) {
            blocks.add(MarkdownBlock.Divider(trimmed))
            i += 1
            continue
        }

        val heading = HEADING_PATTERN.matchEntire(trimmed)
        if (heading != null) {
            blocks.add(
                MarkdownBlock.Heading(
                    heading.groupValues[1].length,
                    heading.groupValues[2].trimEnd('#', ' ').ifEmpty { heading.groupValues[2] },
                ),
            )
            i += 1
            continue
        }

        if (trimmed.contains('|') && i + 1 < lines.size && isTableSeparatorLine(lines[i + 1])) {
            val headers = splitTableCells(trimmed)
            i += 2
            val rows = mutableListOf<List<String>>()
            while (i < lines.size) {
                val rowLine = lines[i].trim()
                if (rowLine.isEmpty() || !rowLine.contains('|') || matchOpeningCodeFence(rowLine) != null) break
                val cells = splitTableCells(rowLine)
                rows.add(List(headers.size) { idx -> cells.getOrElse(idx) { "" } })
                i += 1
            }
            blocks.add(MarkdownBlock.Table(headers, rows))
            continue
        }

        if (trimmed.startsWith(">")) {
            val quoteLines = mutableListOf<String>()
            while (i < lines.size && lines[i].trim().startsWith(">")) {
                quoteLines.add(lines[i].trim().removePrefix(">").trimStart())
                i += 1
            }
            blocks.add(MarkdownBlock.Quote(quoteLines.joinToString("\n")))
            continue
        }

        if (LIST_ITEM_PATTERN.matches(lines[i])) {
            val (entries, next) = parseList(lines, i)
            blocks.add(MarkdownBlock.BulletList(entries))
            i = next
            continue
        }

        val paragraph = mutableListOf(lines[i].trim())
        i += 1
        while (i < lines.size && !startsNewBlock(lines, i)) {
            paragraph.add(lines[i].trim())
            i += 1
        }
        blocks.add(MarkdownBlock.Paragraph(paragraph.joinToString(" ")))
    }
    return blocks
}

/** Reads one list, keeping nesting, wrapped lines, blank lines between items and the original numbers. */
private fun parseList(lines: List<String>, start: Int): Pair<List<MarkdownListEntry>, Int> {
    val entries = mutableListOf<MarkdownListEntry>()
    val indents = mutableListOf<Int>()
    var i = start
    while (i < lines.size) {
        val line = lines[i]
        if (line.isBlank()) {
            val next = (i + 1 until lines.size).firstOrNull { lines[it].isNotBlank() } ?: return entries to lines.size
            if (!LIST_ITEM_PATTERN.matches(lines[next]) || HORIZONTAL_RULE_PATTERN.matches(lines[next].trim())) {
                return entries to i
            }
            i = next
            continue
        }
        if (HORIZONTAL_RULE_PATTERN.matches(line.trim())) return entries to i
        val match = LIST_ITEM_PATTERN.matchEntire(line)
        if (match != null) {
            val indent = match.groupValues[1].replace("\t", "    ").length
            while (indents.isNotEmpty() && indents.last() > indent) indents.removeAt(indents.lastIndex)
            if (indents.isEmpty() || indent >= indents.last() + 2) indents.add(indent)
            val symbol = match.groupValues[2]
            val body = match.groupValues[3].trim()
            val (marker, text) = when {
                body.startsWith("[ ] ") -> "☐" to body.drop(4)
                body.startsWith("[x] ", ignoreCase = true) -> "☑" to body.drop(4)
                symbol.first().isDigit() -> "${symbol.dropLast(1)}." to body
                else -> BULLET to body
            }
            entries.add(MarkdownListEntry(text, (indents.size - 1).coerceIn(0, MAX_LIST_DEPTH), marker))
            i += 1
            continue
        }
        if (startsNewBlock(lines, i)) return entries to i
        val last = entries.removeAt(entries.lastIndex)
        entries.add(last.copy(text = "${last.text} ${line.trim()}"))
        i += 1
    }
    return entries to i
}
