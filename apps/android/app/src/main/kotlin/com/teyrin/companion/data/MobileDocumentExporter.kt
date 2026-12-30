package com.teyrin.companion.data

import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import androidx.core.content.FileProvider
import com.teyrin.companion.ui.MarkdownBlock
import com.teyrin.companion.ui.parseMarkdownBlocks
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

data class DetectedMobileArtifact(
    val title: String,
    val kindLabel: String,
    val markdownContent: String,
    val wordCount: Int,
    val lineCount: Int,
)

enum class PdfLineStyle {
    TITLE,
    HEADING_1,
    HEADING_2,
    HEADING_3,
    BODY,
    BULLET,
    QUOTE,
    CODE,
    TABLE_HEADER,
    TABLE_ROW,
    DIVIDER,
}

data class PdfLaidOutLine(
    val text: String,
    val style: PdfLineStyle,
    val yPt: Float,
    val indentPt: Float = 0f,
)

data class PdfLaidOutPage(
    val pageNumber: Int,
    val lines: List<PdfLaidOutLine>,
)

/**
 * Zero-dependency Mobile Artifact detector & native PDF / Word (.docx) / Markdown (.md)
 * exporter using Android's built-in `PdfDocument` and pure-Kotlin OOXML `ZipOutputStream`.
 */
object MobileDocumentExporter {
    const val MIN_STRUCTURED_CHARS = 600
    const val MIN_CODE_BLOCK_LINES = 12

    // A4 points (72 dpi)
    const val PAGE_WIDTH_PT = 595
    const val PAGE_HEIGHT_PT = 842
    private const val MARGIN_X_PT = 48f
    private const val MARGIN_TOP_PT = 54f
    private const val MARGIN_BOTTOM_PT = 56f

    private val RICH_CARD_FENCE_REGEX = Regex("```teyrin-[a-z-]+\\n[\\s\\S]*?```")
    private val CITE_MARKER_REGEX = Regex("\\[\\[cite:[^\\]]+\\]\\]")

    /**
     * Detects whether an assistant message is substantial structured output worth
     * opening in the full-screen Artifact / Canvas viewer and exporting:
     * - Structured Markdown docs/plans/reports >= 600 chars with headings or tables, OR
     * - Any non-rich-card fenced code/document block >= 12 lines.
     */
    fun detectDocumentArtifact(rawContent: String): DetectedMobileArtifact? {
        val cleaned = stripRichCardFences(rawContent).trim()
        if (cleaned.isEmpty()) return null
        val blocks = parseMarkdownBlocks(cleaned)
        if (blocks.isEmpty()) return null

        val hasHeadingOrTable = blocks.any { it is MarkdownBlock.Heading || it is MarkdownBlock.Table }
        val longCodeBlock = blocks.filterIsInstance<MarkdownBlock.CodeBlock>().firstOrNull { block ->
            !block.language.trim().lowercase().startsWith("teyrin-") &&
                block.code.lines().size >= MIN_CODE_BLOCK_LINES
        }

        val isStructuredDoc = cleaned.length >= MIN_STRUCTURED_CHARS && hasHeadingOrTable
        if (!isStructuredDoc && longCodeBlock == null) return null

        val firstHeading = blocks.filterIsInstance<MarkdownBlock.Heading>().firstOrNull()?.text?.trim()
        val firstLineFallback = cleaned.lineSequence()
            .map { it.trim().trimStart('#', '>', '-', '*', '`', ' ') }
            .firstOrNull { it.length >= 3 && !it.startsWith("```") }
        val title = (firstHeading ?: firstLineFallback ?: "Teyrin Document")
            .replace(CITE_MARKER_REGEX, "")
            .replace("**", "")
            .trim()
            .take(64)
            .ifBlank { "Teyrin Document" }

        val kindLabel = when {
            !isStructuredDoc && longCodeBlock != null ->
                longCodeBlock.language.trim().takeIf { it.isNotEmpty() }?.uppercase() ?: "Code"
            blocks.any { it is MarkdownBlock.Table } -> "Report"
            else -> "Document"
        }

        val words = cleaned.split(Regex("\\s+")).count { it.isNotBlank() }
        val lines = cleaned.lines().size
        return DetectedMobileArtifact(
            title = title,
            kindLabel = kindLabel,
            markdownContent = cleaned,
            wordCount = words,
            lineCount = lines,
        )
    }

    fun stripRichCardFences(raw: String): String =
        raw.replace(RICH_CARD_FENCE_REGEX, "").trim()

    fun safeFileSlug(title: String): String =
        title.lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
            .take(48)
            .ifBlank { "teyrin-document" }

    private fun hasUsableLocator(citation: CitationDto): Boolean {
        val loc = citation.locator.trim()
        return loc.startsWith("https://", ignoreCase = true) ||
            loc.startsWith("http://", ignoreCase = true) ||
            loc.startsWith("workspace-file://", ignoreCase = true) ||
            loc.startsWith("teyrin-service://", ignoreCase = true)
    }

    /**
     * Resolves verified `[[cite:...]]` markers to `[1]`, `[2]`, ... linked to a
     * `Sources` section carrying title, URL, and optional claim, while labelling
     * markers with missing/unusable URLs clearly as `[unverified]`.
     */
    fun formatWithCitations(
        markdown: String,
        citations: List<CitationDto> = emptyList(),
    ): String {
        val stripped = stripRichCardFences(markdown)
        val usable = citations.filter(::hasUsableLocator)
            .distinctBy { it.locator.trim().ifEmpty { it.id } }
        if (usable.isEmpty() && !CITE_MARKER_REGEX.containsMatchIn(stripped)) {
            return stripped
        }
        val indexById = LinkedHashMap<String, Int>()
        usable.forEachIndexed { idx, cite ->
            val num = idx + 1
            if (cite.id.isNotBlank()) indexById[cite.id.trim()] = num
            indexById["cite-$num"] = num
            indexById[num.toString()] = num
        }
        val replaced = CITE_MARKER_REGEX.replace(stripped) { match ->
            val rawId = match.value.removePrefix("[[cite:").removeSuffix("]]").trim()
            val num = indexById[rawId]
            if (num != null) "[$num]" else "[unverified]"
        }
        if (usable.isEmpty()) return replaced
        val sourcesSection = buildString {
            append("\n\n### Sources\n")
            usable.forEachIndexed { idx, cite ->
                val num = idx + 1
                val cleanTitle = cite.title.trim().ifBlank { cite.locator.trim() }
                append("[$num] $cleanTitle — ${cite.locator.trim()}\n")
                val claim = cite.claim?.trim().orEmpty()
                if (claim.isNotEmpty()) {
                    append("> $claim\n")
                }
            }
        }.trimEnd()
        return replaced.trimEnd() + sourcesSection
    }

    fun exportMarkdownBytes(
        markdown: String,
        citations: List<CitationDto> = emptyList(),
    ): ByteArray =
        formatWithCitations(markdown, citations).toByteArray(StandardCharsets.UTF_8)

    /**
     * Pure-Kotlin OOXML (.docx) ZIP builder creating a standards-compliant Word document
     * with `[Content_Types].xml`, `_rels/.rels`, `word/_rels/document.xml.rels`,
     * `word/styles.xml`, and `word/document.xml` (headings, paragraphs, bullets, tables, code).
     */
    fun exportDocxBytes(
        markdown: String,
        title: String = "Teyrin Document",
        citations: List<CitationDto> = emptyList(),
    ): ByteArray {
        val cleaned = formatWithCitations(markdown, citations)
        val blocks = parseMarkdownBlocks(cleaned)

        val contentTypesXml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"""

        val rootRelsXml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""

        val docRelsXml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"""

        val stylesXml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/><w:color w:val="1F2937"/></w:rPr>
    <w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="34"/><w:color w:val="111827"/></w:rPr>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="111827"/></w:rPr>
    <w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="374151"/></w:rPr>
    <w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="ListParagraph">
    <w:name w:val="List Paragraph"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:ind w:left="360"/><w:spacing w:after="80"/></w:pPr>
  </w:style>
</w:styles>"""

        val bodyXml = buildString {
            val hasTopHeading = blocks.firstOrNull() is MarkdownBlock.Heading
            if (!hasTopHeading && title.isNotBlank()) {
                append(docxParagraphXml(title, styleId = "Heading1"))
            }
            for (block in blocks) {
                when (block) {
                    is MarkdownBlock.Heading -> {
                        val style = when (block.level) {
                            1 -> "Heading1"
                            2 -> "Heading2"
                            else -> "Heading3"
                        }
                        append(docxParagraphXml(stripInlineMarkdown(block.text), styleId = style))
                    }
                    is MarkdownBlock.Paragraph -> {
                        append(docxFormattedParagraphXml(block.text))
                    }
                    is MarkdownBlock.BulletList -> {
                        for (entry in block.entries) {
                            val indentTwips = 360 + entry.depth * 240
                            val prefix = if (entry.marker == "•") "• " else "${entry.marker} "
                            append(
                                docxParagraphXml(
                                    text = prefix + stripInlineMarkdown(entry.text),
                                    styleId = "ListParagraph",
                                    leftIndentTwips = indentTwips,
                                ),
                            )
                        }
                    }
                    is MarkdownBlock.Quote -> {
                        append(
                            docxParagraphXml(
                                text = stripInlineMarkdown(block.text),
                                leftIndentTwips = 480,
                                italic = true,
                            ),
                        )
                    }
                    is MarkdownBlock.CodeBlock -> {
                        if (block.language.trim().lowercase().startsWith("teyrin-")) continue
                        for (line in block.code.lines()) {
                            append(
                                docxParagraphXml(
                                    text = line.ifEmpty { " " },
                                    leftIndentTwips = 360,
                                    monospace = true,
                                ),
                            )
                        }
                    }
                    is MarkdownBlock.Table -> {
                        append(docxTableXml(block.headers, block.rows))
                    }
                    is MarkdownBlock.Divider -> {
                        append(docxParagraphXml("────────────────────────"))
                    }
                }
            }
        }

        val documentXml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
$bodyXml
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>"""

        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zos ->
            writeZipEntry(zos, "[Content_Types].xml", contentTypesXml)
            writeZipEntry(zos, "_rels/.rels", rootRelsXml)
            writeZipEntry(zos, "word/_rels/document.xml.rels", docRelsXml)
            writeZipEntry(zos, "word/styles.xml", stylesXml)
            writeZipEntry(zos, "word/document.xml", documentXml)
        }
        return out.toByteArray()
    }

    /**
     * Multi-page pagination layout engine shared by Android's `PdfDocument` canvas
     * renderer and the fallback pure-Kotlin `%PDF-1.4` writer.
     */
    fun paginateDocumentForPdf(markdown: String, title: String = "Teyrin Document"): List<PdfLaidOutPage> {
        val cleaned = stripRichCardFences(markdown).replace(CITE_MARKER_REGEX, "")
        val blocks = parseMarkdownBlocks(cleaned)

        val pages = mutableListOf<PdfLaidOutPage>()
        var currentLines = mutableListOf<PdfLaidOutLine>()
        var y = MARGIN_TOP_PT
        val maxY = PAGE_HEIGHT_PT - MARGIN_BOTTOM_PT

        fun startNewPage() {
            if (currentLines.isNotEmpty()) {
                pages.add(PdfLaidOutPage(pageNumber = pages.size + 1, lines = currentLines.toList()))
                currentLines = mutableListOf()
            }
            y = MARGIN_TOP_PT
        }

        fun addLine(text: String, style: PdfLineStyle, lineHeight: Float, indentPt: Float = 0f, extraBefore: Float = 0f) {
            if (y > MARGIN_TOP_PT && y + extraBefore + lineHeight > maxY) {
                startNewPage()
            } else if (y > MARGIN_TOP_PT) {
                y += extraBefore
            }
            y += lineHeight
            currentLines.add(PdfLaidOutLine(text = text, style = style, yPt = y, indentPt = indentPt))
        }

        val hasTopHeading = blocks.firstOrNull() is MarkdownBlock.Heading
        if (!hasTopHeading && title.isNotBlank()) {
            for (wrapped in wrapText(title, maxChars = 48)) {
                addLine(wrapped, PdfLineStyle.TITLE, lineHeight = 22f)
            }
            y += 8f
        }

        for (block in blocks) {
            when (block) {
                is MarkdownBlock.Heading -> {
                    val (style, lh, maxChars) = when (block.level) {
                        1 -> Triple(PdfLineStyle.HEADING_1, 20f, 52)
                        2 -> Triple(PdfLineStyle.HEADING_2, 18f, 60)
                        else -> Triple(PdfLineStyle.HEADING_3, 16f, 68)
                    }
                    val lines = wrapText(stripInlineMarkdown(block.text), maxChars)
                    lines.forEachIndexed { idx, line ->
                        addLine(line, style, lineHeight = lh, extraBefore = if (idx == 0) 10f else 0f)
                    }
                    y += 4f
                }
                is MarkdownBlock.Paragraph -> {
                    val lines = wrapText(stripInlineMarkdown(block.text), maxChars = 78)
                    lines.forEachIndexed { idx, line ->
                        addLine(line, PdfLineStyle.BODY, lineHeight = 15f, extraBefore = if (idx == 0) 4f else 0f)
                    }
                    y += 6f
                }
                is MarkdownBlock.BulletList -> {
                    for (entry in block.entries) {
                        val indent = 14f + entry.depth * 14f
                        val prefix = if (entry.marker == "•") "• " else "${entry.marker} "
                        val maxChars = (74 - entry.depth * 4).coerceAtLeast(36)
                        val wrapped = wrapText(prefix + stripInlineMarkdown(entry.text), maxChars)
                        wrapped.forEachIndexed { idx, line ->
                            addLine(
                                text = if (idx == 0) line else "  $line",
                                style = PdfLineStyle.BULLET,
                                lineHeight = 15f,
                                indentPt = indent,
                                extraBefore = if (idx == 0) 2f else 0f,
                            )
                        }
                    }
                    y += 6f
                }
                is MarkdownBlock.Quote -> {
                    val lines = wrapText(stripInlineMarkdown(block.text), maxChars = 70)
                    lines.forEachIndexed { idx, line ->
                        addLine(line, PdfLineStyle.QUOTE, lineHeight = 15f, indentPt = 18f, extraBefore = if (idx == 0) 4f else 0f)
                    }
                    y += 6f
                }
                is MarkdownBlock.CodeBlock -> {
                    if (block.language.trim().lowercase().startsWith("teyrin-")) continue
                    y += 4f
                    for (rawLine in block.code.lines()) {
                        val chunks = if (rawLine.isEmpty()) listOf("") else rawLine.chunked(76)
                        for (chunk in chunks) {
                            addLine(chunk, PdfLineStyle.CODE, lineHeight = 13f, indentPt = 12f)
                        }
                    }
                    y += 6f
                }
                is MarkdownBlock.Table -> {
                    val headerText = block.headers.joinToString("  |  ") { stripInlineMarkdown(it) }
                    for (line in wrapText(headerText, maxChars = 74)) {
                        addLine(line, PdfLineStyle.TABLE_HEADER, lineHeight = 15f, extraBefore = 4f)
                    }
                    addLine("", PdfLineStyle.DIVIDER, lineHeight = 6f)
                    for (row in block.rows) {
                        val rowText = row.joinToString("  |  ") { stripInlineMarkdown(it) }
                        for (line in wrapText(rowText, maxChars = 74)) {
                            addLine(line, PdfLineStyle.TABLE_ROW, lineHeight = 14f)
                        }
                    }
                    y += 6f
                }
                is MarkdownBlock.Divider -> {
                    addLine("", PdfLineStyle.DIVIDER, lineHeight = 10f, extraBefore = 4f)
                }
            }
        }

        if (currentLines.isNotEmpty() || pages.isEmpty()) {
            pages.add(PdfLaidOutPage(pageNumber = pages.size + 1, lines = currentLines.toList()))
        }
        return pages
    }

    /**
     * Generates a multi-page A4 PDF using Android's native `android.graphics.pdf.PdfDocument`,
     * falling back cleanly to a standards-compliant pure-Kotlin `%PDF-1.4` byte generator
     * in stubbed JVM unit test environments where `PdfDocument` has no native backend.
     */
    fun exportPdfBytes(
        markdown: String,
        title: String = "Teyrin Document",
        citations: List<CitationDto> = emptyList(),
    ): ByteArray {
        val withCitations = formatWithCitations(markdown, citations)
        val pages = paginateDocumentForPdf(withCitations, title)
        val androidPdfBytes = runCatching { renderWithAndroidPdfDocument(pages) }.getOrNull()
        if (androidPdfBytes != null && androidPdfBytes.size > 16) {
            return androidPdfBytes
        }
        return renderFallbackPdfBytes(pages)
    }

    private fun renderWithAndroidPdfDocument(pages: List<PdfLaidOutPage>): ByteArray {
        val doc = PdfDocument()
        try {
            val totalPages = pages.size
            for (laidOutPage in pages) {
                val pageInfo = PdfDocument.PageInfo.Builder(PAGE_WIDTH_PT, PAGE_HEIGHT_PT, laidOutPage.pageNumber).create()
                val page = doc.startPage(pageInfo)
                val canvas: Canvas? = page?.canvas
                if (canvas != null) {
                    drawPageOnCanvas(canvas, laidOutPage, totalPages)
                }
                if (page != null) {
                    doc.finishPage(page)
                }
            }
            val out = ByteArrayOutputStream()
            doc.writeTo(out)
            return out.toByteArray()
        } finally {
            doc.close()
        }
    }

    private fun drawPageOnCanvas(canvas: Canvas, page: PdfLaidOutPage, totalPages: Int) {
        val paint = Paint().apply {
            isAntiAlias = true
            color = Color.rgb(31, 41, 55)
        }
        val dividerPaint = Paint().apply {
            color = Color.rgb(209, 213, 219)
            strokeWidth = 0.8f
        }
        for (line in page.lines) {
            val x = MARGIN_X_PT + line.indentPt
            when (line.style) {
                PdfLineStyle.TITLE -> {
                    paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                    paint.textSize = 17f
                    paint.color = Color.rgb(17, 24, 39)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.HEADING_1 -> {
                    paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                    paint.textSize = 15f
                    paint.color = Color.rgb(17, 24, 39)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.HEADING_2 -> {
                    paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                    paint.textSize = 13f
                    paint.color = Color.rgb(17, 24, 39)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.HEADING_3, PdfLineStyle.TABLE_HEADER -> {
                    paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                    paint.textSize = 11f
                    paint.color = Color.rgb(31, 41, 55)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.BODY, PdfLineStyle.BULLET, PdfLineStyle.TABLE_ROW -> {
                    paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
                    paint.textSize = 10.5f
                    paint.color = Color.rgb(31, 41, 55)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.QUOTE -> {
                    paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.ITALIC)
                    paint.textSize = 10.5f
                    paint.color = Color.rgb(75, 85, 99)
                    canvas.drawLine(MARGIN_X_PT + 8f, line.yPt - 10f, MARGIN_X_PT + 8f, line.yPt + 3f, dividerPaint)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.CODE -> {
                    paint.typeface = Typeface.MONOSPACE
                    paint.textSize = 9f
                    paint.color = Color.rgb(30, 41, 59)
                    canvas.drawText(line.text, x, line.yPt, paint)
                }
                PdfLineStyle.DIVIDER -> {
                    canvas.drawLine(MARGIN_X_PT, line.yPt - 3f, PAGE_WIDTH_PT - MARGIN_X_PT, line.yPt - 3f, dividerPaint)
                }
            }
        }
        // Subtle page footer
        paint.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
        paint.textSize = 8.5f
        paint.color = Color.rgb(107, 114, 128)
        canvas.drawText("Teyrin · Page ${page.pageNumber} of $totalPages", MARGIN_X_PT, PAGE_HEIGHT_PT - 26f, paint)
    }

    /**
     * Standards-compliant pure-Kotlin PDF 1.4 writer used as fallback when Android's
     * native PdfDocument backend is stubbed (e.g., local JVM unit tests).
     */
    internal fun renderFallbackPdfBytes(pages: List<PdfLaidOutPage>): ByteArray {
        val objects = mutableListOf<String>()
        // Obj 1: Catalog, Obj 2: Pages, Obj 3: Helvetica, Obj 4: Helvetica-Bold, Obj 5: Courier
        val pageObjIds = mutableListOf<Int>()
        val contentObjIds = mutableListOf<Int>()
        var nextId = 6
        for (i in pages.indices) {
            pageObjIds.add(nextId++)
            contentObjIds.add(nextId++)
        }
        val kids = pageObjIds.joinToString(" ") { "$it 0 R" }
        objects.add("<< /Type /Catalog /Pages 2 0 R >>")
        objects.add("<< /Type /Pages /Kids [ $kids ] /Count ${pages.size} >>")
        objects.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
        objects.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>")
        objects.add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>")

        val totalPages = pages.size
        for ((index, page) in pages.withIndex()) {
            val contentId = contentObjIds[index]
            objects.add(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 $PAGE_WIDTH_PT $PAGE_HEIGHT_PT] " +
                    "/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents $contentId 0 R >>",
            )
            val stream = buildString {
                for (line in page.lines) {
                    val pdfY = (PAGE_HEIGHT_PT - line.yPt).coerceAtLeast(24f)
                    val x = MARGIN_X_PT + line.indentPt
                    if (line.style == PdfLineStyle.DIVIDER) {
                        appendLine("0.8 w $MARGIN_X_PT $pdfY m ${PAGE_WIDTH_PT - MARGIN_X_PT} $pdfY l S")
                        continue
                    }
                    val (font, size) = when (line.style) {
                        PdfLineStyle.TITLE -> "/F2" to 17
                        PdfLineStyle.HEADING_1 -> "/F2" to 15
                        PdfLineStyle.HEADING_2 -> "/F2" to 13
                        PdfLineStyle.HEADING_3, PdfLineStyle.TABLE_HEADER -> "/F2" to 11
                        PdfLineStyle.CODE -> "/F3" to 9
                        else -> "/F1" to 10
                    }
                    val escaped = escapePdfText(line.text)
                    appendLine("BT $font $size Tf $x $pdfY Td ($escaped) Tj ET")
                }
                val footer = escapePdfText("Teyrin - Page ${page.pageNumber} of $totalPages")
                appendLine("BT /F1 8 Tf $MARGIN_X_PT 26 Td ($footer) Tj ET")
            }
            val streamBytes = stream.toByteArray(StandardCharsets.ISO_8859_1)
            objects.add("<< /Length ${streamBytes.size} >>\nstream\n$stream\nendstream")
        }

        val out = ByteArrayOutputStream()
        fun writeAscii(s: String) = out.write(s.toByteArray(StandardCharsets.ISO_8859_1))
        writeAscii("%PDF-1.4\n")
        val offsets = mutableListOf(0)
        for ((idx, body) in objects.withIndex()) {
            offsets.add(out.size())
            writeAscii("${idx + 1} 0 obj\n$body\nendobj\n")
        }
        val xrefPos = out.size()
        writeAscii("xref\n0 ${objects.size + 1}\n")
        writeAscii("0000000000 65535 f \n")
        for (i in 1 until offsets.size) {
            writeAscii("%010d 00000 n \n".format(offsets[i]))
        }
        writeAscii("trailer\n<< /Size ${objects.size + 1} /Root 1 0 R >>\nstartxref\n$xrefPos\n%%EOF\n")
        return out.toByteArray()
    }

    fun writeExportFile(
        cacheDir: File,
        title: String,
        extension: String,
        bytes: ByteArray,
    ): File {
        val dir = File(cacheDir, "exports").apply { mkdirs() }
        val cleanExt = extension.lowercase().replace(Regex("[^a-z0-9]"), "").ifBlank { "txt" }
        val slug = safeFileSlug(title)
        val file = File(dir, "$slug.$cleanExt")
        file.writeBytes(bytes)
        return file
    }

    fun shareExportedFile(
        context: Context,
        file: File,
        mimeType: String,
        chooserTitle: String,
    ) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, file.nameWithoutExtension)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        runCatching {
            context.startActivity(Intent.createChooser(intent, chooserTitle))
        }
    }

    private fun writeZipEntry(zos: ZipOutputStream, name: String, content: String) {
        zos.putNextEntry(ZipEntry(name))
        zos.write(content.toByteArray(StandardCharsets.UTF_8))
        zos.closeEntry()
    }

    private fun docxParagraphXml(
        text: String,
        styleId: String? = null,
        leftIndentTwips: Int? = null,
        italic: Boolean = false,
        monospace: Boolean = false,
    ): String {
        val pPr = buildString {
            if (styleId != null || leftIndentTwips != null) {
                append("<w:pPr>")
                if (styleId != null) append("<w:pStyle w:val=\"$styleId\"/>")
                if (leftIndentTwips != null) append("<w:ind w:left=\"$leftIndentTwips\"/>")
                append("</w:pPr>")
            }
        }
        val rPr = buildString {
            if (italic || monospace) {
                append("<w:rPr>")
                if (italic) append("<w:i/>")
                if (monospace) append("<w:rFonts w:ascii=\"Courier New\" w:hAnsi=\"Courier New\"/><w:sz w:val=\"19\"/>")
                append("</w:rPr>")
            }
        }
        return "    <w:p>$pPr<w:r>$rPr<w:t xml:space=\"preserve\">${escapeXml(text)}</w:t></w:r></w:p>\n"
    }

    private fun docxFormattedParagraphXml(rawMarkdown: String): String {
        val clean = rawMarkdown.replace(CITE_MARKER_REGEX, "")
        val segments = parseSimpleBoldRuns(clean)
        val runsXml = segments.joinToString("") { (text, bold) ->
            val rPr = if (bold) "<w:rPr><w:b/></w:rPr>" else ""
            "<w:r>$rPr<w:t xml:space=\"preserve\">${escapeXml(text)}</w:t></w:r>"
        }
        return "    <w:p>$runsXml</w:p>\n"
    }

    private fun docxTableXml(headers: List<String>, rows: List<List<String>>): String = buildString {
        appendLine("    <w:tbl>")
        appendLine("      <w:tblPr><w:tblBorders><w:top w:val=\"single\" w:sz=\"4\" w:color=\"D1D5DB\"/><w:bottom w:val=\"single\" w:sz=\"4\" w:color=\"D1D5DB\"/><w:insideH w:val=\"single\" w:sz=\"4\" w:color=\"E5E7EB\"/></w:tblBorders></w:tblPr>")
        append("      <w:tr>")
        for (h in headers) {
            append("<w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space=\"preserve\">${escapeXml(stripInlineMarkdown(h))}</w:t></w:r></w:p></w:tc>")
        }
        appendLine("</w:tr>")
        for (row in rows) {
            append("      <w:tr>")
            for (cell in row) {
                append("<w:tc><w:p><w:r><w:t xml:space=\"preserve\">${escapeXml(stripInlineMarkdown(cell))}</w:t></w:r></w:p></w:tc>")
            }
            appendLine("</w:tr>")
        }
        appendLine("    </w:tbl>")
    }

    private fun parseSimpleBoldRuns(text: String): List<Pair<String, Boolean>> {
        val out = mutableListOf<Pair<String, Boolean>>()
        val parts = text.split("**")
        for ((i, part) in parts.withIndex()) {
            if (part.isEmpty()) continue
            val stripped = part.replace(Regex("\\[([^\\]]+)\\]\\([^)]+\\)"), "$1").replace("`", "")
            out.add(stripped to (i % 2 == 1 && parts.size > 2))
        }
        return out.ifEmpty { listOf(stripInlineMarkdown(text) to false) }
    }

    private fun stripInlineMarkdown(text: String): String =
        text.replace(CITE_MARKER_REGEX, "")
            .replace(Regex("\\[([^\\]]+)\\]\\([^)]+\\)"), "$1")
            .replace("**", "")
            .replace("~~", "")
            .replace("`", "")
            .trim()

    private fun escapeXml(raw: String): String = buildString(raw.length) {
        for (ch in raw) {
            when (ch) {
                '&' -> append("&amp;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                '"' -> append("&quot;")
                '\'' -> append("&apos;")
                '\u0000', '\u000B', '\u000C' -> {}
                else -> append(ch)
            }
        }
    }

    private fun escapePdfText(raw: String): String = buildString(raw.length) {
        for (ch in raw) {
            when (ch) {
                '\\' -> append("\\\\")
                '(' -> append("\\(")
                ')' -> append("\\)")
                '•' -> append("-")
                '–', '—' -> append("-")
                '‘', '’' -> append("'")
                '“', '”' -> append("\"")
                else -> if (ch.code in 32..126) append(ch) else append(' ')
            }
        }
    }

    private fun wrapText(text: String, maxChars: Int): List<String> {
        val clean = text.trim()
        if (clean.isEmpty()) return listOf("")
        val words = clean.split(Regex("\\s+"))
        val lines = mutableListOf<String>()
        val cur = StringBuilder()
        for (word in words) {
            if (cur.isEmpty()) {
                if (word.length <= maxChars) {
                    cur.append(word)
                } else {
                    val chunks = word.chunked(maxChars)
                    chunks.dropLast(1).forEach { lines.add(it) }
                    cur.append(chunks.last())
                }
            } else if (cur.length + 1 + word.length <= maxChars) {
                cur.append(' ').append(word)
            } else {
                lines.add(cur.toString())
                cur.setLength(0)
                if (word.length <= maxChars) {
                    cur.append(word)
                } else {
                    val chunks = word.chunked(maxChars)
                    chunks.dropLast(1).forEach { lines.add(it) }
                    cur.append(chunks.last())
                }
            }
        }
        if (cur.isNotEmpty()) lines.add(cur.toString())
        return lines
    }
}
