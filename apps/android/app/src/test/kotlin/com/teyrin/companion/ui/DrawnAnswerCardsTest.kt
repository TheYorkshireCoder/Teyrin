package com.teyrin.companion.ui

import com.teyrin.companion.data.ChatMessageDto
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DrawnAnswerCardsTest {
    @Test
    fun readsAChartAndLeavesGapsAsGaps() {
        val card = parseChartCard(
            """{"type":"line","title":"Rent","unit":"£","labels":["2023","2024","2025"],
              "series":[{"name":"Mine","values":[900,null,"950"]},{"values":[1,2,3]},{"name":"Empty","values":[]}]}""",
        )!!
        assertTrue(card.isLine)
        assertEquals(listOf("Mine", "Series 2"), card.series.map { it.name })
        assertEquals(listOf(900.0, null, null), card.series[0].values)
        assertNull(parseChartCard("""{"labels":["One"],"series":[{"name":"A","values":[1]}]}"""))
        assertNull(parseChartCard("""{"labels":["a","b"],"series":[{"na"""))
    }

    @Test
    fun chartNumbersReadLikeTheDesktops() {
        assertEquals("£1,250", formatChartValue(1250.0, "£"))
        assertEquals("£0.50", formatChartValue(0.5, "£"))
        assertEquals("−3%", formatChartValue(-3.0, "%"))
        assertEquals("12 kWh", formatChartValue(12.0, "kWh"))
        assertEquals("£25K", formatChartValue(25_000.0, "£", compact = true))
        assertEquals("1.5M", formatChartValue(1_500_000.0, "people", compact = true))
    }

    @Test
    fun gridlinesCoverTheDataAndBarsStartAtZero() {
        assertEquals(listOf(0.0, 250.0, 500.0, 750.0, 1000.0), chartTicks(900.0, 950.0, fromZero = true))
        for ((low, high) in listOf(900.0 to 950.0, -4.0 to 7.0, 5.0 to 5.0, 0.0 to 0.0, 0.01 to 0.02)) {
            val ticks = chartTicks(low, high, fromZero = false)
            assertTrue("$low to $high gave $ticks", ticks.first() <= low && ticks.last() >= high)
            assertTrue(ticks.size in 2..8)
        }
        assertEquals(1, chartLabelStep(4, widestLabel = 40f, width = 600f))
        assertEquals(3, chartLabelStep(24, widestLabel = 40f, width = 500f))
        assertEquals(1, chartLabelStep(1, widestLabel = 4000f, width = 100f))
    }

    @Test
    fun productCardsOnlyLinkOnceTheComputerHasCheckedThem() {
        val items = """"items":[{"title":"Kettle","price":"£30","badge":"In stock","points":["Quiet"],"url":"https://www.shop.example/k"},
            {"title":"Bad link","url":"javascript:alert(1)"},{"price":"£1"}]"""
        val checked = parseProductCards("""{"schemaVersion":1,"title":"Picks",$items}""", trustedMedia = true)!!
        assertEquals(listOf("Kettle", "Bad link"), checked.items.map { it.title })
        assertEquals("https://www.shop.example/k", checked.items[0].url)
        assertNull(checked.items[1].url)
        assertNull(parseProductCards("""{$items}""")!!.items[0].url)
        assertNull(parseProductCards("""{"items":[]}"""))
    }

    @Test
    fun generalCollectionsKeepDetailsAndOnlyCheckedWikimediaPhotos() {
        val card = parseProductCards(
            """{"schemaVersion":1,"kind":"collection","title":"Sweet snacks","items":[
                {"title":"Apple slices","subtitle":"Fresh and crunchy","details":["Ingredients: apple","Method: slice"],
                 "image":{"url":"https://upload.wikimedia.org/fruit.png","alt":"Apple slices","attribution":"Wikimedia Commons","query":"apple slices"}},
                {"title":"Injected","image":{"url":"https://attacker.example/tracking.png"}}
            ]}""",
            trustedMedia = true,
        )!!
        assertEquals("collection", card.kind)
        assertEquals(listOf("Ingredients: apple", "Method: slice"), card.items[0].details)
        assertEquals("https://upload.wikimedia.org/fruit.png", card.items[0].image?.url)
        assertEquals("apple slices", card.items[0].image?.query)
        assertNull(card.items[1].image)
        val unchecked = parseProductCards(
            """{"items":[{"title":"Apple","image":{"url":"https://upload.wikimedia.org/fruit.png"}}]}""",
        )!!
        assertNull(unchecked.items[0].image)
    }

    @Test
    fun servingCalculatorScalesExactQuantitiesAndClampsInput() {
        val card = parseProductCards(
            """{"kind":"collection","calculator":{"base":4,"label":"Servings","min":1,"max":12,"step":1,"value":4},"items":[
                {"title":"Flour","amount":200,"unit":"g"},{"title":"Milk","amount":0.3,"unit":"l"}
            ]}""",
        )!!
        val calculator = card.calculator!!
        assertEquals(300.0, scaleAnswerCardAmount(200.0, calculator, 6), 0.0001)
        assertEquals(0.45, scaleAnswerCardAmount(0.3, calculator, 6), 0.0001)
        assertEquals(600.0, scaleAnswerCardAmount(200.0, calculator, 999), 0.0001)
        assertEquals("0.45", formatAnswerCardAmount(0.45))
        assertEquals("g", card.items[0].unit)
        assertNull(parseProductCards("""{"kind":"collection","calculator":{"base":0,"min":1,"max":12,"step":1,"value":4},"items":[{"title":"Flour"}]}""")!!.calculator)
    }

    @Test
    fun placesOpenInTheMapsAppWithTheirName() {
        val card = parseMapCard(
            """{"title":"Whitby","places":[{"name":"Abbey & steps","lat":54.4883,"lon":-0.6076},{"name":"Nowhere","lat":120,"lon":0},{"name":"No spot"}]}""",
        )!!
        assertEquals(1, card.places.size)
        assertEquals(
            "geo:54.488300,-0.607600?q=54.488300,-0.607600(Abbey%20%26%20steps)",
            mapPlaceUri(card.places[0]),
        )
        assertNull(parseMapCard("""{"places":[]}"""))
    }

    @Test
    fun drawnBlocksAreRecognisedAndBrokenOnesNeverShowAsCode() {
        val chart = """{"labels":["a","b"],"series":[{"name":"A","values":[1,2]}]}"""
        assertTrue(resolveRichCardRenderDecision("teyrin-chart", chart) is RichCardRenderDecision.Chart)
        assertTrue(
            resolveRichCardRenderDecision("teyrin-cards", """{"items":[{"title":"A"}]}""") is RichCardRenderDecision.Products,
        )
        assertTrue(
            resolveRichCardRenderDecision("teyrin-map", """{"places":[{"name":"A","lat":1,"lon":2}]}""") is RichCardRenderDecision.Places,
        )
        for (kind in listOf("teyrin-chart", "teyrin-cards", "teyrin-map")) {
            assertEquals(RichCardRenderDecision.HiddenInvalidRichCard(kind), resolveRichCardRenderDecision(kind, "{"))
            assertEquals(
                RichCardRenderDecision.StreamingPlaceholder(kind),
                resolveRichCardRenderDecision(kind, "{", closed = false, isStreaming = true),
            )
        }
    }

    @Test
    fun aMessageKeepsBothTheWordsAndTheDrawing() {
        val json = Json { ignoreUnknownKeys = true }
        val message = ChatMessageDto("a", "assistant", "Words", "2026-12-31T10:00:00Z", richContent = "Drawn")
        assertEquals(message, json.decodeFromString<ChatMessageDto>(json.encodeToString(message)))
        val older = """{"id":"a","role":"assistant","content":"Words","createdAt":"2026-12-31T10:00:00Z"}"""
        assertNotNull(json.decodeFromString<ChatMessageDto>(older))
        assertNull(json.decodeFromString<ChatMessageDto>(older).richContent)
    }
}
