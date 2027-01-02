package com.teyrin.companion.data

import java.net.URI
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** General collection photos on a phone, with the same trust boundary as Desktop. */
object AnswerCardPhotos {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }
    private val cardsRegex = Regex("```teyrin-cards[^\\n]*\\n([\\s\\S]*?)(?:```|$)")
    private val wikimediaHosts = setOf("upload.wikimedia.org", "thumb.wikimedia.org")
    private val publicSubjects = setOf(
        "apple",
        "apple slices",
        "apple slices yoghurt",
        "avocado toast",
        "banana",
        "berries",
        "blueberries",
        "carrot sticks",
        "cheese",
        "cherry tomatoes",
        "chickpeas",
        "cucumber",
        "eggs",
        "fruit salad",
        "granola",
        "hummus",
        "oats",
        "oatcakes",
        "pancakes",
        "plain yoghurt",
        "porridge",
        "raspberries",
        "smoothie",
        "strawberries",
        "toast",
        "trail walking",
        "woodland walk",
        "family trail walks",
        "camping tent",
        "bicycle",
        "board games",
        "jigsaw puzzle",
        "watercolour painting",
        "gardening",
        "tomato plant",
        "garden shed",
        "flour",
    )

    data class Request(val key: String, val query: String)

    private fun words(obj: JsonObject, key: String, limit: Int): String? =
        (obj[key] as? JsonPrimitive)?.contentOrNull
            ?.replace(Regex("\\s+"), " ")
            ?.trim()
            ?.take(limit)
            ?.takeIf { it.isNotEmpty() }

    private fun parse(body: String): JsonObject? =
        runCatching { json.parseToJsonElement(body.trim()).jsonObject }.getOrNull()

    private fun query(item: JsonObject): String? =
        words(item, "imageQuery", 80)?.lowercase()?.takeIf(::isSafeQuery)

    fun isSafeQuery(query: String): Boolean = query.trim().lowercase() in publicSubjects

    /** At most six distinct generic public subjects; product cards never use this path. */
    fun requests(reply: String): List<Request> {
        val found = linkedMapOf<String, Request>()
        for (match in cardsRegex.findAll(reply)) {
            val root = parse(match.groupValues[1]) ?: continue
            if (words(root, "kind", 20) != "collection") continue
            for (entry in (root["items"] as? JsonArray).orEmpty()) {
                val item = entry as? JsonObject ?: continue
                val query = query(item) ?: continue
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

    /**
     * Rebuilds every model block, discarding supplied images, queries and version marks.
     * Only a photo returned by Teyrin's lookup is added. `photosResolved` lets the renderer
     * show that photo without accidentally trusting a model-supplied product link.
     */
    fun rebuild(reply: String, photos: Map<String, CloudSearchImageItem?>, readPages: List<String> = emptyList()): String {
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
                        val requested = query(entry)
                        val photo = requested?.let { photos[it] }
                        add(
                            buildJsonObject {
                                for ((name, value) in entry) {
                                    if (name != "image" && name != "imageQuery" && name != "url") put(name, value)
                                }
                                val page = words(entry, "url", 2_048)?.let { requested ->
                                    val canonical = MobileCloudResearch.canonicalizeHttpsUrl(requested)
                                    if (canonical == null) null
                                    else readPages.firstOrNull { MobileCloudResearch.canonicalizeHttpsUrl(it) == canonical }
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
}
