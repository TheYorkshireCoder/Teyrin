package com.teyrin.companion.data

import java.nio.charset.StandardCharsets
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.zip.ZipInputStream
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RetryAttachmentsAndCitationsTest {
    @Test
    fun citationsPersistClaimAndSurviveMarkdownDocxAndPdfExport() {
        val cite = CitationDto(
            id = "web_1",
            title = "Gibside Visitor Info",
            locator = "https://www.nationaltrust.org.uk/visit/north-east/gibside",
            claim = "Dogs are welcome on short leads across the grounds.",
        )
        val decoded = Json.decodeFromString<CitationDto>(Json.encodeToString(cite))
        assertEquals(cite, decoded)

        val md = String(
            MobileDocumentExporter.exportMarkdownBytes(
                "Dogs are welcome [[cite:web_1]]. Cafe indoor seating is [[cite:missing_1]].",
                listOf(cite),
            ),
            StandardCharsets.UTF_8,
        )
        assertTrue(md.contains("Dogs are welcome [1]."))
        assertTrue(md.contains("[unverified]"))
        assertTrue(md.contains("### Sources"))
        assertTrue(md.contains("https://www.nationaltrust.org.uk/visit/north-east/gibside"))
        assertTrue(md.contains("Dogs are welcome on short leads across the grounds."))

        val docxBytes = MobileDocumentExporter.exportDocxBytes(
            "# Gibside Summary\n\nDogs are welcome [[cite:web_1]]. Cafe indoor seating is [[cite:missing_1]].",
            "Gibside Summary",
            listOf(cite),
        )
        val docxXml = ZipInputStream(docxBytes.inputStream()).use { zis ->
            var text = ""
            while (true) {
                val entry = zis.nextEntry ?: break
                if (entry.name == "word/document.xml") {
                    text = String(zis.readBytes(), StandardCharsets.UTF_8)
                    break
                }
            }
            text
        }
        assertTrue(docxXml.contains("https://www.nationaltrust.org.uk/visit/north-east/gibside"))
        assertTrue(docxXml.contains("[unverified]"))

        val pdfBytes = MobileDocumentExporter.exportPdfBytes(
            "# Gibside Summary\n\nDogs are welcome [[cite:web_1]]. Cafe indoor seating is [[cite:missing_1]].",
            "Gibside Summary",
            listOf(cite),
        )
        val pdfText = String(pdfBytes, StandardCharsets.ISO_8859_1)
        assertTrue(pdfText.startsWith("%PDF-1.4"))
        assertTrue(pdfText.contains("gibside"))
        assertFalse(pdfText.contains("[[cite:web_1]]"))
        assertTrue(pdfText.contains("[unverified]"))
    }

    @Test
    fun followUpHistoryStripsWeatherAndGalleryCardsAndTracksPriorKeys() {
        val weatherMsg = ChatMessageDto(
            id = "a1",
            role = "assistant",
            createdAt = "2026-12-30T08:18:00Z",
            content = "```teyrin-weather\n{\"location\":\"Consett, United Kingdom\",\"dateLabel\":\"Today\"}\n```\n\n```teyrin-gallery\n{\"title\":\"Hexham\",\"images\":[]}\n```\n\nCool and dry today.",
        )
        val historyText = MobileCloudResearch.stripRichCardsForModelHistory(weatherMsg.content)
        assertFalse(historyText.contains("```teyrin-weather"))
        assertFalse(historyText.contains("```teyrin-gallery"))
        assertTrue(historyText.contains("already shown above"))
        assertTrue(historyText.contains("Cool and dry today."))

        val priorWeather = MobileCloudResearch.extractPriorWeatherKeys(listOf(weatherMsg))
        assertTrue(MobileCloudResearch.normalizeWeatherKey("Consett, United Kingdom", "Today") in priorWeather)

        val priorGalleries = MobileCloudResearch.extractPriorGallerySubjects(listOf(weatherMsg))
        assertTrue(MobileCloudResearch.normalizeGallerySubjectKey("Hexham") in priorGalleries)

        val cleanedEcho = MobileCloudResearch.stripRichCardFencesForReply(
            "```teyrin-weather\n{\"location\":\"Consett\",\"dateLabel\":\"Today\"}\n```\n\nTry Hexham Abbey.",
        )
        assertEquals("Try Hexham Abbey.", cleanedEcho)
    }

    @Test
    fun geocodingPrefersUkOverUsAndMapsNorthumberland() {
        assertEquals(
            "GB",
            OkHttpDirectAiClient.inferPreferredCountryCode(
                locationQuery = "Northumberland",
                approxLat = 54.85,
                approxLon = -1.84,
                localeCountry = "US",
                timeZoneId = "UTC",
            ),
        )
        assertEquals(
            "GB",
            OkHttpDirectAiClient.inferPreferredCountryCode(
                locationQuery = "Northumberland",
                approxLat = null,
                approxLon = null,
                localeCountry = "GB",
                timeZoneId = "Europe/London",
            ),
        )
        assertEquals(
            "Alnwick" to "Northumberland, United Kingdom",
            OkHttpDirectAiClient.resolveUkWeatherFallback("Northumberland", "GB"),
        )
        assertEquals(
            "Alnwick" to "Northumberland, United Kingdom",
            OkHttpDirectAiClient.resolveUkWeatherFallback("Northumberland, UK", "GB"),
        )

        val us = buildJsonObject {
            put("name", "Northumberland")
            put("country", "United States")
            put("country_code", "US")
            put("latitude", 40.89)
            put("longitude", -76.79)
            put("population", 4000)
        }
        val gb = buildJsonObject {
            put("name", "Northumberland")
            put("country", "United Kingdom")
            put("country_code", "GB")
            put("latitude", 55.41)
            put("longitude", -1.70)
            put("population", 9000)
        }
        val chosen = OkHttpDirectAiClient.selectBestGeocodeResult(listOf(us, gb), "GB", 54.85, -1.84)
        assertEquals("GB", chosen?.get("country_code")?.jsonPrimitive?.content)
    }

    @Test
    fun aFamousCityWinsOverASmallNamesakeAtHomeUnlessTheCountryIsNamed() {
        fun town(country: String, people: Int) = buildJsonObject {
            put("country_code", country)
            put("population", people)
        }
        val paris = listOf(town("FR", 2_138_000), town("US", 24_000))
        fun pick(towns: List<JsonObject>, home: String, stated: Boolean) =
            OkHttpDirectAiClient.selectBestGeocodeResult(towns, home, null, null, stated)?.get("country_code")?.jsonPrimitive?.content
        assertEquals("FR", pick(paris, "US", stated = false))
        assertEquals("US", pick(paris, "US", stated = true))
        assertEquals("GB", pick(listOf(town("AU", 322_000), town("GB", 192_000)), "GB", stated = false))
    }

    @Test
    fun theModelIsToldAboutChosenCurrencyAndDates() {
        val plain = CompanionPreferences(unitSystem = "uk")
        assertEquals("Preferred units: UK (°C, mph, miles).", RegionalFormatting.buildUnitsPromptHint(plain))
        assertEquals(
            "Preferred units: UK (°C, mph, miles). Preferred currency: GBP. Write dates in the style 30 Dec.",
            RegionalFormatting.buildUnitsPromptHint(plain.copy(currencyDisplay = "GBP", dateFormat = "dmy")),
        )
    }

    @Test
    fun localDateGroundingUsesExactWednesdayAndWinterSeason() {
        val frozen = ZonedDateTime.of(2026, 12, 30, 8, 18, 0, 0, ZoneId.of("Europe/London"))
        val line = MobileCloudResearch.buildLocalDateGroundingLine(frozen)
        assertTrue(line.contains("Today is Wednesday, 30 December 2026."))
        assertTrue(line.contains("Tomorrow is Thursday, 31 December 2026."))
        assertTrue(line.contains("Current season: winter (December)."))
    }

    @Test
    fun parseComputerModelValueSplitsDirectRoutesSafely() {
        val computerWithTeyrin = listOf(
            ModelOptionDto(
                value = "teyrin|nemotron-3.5-lightning-free",
                routeId = "teyrin",
                modelId = "nemotron-3.5-lightning-free",
                label = "Nemotron Free",
                provider = "Teyrin",
                local = false,
            ),
            ModelOptionDto(
                value = "openrouter|mistralai/mistral-5-flash",
                routeId = "openrouter",
                modelId = "mistralai/mistral-5-flash",
                label = "Mistral 5 Flash",
                provider = "OpenRouter",
                local = false,
            ),
        )
        val computerOpenAiOnly = listOf(
            ModelOptionDto(
                value = "openai|gpt-5",
                routeId = "openai",
                modelId = "gpt-5",
                label = "GPT-5",
                provider = "OpenAI",
                local = false,
            ),
        )
        assertEquals(
            "teyrin" to "nemotron-3.5-lightning-free",
            parseComputerModelValue("direct:teyrin:nemotron-3.5-lightning-free", computerWithTeyrin),
        )
        assertEquals(
            "auto" to null,
            parseComputerModelValue("direct:teyrin:nemotron-3.5-lightning-free", computerOpenAiOnly),
        )
        assertEquals(
            "openrouter" to "mistralai/mistral-5-flash",
            parseComputerModelValue("direct:openrouter:mistralai/mistral-5-flash", computerWithTeyrin),
        )
        assertEquals(
            "openai" to "gpt-5",
            parseComputerModelValue("openai|gpt-5", computerOpenAiOnly),
        )
        assertEquals(
            "auto:balanced" to null,
            parseComputerModelValue("auto:balanced", computerOpenAiOnly),
        )
        assertEquals(
            "auto" to null,
            parseComputerModelValue("direct:unknown:foo", computerWithTeyrin),
        )
    }

    @Test
    fun regionalFormattingConvertsUnitsAndResolvesDefaultsWorldwide() {
        assertEquals(
            "us",
            RegionalFormatting.resolveEffectiveUnitSystem("auto", "AUTO", localeCountry = "US", timeZoneId = "America/New_York"),
        )
        assertEquals(
            "uk",
            RegionalFormatting.resolveEffectiveUnitSystem("auto", "AUTO", localeCountry = "US", timeZoneId = "Europe/London"),
        )
        assertEquals(
            "metric",
            RegionalFormatting.resolveEffectiveUnitSystem("auto", "DE", localeCountry = "US", timeZoneId = "America/New_York"),
        )
        assertEquals("50–54°F", RegionalFormatting.formatTempRange("10–12°C", "us"))
        assertEquals("10–12°C", RegionalFormatting.formatTempRange("10–12°C", "uk"))
        assertEquals("50°F", RegionalFormatting.formatTempValue(10, "us"))
        assertEquals("10°C", RegionalFormatting.formatTempValue(10, "metric"))
        assertEquals(
            "Wind 10–12 mph · feels like 46–50°F",
            RegionalFormatting.formatWindSummary("Wind 16–20 km/h · feels like 8–10°C", "us"),
        )
        assertEquals(
            "Wind 10–12 mph · feels like 8–10°C",
            RegionalFormatting.formatWindSummary("Wind 16–20 km/h · feels like 8–10°C", "uk"),
        )
        assertEquals(
            "Wind 10–15 mph · feels like -2 to -1°C",
            RegionalFormatting.formatWindSummary("Wind 16–24 km/h · feels like -2--1°C", "uk"),
        )
        assertEquals(
            "Wind 10–15 mph · feels like -2 to -1°C",
            RegionalFormatting.formatWindSummary("Wind 16–24 km/h · feels like -2–-1°C", "uk"),
        )
        assertEquals("-2 to -1°C", RegionalFormatting.formatTempRange("-2–-1°C", "uk"))
        assertEquals("-2 to -1°C", RegionalFormatting.formatTempRange("-2--1°C", "metric"))
    }
}
