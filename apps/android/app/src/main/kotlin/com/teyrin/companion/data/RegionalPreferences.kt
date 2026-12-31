package com.teyrin.companion.data

import androidx.compose.runtime.compositionLocalOf
import java.util.Locale
import java.util.TimeZone
import kotlin.math.roundToInt

/** CompositionLocal carrying the owner's regional formatting preferences. */
val LocalRegionalPreferences = compositionLocalOf { CompanionPreferences() }

object RegionalFormatting {
    val SUPPORTED_UNIT_SYSTEMS: List<Pair<String, String>> = listOf(
        "auto" to "Auto",
        "uk" to "UK °C/mph",
        "metric" to "Metric",
        "us" to "US °F/mph",
    )

    val SUPPORTED_COUNTRIES: List<Pair<String, String>> = listOf(
        "AUTO" to "Auto (from device)",
        "GB" to "United Kingdom",
        "US" to "United States",
        "CA" to "Canada",
        "AU" to "Australia",
        "IE" to "Ireland",
        "NZ" to "New Zealand",
        "DE" to "Germany",
        "FR" to "France",
        "ES" to "Spain",
        "IT" to "Italy",
        "NL" to "Netherlands",
        "SE" to "Sweden",
        "CH" to "Switzerland",
        "IN" to "India",
        "JP" to "Japan",
        "SG" to "Singapore",
    )

    val SUPPORTED_CURRENCIES: List<Pair<String, String>> = listOf(
        "AUTO" to "Auto (from region)",
        "GBP" to "GBP (£)",
        "USD" to "USD ($)",
        "EUR" to "EUR (€)",
        "AUD" to "AUD (A$)",
        "CAD" to "CAD (CA$)",
    )

    val SUPPORTED_DATE_FORMATS: List<Pair<String, String>> = listOf(
        "auto" to "Auto",
        "dmy" to "30 Dec",
        "mdy" to "Dec 30",
        "iso" to "2026-12-30",
    )

    private val TEMP_RANGE_REGEX = Regex(
        """(?<![\d.])(-?\d+(?:\.\d+)?)\s*(?:°\s*C|°)?\s*(–|-|to)\s*(-?\d+(?:\.\d+)?)\s*(°\s*C|°)(?![A-Za-z%F])""",
        RegexOption.IGNORE_CASE,
    )
    private val SINGLE_TEMP_REGEX = Regex("""(?<![\d.])(-?\d+(?:\.\d+)?)\s*(?:°\s*C|°)(?![A-Za-z%F])""", RegexOption.IGNORE_CASE)
    private val BARE_SINGLE_TEMP_REGEX = Regex("""^(-?\d+(?:\.\d+)?)\s*(?:°\s*C?|C)$""", RegexOption.IGNORE_CASE)
    private val WIND_RANGE_KMH_REGEX = Regex("""(?<![\d.])(\d+(?:\.\d+)?)\s*(–|-)\s*(\d+(?:\.\d+)?)\s*km/h""", RegexOption.IGNORE_CASE)
    private val WIND_SINGLE_KMH_REGEX = Regex("""(?<![\d.])(\d+(?:\.\d+)?)\s*km/h""", RegexOption.IGNORE_CASE)
    private val WIND_RANGE_MPH_REGEX = Regex("""(?<![\d.])(\d+(?:\.\d+)?)\s*(–|-)\s*(\d+(?:\.\d+)?)\s*mph""", RegexOption.IGNORE_CASE)
    private val WIND_SINGLE_MPH_REGEX = Regex("""(?<![\d.])(\d+(?:\.\d+)?)\s*mph""", RegexOption.IGNORE_CASE)
    private val INLINE_RANGE_C_REGEX = Regex("""(?<![\d.])(-?\d+(?:\.\d+)?)\s*(–|-)\s*(-?\d+(?:\.\d+)?)\s*°C""", RegexOption.IGNORE_CASE)
    private val INLINE_SINGLE_C_REGEX = Regex("""(?<![\d.])(-?\d+(?:\.\d+)?)\s*°C""", RegexOption.IGNORE_CASE)

    fun resolvePreferredCountryCode(
        regionCountry: String,
        localeCountry: String = Locale.getDefault().country,
        timeZoneId: String = TimeZone.getDefault().id,
    ): String? {
        val cleaned = regionCountry.trim().uppercase()
        if (cleaned != "AUTO" && cleaned.length == 2 && cleaned.all { it in 'A'..'Z' }) {
            return cleaned
        }
        if (timeZoneId == "Europe/London") return "GB"
        if (timeZoneId.startsWith("Australia/")) return "AU"
        if (timeZoneId.startsWith("Pacific/Auckland")) return "NZ"
        return localeCountry.trim().uppercase().takeIf { it.length == 2 }
    }

    fun resolveEffectiveUnitSystem(
        unitSystem: String,
        regionCountry: String,
        localeCountry: String = Locale.getDefault().country,
        timeZoneId: String = TimeZone.getDefault().id,
    ): String {
        return when (unitSystem.trim().lowercase()) {
            "uk" -> "uk"
            "metric" -> "metric"
            "us" -> "us"
            else -> {
                val country = resolvePreferredCountryCode(regionCountry, localeCountry, timeZoneId)
                when (country) {
                    "US", "LR", "MM" -> "us"
                    "GB" -> "uk"
                    else -> "metric"
                }
            }
        }
    }

    fun celsiusToFahrenheit(c: Int): Int = ((c * 9.0) / 5.0 + 32.0).roundToInt()

    fun kmhToMph(kmh: Int): Int = (kmh * 0.621371).roundToInt()

    fun mphToKmh(mph: Int): Int = (mph / 0.621371).roundToInt()

    fun formatTempValue(tempC: Int, effectiveUnit: String): String =
        if (effectiveUnit == "us") "${celsiusToFahrenheit(tempC)}°F" else "${tempC}°C"

    private fun joinTempRange(lo: Int, hi: Int, unit: String, defaultDash: String = "–"): String =
        if (hi < 0) "$lo to $hi$unit" else "$lo$defaultDash$hi$unit"

    private val NEGATIVE_UPPER_TEMP_RANGE_REGEX = Regex(
        """(?<![\d.])(-?\d+(?:\.\d+)?)\s*(–|-)\s*(-\d+(?:\.\d+)?)\s*(°\s*[CF]|°)(?![A-Za-z%])""",
        RegexOption.IGNORE_CASE,
    )

    fun formatTempRange(tempRangeC: String, effectiveUnit: String): String {
        val trimmed = tempRangeC.trim()
        if (trimmed.isEmpty()) return trimmed
        if (effectiveUnit != "us") {
            val normalizedNeg = NEGATIVE_UPPER_TEMP_RANGE_REGEX.replace(trimmed) { m ->
                val rawUnit = m.groupValues[4].replace(Regex("""\s+"""), "")
                val unit = if (rawUnit == "°") "°C" else rawUnit
                "${m.groupValues[1]} to ${m.groupValues[3]}$unit"
            }
            return when {
                normalizedNeg.contains("°C", ignoreCase = true) || normalizedNeg.contains("°F", ignoreCase = true) -> normalizedNeg
                normalizedNeg.endsWith("°") -> "${normalizedNeg}C"
                normalizedNeg.last().isDigit() -> "${normalizedNeg}°C"
                else -> normalizedNeg
            }
        }
        val out = TEMP_RANGE_REGEX.replace(trimmed) { match ->
            val lo = match.groupValues[1].toDoubleOrNull() ?: return@replace match.value
            val hi = match.groupValues[3].toDoubleOrNull() ?: return@replace match.value
            joinTempRange(celsiusToFahrenheit(lo.roundToInt()), celsiusToFahrenheit(hi.roundToInt()), "°F")
        }
        if (out != trimmed) {
            return SINGLE_TEMP_REGEX.replace(out) { m ->
                val v = m.groupValues[1].toDoubleOrNull() ?: return@replace m.value
                "${celsiusToFahrenheit(v.roundToInt())}°F"
            }
        }
        val singleMatch = BARE_SINGLE_TEMP_REGEX.matchEntire(trimmed)
        if (singleMatch != null) {
            val v = singleMatch.groupValues[1].toDoubleOrNull()
            if (v != null) return "${celsiusToFahrenheit(v.roundToInt())}°F"
        }
        return SINGLE_TEMP_REGEX.replace(out) { m ->
            val v = m.groupValues[1].toDoubleOrNull() ?: return@replace m.value
            "${celsiusToFahrenheit(v.roundToInt())}°F"
        }
    }

    fun formatWindSummary(windSummary: String, effectiveUnit: String): String {
        var out = windSummary.trim()
        if (out.isEmpty()) return out
        val useMph = effectiveUnit == "uk" || effectiveUnit == "us"
        if (useMph) {
            out = WIND_RANGE_KMH_REGEX.replace(out) { m ->
                val a = m.groupValues[1].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                val dash = m.groupValues[2]
                val b = m.groupValues[3].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                "${kmhToMph(a)}$dash${kmhToMph(b)} mph"
            }
            out = WIND_SINGLE_KMH_REGEX.replace(out) { m ->
                val v = m.groupValues[1].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                "${kmhToMph(v)} mph"
            }
        } else {
            out = WIND_RANGE_MPH_REGEX.replace(out) { m ->
                val a = m.groupValues[1].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                val dash = m.groupValues[2]
                val b = m.groupValues[3].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                "${mphToKmh(a)}$dash${mphToKmh(b)} km/h"
            }
            out = WIND_SINGLE_MPH_REGEX.replace(out) { m ->
                val v = m.groupValues[1].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                "${mphToKmh(v)} km/h"
            }
        }
        if (effectiveUnit == "us") {
            out = INLINE_RANGE_C_REGEX.replace(out) { m ->
                val a = m.groupValues[1].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                val dash = m.groupValues[2]
                val b = m.groupValues[3].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                joinTempRange(celsiusToFahrenheit(a), celsiusToFahrenheit(b), "°F", dash)
            }
            out = INLINE_SINGLE_C_REGEX.replace(out) { m ->
                val v = m.groupValues[1].toDoubleOrNull()?.roundToInt() ?: return@replace m.value
                "${celsiusToFahrenheit(v)}°F"
            }
        } else {
            out = NEGATIVE_UPPER_TEMP_RANGE_REGEX.replace(out) { m ->
                val rawUnit = m.groupValues[4].replace(Regex("""\s+"""), "")
                val unit = if (rawUnit == "°") "°C" else rawUnit
                "${m.groupValues[1]} to ${m.groupValues[3]}$unit"
            }
        }
        return out
    }

    fun buildUnitsPromptHint(prefs: CompanionPreferences): String {
        val units = resolveEffectiveUnitSystem(prefs.unitSystem, prefs.regionCountry)
        val parts = mutableListOf(
            when (units) {
                "us" -> "Preferred units: US (°F, mph, miles)."
                "uk" -> "Preferred units: UK (°C, mph, miles)."
                else -> "Preferred units: Metric (°C, km/h, km)."
            },
        )
        val currency = prefs.currencyDisplay.uppercase()
        if (currency != "AUTO") parts += "Preferred currency: $currency."
        if (prefs.dateFormat.lowercase() != "auto") parts += "Write dates in the style ${dateFormatLabel(prefs.dateFormat)}."
        return parts.joinToString(" ")
    }

    fun countryLabel(code: String): String =
        SUPPORTED_COUNTRIES.find { it.first == code.uppercase() }?.second ?: code

    fun currencyLabel(code: String): String =
        SUPPORTED_CURRENCIES.find { it.first == code.uppercase() }?.second ?: code

    fun dateFormatLabel(code: String): String =
        SUPPORTED_DATE_FORMATS.find { it.first == code.lowercase() }?.second ?: "Auto"
}
