package com.teyrin.companion.data

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.zip.Inflater
import java.util.zip.ZipInputStream

data class DirectImageInput(
    val fileName: String,
    val mimeType: String,
    val dataBase64: String,
)

sealed interface ExtractedStandaloneAttachment {
    data class Image(val image: DirectImageInput) : ExtractedStandaloneAttachment
    data class Document(val fileName: String, val formatLabel: String, val text: String) : ExtractedStandaloneAttachment
    data class Unsupported(val fileName: String, val reason: String) : ExtractedStandaloneAttachment
}

/**
 * Pure on-device attachment extractor for standalone mobile Cloud Chat (Phase A).
 *
 * - Normalises vision images (`image/jpeg`, `image/png`, `image/webp`, `image/gif`) for native
 *   multimodal API blocks (`image_url`, Anthropic `image`, Gemini `inlineData`).
 * - Extracts plain text on-device from `.txt`, `.md`, `.csv`, `.json`, `.xml`, `.yaml`, `.html`,
 *   Office Open XML (`.docx`, `.xlsx`, `.pptx` via bounded `ZipInputStream` + XML text extraction),
 *   and `.pdf` (via bounded FlateDecode decompression + PDF content stream & ToUnicode CMap text parsing).
 * - Enforces strict decompression caps to guard against ZIP/PDF decompression bombs.
 */
object MobileDocumentExtractor {
    private const val MAX_EXTRACTED_CHARS_PER_DOC = 24_000
    private const val MAX_ZIP_ENTRIES = 200
    private const val MAX_ZIP_ENTRY_BYTES = 2 * 1024 * 1024
    private const val MAX_ZIP_TOTAL_BYTES = 5 * 1024 * 1024
    private const val MAX_PDF_STREAM_BYTES = 4 * 1024 * 1024
    private const val MAX_PDF_TOTAL_BYTES = 8 * 1024 * 1024

    private val PLAIN_TEXT_EXTENSIONS = setOf(
        ".txt", ".md", ".markdown", ".csv", ".json", ".xml",
        ".yaml", ".yml", ".log", ".html", ".htm", ".tsv",
        ".kt", ".ts", ".tsx", ".js", ".jsx", ".py", ".swift", ".java", ".sql",
    )

    private val SUPPORTED_VISION_MIMES = setOf(
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
    )

    fun isSupportedImage(attachment: PendingAttachment): Boolean {
        val normMime = normalizeImageMime(attachment.mimeType, attachment.fileName)
        if (normMime in SUPPORTED_VISION_MIMES) return true
        val bytes = decodeBase64(attachment.dataBase64) ?: return false
        return isImageUpload(attachment.mimeType, attachment.fileName, bytes)
    }

    fun extract(attachment: PendingAttachment): ExtractedStandaloneAttachment {
        val rawBytes = decodeBase64(attachment.dataBase64)
            ?: return ExtractedStandaloneAttachment.Unsupported(
                attachment.fileName,
                "Could not decode ${attachment.fileName}.",
            )
        if (rawBytes.isEmpty()) {
            return ExtractedStandaloneAttachment.Unsupported(
                attachment.fileName,
                "${attachment.fileName} is empty.",
            )
        }

        val mime = attachment.mimeType.trim().lowercase()
        val lowerName = attachment.fileName.trim().lowercase()

        // 1. Vision image
        if (isImageUpload(mime, lowerName, rawBytes)) {
            val normalizedMime = normalizeImageMime(mime, lowerName)
                ?: sniffVisionMime(rawBytes)
                ?: return ExtractedStandaloneAttachment.Unsupported(
                    attachment.fileName,
                    "Unsupported image format for ${attachment.fileName}. Use JPEG, PNG, WebP, or GIF.",
                )
            val cleanB64 = attachment.dataBase64.replace("\n", "").replace("\r", "").trim()
            return ExtractedStandaloneAttachment.Image(
                DirectImageInput(
                    fileName = attachment.fileName,
                    mimeType = normalizedMime,
                    dataBase64 = cleanB64,
                ),
            )
        }

        // 2. Office Open XML (.docx / .xlsx / .pptx)
        if (lowerName.endsWith(".docx") ||
            mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        ) {
            val text = extractDocxText(rawBytes)
            return if (text.isNotBlank()) {
                ExtractedStandaloneAttachment.Document(attachment.fileName, "DOCX", boundDocText(text))
            } else {
                ExtractedStandaloneAttachment.Unsupported(
                    attachment.fileName,
                    "Could not extract readable text from ${attachment.fileName}.",
                )
            }
        }
        if (lowerName.endsWith(".xlsx") ||
            mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        ) {
            val text = extractXlsxText(rawBytes)
            return if (text.isNotBlank()) {
                ExtractedStandaloneAttachment.Document(attachment.fileName, "XLSX", boundDocText(text))
            } else {
                ExtractedStandaloneAttachment.Unsupported(
                    attachment.fileName,
                    "Could not extract readable cells from ${attachment.fileName}.",
                )
            }
        }
        if (lowerName.endsWith(".pptx") ||
            mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        ) {
            val text = extractPptxText(rawBytes)
            return if (text.isNotBlank()) {
                ExtractedStandaloneAttachment.Document(attachment.fileName, "PPTX", boundDocText(text))
            } else {
                ExtractedStandaloneAttachment.Unsupported(
                    attachment.fileName,
                    "Could not extract readable slides from ${attachment.fileName}.",
                )
            }
        }

        // 3. PDF (.pdf)
        if (lowerName.endsWith(".pdf") || mime == "application/pdf" || startsWithPdfMagic(rawBytes)) {
            val text = extractPdfText(rawBytes)
            return if (text.isNotBlank()) {
                ExtractedStandaloneAttachment.Document(attachment.fileName, "PDF", boundDocText(text))
            } else {
                ExtractedStandaloneAttachment.Unsupported(
                    attachment.fileName,
                    "${attachment.fileName} has no selectable text (it may be a scanned image). Take a screenshot or photo of the page to share it.",
                )
            }
        }

        // 4. Plain text / Markdown / CSV / JSON / HTML / code files
        if (mime.startsWith("text/") ||
            mime == "application/json" ||
            mime == "application/xml" ||
            mime == "application/csv" ||
            PLAIN_TEXT_EXTENSIONS.any { lowerName.endsWith(it) }
        ) {
            val rawText = String(rawBytes, StandardCharsets.UTF_8)
                .replace("\u0000", "")
            val cleaned = if (lowerName.endsWith(".html") || lowerName.endsWith(".htm") || mime == "text/html") {
                stripHtml(rawText)
            } else {
                rawText
            }.trim()
            return if (cleaned.isNotBlank()) {
                val label = lowerName.substringAfterLast('.', "TEXT").uppercase().take(8)
                ExtractedStandaloneAttachment.Document(attachment.fileName, label, boundDocText(cleaned))
            } else {
                ExtractedStandaloneAttachment.Unsupported(
                    attachment.fileName,
                    "${attachment.fileName} contains no readable text.",
                )
            }
        }

        return ExtractedStandaloneAttachment.Unsupported(
            attachment.fileName,
            "File type ${attachment.fileName} is not supported in standalone Cloud Chat. Attach a photo, PDF, Word, Excel, PowerPoint, or text file, or connect to your computer.",
        )
    }

    internal fun extractDocxText(bytes: ByteArray): String {
        val entries = readZipXmlEntries(bytes) { name ->
            name == "word/document.xml" ||
                (name.startsWith("word/header") && name.endsWith(".xml")) ||
                (name.startsWith("word/footer") && name.endsWith(".xml"))
        }
        val orderedKeys = entries.keys.sortedWith(
            compareBy<String>(
                {
                    when {
                        it.startsWith("word/header") -> 0
                        it == "word/document.xml" -> 1
                        else -> 2
                    }
                },
                { it },
            ),
        )
        val out = StringBuilder()
        for (key in orderedKeys) {
            val xml = entries[key] ?: continue
            val text = extractWordXmlText(xml)
            if (text.isNotBlank()) {
                if (out.isNotEmpty()) out.append("\n\n")
                out.append(text)
            }
        }
        return normalizeExtractedWhitespace(out.toString())
    }

    internal fun extractXlsxText(bytes: ByteArray): String {
        val entries = readZipXmlEntries(bytes) { name ->
            name == "xl/sharedStrings.xml" ||
                (name.startsWith("xl/worksheets/sheet") && name.endsWith(".xml"))
        }
        val sharedStrings = entries["xl/sharedStrings.xml"]?.let(::parseXlsxSharedStrings).orEmpty()
        val sheetNames = entries.keys
            .filter { it.startsWith("xl/worksheets/sheet") && it.endsWith(".xml") }
            .sortedBy { extractTrailingNumber(it) }

        val out = StringBuilder()
        for ((idx, sheetKey) in sheetNames.withIndex()) {
            val xml = entries[sheetKey] ?: continue
            val rows = parseXlsxSheetRows(xml, sharedStrings)
            if (rows.isEmpty()) continue
            if (out.isNotEmpty()) out.append("\n\n")
            if (sheetNames.size > 1) {
                out.append("Sheet ${idx + 1}:\n")
            }
            out.append(rows.joinToString("\n"))
        }
        return normalizeExtractedWhitespace(out.toString())
    }

    internal fun extractPptxText(bytes: ByteArray): String {
        val entries = readZipXmlEntries(bytes) { name ->
            name.startsWith("ppt/slides/slide") && name.endsWith(".xml")
        }
        val slideKeys = entries.keys.sortedBy { extractTrailingNumber(it) }
        val out = StringBuilder()
        for (key in slideKeys) {
            val xml = entries[key] ?: continue
            val slideNum = extractTrailingNumber(key)
            val text = extractDrawingMlText(xml)
            if (text.isNotBlank()) {
                if (out.isNotEmpty()) out.append("\n\n")
                out.append("Slide $slideNum:\n").append(text)
            }
        }
        return normalizeExtractedWhitespace(out.toString())
    }

    /**
     * Pure-Kotlin PDF text extractor supporting uncompressed and `/FlateDecode` content streams,
     * literal `(...)` & hex `<...>` PDF strings, `Tj` / `TJ` / `'` / `"` text operators, and
     * `/ToUnicode` CMap tables.
     */
    internal fun extractPdfText(bytes: ByteArray): String {
        if (bytes.size < 8) return ""
        val rawLatin1 = String(bytes, StandardCharsets.ISO_8859_1)
        val streams = mutableListOf<String>()
        var totalDecompressed = 0

        val streamMatcher = Regex("<<(.*?)>>\\s*stream\\r?\\n", setOf(RegexOption.DOT_MATCHES_ALL))
        var searchFrom = 0
        while (searchFrom < rawLatin1.length) {
            val match = streamMatcher.find(rawLatin1, searchFrom) ?: break
            val dict = match.groupValues[1]
            val contentStart = match.range.last + 1
            val endIdx = rawLatin1.indexOf("endstream", contentStart)
            if (endIdx < 0) break
            searchFrom = endIdx + "endstream".length

            var sliceEnd = endIdx
            while (sliceEnd > contentStart && (bytes[sliceEnd - 1] == '\n'.code.toByte() || bytes[sliceEnd - 1] == '\r'.code.toByte())) {
                sliceEnd--
            }
            if (sliceEnd <= contentStart) continue
            val rawStreamBytes = bytes.copyOfRange(contentStart, sliceEnd)

            val isImageOrBinary = dict.contains("/Subtype /Image") || dict.contains("/Subtype/Image") ||
                dict.contains("/DCTDecode") || dict.contains("/JPXDecode")
            if (isImageOrBinary) continue

            val decodedBytes = (
                if (dict.contains("/FlateDecode")) {
                    inflateBounded(rawStreamBytes, minOf(MAX_PDF_STREAM_BYTES, MAX_PDF_TOTAL_BYTES - totalDecompressed))
                } else if (rawStreamBytes.size <= MAX_PDF_STREAM_BYTES) {
                    rawStreamBytes
                } else {
                    null
                }
            ) ?: continue

            totalDecompressed += decodedBytes.size
            streams.add(String(decodedBytes, StandardCharsets.ISO_8859_1))
            if (totalDecompressed >= MAX_PDF_TOTAL_BYTES) break
        }

        // First collect any ToUnicode CMaps across all streams.
        val cmap = HashMap<Int, String>()
        for (stream in streams) {
            if (stream.contains("beginbfchar") || stream.contains("beginbfrange")) {
                parseToUnicodeCMap(stream, cmap)
            }
        }

        val extracted = StringBuilder()
        for (stream in streams) {
            if (stream.contains("BT") && (stream.contains("Tj") || stream.contains("TJ") || stream.contains("'"))) {
                val chunk = extractTextFromPdfContentStream(stream, cmap)
                if (chunk.isNotBlank()) {
                    if (extracted.isNotEmpty()) extracted.append("\n\n")
                    extracted.append(chunk)
                }
            }
        }

        // Fallback: if PDF had no `stream` blocks (e.g. simple uncompressed inline test fixture), scan directly.
        if (extracted.isEmpty() && rawLatin1.contains("BT") && (rawLatin1.contains("Tj") || rawLatin1.contains("TJ"))) {
            extracted.append(extractTextFromPdfContentStream(rawLatin1, cmap))
        }

        return normalizeExtractedWhitespace(extracted.toString())
    }

    private fun parseToUnicodeCMap(stream: String, out: MutableMap<Int, String>) {
        val bfCharBlock = Regex("beginbfchar(.*?)endbfchar", setOf(RegexOption.DOT_MATCHES_ALL))
        val pairRe = Regex("<([0-9A-Fa-f]+)>\\s*<([0-9A-Fa-f]+)>")
        for (m in bfCharBlock.findAll(stream)) {
            for (pair in pairRe.findAll(m.groupValues[1])) {
                val src = pair.groupValues[1].toIntOrNull(16) ?: continue
                val dst = decodeUtf16BeHex(pair.groupValues[2])
                if (dst.isNotEmpty()) out[src] = dst
            }
        }
        val bfRangeBlock = Regex("beginbfrange(.*?)endbfrange", setOf(RegexOption.DOT_MATCHES_ALL))
        val rangeRe = Regex("<([0-9A-Fa-f]+)>\\s*<([0-9A-Fa-f]+)>\\s*<([0-9A-Fa-f]+)>")
        for (m in bfRangeBlock.findAll(stream)) {
            for (r in rangeRe.findAll(m.groupValues[1])) {
                val start = r.groupValues[1].toIntOrNull(16) ?: continue
                val end = r.groupValues[2].toIntOrNull(16) ?: continue
                var dstCode = r.groupValues[3].toIntOrNull(16) ?: continue
                val limit = minOf(end, start + 512)
                for (code in start..limit) {
                    if (dstCode in 0x20..0xFFFF) {
                        out[code] = dstCode.toChar().toString()
                    }
                    dstCode++
                }
            }
        }
    }

    private fun extractTextFromPdfContentStream(content: String, cmap: Map<Int, String>): String {
        val out = StringBuilder()
        val btBlocks = Regex("\\bBT\\b(.*?)\\bET\\b", setOf(RegexOption.DOT_MATCHES_ALL))
        for (blockMatch in btBlocks.findAll(content)) {
            val block = blockMatch.groupValues[1]
            val blockText = parsePdfTextBlock(block, cmap)
            if (blockText.isNotBlank()) {
                if (out.isNotEmpty() && !out.endsWith("\n")) out.append('\n')
                out.append(blockText)
            }
        }
        return out.toString()
    }

    private fun parsePdfTextBlock(block: String, cmap: Map<Int, String>): String {
        val out = StringBuilder()
        var i = 0
        val n = block.length
        var lastTokenText: String? = null
        var lastArrayText: String? = null

        while (i < n) {
            val c = block[i]
            when {
                c.isWhitespace() -> i++
                c == '%' -> {
                    while (i < n && block[i] != '\n' && block[i] != '\r') i++
                }
                c == '(' -> {
                    val (str, nextIdx) = readPdfLiteralString(block, i)
                    lastTokenText = str
                    lastArrayText = null
                    i = nextIdx
                }
                c == '<' && i + 1 < n && block[i + 1] != '<' -> {
                    val end = block.indexOf('>', i + 1)
                    if (end < 0) break
                    val hex = block.substring(i + 1, end).filter { !it.isWhitespace() }
                    lastTokenText = decodePdfHexString(hex, cmap)
                    lastArrayText = null
                    i = end + 1
                }
                c == '[' -> {
                    val (arrText, nextIdx) = readPdfTjArray(block, i, cmap)
                    lastArrayText = arrText
                    lastTokenText = null
                    i = nextIdx
                }
                c == '/' -> {
                    i++
                    while (i < n && !block[i].isWhitespace() && block[i] !in "()<>[]/%") i++
                }
                c == '\'' || c == '"' -> {
                    if (!lastTokenText.isNullOrEmpty()) {
                        if (out.isNotEmpty() && !out.endsWith("\n")) out.append('\n')
                        out.append(lastTokenText)
                    }
                    lastTokenText = null
                    i++
                }
                else -> {
                    val start = i
                    while (i < n && !block[i].isWhitespace() && block[i] !in "()<>[]/%") i++
                    if (i == start) {
                        i++
                        continue
                    }
                    val op = block.substring(start, i)
                    when (op) {
                        "Tj" -> {
                            lastTokenText?.let { out.append(it) }
                            lastTokenText = null
                        }
                        "TJ" -> {
                            lastArrayText?.let { out.append(it) }
                            lastArrayText = null
                        }
                        "T*", "Td", "TD", "Tm" -> {
                            if (out.isNotEmpty() && !out.endsWith("\n") && !out.endsWith(" ")) {
                                out.append(if (op == "T*") '\n' else ' ')
                            }
                        }
                    }
                }
            }
        }
        return out.toString()
    }

    private fun readPdfTjArray(block: String, startIdx: Int, cmap: Map<Int, String>): Pair<String, Int> {
        val sb = StringBuilder()
        var i = startIdx + 1
        val n = block.length
        while (i < n) {
            val c = block[i]
            when {
                c == ']' -> return sb.toString() to (i + 1)
                c.isWhitespace() -> i++
                c == '(' -> {
                    val (str, nextIdx) = readPdfLiteralString(block, i)
                    sb.append(str)
                    i = nextIdx
                }
                c == '<' && i + 1 < n && block[i + 1] != '<' -> {
                    val end = block.indexOf('>', i + 1)
                    if (end < 0) return sb.toString() to n
                    val hex = block.substring(i + 1, end).filter { !it.isWhitespace() }
                    sb.append(decodePdfHexString(hex, cmap))
                    i = end + 1
                }
                c == '-' || c.isDigit() || c == '.' -> {
                    val numStart = i
                    while (i < n && (block[i] == '-' || block[i] == '.' || block[i].isDigit())) i++
                    val kern = block.substring(numStart, i).toDoubleOrNull()
                    if (kern != null && kern < -120.0 && sb.isNotEmpty() && !sb.endsWith(" ")) {
                        sb.append(' ')
                    }
                }
                else -> i++
            }
        }
        return sb.toString() to n
    }

    private fun readPdfLiteralString(block: String, startIdx: Int): Pair<String, Int> {
        val sb = StringBuilder()
        var i = startIdx + 1
        val n = block.length
        var depth = 1
        while (i < n && depth > 0) {
            val c = block[i]
            if (c == '\\' && i + 1 < n) {
                i++
                when (val esc = block[i]) {
                    'n' -> sb.append('\n')
                    'r' -> sb.append('\r')
                    't' -> sb.append('\t')
                    'b' -> sb.append('\b')
                    'f' -> sb.append('\u000C')
                    '(', ')', '\\' -> sb.append(esc)
                    '\r' -> {
                        if (i + 1 < n && block[i + 1] == '\n') i++
                    }
                    '\n' -> Unit
                    in '0'..'7' -> {
                        var oct = esc - '0'
                        var digits = 1
                        while (digits < 3 && i + 1 < n && block[i + 1] in '0'..'7') {
                            i++
                            oct = (oct shl 3) + (block[i] - '0')
                            digits++
                        }
                        sb.append((oct and 0xFF).toChar())
                    }
                    else -> sb.append(esc)
                }
                i++
            } else if (c == '(') {
                depth++
                sb.append(c)
                i++
            } else if (c == ')') {
                depth--
                if (depth > 0) sb.append(c)
                i++
            } else {
                sb.append(c)
                i++
            }
        }
        return sb.toString() to i
    }

    private fun decodePdfHexString(hex: String, cmap: Map<Int, String>): String {
        if (hex.isEmpty()) return ""
        val padded = if (hex.length % 2 == 1) "${hex}0" else hex
        if (padded.uppercase().startsWith("FEFF")) {
            return decodeUtf16BeHex(padded.substring(4))
        }
        if (cmap.isNotEmpty() && padded.length % 4 == 0) {
            val mapped = StringBuilder()
            var hits = 0
            for (i in padded.indices step 4) {
                val code = padded.substring(i, i + 4).toIntOrNull(16) ?: continue
                val ch = cmap[code]
                if (ch != null) {
                    mapped.append(ch)
                    hits++
                }
            }
            if (hits > 0) return mapped.toString()
        }
        val out = StringBuilder()
        for (i in padded.indices step 2) {
            val b = padded.substring(i, i + 2).toIntOrNull(16) ?: continue
            val mapped = cmap[b]
            if (mapped != null) {
                out.append(mapped)
            } else if (b == 0x09 || b == 0x0A || b == 0x0D || b in 0x20..0x7E || b in 0xA0..0xFF) {
                out.append(b.toChar())
            }
        }
        return out.toString()
    }

    private fun decodeUtf16BeHex(hex: String): String {
        val out = StringBuilder()
        var i = 0
        while (i + 3 < hex.length) {
            val unit = hex.substring(i, i + 4).toIntOrNull(16)
            if (unit != null && unit != 0) out.append(unit.toChar())
            i += 4
        }
        return out.toString()
    }

    private fun inflateBounded(compressed: ByteArray, maxBytes: Int): ByteArray? {
        if (maxBytes <= 0) return null
        return tryInflate(compressed, maxBytes, nowrap = false)
            ?: tryInflate(compressed, maxBytes, nowrap = true)
    }

    private fun tryInflate(compressed: ByteArray, maxBytes: Int, nowrap: Boolean): ByteArray? {
        val inflater = Inflater(nowrap)
        return try {
            inflater.setInput(compressed)
            val out = ByteArrayOutputStream()
            val buf = ByteArray(4096)
            var total = 0
            while (!inflater.finished()) {
                val count = inflater.inflate(buf)
                if (count == 0) {
                    if (inflater.needsInput() || inflater.needsDictionary()) break
                } else {
                    total += count
                    if (total > maxBytes) return null
                    out.write(buf, 0, count)
                }
            }
            out.toByteArray().takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        } finally {
            inflater.end()
        }
    }

    private fun readZipXmlEntries(
        bytes: ByteArray,
        predicate: (String) -> Boolean,
    ): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        var entryCount = 0
        var totalRead = 0
        runCatching {
            ZipInputStream(ByteArrayInputStream(bytes)).use { zis ->
                while (true) {
                    val entry = zis.nextEntry ?: break
                    entryCount++
                    if (entryCount > MAX_ZIP_ENTRIES) break
                    val name = entry.name.replace('\\', '/').trimStart('/')
                    if (!entry.isDirectory && !name.contains("..") && predicate(name)) {
                        val baos = ByteArrayOutputStream()
                        val buf = ByteArray(4096)
                        var entryBytes = 0
                        while (true) {
                            val r = zis.read(buf)
                            if (r <= 0) break
                            entryBytes += r
                            totalRead += r
                            if (entryBytes > MAX_ZIP_ENTRY_BYTES || totalRead > MAX_ZIP_TOTAL_BYTES) {
                                break
                            }
                            baos.write(buf, 0, r)
                        }
                        if (entryBytes <= MAX_ZIP_ENTRY_BYTES && totalRead <= MAX_ZIP_TOTAL_BYTES) {
                            out[name] = baos.toString(StandardCharsets.UTF_8.name())
                        }
                    }
                    zis.closeEntry()
                }
            }
        }
        return out
    }

    private fun extractWordXmlText(xml: String): String {
        val withBreaks = xml
            .replace(Regex("<w:tab\\b[^>]*/?>"), "\t")
            .replace(Regex("<w:br\\b[^>]*/?>"), "\n")
            .replace(Regex("</w:p>"), "\n")
            .replace(Regex("</w:tc>"), "\t")
            .replace(Regex("</w:tr>"), "\n")
        val textRegex = Regex("<w:t(?:\\s+[^>]*)?>(.*?)</w:t>|(\\n|\\t)", setOf(RegexOption.DOT_MATCHES_ALL))
        val sb = StringBuilder()
        for (m in textRegex.findAll(withBreaks)) {
            val sep = m.groupValues[2]
            if (sep.isNotEmpty()) {
                sb.append(sep)
            } else {
                sb.append(unescapeXml(m.groupValues[1]))
            }
        }
        return sb.toString()
    }

    private fun parseXlsxSharedStrings(xml: String): List<String> {
        val siRegex = Regex("<si\\b[^>]*>(.*?)</si>", setOf(RegexOption.DOT_MATCHES_ALL))
        val tRegex = Regex("<t(?:\\s+[^>]*)?>(.*?)</t>", setOf(RegexOption.DOT_MATCHES_ALL))
        return siRegex.findAll(xml).map { si ->
            tRegex.findAll(si.groupValues[1]).joinToString("") { unescapeXml(it.groupValues[1]) }
        }.toList()
    }

    private fun parseXlsxSheetRows(xml: String, sharedStrings: List<String>): List<String> {
        val rowRegex = Regex("<row\\b[^>]*>(.*?)</row>", setOf(RegexOption.DOT_MATCHES_ALL))
        val cellRegex = Regex("<c\\b([^>]*)>(.*?)</c>", setOf(RegexOption.DOT_MATCHES_ALL))
        val typeAttr = Regex("""\bt="([^"]+)"""")
        val vRegex = Regex("<v>(.*?)</v>", setOf(RegexOption.DOT_MATCHES_ALL))
        val tRegex = Regex("<t(?:\\s+[^>]*)?>(.*?)</t>", setOf(RegexOption.DOT_MATCHES_ALL))

        val rows = mutableListOf<String>()
        for (rowMatch in rowRegex.findAll(xml)) {
            val cells = mutableListOf<String>()
            for (cellMatch in cellRegex.findAll(rowMatch.groupValues[1])) {
                val attrs = cellMatch.groupValues[1]
                val body = cellMatch.groupValues[2]
                val cellType = typeAttr.find(attrs)?.groupValues?.get(1)
                val value = when (cellType) {
                    "s" -> {
                        val idx = vRegex.find(body)?.groupValues?.get(1)?.trim()?.toIntOrNull()
                        if (idx != null) sharedStrings.getOrNull(idx).orEmpty() else ""
                    }
                    "inlineStr" -> tRegex.findAll(body).joinToString("") { unescapeXml(it.groupValues[1]) }
                    else -> vRegex.find(body)?.groupValues?.get(1)?.let(::unescapeXml).orEmpty()
                }.trim()
                if (value.isNotEmpty()) cells.add(value)
            }
            if (cells.isNotEmpty()) {
                rows.add(cells.joinToString("\t"))
            }
        }
        return rows
    }

    private fun extractDrawingMlText(xml: String): String {
        val withBreaks = xml
            .replace(Regex("<a:br\\b[^>]*/?>"), "\n")
            .replace(Regex("</a:p>"), "\n")
        val textRegex = Regex("<a:t(?:\\s+[^>]*)?>(.*?)</a:t>|(\\n)", setOf(RegexOption.DOT_MATCHES_ALL))
        val sb = StringBuilder()
        for (m in textRegex.findAll(withBreaks)) {
            val sep = m.groupValues[2]
            if (sep.isNotEmpty()) sb.append('\n') else sb.append(unescapeXml(m.groupValues[1]))
        }
        return sb.toString()
    }

    private fun extractTrailingNumber(name: String): Int =
        Regex("(\\d+)(?=\\.xml$)").find(name)?.groupValues?.get(1)?.toIntOrNull() ?: Int.MAX_VALUE

    private fun stripHtml(html: String): String =
        unescapeXml(
            html
                .replace(Regex("(?is)<script\\b[^>]*>.*?</script>"), " ")
                .replace(Regex("(?is)<style\\b[^>]*>.*?</style>"), " ")
                .replace(Regex("(?i)<(?:br|p|div|li|tr|h[1-6])\\b[^>]*>"), "\n")
                .replace(Regex("<[^>]+>"), " "),
        )

    private fun unescapeXml(raw: String): String = raw
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace(Regex("&#x([0-9A-Fa-f]+);")) { m ->
            m.groupValues[1].toIntOrNull(16)?.toChar()?.toString() ?: m.value
        }
        .replace(Regex("&#(\\d+);")) { m ->
            m.groupValues[1].toIntOrNull()?.toChar()?.toString() ?: m.value
        }

    private fun normalizeExtractedWhitespace(text: String): String = text
        .replace("\r\n", "\n")
        .replace('\r', '\n')
        .lines()
        .map { it.trimEnd() }
        .joinToString("\n")
        .replace(Regex("\\n{3,}"), "\n\n")
        .trim()

    private fun boundDocText(text: String): String =
        if (text.length <= MAX_EXTRACTED_CHARS_PER_DOC) text
        else text.take(MAX_EXTRACTED_CHARS_PER_DOC) + "\n… [truncated]"

    private fun normalizeImageMime(rawMime: String, lowerName: String): String? = when (rawMime.trim().lowercase()) {
        "image/jpeg", "image/jpg" -> "image/jpeg"
        "image/png" -> "image/png"
        "image/webp" -> "image/webp"
        "image/gif" -> "image/gif"
        else -> when {
            lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg") -> "image/jpeg"
            lowerName.endsWith(".png") -> "image/png"
            lowerName.endsWith(".webp") -> "image/webp"
            lowerName.endsWith(".gif") -> "image/gif"
            else -> null
        }
    }

    private fun sniffVisionMime(bytes: ByteArray): String? {
        if (bytes.size >= 3 &&
            (bytes[0].toInt() and 0xFF) == 0xFF &&
            (bytes[1].toInt() and 0xFF) == 0xD8 &&
            (bytes[2].toInt() and 0xFF) == 0xFF
        ) {
            return "image/jpeg"
        }
        if (bytes.size >= 4 &&
            (bytes[0].toInt() and 0xFF) == 0x89 &&
            bytes[1] == 'P'.code.toByte() &&
            bytes[2] == 'N'.code.toByte() &&
            bytes[3] == 'G'.code.toByte()
        ) {
            return "image/png"
        }
        if (bytes.size >= 4 &&
            bytes[0] == 'G'.code.toByte() &&
            bytes[1] == 'I'.code.toByte() &&
            bytes[2] == 'F'.code.toByte() &&
            bytes[3] == '8'.code.toByte()
        ) {
            return "image/gif"
        }
        if (bytes.size >= 12 &&
            bytes[0] == 'R'.code.toByte() &&
            bytes[1] == 'I'.code.toByte() &&
            bytes[2] == 'F'.code.toByte() &&
            bytes[3] == 'F'.code.toByte() &&
            bytes[8] == 'W'.code.toByte() &&
            bytes[9] == 'E'.code.toByte() &&
            bytes[10] == 'B'.code.toByte() &&
            bytes[11] == 'P'.code.toByte()
        ) {
            return "image/webp"
        }
        return null
    }

    private fun startsWithPdfMagic(bytes: ByteArray): Boolean =
        bytes.size >= 5 &&
            bytes[0] == '%'.code.toByte() &&
            bytes[1] == 'P'.code.toByte() &&
            bytes[2] == 'D'.code.toByte() &&
            bytes[3] == 'F'.code.toByte() &&
            bytes[4] == '-'.code.toByte()

    private fun decodeBase64(raw: String): ByteArray? = runCatching {
        val clean = raw.replace("\n", "").replace("\r", "").trim()
        Base64.getDecoder().decode(clean)
    }.getOrNull()
}
