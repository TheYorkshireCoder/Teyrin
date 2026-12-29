package com.teyrin.companion.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AcUnit
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.FilterDrama
import androidx.compose.material.icons.rounded.Grain
import androidx.compose.material.icons.rounded.Thunderstorm
import androidx.compose.material.icons.rounded.WaterDrop
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import kotlinx.coroutines.Dispatchers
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
    val obj: JsonObject = richCardJson.parseToJsonElement(raw.trim()).jsonObject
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
        val tempC = slot["tempC"]?.jsonPrimitive?.doubleOrNull?.roundToInt() ?: return@mapNotNull null
        val rainPct = (slot["rainPct"]?.jsonPrimitive?.doubleOrNull?.roundToInt() ?: return@mapNotNull null).coerceIn(0, 100)
        val icon = slot["icon"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "partly_cloudy" }
        val windKmh = slot["windKmh"]?.jsonPrimitive?.intOrNull
        if (time.isEmpty()) return@mapNotNull null
        WeatherSlotModel(time = time, tempC = tempC, rainPct = rainPct, icon = icon, windKmh = windKmh)
    }
    if (hourly.isEmpty()) return null
    val windSummary = obj["windSummary"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    val bestWindow = obj["bestWindow"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    WeatherCardModel(
        location = location,
        dateLabel = dateLabel,
        tempRangeC = tempRangeC,
        summary = summary,
        windSummary = windSummary,
        bestWindow = bestWindow,
        hourly = hourly,
    )
}.getOrNull()

fun parseGalleryCard(raw: String): GalleryCardModel? = runCatching {
    val obj = richCardJson.parseToJsonElement(raw.trim()).jsonObject
    val arr = obj["images"]?.jsonArray ?: return null
    val seen = mutableSetOf<String>()
    val images = arr.mapNotNull { entry ->
        val item = runCatching { entry.jsonObject }.getOrNull() ?: return@mapNotNull null
        val url = item["url"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        if (!isSafeHttpsImageUrl(url) || !seen.add(url)) return@mapNotNull null
        val alt = item["alt"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "Photo" }
        val sourceTitle = item["sourceTitle"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        val sourceUrl = item["sourceUrl"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { isSafeHttpsImageUrl(it) }
        val attribution = item["attribution"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        GalleryImageModel(
            url = url,
            alt = alt,
            sourceTitle = sourceTitle,
            sourceUrl = sourceUrl,
            attribution = attribution,
        )
    }.take(4)
    if (images.isEmpty()) return null
    val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    GalleryCardModel(title = title, images = images)
}.getOrNull()

fun parseBarsCard(raw: String): BarsCardModel? = runCatching {
    val obj = richCardJson.parseToJsonElement(raw.trim()).jsonObject
    val arr = obj["items"]?.jsonArray ?: return null
    val items = arr.take(8).mapNotNull { entry ->
        val item = runCatching { entry.jsonObject }.getOrNull() ?: return@mapNotNull null
        val label = item["label"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val value = item["value"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val ratio = item["ratio"]?.jsonPrimitive?.doubleOrNull?.toFloat()?.coerceIn(0.05f, 1f) ?: return@mapNotNull null
        if (label.isEmpty() || value.isEmpty()) return@mapNotNull null
        val tone = item["tone"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        BarsCardItemModel(label = label, value = value, ratio = ratio, tone = tone)
    }
    if (items.isEmpty()) return null
    val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    val caption = obj["caption"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    BarsCardModel(title = title, caption = caption, items = items)
}.getOrNull()

internal fun isRichCardLanguage(language: String): Boolean =
    when (language.trim().lowercase()) {
        "teyrin-weather", "teyrin-gallery", "teyrin-bars" -> true
        else -> false
    }

@Composable
fun RichCardPlaceholder(language: String) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val label = when (language.trim().lowercase()) {
        "teyrin-weather" -> "Loading weather forecast…"
        "teyrin-gallery" -> "Loading photos…"
        "teyrin-bars" -> "Loading comparison…"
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

private fun weatherIconFor(kind: String): ImageVector = when (kind.lowercase()) {
    "sun" -> Icons.Rounded.WbSunny
    "partly_cloudy" -> Icons.Rounded.FilterDrama
    "rain" -> Icons.Rounded.WaterDrop
    "storm" -> Icons.Rounded.Thunderstorm
    "snow" -> Icons.Rounded.AcUnit
    "fog" -> Icons.Rounded.Grain
    else -> Icons.Rounded.Cloud
}

@Composable
fun WeatherForecastCard(card: WeatherCardModel) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val primaryIcon = weatherIconFor(card.hourly.firstOrNull()?.icon ?: "partly_cloudy")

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
                    text = card.tempRangeC,
                    style = type.titleLarge.copy(fontWeight = FontWeight.Bold),
                    color = scheme.onSurface,
                )
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = card.summary,
                style = type.bodyMedium,
                color = scheme.onSurfaceVariant,
            )
            card.windSummary?.let { wind ->
                Text(
                    text = wind,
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
                        imageVector = weatherIconFor(slot.icon),
                        contentDescription = null,
                        tint = scheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = "${slot.tempC}°",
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

@Composable
fun ImageGalleryCard(card: GalleryCardModel) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val uriHandler = LocalUriHandler.current
    val images = card.images.take(4)
    if (images.isEmpty()) return

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(16.dp))
                .border(1.dp, sem.border, RoundedCornerShape(16.dp)),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            val rows = images.chunked(2)
            for (row in rows) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    for (img in row) {
                        RemoteGalleryTile(
                            image = img,
                            modifier = Modifier
                                .weight(1f)
                                .aspectRatio(1.55f)
                                .clickable(enabled = img.sourceUrl != null) {
                                    img.sourceUrl?.let { runCatching { uriHandler.openUri(it) } }
                                },
                        )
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
