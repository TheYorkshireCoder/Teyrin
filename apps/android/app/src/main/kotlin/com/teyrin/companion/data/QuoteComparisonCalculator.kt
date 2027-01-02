package com.teyrin.companion.data

import java.text.NumberFormat
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToLong

data class VerifiedQuoteItem(
    val label: String,
    val baseMinor: Long,
    val vatApplied: Boolean,
    val vatInclusive: Boolean,
    val vatRatePct: Double? = null,
    val deliveryMinor: Long = 0L,
    val totalMinor: Long,
    val deltaFromWinnerMinor: Long = 0L,
    val incompleteReason: String? = null,
)

data class DeliveryVatCaveat(
    val itemLabel: String,
    val vatRatePct: Double,
    val adjustedTotalMinor: Long,
    val adjustedWinnerLabel: String,
    val adjustedSavingMinor: Long,
)

data class VerifiedQuoteComparison(
    val currencyCode: String,
    val currencySymbol: String,
    val rankedItems: List<VerifiedQuoteItem>,
    val incompleteItems: List<VerifiedQuoteItem>,
    val winner: VerifiedQuoteItem?,
    val runnerUp: VerifiedQuoteItem?,
    val savingOverSecondMinor: Long?,
    val deliveryVatCaveat: DeliveryVatCaveat?,
)

/**
 * Pure integer minor-unit (pence/cents) calculator for explicit multi-quote
 * comparisons with VAT and delivery charges, ensuring prose, tables and
 * savings never contradict one another on free or smaller models.
 */
object QuoteComparisonCalculator {
    private const val CURRENCY_TOKEN = """(?:£|GBP\s*|\$|USD\s*|€|EUR\s*)"""
    private const val AMOUNT = """(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"""

    private val COMPARISON_HINT_REGEX = Regex(
        """\b(?:quotes?|rank|cheapest|lowest|compare|total|saving|difference|all[\s-]?in|vat|delivery|shipping)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val QUOTE_CLAUSE_REGEX = Regex(
        """(?:^|[.;\n]\s*|\b(?:quotes?|options?|suppliers?)\s*[:.-]?\s*)(?:(?:quote|option|supplier)\s+)?([A-Z]|\d{1,2})\s+(?:is|costs?|=|:)\s*($CURRENCY_TOKEN)$AMOUNT([^.;\n]*)""",
        RegexOption.IGNORE_CASE,
    )
    private val SCALE_MULTIPLIER_REGEX = Regex(
        """\b\d+(?:\.\d+)?\s*[km]\b|\b(?:million|thousand|billion)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val RECURRING_TERM_REGEX = Regex(
        """\b(?:per|a\s+(?:month|week|year|day)|/\s*(?:mo|month|wk|week|yr|year)|monthly|weekly|annually|for\s+\d+\s+(?:months?|weeks?|years?))\b""",
        RegexOption.IGNORE_CASE,
    )
    private val DEDUCTION_TERM_REGEX = Regex(
        """\b(?:less|minus|off|discount|trade[\s-]?in|cashback|rebate)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val BARE_EX_VAT_REGEX = Regex(
        """\b(?:ex(?:cl(?:uding)?)?\.?\s*(?:vat|tax)|\+\s*(?:vat|tax))\b""",
        RegexOption.IGNORE_CASE,
    )
    private val EMBEDDED_QUOTE_REGEX = Regex(
        """\b(?:quote|option|supplier)\s+[A-Z0-9]\b|\b[A-Z]\s+(?:is|costs?|=|:)\s*(?:£|\$|€|GBP|USD|EUR)\s*\d""",
        RegexOption.IGNORE_CASE,
    )
    private val PLUS_VAT_REGEX = Regex(
        """\b(?:plus|\+|excl(?:uding)?\.?|ex\.?)\s*(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:vat|tax)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val INC_VAT_REGEX = Regex(
        """\b(?:inc(?:l(?:uding)?)?\.?|including)\s*(?:vat|tax)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val ALL_IN_REGEX = Regex(
        """\b(?:all[\s-]?in|total|flat|fixed)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val PLUS_DELIVERY_REGEX = Regex(
        """\b(?:plus|\+)\s*($CURRENCY_TOKEN)?$AMOUNT\s*(?:delivery|shipping|postage|carriage|fee)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val UNKNOWN_AMOUNT_REGEX = Regex(
        """\b(?:(?:plus|\+)\s*)?(?:delivery|shipping|postage|vat|tax|fees?|total)\s*(?:is\s*)?(?:tbc|tbd|unknown|extra|to\s+be\s+confirmed|\?)\b|\b(?:plus|\+)\s*(?:delivery|shipping|postage|vat|tax)\b(?!\s*(?:£|\$|€|GBP|USD|EUR|\d))""",
        RegexOption.IGNORE_CASE,
    )
    private val GENERIC_UNKNOWN_REGEX = Regex("""\b(?:tbc|tbd|unknown)\b""", RegexOption.IGNORE_CASE)

    private fun resolveCurrency(rawToken: String): Pair<String, String> {
        val upper = rawToken.trim().uppercase(Locale.ROOT)
        return when {
            upper.startsWith("£") || upper.startsWith("GBP") -> "GBP" to "£"
            upper.startsWith("€") || upper.startsWith("EUR") -> "EUR" to "€"
            else -> "USD" to "$"
        }
    }

    private fun toMinorUnits(rawNumber: String): Long {
        val cleaned = rawNumber.replace(",", "")
        val parsed = cleaned.toDoubleOrNull() ?: return 0L
        if (!parsed.isFinite() || parsed < 0.0) return 0L
        return (parsed * 100.0).roundToLong()
    }

    fun formatMinorCurrency(minor: Long, symbol: String): String {
        val absMinor = abs(minor)
        val whole = absMinor / 100L
        val pence = absMinor % 100L
        val wholeStr = NumberFormat.getIntegerInstance(Locale.UK).format(whole)
        val sign = if (minor < 0L) "-" else ""
        return if (pence == 0L) {
            "$sign$symbol$wholeStr"
        } else {
            "$sign$symbol$wholeStr.${"%02d".format(pence)}"
        }
    }

    private fun formatPct(rate: Double): String =
        if (rate == rate.roundToLong().toDouble()) rate.roundToLong().toString() else rate.toString()

    fun evaluate(prompt: String, onConflictingLabel: (String) -> Unit = {}): VerifiedQuoteComparison? {
        val trimmed = prompt.trim()
        if (trimmed.length < 15 || !COMPARISON_HINT_REGEX.containsMatchIn(trimmed)) return null
        if (
            SCALE_MULTIPLIER_REGEX.containsMatchIn(trimmed) ||
            RECURRING_TERM_REGEX.containsMatchIn(trimmed) ||
            DEDUCTION_TERM_REGEX.containsMatchIn(trimmed)
        ) {
            return null
        }

        val parsed = mutableListOf<VerifiedQuoteItem>()
        var currency: Pair<String, String>? = null
        var seenVatRatePct: Double? = null

        for (match in QUOTE_CLAUSE_REGEX.findAll(trimmed)) {
            val label = match.groupValues[1].uppercase(Locale.ROOT)
            val currToken = match.groupValues[2]
            val baseStr = match.groupValues[3]
            val tail = match.groupValues[4].trim()

            if (EMBEDDED_QUOTE_REGEX.containsMatchIn(tail)) return null

            val itemCurrency = resolveCurrency(currToken)
            if (currency != null && currency.first != itemCurrency.first) return null
            if (currency == null) currency = itemCurrency

            val baseMinor = toMinorUnits(baseStr)
            val plusVat = PLUS_VAT_REGEX.find(tail)
            val incVat = INC_VAT_REGEX.containsMatchIn(tail)
            val allIn = ALL_IN_REGEX.containsMatchIn(tail)
            val deliveryMatch = PLUS_DELIVERY_REGEX.find(tail)
            val delCurr = deliveryMatch?.groupValues?.getOrNull(1)?.takeIf { it.isNotBlank() }
            if (delCurr != null && resolveCurrency(delCurr).first != itemCurrency.first) {
                return null
            }
            val deliveryMinor = deliveryMatch?.groupValues?.getOrNull(2)?.let(::toMinorUnits) ?: 0L

            var remainder = tail
            if (deliveryMatch != null) remainder = remainder.replace(deliveryMatch.value, " ")
            if (plusVat != null) remainder = remainder.replace(plusVat.value, " ")
            if (BARE_EX_VAT_REGEX.containsMatchIn(remainder)) return null
            val unknownMatch = UNKNOWN_AMOUNT_REGEX.find(remainder)
            val hasUnknown = unknownMatch != null || (!allIn && plusVat == null && !incVat && GENERIC_UNKNOWN_REGEX.containsMatchIn(remainder))
            if (unknownMatch != null) {
                remainder = remainder.replace(unknownMatch.value, " ")
            } else if (hasUnknown) {
                remainder = GENERIC_UNKNOWN_REGEX.replace(remainder, " ")
            }
            remainder = INC_VAT_REGEX.replace(remainder, " ")
            remainder = ALL_IN_REGEX.replace(remainder, " ")
            remainder = Regex("""\b(?:and|with)\b""", RegexOption.IGNORE_CASE).replace(remainder, " ")
            remainder = remainder.replace(Regex("""[\s,]+"""), " ").trim()
            if (remainder.isNotEmpty() && Regex("""[a-z0-9]""", RegexOption.IGNORE_CASE).containsMatchIn(remainder)) {
                return null
            }

            val vatRatePct = plusVat?.groupValues?.getOrNull(1)?.toDoubleOrNull()?.takeIf { it.isFinite() }
            if (vatRatePct != null) seenVatRatePct = vatRatePct

            val vatMinor = if (vatRatePct != null) {
                (baseMinor * vatRatePct / 100.0).roundToLong()
            } else {
                0L
            }
            val totalMinor = baseMinor + vatMinor + deliveryMinor

            parsed.add(
                VerifiedQuoteItem(
                    label = label,
                    baseMinor = baseMinor,
                    vatApplied = vatRatePct != null,
                    vatInclusive = incVat || allIn,
                    vatRatePct = vatRatePct,
                    deliveryMinor = deliveryMinor,
                    totalMinor = totalMinor,
                    incompleteReason = if (hasUnknown) "unspecified VAT or delivery charge" else null,
                ),
            )
        }

        val byLabel = linkedMapOf<String, VerifiedQuoteItem>()
        for (item in parsed) {
            val previous = byLabel[item.label]
            if (previous != null && previous != item) {
                onConflictingLabel(item.label)
                return null
            }
            byLabel[item.label] = item
        }
        val items = byLabel.values.toList()
        if (items.size < 2 || currency == null) return null

        val complete = items.filter { it.incompleteReason == null }
            .sortedWith(compareBy<VerifiedQuoteItem> { it.totalMinor }.thenBy { it.label })
        val incomplete = items.filter { it.incompleteReason != null }
        val winnerMinor = complete.firstOrNull()?.totalMinor ?: 0L

        val ranked = complete.map { it.copy(deltaFromWinnerMinor = it.totalMinor - winnerMinor) }
        val winner = ranked.getOrNull(0)
        val runnerUp = ranked.getOrNull(1)
        val saving = if (winner != null && runnerUp != null) runnerUp.totalMinor - winner.totalMinor else null

        val caveat = if (seenVatRatePct != null && ranked.size >= 2) {
            val candidate = ranked.firstOrNull { it.vatInclusive && it.deliveryMinor > 0L && !it.vatApplied }
            if (candidate != null) {
                val deliveryVatMinor = (candidate.deliveryMinor * seenVatRatePct / 100.0).roundToLong()
                val adjustedTotalMinor = candidate.totalMinor + deliveryVatMinor
                val rescored = ranked.map { item ->
                    item.label to if (item.label == candidate.label) adjustedTotalMinor else item.totalMinor
                }.sortedWith(compareBy<Pair<String, Long>> { it.second }.thenBy { it.first })
                val first = rescored.getOrNull(0)
                val second = rescored.getOrNull(1)
                if (first != null && second != null) {
                    DeliveryVatCaveat(
                        itemLabel = candidate.label,
                        vatRatePct = seenVatRatePct,
                        adjustedTotalMinor = adjustedTotalMinor,
                        adjustedWinnerLabel = first.first,
                        adjustedSavingMinor = second.second - first.second,
                    )
                } else null
            } else null
        } else null

        return VerifiedQuoteComparison(
            currencyCode = currency.first,
            currencySymbol = currency.second,
            rankedItems = ranked,
            incompleteItems = incomplete,
            winner = winner,
            runnerUp = runnerUp,
            savingOverSecondMinor = saving,
            deliveryVatCaveat = caveat,
        )
    }

    fun computeVerifiedGuidance(prompt: String): String? {
        var conflictingLabel: String? = null
        val result = evaluate(prompt) { conflictingLabel = it } ?: return conflictingLabel?.let {
            "Quote $it is repeated with different prices or terms. Ask the owner to distinguish them before ranking."
        }
        val sym = result.currencySymbol
        fun fmt(minor: Long) = formatMinorCurrency(minor, sym)

        return buildString {
            appendLine("<verified_calculations>")
            appendLine("Arithmetic check for these exact stated figures (double-check if any condition or assumption differs):")
            if (result.winner != null && result.runnerUp != null && result.savingOverSecondMinor != null) {
                appendLine("Winner: ${result.winner.label} at ${fmt(result.winner.totalMinor)}, saving ${fmt(result.savingOverSecondMinor)} over ${result.runnerUp.label} (${fmt(result.runnerUp.totalMinor)}).")
            }
            appendLine("Ranked table (lowest to highest):")
            result.rankedItems.forEachIndexed { idx, item ->
                val extra = if (idx == 0) "Best" else "+${fmt(item.deltaFromWinnerMinor)}"
                appendLine("${idx + 1}. ${item.label}: ${fmt(item.totalMinor)} ($extra)")
            }
            if (result.incompleteItems.isNotEmpty()) {
                val list = result.incompleteItems.joinToString(", ") { "${it.label} (${it.incompleteReason})" }
                appendLine("Incomplete / unranked (flag before ranking): $list")
            }
            result.deliveryVatCaveat?.let { c ->
                appendLine("Assumption caveat: If ${formatPct(c.vatRatePct)}% VAT also applies on top of delivery for ${c.itemLabel}, ${c.itemLabel} becomes ${fmt(c.adjustedTotalMinor)} and ${c.adjustedWinnerLabel} wins by ${fmt(c.adjustedSavingMinor)}.")
            }
            appendLine("Present a compact 3-column table (`Quote | Total | Extra`) ordered strictly as listed above (do NOT add a Rank column). Put the winner and exact saving in the very first sentence.")
            append("</verified_calculations>")
        }
    }
}
