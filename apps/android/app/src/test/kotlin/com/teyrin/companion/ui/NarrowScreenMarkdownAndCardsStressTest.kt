package com.teyrin.companion.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import com.teyrin.companion.data.CitationDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NarrowScreenMarkdownAndCardsStressTest {

    private val neonTableMarkdown = """
        | Choose Neon for | Why |
        | --- | --- |
        | Fast agentic software engineering | Google highlights fast end-to-end task completion across software engineering and knowledge work. [1] |
        | Massive repository context | Google lists a unified 1,048,576-token input/output limit. [2] |
    """.trimIndent()

    @Test
    fun `Choose Neon for prose table fits strictly across 320dp 360dp 393dp and 412dp phone widths with generous column 2 width`() {
        val table = parseMarkdownBlocks(neonTableMarkdown).single() as MarkdownBlock.Table
        assertEquals(listOf("Choose Neon for", "Why"), table.headers)
        assertEquals(2, table.rows.size)
        assertFalse(shouldRenderTableAsStackedCards(table.headers.size))

        // Estimate single-line natural dp widths from real character counts (~7.2dp/char + 6dp cell buffer)
        // plus stress distributions (short col0 + long col1, medium col0 + long col1, long col0 + long col1).
        fun approxNaturalDp(text: String): Float = text.length * 7.2f + 6f
        val measuredCol0 = maxOf(
            approxNaturalDp(table.headers[0]),
            table.rows.maxOf { approxNaturalDp(it[0]) },
        )
        val measuredCol1 = maxOf(
            approxNaturalDp(table.headers[1]),
            table.rows.maxOf { approxNaturalDp(it[1]) },
        )

        val distributions = listOf(
            "measured Choose Neon for | Why" to listOf(measuredCol0, measuredCol1),
            "compact topic + long prose" to listOf(128f, 710f),
            "long topic + hyphenated 1,048,576-token prose" to listOf(510f, 430f),
            "short non-wrapping pair" to listOf(72f, 96f),
        )

        // Cover raw phone widths (320, 360, 393, 412) AND padded content widths (viewport - 40dp).
        val phoneWidthsDp = listOf(280f, 320f, 353f, 360f, 372f, 393f, 412f)
        val gapDp = 14f

        for (availableDp in phoneWidthsDp) {
            val usableDp = availableDp - gapDp
            for ((label, naturalWidths) in distributions) {
                val widths = computeCompactTableColumnWidthsDp(
                    naturalWidthsDp = naturalWidths,
                    availableWidthDp = availableDp,
                    gapDp = gapDp,
                )
                assertEquals("$label @ ${availableDp}dp", 2, widths.size)
                assertTrue(
                    "$label @ ${availableDp}dp must have positive finite widths, got $widths",
                    widths.all { it.isFinite() && it > 0f },
                )
                val sumLeftToRight = widths[0] + gapDp + widths[1]
                val sumColsFirst = widths[0] + widths[1] + gapDp
                assertTrue(
                    "$label @ ${availableDp}dp overflowed (w0 + gap + w1 = $sumLeftToRight > $availableDp)",
                    sumLeftToRight <= availableDp,
                )
                assertTrue(
                    "$label @ ${availableDp}dp overflowed ((w0 + w1) + gap = $sumColsFirst > $availableDp)",
                    sumColsFirst <= availableDp,
                )
                if (naturalWidths[1] > usableDp * 0.55f) {
                    assertTrue(
                        "$label @ ${availableDp}dp must give column 2 generous readable width (>= 48% of usable $usableDp), got ${widths[1]}",
                        widths[1] >= usableDp * 0.48f - 0.01f,
                    )
                }
                assertTrue(
                    "$label @ ${availableDp}dp must keep column 1 readable, got ${widths[0]}",
                    widths[0] >= minOf(74f, usableDp * 0.28f) - 0.01f,
                )
            }

            // Specifically on the real "Choose Neon for | Why" natural widths at 320/360/393/412dp,
            // column 2 ("Why") should receive the majority of the row so "1,048,576-token" wraps cleanly.
            if (availableDp >= 320f) {
                val neonWidths = computeCompactTableColumnWidthsDp(
                    naturalWidthsDp = listOf(measuredCol0, measuredCol1),
                    availableWidthDp = availableDp,
                    gapDp = gapDp,
                )
                assertTrue(
                    "Choose Neon for | Why @ ${availableDp}dp expected generous Why width >= ${usableDp * 0.60f}dp, got ${neonWidths[1]}",
                    neonWidths[1] >= usableDp * 0.60f,
                )
            }
        }
    }

    @Test
    fun `single-column 3-plus-column and pathological table width inputs never overflow or go negative`() {
        assertFalse(shouldRenderTableAsStackedCards(1))
        assertFalse(shouldRenderTableAsStackedCards(2))
        assertTrue(shouldRenderTableAsStackedCards(3))
        assertTrue(shouldRenderTableAsStackedCards(4))
        assertTrue(shouldRenderTableAsStackedCards(6))

        for (viewport in listOf(320f, 360f, 393f, 412f)) {
            val single = computeCompactTableColumnWidthsDp(
                naturalWidthsDp = listOf(540f),
                availableWidthDp = viewport,
                gapDp = 14f,
            )
            assertEquals(listOf(viewport), single)
        }

        assertEquals(emptyList<Float>(), computeCompactTableColumnWidthsDp(emptyList(), 320f, 14f))

        // Pathological / tiny / NaN / negative stress cases
        val edgeViewports = listOf(0f, -25f, 20f, 60f, 95f, 320f, Float.NaN)
        val edgeNaturals = listOf(
            listOf(0f, 0f),
            listOf(-10f, Float.NaN),
            listOf(Float.POSITIVE_INFINITY, 300f),
            listOf(200f, 300f, 400f),
        )
        for (avail in edgeViewports) {
            val expectedBudget = if (avail.isFinite() && avail > 0f) avail else 0f
            for (nat in edgeNaturals) {
                val out = computeCompactTableColumnWidthsDp(nat, avail, 14f)
                assertEquals(nat.size, out.size)
                assertTrue("Negative or non-finite width in $out for avail=$avail", out.all { it.isFinite() && it >= 0f })
                val usedGaps = if (expectedBudget <= 0f) 0f else minOf(expectedBudget, 14f * (nat.size - 1))
                assertTrue(
                    "Total ${out.sum() + usedGaps} exceeded $expectedBudget for nat=$nat avail=$avail",
                    out.sum() + usedGaps <= expectedBudget + 1e-4f,
                )
            }
        }
    }

    @Test
    fun `clampInlinePillBoundsPx keeps citation pills and code chips strictly inside cell bounds`() {
        val containerWidth = 220f
        val citeOutset = 6f // 2.dp at 3x density
        val citeHeight = 36f

        // Right-edge citation pill in column 2 must never exceed containerWidth
        val (rightEdgeLeft, rightEdgeWidth) = clampInlinePillBoundsPx(
            rawLeft = 148f,
            rawRight = 219.5f,
            outsetPx = citeOutset,
            minWidthPx = citeHeight,
            containerWidthPx = containerWidth,
        )
        assertTrue(rightEdgeLeft >= 0f)
        assertTrue("Pill right edge ${rightEdgeLeft + rightEdgeWidth} bled past $containerWidth", rightEdgeLeft + rightEdgeWidth <= containerWidth)
        assertEquals(containerWidth, rightEdgeLeft + rightEdgeWidth, 0.001f)

        // Short pill right against the right border preserves min capsule width by shifting inward, not overflowing right
        val (shortLeft, shortWidth) = clampInlinePillBoundsPx(
            rawLeft = 212f,
            rawRight = 220f,
            outsetPx = citeOutset,
            minWidthPx = citeHeight,
            containerWidthPx = containerWidth,
        )
        assertTrue(shortLeft >= 0f)
        assertEquals(citeHeight, shortWidth, 0.001f)
        assertTrue(shortLeft + shortWidth <= containerWidth)

        // Left-edge pill at start of wrapped line must never go negative into column gap
        val (startLeft, startWidth) = clampInlinePillBoundsPx(
            rawLeft = 0.5f,
            rawRight = 84f,
            outsetPx = citeOutset,
            minWidthPx = citeHeight,
            containerWidthPx = containerWidth,
        )
        assertEquals(0f, startLeft, 0.001f)
        assertTrue(startWidth > 0f && startLeft + startWidth <= containerWidth)

        // Zero or negative container safely returns empty bounds
        assertEquals(0f to 0f, clampInlinePillBoundsPx(10f, 40f, citeOutset, citeHeight, 0f))
        assertEquals(0f to 0f, clampInlinePillBoundsPx(10f, 40f, citeOutset, citeHeight, -12f))
    }

    @Test
    fun `strips unverified source ID missing and single-bracket tags outside code while keeping code spans and fenced blocks byte-for-byte intact`() {
        val citations = listOf(
            CitationDto(
                id = "web_neon_1",
                title = "Google AI Docs",
                locator = "https://ai.google.dev/gemini-api/docs/models",
            ),
            CitationDto(
                id = "web_neon_2",
                title = "Google Developers Blog",
                locator = "https://developers.googleblog.com/en/neon-context-window",
            ),
        )

        val expectedFencedKotlin = """
            val placeholder = "[[source:ID]]"
            val singleBracket = "[source:ID]"
            val unverified = "[[source:missing]]"
            val streamingTail = "[[source:web_"
        """.trimIndent()

        val expectedFencedTilde = """
            # Example prompt instruction:
            Use [[source:ID]] or ``[[source:missing]]`` literally here.
        """.trimIndent()

        val rawMarkdown = """
            Cragside and Neon overview [[source:ID]] [source:ID] [[source:SOURCE_ID]] [[source:<tag>]] [[source:missing]] [source:missing] [source].

            Google highlights fast end-to-end task completion [[source:web_neon_1]] [[source:hallucinated_99]] [[cite:ID]].

            Inline literals `[[source:ID]]`, `[source:ID]`, `[[source:missing]]`, `` `[[source:ID]]` ``, and ```[[source:ID]]``` stay intact.

            | Choose Neon for | Why |
            | --- | --- |
            | Literal `[[source:ID]]` syntax | Unified 1,048,576-token limit [source:web_neon_2] [[source:ID]]. |

            ```kotlin
            $expectedFencedKotlin
            ```

            ~~~md
            $expectedFencedTilde
            ~~~
        """.trimIndent()

        val sanitized = sanitizeUnverifiedSourceTagsOutsideCode(
            content = rawMarkdown,
            citations = citations,
            isStreaming = false,
        )
        val blocks = parseMarkdownBlocks(sanitized)

        // 1. Fenced code blocks are preserved 100% byte-for-byte
        val codeBlocks = blocks.filterIsInstance<MarkdownBlock.CodeBlock>()
        assertEquals(2, codeBlocks.size)
        assertEquals("kotlin", codeBlocks[0].language)
        assertEquals(expectedFencedKotlin, codeBlocks[0].code)
        assertEquals("md", codeBlocks[1].language)
        assertEquals(expectedFencedTilde, codeBlocks[1].code)

        // 2. First prose paragraph has all placeholder/unverified tags stripped with clean punctuation
        val p0 = renderInline((blocks[0] as MarkdownBlock.Paragraph).text, citations)
        assertEquals("Cragside and Neon overview.", p0.text)

        // 3. Second prose paragraph converts verified [[source:web_neon_1]] into clickable domain pill after full stop
        val p1 = renderInline((blocks[1] as MarkdownBlock.Paragraph).text, citations)
        assertFalse(p1.text.contains("[[source:"))
        assertFalse(p1.text.contains("[[cite:"))
        assertFalse(p1.text.contains("hallucinated_99"))
        assertFalse(p1.text.contains(" ."))
        assertTrue("Expected clickable domain pill ai.google.dev in: ${p1.text}", p1.text.contains("ai.google.dev"))
        assertTrue("Pill must sit after full stop in: ${p1.text}", p1.text.indexOf('.') < p1.text.indexOf("ai.google.dev"))
        assertEquals(listOf("https://ai.google.dev/gemini-api/docs/models"), linksIn(p1))

        // 4. Third paragraph preserves every inline code span byte-for-byte
        val p2 = renderInline((blocks[2] as MarkdownBlock.Paragraph).text, citations)
        val codeChipTexts = p2.getStringAnnotations(INLINE_CODE_TAG, 0, p2.length)
            .map { p2.text.substring(it.start, it.end) }
        assertEquals(
            listOf("[[source:ID]]", "[source:ID]", "[[source:missing]]", "`[[source:ID]]`", "[[source:ID]]"),
            codeChipTexts,
        )

        // 5. Table cell 0 keeps inline code `[[source:ID]]` while cell 1 converts [source:web_neon_2] and strips [[source:ID]]
        val table = blocks[3] as MarkdownBlock.Table
        val cell0 = renderInline(table.rows[0][0], citations)
        val cell1 = renderInline(table.rows[0][1], citations)
        assertEquals("Literal [[source:ID]] syntax", cell0.text)
        assertEquals(1, cell0.getStringAnnotations(INLINE_CODE_TAG, 0, cell0.length).size)
        assertFalse(cell1.text.contains("[[source:"))
        assertTrue(cell1.text.contains("1,048,576-token"))
        assertTrue(cell1.text.contains("developers.googleblog.com"))
        assertEquals(listOf("https://developers.googleblog.com/en/neon-context-window"), linksIn(cell1))
    }

    @Test
    fun `groups mixed valid source and cite tags into one clickable domain pill and invokes group callback`() {
        val citations = listOf(
            CitationDto(id = "s1", title = "Alnwick FAQs", locator = "https://www.alnwickcastle.com/faqs"),
            CitationDto(id = "s2", title = "Visit Northumberland", locator = "https://visitnorthumberland.com/alnwick"),
            CitationDto(id = "s3", title = "National Trust", locator = "https://www.nationaltrust.org.uk/cragside"),
        )
        var openedSingleUrl: String? = null
        var openedGroup: List<CitationDto>? = null

        val raw = "Dogs on leads are welcome [[source:s1]], [[source:ID]], [[cite:s2]], [[source:missing]], [[source:s3]]."
        val annotated = buildInlineAnnotatedString(
            text = raw,
            citations = citations,
            primaryColor = Color.Blue,
            codeBg = Color.LightGray,
            citeBg = Color.Cyan,
            onOpenUrl = { openedSingleUrl = it },
            onOpenCitationGroup = { openedGroup = it },
        )

        assertFalse(annotated.text.contains("[[source:"))
        assertFalse(annotated.text.contains("[[cite:"))
        assertFalse(annotated.text.contains("missing"))
        assertFalse(annotated.text.contains(",."))
        assertFalse(annotated.text.contains(" ."))
        assertTrue("Expected grouped pill 'alnwickcastle.com +2' in: ${annotated.text}", annotated.text.contains("alnwickcastle.com +2"))
        assertEquals(1, annotated.getStringAnnotations(INLINE_CITE_TAG, 0, annotated.length).size)

        val link = annotated.getLinkAnnotations(0, annotated.length).single().item as LinkAnnotation.Url
        assertEquals("https://www.alnwickcastle.com/faqs", link.url)
        link.linkInteractionListener?.onClick(link)
        assertNull(openedSingleUrl)
        assertNotNull(openedGroup)
        assertEquals(listOf("s1", "s2", "s3"), openedGroup!!.map { it.id })
    }

    @Test(timeout = 15_000)
    fun `hides streaming partial source and cite tags at every token prefix while preserving streaming code`() {
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [["))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [[sou"))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [[source"))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [[source:ID"))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [[source:web_"))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [[source:web_1]"))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [source"))
        assertEquals("Opening hours confirmed ", stripIncompleteTrailingCitation("Opening hours confirmed [source:ID"))

        // Streaming inside an open code fence or open inline backtick must NOT strip code characters
        val openFence = "```kotlin\nval marker = \"[[source:web_"
        assertEquals(openFence, stripIncompleteTrailingCitation(openFence))
        assertEquals(openFence, sanitizeUnverifiedSourceTagsOutsideCode(openFence, emptyList(), isStreaming = true))

        val openInlineTick = "Keep literal `[[source:web_"
        assertEquals(openInlineTick, stripIncompleteTrailingCitation(openInlineTick))
        assertEquals(openInlineTick, sanitizeUnverifiedSourceTagsOutsideCode(openInlineTick, emptyList(), isStreaming = true))

        val citations = listOf(
            CitationDto(id = "web_real_1", title = "Google AI", locator = "https://ai.google.dev/docs"),
        )
        val fullStream = buildString {
            appendLine("Neon supports 1,048,576-token context [[source:web_real_1]] [[source:ID]] [[source:missing]].")
            appendLine()
            appendLine("Inline `[[source:ID]]` stays visible.")
            appendLine()
            appendLine("```ts")
            appendLine("const raw = '[[source:ID]]';")
            appendLine("```")
        }

        for (prefixEnd in 0..fullStream.length) {
            val prefix = fullStream.substring(0, prefixEnd)
            val sanitized = sanitizeUnverifiedSourceTagsOutsideCode(
                content = prefix,
                citations = citations,
                isStreaming = true,
            )
            val blocks = parseMarkdownBlocks(sanitized)
            for (block in blocks) {
                if (block is MarkdownBlock.Paragraph) {
                    // Outside inline backticks, raw [[source or [[cite syntax must NEVER flicker at any prefix!
                    val (maskedProse, _) = maskInlineCodeSpans(block.text, preserveUnclosedAtEnd = true)
                    assertFalse(
                        "Leaked raw [[source at prefix $prefixEnd: $maskedProse",
                        maskedProse.contains("[[source", ignoreCase = true),
                    )
                    val rendered = renderInline(block.text, citations, isStreaming = true).text
                    if (!block.text.contains('`')) {
                        assertFalse(
                            "Leaked raw [[cite or [[source in rendered prose at prefix $prefixEnd: $rendered",
                            rendered.contains("[[source", ignoreCase = true) || rendered.contains("[[cite", ignoreCase = true),
                        )
                    }
                }
            }
        }
    }

    @Test
    fun `weather and gallery cards parse cleanly on offline reopen and never leak raw JSON on malformed blocks`() {
        val validOfflineReply = """
            Here is tomorrow's outlook for Hexham:

            ```teyrin-weather
            {
              "schemaVersion": 1,
              "location": "Hexham, England",
              "dateLabel": "Tomorrow · Tue 30 Dec",
              "tempRangeC": "5–8°C",
              "summary": "Drizzle · up to 14% rain chance",
              "windSummary": "Wind 18 km/h",
              "bestWindow": "Mostly dry all afternoon",
              "hourly": [
                {"time": "10:00", "tempC": 5.4, "rainPct": 8.2, "icon": "rain", "windKmh": 18.4},
                {"time": "13:00", "tempC": 7.8, "rainPct": 14.0, "icon": "drizzle"}
              ]
            }
            ```

            ```teyrin-gallery
            {
              "title": "Hexham Abbey",
              "images": [
                {"url": "https://upload.wikimedia.org/wikipedia/commons/a/a1/Hexham_Abbey.jpg", "alt": "Hexham Abbey nave"}
              ]
            }
            ```
        """.trimIndent()

        val validBlocks = parseMarkdownBlocks(validOfflineReply)
        val validCodeBlocks = validBlocks.filterIsInstance<MarkdownBlock.CodeBlock>()
        assertEquals(2, validCodeBlocks.size)

        val weatherDecision = resolveRichCardRenderDecision(
            language = validCodeBlocks[0].language,
            code = validCodeBlocks[0].code,
            closed = validCodeBlocks[0].closed,
            isStreaming = false,
        )
        assertTrue(weatherDecision is RichCardRenderDecision.Weather)
        val weather = (weatherDecision as RichCardRenderDecision.Weather).card
        assertEquals("Hexham, England", weather.location)
        assertTrue(weather.summary.startsWith("Mostly dry"))
        assertEquals("cloud", weather.hourly[0].icon)
        assertEquals(18, weather.hourly[0].windKmh)

        val galleryDecision = resolveRichCardRenderDecision(
            language = validCodeBlocks[1].language,
            code = validCodeBlocks[1].code,
            closed = validCodeBlocks[1].closed,
            isStreaming = false,
        )
        assertTrue(galleryDecision is RichCardRenderDecision.Gallery)
        assertEquals(
            "https://upload.wikimedia.org/wikipedia/commons/a/a1/Hexham_Abbey.jpg",
            (galleryDecision as RichCardRenderDecision.Gallery).card.images.single().url,
        )

        // Legacy offline cached gallery block with truncated data:image payload recovers valid Wikimedia URL
        val truncatedLegacyGallery =
            """{"title":"Gibside","images":[{"url":"https://upload.wikimedia.org/gibside.jpg","alt":"Chapel","thumbDataUrl":"data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ_TRUNCATED"""
        val recoveredGallery = parseGalleryCard(truncatedLegacyGallery)
        assertNotNull(recoveredGallery)
        assertEquals("Gibside", recoveredGallery!!.title)
        assertEquals("https://upload.wikimedia.org/gibside.jpg", recoveredGallery.images.single().url)

        // Malformed, truncated, unsafe-host, tilde-fenced, 4-backtick, and extra-token rich card blocks
        // MUST NEVER fall back to StandardCodeBlock or Paragraph (zero raw JSON leaked on offline reopen!).
        val malformedCases = listOf(
            "```teyrin-weather\n{\"location\":\"Hexham\",\"hourly\":[\n```",
            "```teyrin-weather\n{\"location\":\"Hexham\",\"dateLabel\":\"Today\",\"tempRangeC\":\"7°C\",\"summary\":\"Dry\",\"hourly\":[{\"time\":\"10:00\",\"tempC\":NaN,\"rainPct\":10}]}\n```",
            "~~~teyrin-weather\nnot valid json at all\n~~~",
            "````teyrin-gallery\n{\"images\":[{\"url\":\"https://attacker.example/exfil.png\"},{\"url\":\"http://upload.wikimedia.org/insecure.jpg\"}]}\n````",
            "```teyrin-gallery json\n{\"title\":\"Broken\",\"images\":[]}\n```",
            "```teyrin-gallery\n{\"thumbDataUrl\":\"data:image/png;base64,TRUNCATED_WITHOUT_WIKIMEDIA",
            "```teyrin-bars\n{\"items\":[{\"label\":\"A\",\"value\":\"£10\",\"ratio\":NaN}]}\n```",
            "```teyrin-generated-image\n{\"fileName\":\"../../etc/passwd\"}\n```",
        )

        for (malformed in malformedCases) {
            val parsedBlocks = parseMarkdownBlocks(malformed)
            assertEquals("Expected single CodeBlock for:\n$malformed", 1, parsedBlocks.size)
            assertFalse("Must never leak raw JSON as Paragraph:\n$malformed", parsedBlocks.any { it is MarkdownBlock.Paragraph })
            val block = parsedBlocks.single() as MarkdownBlock.CodeBlock

            val offlineDecision = resolveRichCardRenderDecision(
                language = block.language,
                code = block.code,
                closed = block.closed,
                isStreaming = false,
            )
            assertTrue(
                "Offline reopen must hide invalid rich card (never StandardCodeBlock raw JSON), got $offlineDecision for:\n$malformed",
                offlineDecision is RichCardRenderDecision.HiddenInvalidRichCard,
            )

            val streamingDecision = resolveRichCardRenderDecision(
                language = block.language,
                code = block.code,
                closed = block.closed,
                isStreaming = true,
            )
            assertTrue(
                "Live streaming must show calm placeholder (never raw JSON), got $streamingDecision for:\n$malformed",
                streamingDecision is RichCardRenderDecision.StreamingPlaceholder,
            )
        }

        // Standard non-rich-card JSON fence still renders as StandardCodeBlock byte-for-byte
        val normalJsonBlock = parseMarkdownBlocks("```json\n{\"tag\":\"[[source:ID]]\"}\n```").single() as MarkdownBlock.CodeBlock
        val normalDecision = resolveRichCardRenderDecision(normalJsonBlock.language, normalJsonBlock.code, normalJsonBlock.closed, isStreaming = false)
        assertEquals(
            RichCardRenderDecision.StandardCodeBlock("json", "{\"tag\":\"[[source:ID]]\"}"),
            normalDecision,
        )
    }

    private fun renderInline(
        text: String,
        citations: List<CitationDto> = emptyList(),
        isStreaming: Boolean = false,
    ): AnnotatedString = buildInlineAnnotatedString(
        text = text,
        citations = citations,
        primaryColor = Color.Blue,
        codeBg = Color.LightGray,
        citeBg = Color.Cyan,
        isStreaming = isStreaming,
    )

    private fun linksIn(text: AnnotatedString): List<String> =
        text.getLinkAnnotations(0, text.length).map { (it.item as LinkAnnotation.Url).url }
}
