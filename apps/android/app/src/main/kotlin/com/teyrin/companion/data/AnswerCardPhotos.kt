package com.teyrin.companion.data

import java.net.URI
import java.text.NumberFormat
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** General collection photos on a phone, with the same trust boundary as Desktop. */
object AnswerCardPhotos {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }
    private val cardsRegex = Regex("```teyrin-cards[^\\n]*\\n([\\s\\S]*?)(?:```|$)")
    private val wikimediaHosts = setOf("upload.wikimedia.org", "thumb.wikimedia.org")
    private val allowedCharsRegex = Regex("^[\\p{L}\\p{N}\\s&-]+$")
    private val possessiveRegex = Regex("(?:'s|’s|s'|s’)(?:\\b|$)", RegexOption.IGNORE_CASE)
    private val personalRelationRegex = Regex(
        "\\b(?:my|our|your|his|her|their|mine|ours|wife|husband|partner|daughter|son|mum|mom|dad|mother|father|sister|brother|friend|boss|colleague|client|doctor|dentist|solicitor|accountant|neighbour|neighbor|family\\s+photo)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val sensitiveRegex = Regex(
        "\\b(?:medical|diagnosis|prescription|prescribed|medication|symptom|therapy|therapist|salary|payslip|payroll|tax|hmrc|bank|banking|mortgage|loan|invoice|receipt|passport|password|passcode|pin|secret|token|api\\s*key|confidential|private|divorce|legal|lawsuit|court|police|complaint|account\\s+number|sort\\s+code|iban|cvv|ssn|nhs)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val ukPostcodeRegex = Regex("\\b[a-z]{1,2}\\d[a-z\\d]?\\s*\\d[a-z]{2}\\b", RegexOption.IGNORE_CASE)
    private val addressRegex = Regex(
        "\\b\\d+\\s+[\\p{L}]+(?:\\s+[\\p{L}]+){0,2}\\s+(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|close|court|ct|crescent|way|place|pl|terrace|gardens|grove|park)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val longDigitsRegex = Regex("\\d{4,}")
    private val commonNonNames = setOf(
        "you", "your", "live", "lives", "living", "work", "works", "working",
        "have", "has", "prefer", "prefers", "like", "likes", "love", "loves",
        "use", "uses", "want", "wants", "need", "needs", "plan", "plans",
        "based", "from", "near", "with", "called", "named", "born", "aged",
        "old", "year", "years", "month", "months", "monday", "tuesday",
        "wednesday", "thursday", "friday", "saturday", "sunday", "january",
        "february", "march", "april", "may", "june", "july", "august",
        "september", "october", "november", "december", "uk", "gb", "us", "usa",
        "england", "scotland", "wales", "ireland", "london", "manchester",
        "newcastle", "hexham", "york", "leeds", "edinburgh", "glasgow",
        "bristol", "oxford", "cambridge", "british", "english", "metric",
        "imperial", "daughter", "daughters", "son", "sons", "wife", "husband",
        "partner", "child", "children", "kids", "toddler", "baby", "dog",
        "cat", "pet", "home", "house", "garden", "room", "build", "project",
        "food", "snack", "snacks", "the", "this", "that", "these", "those",
        "what", "when", "where", "which", "who", "why", "how", "please",
        "always", "never", "keep", "my", "our", "his", "her", "their",
        "here", "there", "they", "we", "she", "he", "it", "for", "about",
        "after", "before", "some", "all", "any", "each", "every", "only",
        "make", "remember", "note", "owner", "user",
    )

    data class Request(val key: String, val query: String)

    /** Extracts personal names from saved memory sentences and active project titles. */
    fun extractPersonalBlockedTokens(
        memoryTexts: List<String>,
        projectNames: List<String> = emptyList(),
    ): Set<String> {
        val blocked = mutableSetOf<String>()
        fun addToken(raw: String) {
            val clean = raw.replace(Regex("^[^\\p{L}]+|[^\\p{L}]+$"), "").lowercase()
            if (clean.length >= 2 && clean !in commonNonNames) blocked.add(clean)
        }
        val namedPatterns = listOf(
            Regex("\\b(?:called|named)\\s+([A-Z][\\p{L}-]{1,30}(?:\\s+(?:and|&)\\s+[A-Z][\\p{L}-]{1,30})*)"),
            Regex("\\b(?:wife|husband|partner|daughter|daughters|son|sons|child|children|mum|mom|dad|sister|brother|dog|cat)\\s+(?:is|are)\\s+([A-Z][\\p{L}-]{1,30}(?:\\s+(?:and|&)\\s+[A-Z][\\p{L}-]{1,30})*)"),
        )
        for (memory in memoryTexts) {
            for (pattern in namedPatterns) {
                for (match in pattern.findAll(memory)) {
                    val segment = match.groupValues.getOrNull(1).orEmpty()
                    for (tok in segment.split(Regex("\\s+(?:and|&)\\s+|\\s+", RegexOption.IGNORE_CASE))) {
                        if (tok.firstOrNull()?.isUpperCase() == true) addToken(tok)
                    }
                }
            }
            for (sentence in memory.split(Regex("[.!?\\n]+"))) {
                val words = sentence.trim().split(Regex("\\s+"))
                for (tok in words) {
                    if (Regex("^[A-Z][\\p{L}-]{1,30}$").matches(tok)) addToken(tok)
                }
            }
        }
        for (project in projectNames) {
            val trimmed = project.replace(Regex("\\s+"), " ").trim().lowercase()
            if (trimmed.length >= 3) blocked.add(trimmed)
            val words = trimmed.split(Regex("\\s+")).filter { it.isNotEmpty() }
            for (word in words) {
                if (word.length >= 3) addToken(word)
            }
        }
        return blocked
    }

    private fun words(obj: JsonObject, key: String, limit: Int): String? =
        (obj[key] as? JsonPrimitive)?.contentOrNull
            ?.replace(Regex("\\s+"), " ")
            ?.trim()
            ?.take(limit)
            ?.takeIf { it.isNotEmpty() }

    private fun wordList(obj: JsonObject, key: String, maxItems: Int, limit: Int): List<String> =
        (obj[key] as? JsonArray).orEmpty().mapNotNull { entry ->
            (entry as? JsonPrimitive)?.contentOrNull
                ?.replace(Regex("\\s+"), " ")
                ?.trim()
                ?.take(limit)
                ?.takeIf { it.isNotEmpty() }
        }.take(maxItems)

    private fun parse(body: String): JsonObject? =
        runCatching { json.parseToJsonElement(body.trim()).jsonObject }.getOrNull()

    private fun query(item: JsonObject, blockedPersonalTokens: Set<String> = emptySet()): String? =
        words(item, "imageQuery", 80)
            ?.takeIf { isSafeQuery(it, blockedPersonalTokens) }
            ?.lowercase()

    fun isSafeQuery(query: String, blockedPersonalTokens: Set<String> = emptySet()): Boolean {
        val trimmed = query.replace(Regex("\\s+"), " ").trim()
        if (trimmed.length < 2 || trimmed.length > 60) return false
        if (possessiveRegex.containsMatchIn(trimmed)) return false
        if (!allowedCharsRegex.matches(trimmed)) return false
        val tokens = trimmed.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (tokens.isEmpty() || tokens.size > 6) return false
        if (personalRelationRegex.containsMatchIn(trimmed)) return false
        if (sensitiveRegex.containsMatchIn(trimmed)) return false
        if (ukPostcodeRegex.containsMatchIn(trimmed)) return false
        if (addressRegex.containsMatchIn(trimmed)) return false
        if (longDigitsRegex.containsMatchIn(trimmed)) return false
        if (blockedPersonalTokens.isNotEmpty()) {
            val lowered = trimmed.lowercase()
            val padded = " $lowered "
            if (lowered in blockedPersonalTokens) return false
            if (tokens.any { it in blockedPersonalTokens }) return false
            if (blockedPersonalTokens.any { it.contains(' ') && padded.contains(" $it ") }) return false
        }
        return true
    }

    /** At most six distinct generic public subjects; product cards never use this path. */
    fun requests(reply: String, blockedPersonalTokens: Set<String> = emptySet()): List<Request> {
        val found = linkedMapOf<String, Request>()
        for (match in cardsRegex.findAll(reply)) {
            val root = parse(match.groupValues[1]) ?: continue
            if (words(root, "kind", 20) != "collection") continue
            for (entry in (root["items"] as? JsonArray).orEmpty()) {
                val item = entry as? JsonObject ?: continue
                val query = query(item, blockedPersonalTokens) ?: continue
                found.putIfAbsent(query, Request(query, query))
                if (found.size >= 6) return found.values.toList()
            }
        }
        return found.values.toList()
    }

    private fun safePhoto(photo: CloudSearchImageItem): Boolean {
        val uri = runCatching { URI(photo.url.trim()) }.getOrNull() ?: return false
        if (!uri.scheme.equals("https", ignoreCase = true) || uri.host?.lowercase() !in wikimediaHosts ||
            uri.userInfo != null || uri.rawQuery != null) {
            return false
        }
        val source = photo.sourceUrl?.trim().orEmpty()
        return source.isEmpty() || MobileCloudResearch.isSafePublicHttpsUrl(source)
    }

    private val trackingParamRegex = Regex("^(?:utm_|gclid|fbclid|msclkid|ref$|srsltid)", RegexOption.IGNORE_CASE)

    private fun samePageKey(raw: String): String? {
        val trimmed = raw.trim()
        if (!MobileCloudResearch.isSafePublicHttpsUrl(trimmed)) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val host = uri.host?.lowercase()?.removePrefix("www.") ?: return null
        val path = (uri.rawPath ?: "").trimEnd('/')
        val queryPairs = uri.rawQuery
            ?.split('&')
            ?.filter { it.isNotEmpty() }
            ?.map { pair ->
                val eq = pair.indexOf('=')
                if (eq >= 0) pair.substring(0, eq) to pair.substring(eq + 1) else pair to ""
            }
            ?.filterNot { (name, _) -> trackingParamRegex.containsMatchIn(name) }
            ?.sortedWith(compareBy<Pair<String, String>>({ it.first }, { it.second }))
            .orEmpty()
        val query = if (queryPairs.isEmpty()) "" else "?" + queryPairs.joinToString("&") { (k, v) -> if (v.isEmpty()) k else "$k=$v" }
        return "$host$path$query"
    }

    private fun usedPageFor(url: String, known: Map<String, String>): String? {
        val key = samePageKey(url) ?: return null
        known[key]?.let { return it }
        val qIdx = key.indexOf('?')
        val path = if (qIdx >= 0) key.substring(0, qIdx) else key
        val hasQuery = qIdx >= 0
        if (!path.contains('/')) return null
        if (hasQuery) return known[path]
        val variants = known.keys.filter { it.startsWith("$path?") }
        return if (variants.size == 1) known[variants[0]] else null
    }

    /**
     * Rebuilds every model block, discarding supplied images, queries and version marks.
     * Only a photo returned by Teyrin's lookup is added. `photosResolved` lets the renderer
     * show that photo without accidentally trusting a model-supplied product link.
     */
    fun rebuild(
        reply: String,
        photos: Map<String, CloudSearchImageItem?>,
        readPages: List<String> = emptyList(),
        blockedPersonalTokens: Set<String> = emptySet(),
    ): String {
        val knownPages = linkedMapOf<String, String>()
        for (page in readPages) {
            val trimmed = page.trim()
            val key = samePageKey(trimmed)
            if (key != null && key !in knownPages) knownPages[key] = trimmed
        }
        val out = StringBuilder(reply.length)
        var cursor = 0
        val placed = mutableSetOf<String>()
        for (match in cardsRegex.findAll(reply)) {
            out.append(reply, cursor, match.range.first)
            val root = parse(match.groupValues[1])
            if (root == null || root["items"] !is JsonArray) {
                cursor = match.range.last + 1
                continue
            }
            val collection = words(root, "kind", 20) == "collection"
            val items = buildJsonArray {
                for (entry in (root["items"] as? JsonArray).orEmpty()) {
                    if (entry is JsonObject) {
                        val requested = query(entry, blockedPersonalTokens)
                        val photo = requested?.let { photos[it] }
                        add(
                            buildJsonObject {
                                for ((name, value) in entry) {
                                    if (name != "image" && name != "imageQuery" && name != "url") put(name, value)
                                }
                                val page = words(entry, "url", 2_048)?.let { rawUrl ->
                                    usedPageFor(rawUrl, knownPages)
                                }
                                if (page != null) put("url", page)
                                if (collection && requested != null && photo != null && safePhoto(photo) && placed.add(requested)) {
                                    put(
                                        "image",
                                        buildJsonObject {
                                            put("url", photo.url.trim())
                                            put("alt", photo.alt.ifBlank { requested })
                                            put("query", requested)
                                            photo.attribution?.let { put("attribution", it) }
                                            photo.sourceTitle?.let { put("sourceTitle", it) }
                                            photo.sourceUrl?.let { put("sourceUrl", it) }
                                        },
                                    )
                                }
                            },
                        )
                    }
                }
            }
            val rebuilt = buildJsonObject {
                for ((name, value) in root) {
                    if (name != "items" && name != "schemaVersion" && name != "photosResolved") {
                        put(name, value)
                    }
                }
                put("items", items)
                if (collection) put("photosResolved", true)
                if (readPages.isNotEmpty()) put("schemaVersion", 1)
            }
            out.append("```teyrin-cards\n").append(rebuilt).append("\n```")
            cursor = match.range.last + 1
        }
        out.append(reply, cursor, reply.length)
        return out.toString()
    }

    /**
     * Converts `teyrin-cards` blocks to readable plain Markdown matching Desktop's
     * `answerCardsAsTextV1`, so synced replies preserve `richContent` on Desktop
     * and degrade cleanly on older apps.
     */
    fun asReadableText(reply: String): String {
        if (!reply.contains("```teyrin-cards")) return reply
        val formatter = NumberFormat.getNumberInstance(Locale.UK).apply { maximumFractionDigits = 2 }
        return cardsRegex.replace(reply) { match ->
            val root = parse(match.groupValues[1]) ?: return@replace ""
            val checked = (root["schemaVersion"] as? JsonPrimitive)?.intOrNull == 1
            val rawItems = (root["items"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.take(6)
            val lines = rawItems.mapNotNull { item ->
                val title = words(item, "title", 90) ?: words(item, "name", 90) ?: return@mapNotNull null
                val url = words(item, "url", 2_048)?.takeIf { checked && MobileCloudResearch.isSafePublicHttpsUrl(it) }
                val name = if (url != null) "[$title]($url)" else title
                val amountNum = (item["amount"] as? JsonPrimitive)?.doubleOrNull
                    ?.takeIf { it.isFinite() && kotlin.math.abs(it) <= 1_000_000_000 }
                val unit = words(item, "unit", 16)
                val amount = amountNum?.let { "${formatter.format(it)}${if (unit != null) " $unit" else ""}" }
                val price = listOfNotNull(amount, words(item, "price", 40), words(item, "priceNote", 120))
                    .joinToString(" · ")
                val badge = words(item, "badge", 48)
                val subtitle = words(item, "subtitle", 140)
                val chips = wordList(item, "chips", 6, 36).takeIf { it.isNotEmpty() }?.joinToString(" · ")
                val points = wordList(item, "points", 5, 180)
                val details = wordList(item, "details", 6, 240)
                buildList {
                    add("**$name**${if (price.isNotEmpty()) " – $price" else ""}${if (badge != null) " ($badge)" else ""}")
                    if (subtitle != null) {
                        add("")
                        add(subtitle)
                    }
                    if (chips != null) {
                        add("")
                        add(chips)
                    }
                    if (points.isNotEmpty()) {
                        add("")
                        points.forEach { add("- $it") }
                    }
                    if (details.isNotEmpty()) {
                        add("")
                        details.forEach { add("- $it") }
                    }
                }.joinToString("\n")
            }
            if (lines.isEmpty()) return@replace ""
            val title = words(root, "title", 90)
            val link = if (lines.size > 1) words(root, "link", 60) else null
            val linkNote = if (link != null) words(root, "linkNote", 90) else null
            val join = if (link != null) "\n\n⇅ ${listOfNotNull(link, linkNote).joinToString(" · ")}\n\n" else "\n\n"
            buildList {
                if (title != null) add("**$title**")
                add(lines.joinToString(join))
            }.joinToString("\n\n")
        }.replace(Regex("\\n{3,}"), "\n\n").trim()
    }
}
