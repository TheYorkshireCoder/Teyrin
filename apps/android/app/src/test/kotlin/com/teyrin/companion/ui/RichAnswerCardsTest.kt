package com.teyrin.companion.ui

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.WaterDrop
import com.teyrin.companion.data.ToolStepDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
    fun computesEditorialBentoLayoutAndOverflowBadgeCount() {
        val single = computeGalleryBentoLayout(1)
        assertEquals(GalleryBentoMode.SINGLE, single.mode)
        assertEquals(0, single.overflowCount)

        val twoUp = computeGalleryBentoLayout(2)
        assertEquals(GalleryBentoMode.TWO_UP, twoUp.mode)
        assertEquals(0, twoUp.overflowCount)

        val threeBento = computeGalleryBentoLayout(3)
        assertEquals(GalleryBentoMode.EDITORIAL_BENTO, threeBento.mode)
        assertEquals(3, threeBento.visibleCount)
        assertEquals(0, threeBento.overflowCount)

        val fiveBento = computeGalleryBentoLayout(5)
        assertEquals(GalleryBentoMode.EDITORIAL_BENTO, fiveBento.mode)
        assertEquals(3, fiveBento.visibleCount)
        assertEquals(2, fiveBento.overflowCount)
    }

    @Test
    fun parsesGalleryCardWithFiveWikimediaPhotosForOverflowBadge() {
        val raw = """
            {
              "schemaVersion": 1,
              "title": "Alnwick Castle",
              "images": [
                {"url": "https://upload.wikimedia.org/1.jpg", "alt": "Hero"},
                {"url": "https://upload.wikimedia.org/2.jpg", "alt": "Gardens"},
                {"url": "https://upload.wikimedia.org/3.jpg", "alt": "Courtyard"},
                {"url": "https://upload.wikimedia.org/4.jpg", "alt": "Gatehouse"},
                {"url": "https://upload.wikimedia.org/5.jpg", "alt": "Tower"}
              ]
            }
        """.trimIndent()
        val card = parseGalleryCard(raw)
        assertNotNull(card)
        assertEquals(5, card!!.images.size)
        assertEquals(2, computeGalleryBentoLayout(card.images.size).overflowCount)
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

    @Test
    fun normalizesSub20PercentRainWeatherCardToCloudIconAndMostlyDryHeading() {
        val raw = """
            {
              "schemaVersion": 1,
              "location": "Alnwick, England",
              "dateLabel": "Tomorrow · Tue 29 Dec",
              "tempRangeC": "6–9°C",
              "summary": "Rain · up to 11% rain chance",
              "bestWindow": "Mostly dry through the day",
              "hourly": [
                {"time": "09:00", "tempC": 6, "rainPct": 0, "icon": "rain"},
                {"time": "11:00", "tempC": 8, "rainPct": 11, "icon": "drizzle"},
                {"time": "13:00", "tempC": 9, "rainPct": 5, "icon": "partly_cloudy"}
              ]
            }
        """.trimIndent()

        val card = parseWeatherCard(raw)
        assertNotNull(card)
        assertTrue("Heading must lead with Mostly dry, got: ${card!!.summary}", card.summary.startsWith("Mostly dry"))
        assertFalse("Heading must not contradict with 'Rain ·'", card.summary.contains("Rain ·"))
        assertEquals("cloud", card.hourly[0].icon)
        assertEquals("cloud", card.hourly[1].icon)
        assertEquals("partly_cloudy", card.hourly[2].icon)
        assertNotEquals(Icons.Rounded.WaterDrop, weatherIconFor("rain", rainPct = 0))
        assertNotEquals(Icons.Rounded.WaterDrop, weatherIconFor("drizzle", rainPct = 11))
        assertEquals(Icons.Rounded.Cloud, weatherIconFor("rain", rainPct = 0))
        assertEquals(Icons.Rounded.Cloud, weatherIconFor("drizzle", rainPct = 11))
        // Positive control: >= 20% rain still renders a raindrop icon
        assertEquals(Icons.Rounded.WaterDrop, weatherIconFor("rain", rainPct = 49))
    }
}
