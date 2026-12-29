package com.teyrin.companion.ui

import com.teyrin.companion.data.ToolStepDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class RichAnswerCardsTest {
    @Test
    fun parsesWeatherCardWithBestWindowAndHourlySlots() {
        val raw = """
            {
              "schemaVersion": 1,
              "location": "Hexham, England",
              "dateLabel": "Tomorrow · Tue 29 Dec",
              "tempRangeC": "7–8°C",
              "summary": "Cloudy and windy · up to 53% rain chance",
              "windSummary": "Wind 22–28 km/h · feels like 4°C",
              "bestWindow": "Best window: 10am–1pm",
              "hourly": [
                {"time": "10:00", "tempC": 7, "rainPct": 20, "icon": "cloud"},
                {"time": "13:00", "tempC": 8, "rainPct": 49, "icon": "rain"}
              ]
            }
        """.trimIndent()

        val card = parseWeatherCard(raw)
        assertNotNull(card)
        assertEquals("Hexham, England", card!!.location)
        assertEquals("Best window: 10am–1pm", card.bestWindow)
        assertEquals(2, card.hourly.size)
        assertEquals("10am", formatWeatherHourShort(card.hourly[0].time))
        assertEquals("1pm", formatWeatherHourShort(card.hourly[1].time))
    }

    @Test
    fun rejectsMalformedOrPartialWeatherJsonForStreamingPlaceholder() {
        assertNull(parseWeatherCard("""{"dateLabel":"Tomorrow","hourly":["""))
    }

    @Test
    fun parsesGalleryCardAndRejectsNonWikimediaAndInsecureUrls() {
        val raw = """
            {
              "schemaVersion": 1,
              "title": "Gibside",
              "images": [
                {"url": "https://upload.wikimedia.org/a.jpg", "alt": "Gibside avenue", "sourceUrl": "https://en.wikipedia.org/wiki/Gibside"},
                {"url": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b2/Gibside.jpg/500px-Gibside.jpg", "alt": "Gibside chapel"},
                {"url": "https://attacker.example/p.png?d=secret", "alt": "Exfil attempt"},
                {"url": "http://insecure.example.com/b.jpg", "alt": "Bad scheme"}
              ]
            }
        """.trimIndent()

        val card = parseGalleryCard(raw)
        assertNotNull(card)
        assertEquals("Gibside", card!!.title)
        assertEquals(2, card.images.size)
        assertEquals("https://upload.wikimedia.org/a.jpg", card.images[0].url)
        assertEquals("https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b2/Gibside.jpg/500px-Gibside.jpg", card.images[1].url)
    }

    @Test
    fun parsesBarsComparisonCard() {
        val raw = """
            {
              "schemaVersion": 1,
              "title": "What I'd be prepared to pay",
              "caption": "Target prices, not current offers.",
              "items": [
                {"label": "Fair", "value": "£850", "ratio": 0.74, "tone": "amber"},
                {"label": "Excellent", "value": "£1,000", "ratio": 0.87, "tone": "green"}
              ]
            }
        """.trimIndent()

        val card = parseBarsCard(raw)
        assertNotNull(card)
        assertEquals("What I'd be prepared to pay", card!!.title)
        assertEquals(2, card.items.size)
        assertEquals("£850", card.items[0].value)
    }

    @Test
    fun summarizesWeatherStepNaturally() {
        val summary = summarizeActivity(
            listOf(
                ToolStepDto(id = "1", name = "weather.forecast", label = "Checking weather", status = "completed"),
                ToolStepDto(id = "2", name = "web.search", label = "Searching web", status = "completed"),
            ),
        )
        assertEquals("Checked the weather, searched the web", summary)
    }
}
