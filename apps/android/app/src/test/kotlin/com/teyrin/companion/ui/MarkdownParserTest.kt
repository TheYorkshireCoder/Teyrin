package com.teyrin.companion.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import com.teyrin.companion.data.CitationDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownParserTest {

    @Test
    fun `parses headings, paragraphs, lists, quotes, dividers, tables, and fenced code blocks`() {
        val md = """
            # Daily Summary

            Here is **important** news.

            - First item
            - Second item

            ---

            | Event | Time |
            | --- | --- |
            | Market | 10:00 |

            > Note from Teyrin

            ```kotlin
            fun greet() = "hi"
            ```
        """.trimIndent()

        val blocks = parseMarkdownBlocks(md)
        assertEquals(7, blocks.size)
        assertTrue(blocks[0] is MarkdownBlock.Heading)
        assertEquals("Daily Summary", (blocks[0] as MarkdownBlock.Heading).text)
        assertTrue(blocks[1] is MarkdownBlock.Paragraph)
        assertTrue(blocks[2] is MarkdownBlock.BulletList)
        assertEquals(listOf("First item", "Second item"), (blocks[2] as MarkdownBlock.BulletList).items)
        assertTrue(blocks[3] is MarkdownBlock.Divider)
        val table = blocks[4] as MarkdownBlock.Table
        assertEquals(listOf("Event", "Time"), table.headers)
        assertEquals(listOf(listOf("Market", "10:00")), table.rows)
        assertTrue(blocks[5] is MarkdownBlock.Quote)
        val code = blocks[6] as MarkdownBlock.CodeBlock
        assertEquals("kotlin", code.language)
        assertEquals("""fun greet() = "hi"""", code.code)
    }

    @Test
    fun `resolves inline citation tags into calm domain pills without leaking raw ids`() {
        val citations = listOf(
            CitationDto(
                id = "web_abc123",
                title = "London Christmas Market",
                locator = "https://www.example.com/market",
            ),
        )
        val raw = "Market runs Saturday[[cite:web_abc123]] and Sunday[[cite:web_unknown99]]."
        val annotated = buildInlineAnnotatedString(
            text = raw,
            citations = citations,
            primaryColor = Color.Blue,
            codeBg = Color.LightGray,
            citeBg = Color.Cyan,
        )
        val rendered = annotated.text
        assertFalse(rendered.contains("[[cite:"))
        assertFalse(rendered.contains("web_abc123"))
        assertFalse(rendered.contains("web_unknown99"))
        assertTrue(rendered.contains("example.com"))
        assertFalse(rendered.contains("[1]"))
        assertFalse(rendered.contains("[source]"))
        assertFalse(rendered.contains(" ."))
        assertEquals(listOf("https://www.example.com/market"), linksIn(annotated))
    }

    @Test
    fun `collapses adjacent citations into one calm domain pill placed cleanly after punctuation`() {
        val citations = listOf(
            CitationDto(id = "c9", title = "Alnwick Castle Dogs", locator = "https://www.alnwickcastle.com/faqs"),
            CitationDto(id = "c10", title = "Alnwick Castle Visit", locator = "https://alnwickcastle.com/visit"),
            CitationDto(id = "c11", title = "Visit Northumberland", locator = "https://visitnorthumberland.com/alnwick"),
            CitationDto(id = "c12", title = "National Trust", locator = "https://www.nationaltrust.org.uk/gibside"),
        )
        val raw = "Dogs are welcome in the grounds [[cite:c9]] [[cite:c10]] [[cite:c11]] [[cite:c12]]."
        val annotated = buildInlineAnnotatedString(
            text = raw,
            citations = citations,
            primaryColor = Color.Blue,
            codeBg = Color.LightGray,
            citeBg = Color.Cyan,
        )
        val rendered = annotated.text
        assertTrue("Expected grouped pill 'alnwickcastle.com +3' in: $rendered", rendered.contains("alnwickcastle.com +3"))
        assertTrue("Expected pill placed AFTER full stop in: $rendered", rendered.indexOf('.') < rendered.indexOf("alnwickcastle.com +3"))
        assertFalse("Must not leave stray space before full stop: $rendered", rendered.contains(" ."))
        assertEquals(1, annotated.getStringAnnotations(INLINE_CITE_TAG, 0, annotated.length).size)
    }

    @Test
    fun `two-column tables fit inside viewport width and three-plus column tables use stacked cards`() {
        val twoColWidths = computeCompactTableColumnWidthsDp(
            naturalWidthsDp = listOf(180f, 260f),
            availableWidthDp = 320f,
            gapDp = 14f,
        )
        assertEquals(2, twoColWidths.size)
        val total = twoColWidths.sum() + 14f
        assertTrue("2-column table total width ($total) must fit within available 320dp", total <= 320.01f)
        assertTrue("Neither column may collapse below 80dp", twoColWidths.all { it >= 80f })
        assertFalse(shouldRenderTableAsStackedCards(2))
        assertTrue(shouldRenderTableAsStackedCards(3))
        assertTrue(shouldRenderTableAsStackedCards(5))
    }

    private fun linksIn(text: AnnotatedString): List<String> =
        text.getLinkAnnotations(0, text.length).map { (it.item as LinkAnnotation.Url).url }

    private fun inline(text: String): AnnotatedString = buildInlineAnnotatedString(
        text = text,
        citations = emptyList(),
        primaryColor = Color.Blue,
        codeBg = Color.LightGray,
        citeBg = Color.Cyan,
    )

    /** These once looped forever and froze the app, including on a lone # part-way through a stream. */
    @Test(timeout = 5_000)
    fun `hash lines that are not simple headings always finish parsing`() {
        for (line in listOf("#", "##", "#tag", "#### Small", "###### Smallest", "####### Seven", "# ", "#!shebang")) {
            assertTrue(line, parseMarkdownBlocks("Intro\n\n$line\ntext").isNotEmpty())
            parseMarkdownBlocks(line)
        }
        val small = parseMarkdownBlocks("#### Small").single() as MarkdownBlock.Heading
        assertEquals("Small", small.text)
        assertEquals(4, small.level)
    }

    @Test(timeout = 20_000)
    fun `every prefix of a streamed reply parses`() {
        val reply = "## Plan\n\n1. One\n   - a\n\n2. Two **bold `x`**\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n" +
            "> quote\n\n```kt\n# not a heading\n```\n#### End [link](https://a.example) ~~old~~ [[cite:x]]"
        for (end in 0..reply.length) {
            val part = reply.substring(0, end)
            parseMarkdownBlocks(part)
            inline(part)
        }
    }

    @Test
    fun `bare HTML br tags become newlines while inline code and unsafe HTML stay literal`() {
        for (tag in listOf("<br>", "<br/>", "<br />", "<BR />")) {
            val annotated = inline("Café pizza.$tag New Garden Tap")
            assertEquals("Café pizza.\nNew Garden Tap", annotated.text)
        }
        val inCode = inline("Use `<br>` for breaks.")
        assertEquals("Use <br> for breaks.", inCode.text)
        assertFalse(inCode.text.contains('\n'))

        for (unsafe in listOf("<script>alert(1)</script>", "<br onclick=\"x\">")) {
            val annotated = inline("Safe $unsafe text")
            assertEquals("Safe $unsafe text", annotated.text)
        }
    }

    @Test
    fun `streaming text smoother glides smoothly and snaps tags and rich cards atomically`() {
        val burst = "a".repeat(300)
        val afterOneFrame = advanceSmoothedStreamLength(0, burst, 16L)
        assertTrue("Expected incremental step, got $afterOneFrame", afterOneFrame in 10..60)
        assertTrue(afterOneFrame < burst.length)

        // Never splits a UTF-16 surrogate pair.
        val emoji = "Hi 😀 there"
        for (cur in 0 until emoji.length) {
            val next = advanceSmoothedStreamLength(cur, emoji, 16L)
            if (next in 1 until emoji.length) {
                assertFalse("Split surrogate at $next", Character.isHighSurrogate(emoji[next - 1]))
            }
        }

        // Complete citation tag reveals atomically.
        val cited = "Open today [[cite:web_12345]] until 4pm."
        val snapCite = advanceSmoothedStreamLength(0, cited, 16L)
        if (snapCite > cited.indexOf("[[cite:")) {
            assertTrue("Must jump past closing ]], got $snapCite", snapCite >= cited.indexOf("]]") + 2)
        }

        // Incomplete trailing citation tag holds before [[cite:.
        val partialCite = "Open today [[cite:web_12"
        val held = advanceSmoothedStreamLength(10, partialCite, 50L)
        assertEquals(partialCite.indexOf("[["), held)

        // Complete rich-card fence reveals atomically.
        val withCard = "Intro.\n```teyrin-weather\n{\"location\":\"Gateshead\"}\n```\nAfter."
        val cardStart = withCard.indexOf("```teyrin-weather")
        val cardEnd = withCard.indexOf("```\n") + 4
        val stepped = advanceSmoothedStreamLength(cardStart, withCard, 16L)
        assertEquals(cardEnd, stepped)
    }

    @Test
    fun `width-aware tables keep short three-column quote tables side-by-side and right-align amounts`() {
        assertFalse(
            shouldStackTableForWidth(
                naturalWidthsDp = listOf(60f, 70f, 65f),
                availableWidthDp = 320f,
                gapDp = 14f,
                maxCellChars = 8,
            ),
        )
        assertTrue(
            shouldStackTableForWidth(
                naturalWidthsDp = listOf(120f, 180f, 140f),
                availableWidthDp = 320f,
                gapDp = 14f,
                maxCellChars = 24,
            ),
        )
        assertTrue(
            shouldStackTableForWidth(
                naturalWidthsDp = listOf(60f, 70f, 65f),
                availableWidthDp = 320f,
                gapDp = 14f,
                maxCellChars = 60,
            ),
        )
        val rows = listOf(
            listOf("B", "£995", "Best"),
            listOf("A", "£1,008", "+£13"),
            listOf("C", "£1,010", "+£15"),
        )
        assertFalse(isRightAlignedTableColumn(rows, 0))
        assertTrue(isRightAlignedTableColumn(rows, 1))
        assertTrue(isRightAlignedTableColumn(rows, 2))
    }

    @Test
    fun `numbered lists keep their numbers across blank lines and nesting`() {
        val list = parseMarkdownBlocks("1. One\n   - detail\n\n2. Two\n\n3. Three").single() as MarkdownBlock.BulletList
        assertEquals(listOf("One", "detail", "Two", "Three"), list.items)
        assertEquals(listOf(0, 1, 0, 0), list.entries.map { it.depth })
        assertEquals(listOf("1.", "2.", "3."), list.entries.filter { it.depth == 0 }.map { it.marker })
    }

    @Test
    fun `inline styles nest and plain asterisks stay as written`() {
        assertEquals("Run build now", inline("Run **`build`** now").text)
        assertEquals("2 * 3 * 4", inline("2 * 3 * 4").text)
    }

    @Test
    fun `only web links are tappable`() {
        assertEquals(listOf("https://example.com"), linksIn(inline("[site](https://example.com)")))
        for (target in listOf("javascript:alert(1)", "file:///etc/passwd", "intent://x", "teyrin-pair://x")) {
            assertTrue(target, linksIn(inline("[site]($target)")).isEmpty())
        }
    }
}
