package com.teyrin.companion.ui

import com.teyrin.companion.data.LocalRegionalPreferences
import com.teyrin.companion.data.RegionalFormatting
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.provider.MediaStore
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.rounded.AcUnit
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.FilterDrama
import androidx.compose.material.icons.rounded.Grain
import androidx.compose.material.icons.rounded.Thunderstorm
import androidx.compose.material.icons.rounded.WaterDrop
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.URI
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

data class WeatherSlotModel(
    val time: String,
    val tempC: Int,
    val rainPct: Int,
    val icon: String,
    val windKmh: Int? = null,
)

data class WeatherCardModel(
    val location: String,
    val dateLabel: String,
    val tempRangeC: String,
    val summary: String,
    val windSummary: String? = null,
    val bestWindow: String? = null,
    val hourly: List<WeatherSlotModel>,
)

data class GalleryImageModel(
    val url: String,
    val alt: String,
    val sourceTitle: String? = null,
    val sourceUrl: String? = null,
    val attribution: String? = null,
)

data class GalleryCardModel(
    val title: String? = null,
    val images: List<GalleryImageModel>,
)

data class BarsCardItemModel(
    val label: String,
    val value: String,
    val ratio: Float,
    val tone: String? = null,
)

data class BarsCardModel(
    val title: String? = null,
    val caption: String? = null,
    val items: List<BarsCardItemModel>,
)

data class GeneratedImageCardModel(
    val id: String,
    val fileName: String,
    val prompt: String,
    val width: Int,
    val height: Int,
    val aspectRatio: String,
    val model: String,
    val mimeType: String,
)

private val SAFE_GENERATED_FILENAME_REGEX = Regex("^[A-Za-z0-9._-]{1,120}$")

private val richCardJson = Json { ignoreUnknownKeys = true; isLenient = true }

private val galleryHttpClient by lazy {
    OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()
}

private val ALLOWED_GALLERY_IMAGE_HOSTS = setOf("upload.wikimedia.org", "thumb.wikimedia.org")
private const val MAX_GALLERY_IMAGE_BYTES = 2 * 1024 * 1024

internal fun isSafeHttpsImageUrl(raw: String?): Boolean {
    if (raw.isNullOrBlank() || raw.length > 2_048) return false
    return runCatching {
        val uri = URI(raw.trim())
        uri.scheme.equals("https", ignoreCase = true) &&
            uri.host?.lowercase() in ALLOWED_GALLERY_IMAGE_HOSTS
    }.getOrDefault(false)
}

internal fun isSafeHttpsSourceUrl(raw: String?): Boolean {
    if (raw.isNullOrBlank() || raw.length > 2_048) return false
    return runCatching {
        val uri = URI(raw.trim())
        uri.scheme.equals("https", ignoreCase = true) && !uri.host.isNullOrBlank()
    }.getOrDefault(false)
}

internal fun formatWeatherHourShort(raw: String): String {
    val trimmed = raw.trim()
    val match = Regex("^(\\d{1,2}):00$").matchEntire(trimmed) ?: return trimmed
    val hour = match.groupValues[1].toIntOrNull() ?: return trimmed
    return when {
        hour == 0 -> "12am"
        hour < 12 -> "${hour}am"
        hour == 12 -> "12pm"
        else -> "${hour - 12}pm"
    }
}

fun parseWeatherCard(raw: String): WeatherCardModel? = runCatching {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val obj: JsonObject = richCardJson.parseToJsonElement(trimmed).jsonObject
    val location = obj["location"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val dateLabel = obj["dateLabel"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val tempRangeC = obj["tempRangeC"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val summary = obj["summary"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    if (location.isEmpty() || dateLabel.isEmpty() || tempRangeC.isEmpty() || summary.isEmpty()) {
        return null
    }
    val hourlyEl = obj["hourly"]?.jsonArray ?: return null
    val hourly = hourlyEl.take(8).mapNotNull { entry ->
        val slot = runCatching { entry.jsonObject }.getOrNull() ?: return@mapNotNull null
        val time = slot["time"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val tempC = slot["tempC"]?.jsonPrimitive?.doubleOrNull?.takeIf { it.isFinite() }?.roundToInt()
            ?: return@mapNotNull null
        val rainPct = (
            slot["rainPct"]?.jsonPrimitive?.doubleOrNull?.takeIf { it.isFinite() }?.roundToInt()
                ?: return@mapNotNull null
            ).coerceIn(0, 100)
        val rawIcon = slot["icon"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "partly_cloudy" }
        val icon = MobileCloudResearch.normalizeWeatherIcon(rawIcon, rainPct)
        val windKmh = slot["windKmh"]?.jsonPrimitive?.doubleOrNull?.takeIf { it.isFinite() }?.roundToInt()
            ?.coerceAtLeast(0)
        if (time.isEmpty()) return@mapNotNull null
        WeatherSlotModel(time = time, tempC = tempC, rainPct = rainPct, icon = icon, windKmh = windKmh)
    }
    if (hourly.isEmpty()) return null
    val normalizedSummary = MobileCloudResearch.normalizeWeatherSummary(summary, hourly.map { it.rainPct })
    val windSummary = obj["windSummary"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    val bestWindow = obj["bestWindow"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    WeatherCardModel(
        location = location,
        dateLabel = dateLabel,
        tempRangeC = tempRangeC,
        summary = normalizedSummary,
        windSummary = windSummary,
        bestWindow = bestWindow,
        hourly = hourly,
    )
}.getOrNull()

private val LEGACY_GALLERY_DATA_URL_PROP_REGEX = Regex(
    """(?:,\s*)?"(?:thumbDataUrl|dataUrl)"\s*:\s*"[^"]*?"(?:\s*,)?""",
    RegexOption.IGNORE_CASE,
)
private val LEGACY_GALLERY_TRUNCATED_DATA_URL_TAIL_REGEX = Regex(
    """(?:,\s*)?"(?:thumbDataUrl|dataUrl)"\s*:\s*"[^\r\n"]*$""",
    RegexOption.IGNORE_CASE,
)

private fun recoverTruncatedLegacyGalleryJson(raw: String): String? {
    var scrubbed = LEGACY_GALLERY_DATA_URL_PROP_REGEX.replace(raw) { m ->
        val text = m.value
        if (text.trimStart().startsWith(",") && text.trimEnd().endsWith(",")) "," else ""
    }
    scrubbed = LEGACY_GALLERY_TRUNCATED_DATA_URL_TAIL_REGEX.replace(scrubbed, "")
    scrubbed = scrubbed
        .replace(Regex(""",\s*([}\]])"""), "$1")
        .replace(Regex("""([{\[])\s*,"""), "$1")
        .trimEnd()
        .trimEnd(',')
    if (scrubbed.isEmpty() || !scrubbed.startsWith("{")) return null

    val closers = ArrayDeque<Char>()
    var inString = false
    var escaped = false
    for (ch in scrubbed) {
        if (escaped) {
            escaped = false
            continue
        }
        if (inString) {
            when (ch) {
                '\\' -> escaped = true
                '"' -> inString = false
            }
            continue
        }
        when (ch) {
            '"' -> inString = true
            '{' -> closers.addLast('}')
            '[' -> closers.addLast(']')
            '}' -> if (closers.lastOrNull() == '}') closers.removeLast()
            ']' -> if (closers.lastOrNull() == ']') closers.removeLast()
        }
    }
    val sb = StringBuilder(scrubbed)
    if (inString) sb.append('"')
    while (closers.isNotEmpty()) {
        sb.append(closers.removeLast())
    }
    return sb.toString()
}

fun parseGalleryCard(raw: String): GalleryCardModel? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null

    fun decodeGalleryObject(jsonBody: String): GalleryCardModel? = runCatching {
        val obj = richCardJson.parseToJsonElement(jsonBody).jsonObject
        val arr = obj["images"]?.jsonArray ?: return null
        val seen = mutableSetOf<String>()
        val images = arr.mapNotNull { entry ->
            val item = runCatching { entry.jsonObject }.getOrNull() ?: return@mapNotNull null
            val url = item["url"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            if (!isSafeHttpsImageUrl(url) || !seen.add(url)) return@mapNotNull null
            val alt = item["alt"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "Photo" }
            val sourceTitle = item["sourceTitle"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            val sourceUrl = item["sourceUrl"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { isSafeHttpsSourceUrl(it) }
            val attribution = item["attribution"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            GalleryImageModel(
                url = url,
                alt = alt,
                sourceTitle = sourceTitle,
                sourceUrl = sourceUrl,
                attribution = attribution,
            )
        }.take(8)
        if (images.isEmpty()) return null
        val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        GalleryCardModel(title = title, images = images)
    }.getOrNull()

    decodeGalleryObject(trimmed)?.let { return it }

    // Offline reopen resilience: recover valid Wikimedia URLs if a legacy cached block had a
    // truncated inline data:image/thumbDataUrl payload.
    if (
        trimmed.contains("data:image", ignoreCase = true) ||
        trimmed.contains("thumbDataUrl", ignoreCase = true) ||
        trimmed.contains("dataUrl", ignoreCase = true)
    ) {
        recoverTruncatedLegacyGalleryJson(trimmed)?.let { recovered ->
            decodeGalleryObject(recovered)?.let { return it }
        }
        val cleanedFence = MobileCloudResearch.stripLegacyDataImages("```teyrin-gallery\n$trimmed\n```").trim()
        if (cleanedFence.startsWith("```")) {
            val firstNewline = cleanedFence.indexOf('\n')
            val recoveredBody = if (firstNewline >= 0) {
                cleanedFence.substring(firstNewline + 1).removeSuffix("```").trim()
            } else {
                ""
            }
            if (recoveredBody.isNotEmpty()) {
                return decodeGalleryObject(recoveredBody)
            }
        }
    }
    return null
}

fun parseBarsCard(raw: String): BarsCardModel? = runCatching {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val obj = richCardJson.parseToJsonElement(trimmed).jsonObject
    val arr = obj["items"]?.jsonArray ?: return null
    val items = arr.take(8).mapNotNull { entry ->
        val item = runCatching { entry.jsonObject }.getOrNull() ?: return@mapNotNull null
        val label = item["label"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val value = item["value"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val ratio = item["ratio"]?.jsonPrimitive?.doubleOrNull?.takeIf { it.isFinite() }?.toFloat()?.coerceIn(0.05f, 1f)
            ?: return@mapNotNull null
        if (label.isEmpty() || value.isEmpty()) return@mapNotNull null
        val tone = item["tone"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        BarsCardItemModel(label = label, value = value, ratio = ratio, tone = tone)
    }
    if (items.isEmpty()) return null
    val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    val caption = obj["caption"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    BarsCardModel(title = title, caption = caption, items = items)
}.getOrNull()

fun parseGeneratedImageCard(raw: String): GeneratedImageCardModel? = runCatching {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val obj = richCardJson.parseToJsonElement(trimmed).jsonObject
    val fileName = obj["fileName"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    if (!SAFE_GENERATED_FILENAME_REGEX.matches(fileName) || fileName.contains("..")) return null
    val id = obj["id"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { fileName }
    val prompt = obj["prompt"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val width = (obj["width"]?.jsonPrimitive?.intOrNull ?: 1024).coerceIn(64, 4096)
    val height = (obj["height"]?.jsonPrimitive?.intOrNull ?: 1024).coerceIn(64, 4096)
    val aspectRatio = obj["aspectRatio"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "1:1" }
    val model = obj["model"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "flux-schnell" }
    val mimeType = obj["mimeType"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.startsWith("image/") } ?: "image/png"
    GeneratedImageCardModel(
        id = id,
        fileName = fileName,
        prompt = prompt,
        width = width,
        height = height,
        aspectRatio = aspectRatio,
        model = model,
        mimeType = mimeType,
    )
}.getOrNull()

internal fun canonicalRichCardKind(language: String): String? {
    val firstToken = language.trim().lowercase().split(Regex("\\s+")).firstOrNull().orEmpty()
    return when (firstToken) {
        "teyrin-weather", "teyrin-gallery", "teyrin-bars", "teyrin-generated-image",
        "teyrin-chart", "teyrin-cards", "teyrin-map",
        -> firstToken
        else -> null
    }
}

internal fun isRichCardLanguage(language: String): Boolean =
    canonicalRichCardKind(language) != null

@Composable
fun RichCardPlaceholder(language: String) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val label = when (language.trim().lowercase()) {
        "teyrin-weather" -> "Loading weather forecast…"
        "teyrin-gallery" -> "Loading photos…"
        "teyrin-bars" -> "Loading comparison…"
        "teyrin-generated-image" -> "Generating image…"
        "teyrin-chart" -> "Drawing chart…"
        "teyrin-cards" -> "Setting out the picks…"
        "teyrin-map" -> "Finding the places…"
        else -> "Loading card…"
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(scheme.surface)
            .border(1.dp, sem.border, RoundedCornerShape(16.dp))
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = scheme.onSurfaceVariant,
        )
    }
}

internal fun weatherIconFor(kind: String, rainPct: Int = 100): ImageVector =
    when (MobileCloudResearch.normalizeWeatherIcon(kind, rainPct)) {
        "sun" -> Icons.Rounded.WbSunny
        "partly_cloudy" -> Icons.Rounded.FilterDrama
        "rain", "drizzle" -> Icons.Rounded.WaterDrop
        "storm" -> Icons.Rounded.Thunderstorm
        "snow" -> Icons.Rounded.AcUnit
        "fog" -> Icons.Rounded.Grain
        else -> Icons.Rounded.Cloud
    }

@Composable
fun WeatherForecastCard(card: WeatherCardModel) {
    val regionalPrefs = LocalRegionalPreferences.current
    val effectiveUnits = RegionalFormatting.resolveEffectiveUnitSystem(
        regionalPrefs.unitSystem,
        regionalPrefs.regionCountry,
    )
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val primarySlot = card.hourly.firstOrNull()
    val primaryIcon = weatherIconFor(
        kind = primarySlot?.icon ?: "partly_cloudy",
        rainPct = primarySlot?.rainPct ?: 0,
    )
    val displaySummary = MobileCloudResearch.normalizeWeatherSummary(
        summary = card.summary,
        hourlyRainPcts = card.hourly.map { it.rainPct },
    )

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(scheme.surface)
            .border(1.dp, sem.border, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = card.location,
                    style = type.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = scheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = card.dateLabel,
                    style = type.labelMedium,
                    color = scheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.width(12.dp))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = primaryIcon,
                    contentDescription = null,
                    tint = scheme.primary,
                    modifier = Modifier.size(26.dp),
                )
                Text(
                    text = RegionalFormatting.formatTempRange(card.tempRangeC, effectiveUnits),
                    style = type.titleLarge.copy(fontWeight = FontWeight.Bold),
                    color = scheme.onSurface,
                )
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = displaySummary,
                style = type.bodyMedium,
                color = scheme.onSurfaceVariant,
            )
            card.windSummary?.let { wind ->
                Text(
                    text = RegionalFormatting.formatWindSummary(wind, effectiveUnits),
                    style = type.bodySmall,
                    color = scheme.onSurfaceVariant,
                )
            }
        }

        HorizontalDivider(color = sem.border)

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            for (slot in card.hourly) {
                Column(
                    modifier = Modifier
                        .widthIn(min = 56.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(scheme.surfaceVariant)
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = formatWeatherHourShort(slot.time),
                        style = type.labelSmall,
                        color = scheme.onSurfaceVariant,
                    )
                    Icon(
                        imageVector = weatherIconFor(slot.icon, slot.rainPct),
                        contentDescription = null,
                        tint = scheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = RegionalFormatting.formatTempValue(slot.tempC, effectiveUnits),
                        style = type.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = scheme.onSurface,
                    )
                    Text(
                        text = "${slot.rainPct}% rain",
                        style = type.labelSmall,
                        color = scheme.primary,
                    )
                }
            }
        }

        card.bestWindow?.let { window ->
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(scheme.surfaceVariant)
                    .padding(horizontal = 12.dp, vertical = 9.dp),
            ) {
                Text(
                    text = window,
                    style = type.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = scheme.onSurface,
                )
            }
        }
    }
}

internal enum class GalleryBentoMode {
    SINGLE,
    TWO_UP,
    EDITORIAL_BENTO,
}

internal data class GalleryBentoLayout(
    val mode: GalleryBentoMode,
    val visibleCount: Int,
    val overflowCount: Int,
)

internal fun computeGalleryBentoLayout(imageCount: Int): GalleryBentoLayout = when {
    imageCount <= 1 -> GalleryBentoLayout(GalleryBentoMode.SINGLE, visibleCount = imageCount.coerceAtLeast(0), overflowCount = 0)
    imageCount == 2 -> GalleryBentoLayout(GalleryBentoMode.TWO_UP, visibleCount = 2, overflowCount = 0)
    else -> GalleryBentoLayout(GalleryBentoMode.EDITORIAL_BENTO, visibleCount = 3, overflowCount = (imageCount - 3).coerceAtLeast(0))
}

@Composable
fun ImageGalleryCard(card: GalleryCardModel) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val uriHandler = LocalUriHandler.current
    val images = card.images
    if (images.isEmpty()) return
    val layout = remember(images.size) { computeGalleryBentoLayout(images.size) }
    var lightboxIndex by remember(card) { mutableStateOf<Int?>(null) }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        when (layout.mode) {
            GalleryBentoMode.SINGLE -> {
                RemoteGalleryTile(
                    image = images[0],
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio(1.6f)
                        .clip(RoundedCornerShape(16.dp))
                        .border(1.dp, sem.border, RoundedCornerShape(16.dp))
                        .clickable { lightboxIndex = 0 },
                )
            }
            GalleryBentoMode.TWO_UP -> {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(176.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .border(1.dp, sem.border, RoundedCornerShape(16.dp)),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    RemoteGalleryTile(
                        image = images[0],
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .clickable { lightboxIndex = 0 },
                    )
                    RemoteGalleryTile(
                        image = images[1],
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .clickable { lightboxIndex = 1 },
                    )
                }
            }
            GalleryBentoMode.EDITORIAL_BENTO -> {
                // Full-width editorial 3-photo bento collage: 1 large hero left + 2 stacked right (tight 2dp gap).
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(216.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .border(1.dp, sem.border, RoundedCornerShape(16.dp)),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    RemoteGalleryTile(
                        image = images[0],
                        modifier = Modifier
                            .weight(1.45f)
                            .fillMaxHeight()
                            .clickable { lightboxIndex = 0 },
                    )
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight(),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        RemoteGalleryTile(
                            image = images[1],
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth()
                                .clickable { lightboxIndex = 1 },
                        )
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth()
                                .clickable { lightboxIndex = 2 },
                        ) {
                            RemoteGalleryTile(
                                image = images[2],
                                modifier = Modifier.fillMaxSize(),
                            )
                            if (layout.overflowCount > 0) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(Color.Black.copy(alpha = 0.48f)),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "+${layout.overflowCount}",
                                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = Color.White,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
        val footerText = listOfNotNull(card.title, images.firstOrNull()?.attribution).joinToString(" · ")
        if (footerText.isNotEmpty()) {
            Text(
                text = footerText,
                style = MaterialTheme.typography.labelSmall,
                color = scheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }

    val activeIdx = lightboxIndex
    if (activeIdx != null && activeIdx in images.indices) {
        GalleryLightboxDialog(
            title = card.title,
            images = images,
            currentIndex = activeIdx,
            onSelectIndex = { lightboxIndex = it.coerceIn(0, images.lastIndex) },
            onOpenSource = { url -> runCatching { uriHandler.openUri(url) } },
            onDismiss = { lightboxIndex = null },
        )
    }
}

@Composable
private fun GalleryLightboxDialog(
    title: String?,
    images: List<GalleryImageModel>,
    currentIndex: Int,
    onSelectIndex: (Int) -> Unit,
    onOpenSource: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val active = images[currentIndex]
    var bitmap by remember(active.url) { mutableStateOf<ImageBitmap?>(null) }

    LaunchedEffect(active.url) {
        bitmap = loadBoundedRemoteBitmap(active.url)
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = Color.Black.copy(alpha = 0.94f),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .padding(16.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = listOfNotNull(
                            title,
                            if (images.size > 1) "${currentIndex + 1} / ${images.size}" else null,
                        ).joinToString(" · "),
                        style = MaterialTheme.typography.titleSmall,
                        color = Color.White,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    CircleIconButton(
                        icon = Icons.Rounded.Close,
                        contentDescription = "Close photo viewer",
                        onClick = onDismiss,
                        container = Color.White.copy(alpha = 0.16f),
                        tint = Color.White,
                    )
                }

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(vertical = 12.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    val loaded = bitmap
                    if (loaded != null) {
                        Image(
                            bitmap = loaded,
                            contentDescription = active.alt,
                            contentScale = ContentScale.Fit,
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                    if (images.size > 1) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (currentIndex > 0) {
                                CircleIconButton(
                                    icon = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
                                    contentDescription = "Previous photo",
                                    onClick = { onSelectIndex(currentIndex - 1) },
                                    container = Color.Black.copy(alpha = 0.55f),
                                    tint = Color.White,
                                )
                            } else {
                                Spacer(Modifier.size(44.dp))
                            }
                            if (currentIndex < images.lastIndex) {
                                CircleIconButton(
                                    icon = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                                    contentDescription = "Next photo",
                                    onClick = { onSelectIndex(currentIndex + 1) },
                                    container = Color.Black.copy(alpha = 0.55f),
                                    tint = Color.White,
                                )
                            } else {
                                Spacer(Modifier.size(44.dp))
                            }
                        }
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(
                        modifier = Modifier.weight(1f).padding(end = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = active.alt,
                            style = MaterialTheme.typography.bodySmall,
                            color = Color.White,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        active.attribution?.let { attr ->
                            Text(
                                text = attr,
                                style = MaterialTheme.typography.labelSmall,
                                color = Color.White.copy(alpha = 0.72f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    active.sourceUrl?.let { url ->
                        FilledTonalButton(onClick = { onOpenSource(url) }) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(6.dp))
                            Text("Source")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RemoteGalleryTile(
    image: GalleryImageModel,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    var bitmap by remember(image.url) { mutableStateOf<ImageBitmap?>(null) }

    LaunchedEffect(image.url) {
        bitmap = loadBoundedRemoteBitmap(image.url)
    }

    Box(
        modifier = modifier.background(scheme.surfaceVariant),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = image.alt,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

private suspend fun loadBoundedRemoteBitmap(url: String): ImageBitmap? = withContext(Dispatchers.IO) {
    if (!isSafeHttpsImageUrl(url)) return@withContext null
    runCatching {
        val request = Request.Builder()
            .url(url)
            .header("User-Agent", "TeyrinCompanion/1.5")
            .build()
        galleryHttpClient.newCall(request).execute().use { response ->
            if (!response.isSuccessful) return@use null
            if (!isSafeHttpsImageUrl(response.request.url.toString())) return@use null
            val contentType = response.header("Content-Type").orEmpty().lowercase()
            if (!contentType.startsWith("image/")) return@use null
            val body = response.body ?: return@use null
            if (body.contentLength() > MAX_GALLERY_IMAGE_BYTES) return@use null
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(8_192)
            var total = 0
            body.byteStream().use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MAX_GALLERY_IMAGE_BYTES) return@use null
                    out.write(buf, 0, read)
                }
            }
            val bytes = out.toByteArray()
            if (bytes.isEmpty()) return@use null
            val opts = BitmapFactory.Options().apply { inPreferredConfig = Bitmap.Config.RGB_565 }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)?.asImageBitmap()
        }
    }.getOrNull()
}

@Composable
fun BarsComparisonCard(card: BarsCardModel) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(scheme.surface)
            .border(1.dp, sem.border, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        card.title?.let { title ->
            Text(
                text = title,
                style = type.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                color = scheme.onSurface,
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            for (item in card.items) {
                val barColor = when (item.tone?.lowercase()) {
                    "green" -> sem.success
                    "amber" -> sem.warning
                    "red" -> scheme.error
                    "muted" -> scheme.onSurfaceVariant
                    else -> scheme.primary
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = item.label,
                        style = type.bodyMedium,
                        color = scheme.onSurface,
                        modifier = Modifier.widthIn(min = 78.dp, max = 104.dp),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(8.dp)
                            .clip(RoundedCornerShape(999.dp))
                            .background(scheme.surfaceVariant),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxHeight()
                                .fillMaxWidth(item.ratio.coerceIn(0.05f, 1f))
                                .clip(RoundedCornerShape(999.dp))
                                .background(barColor),
                        )
                    }
                    Text(
                        text = item.value,
                        style = type.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = scheme.onSurface,
                    )
                }
            }
        }
        card.caption?.let { caption ->
            Text(
                text = caption,
                style = type.bodySmall,
                color = scheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
fun GeneratedImageCard(card: GeneratedImageCardModel) {
    val context = LocalContext.current
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var bitmap by remember(card.fileName) { mutableStateOf<ImageBitmap?>(null) }
    var showLightbox by remember { mutableStateOf(false) }
    var saveFeedback by remember { mutableStateOf<String?>(null) }

    val imageFile = remember(card.fileName) {
        File(File(context.cacheDir, "generated_images"), card.fileName)
    }

    LaunchedEffect(imageFile) {
        bitmap = withContext(Dispatchers.IO) {
            if (!imageFile.exists() || !imageFile.isFile) null
            else runCatching {
                BitmapFactory.decodeFile(imageFile.absolutePath)?.asImageBitmap()
            }.getOrNull()
        }
    }

    val ratio = remember(card.width, card.height) {
        (card.width.toFloat() / card.height.toFloat().coerceAtLeast(1f)).coerceIn(0.55f, 1.85f)
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(scheme.surface)
            .border(1.dp, sem.border, RoundedCornerShape(18.dp)),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(ratio)
                .background(scheme.surfaceVariant)
                .clickable(enabled = bitmap != null) { showLightbox = true },
            contentAlignment = Alignment.Center,
        ) {
            val loaded = bitmap
            if (loaded != null) {
                Image(
                    bitmap = loaded,
                    contentDescription = card.prompt.ifBlank { "Generated image" },
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Text(
                    text = "Image cached locally on the device that generated it",
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                    modifier = Modifier.padding(16.dp),
                )
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = saveFeedback ?: "${card.model} · ${card.width}×${card.height}",
                style = MaterialTheme.typography.labelSmall,
                color = scheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (bitmap != null && imageFile.exists()) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    CircleIconButton(
                        icon = Icons.Outlined.Download,
                        contentDescription = "Save to Photos",
                        onClick = {
                            scope.launch {
                                val ok = saveImageFileToPhotos(context, imageFile, card.mimeType, card.id)
                                saveFeedback = if (ok) "Saved to Photos" else "Use Share to save"
                            }
                        },
                        container = Color.Transparent,
                        tint = scheme.onSurfaceVariant,
                        iconSize = 18.dp,
                    )
                    CircleIconButton(
                        icon = Icons.Outlined.Share,
                        contentDescription = "Share image",
                        onClick = { shareGeneratedImageFile(context, imageFile, card.mimeType) },
                        container = Color.Transparent,
                        tint = scheme.onSurfaceVariant,
                        iconSize = 18.dp,
                    )
                }
            }
        }
    }

    if (showLightbox && bitmap != null) {
        Dialog(
            onDismissRequest = { showLightbox = false },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Surface(
                modifier = Modifier.fillMaxSize(),
                color = Color.Black.copy(alpha = 0.94f),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .statusBarsPadding()
                        .navigationBarsPadding()
                        .padding(16.dp),
                    verticalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                    ) {
                        CircleIconButton(
                            icon = Icons.Rounded.Close,
                            contentDescription = "Close preview",
                            onClick = { showLightbox = false },
                            container = Color.White.copy(alpha = 0.16f),
                            tint = Color.White,
                        )
                    }
                    Image(
                        bitmap = bitmap!!,
                        contentDescription = card.prompt.ifBlank { "Generated image" },
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .padding(vertical = 12.dp),
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (card.prompt.isNotBlank()) {
                            Text(
                                text = card.prompt,
                                style = MaterialTheme.typography.bodySmall,
                                color = Color.White.copy(alpha = 0.84f),
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (!saveFeedback.isNullOrBlank()) {
                            Text(
                                text = saveFeedback!!,
                                style = MaterialTheme.typography.labelMedium,
                                color = Color.White,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            FilledTonalButton(
                                onClick = {
                                    scope.launch {
                                        val ok = saveImageFileToPhotos(context, imageFile, card.mimeType, card.id)
                                        saveFeedback = if (ok) "Saved to Photos" else "Use Share to save"
                                    }
                                },
                                modifier = Modifier.weight(1f),
                            ) {
                                Icon(Icons.Outlined.Download, contentDescription = null, modifier = Modifier.size(18.dp))
                                Text("Save to Photos", modifier = Modifier.padding(start = 6.dp))
                            }
                            FilledTonalButton(
                                onClick = { shareGeneratedImageFile(context, imageFile, card.mimeType) },
                                modifier = Modifier.weight(1f),
                            ) {
                                Icon(Icons.Outlined.Share, contentDescription = null, modifier = Modifier.size(18.dp))
                                Text("Share", modifier = Modifier.padding(start = 6.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}

private suspend fun saveImageFileToPhotos(
    context: Context,
    file: File,
    mimeType: String,
    id: String,
): Boolean = withContext(Dispatchers.IO) {
    if (!file.exists()) return@withContext false
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        return@withContext false
    }
    runCatching {
        val resolver = context.contentResolver
        val ext = file.extension.ifBlank { "png" }
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, "teyrin_${id.take(24)}.$ext")
            put(MediaStore.Images.Media.MIME_TYPE, mimeType)
            put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Teyrin")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: return@runCatching false
        resolver.openOutputStream(uri)?.use { out ->
            file.inputStream().use { input -> input.copyTo(out) }
        } ?: return@runCatching false
        values.clear()
        values.put(MediaStore.Images.Media.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        true
    }.getOrDefault(false)
}

private fun shareGeneratedImageFile(
    context: Context,
    file: File,
    mimeType: String,
) {
    if (!file.exists()) return
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = mimeType
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching {
        context.startActivity(Intent.createChooser(intent, "Share generated image"))
    }
}
