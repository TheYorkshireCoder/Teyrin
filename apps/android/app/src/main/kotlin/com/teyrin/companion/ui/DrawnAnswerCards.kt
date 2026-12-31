package com.teyrin.companion.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import java.net.URI
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.pow

/*
 * Charts, product cards and place lists from the computer's answers. The rules
 * match ChartCard.tsx, AnswerCards.tsx and MapCard.tsx in the desktop app.
 */

data class ChartSeriesModel(val name: String, val values: List<Double?>)

data class ChartCardModel(
    val title: String?,
    val unit: String?,
    val note: String?,
    val isLine: Boolean,
    val labels: List<String>,
    val series: List<ChartSeriesModel>,
)

data class ProductCardModel(
    val title: String,
    val badge: String?,
    val tone: String?,
    val subtitle: String?,
    val price: String?,
    val priceNote: String?,
    val points: List<String>,
    val chips: List<String>,
    val url: String?,
)

data class ProductCardsModel(
    val title: String?,
    val link: String?,
    val linkNote: String?,
    val items: List<ProductCardModel>,
)

data class MapPlaceModel(
    val name: String,
    val description: String?,
    val lat: Double,
    val lon: Double,
)

data class MapCardModel(val title: String?, val places: List<MapPlaceModel>)

private val drawnCardJson = Json { ignoreUnknownKeys = true }

private fun parseObject(raw: String): JsonObject? =
    runCatching { drawnCardJson.parseToJsonElement(raw.trim()) as? JsonObject }.getOrNull()

private fun JsonObject.words(key: String, limit: Int): String? =
    (this[key] as? JsonPrimitive)?.contentOrNull
        ?.replace(Regex("\\s+"), " ")?.trim()?.take(limit)?.takeIf { it.isNotEmpty() }

private fun JsonObject.wordList(key: String, count: Int, limit: Int): List<String> =
    (this[key] as? JsonArray).orEmpty()
        .mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.take(limit)?.takeIf(String::isNotEmpty) }
        .take(count)

private fun JsonPrimitive.number(): Double? =
    if (isString) null else doubleOrNull?.takeIf { it.isFinite() }

fun parseChartCard(raw: String): ChartCardModel? {
    val obj = parseObject(raw) ?: return null
    val labels = (obj["labels"] as? JsonArray ?: return null).take(60)
        .map { (it as? JsonPrimitive)?.contentOrNull?.trim()?.take(60).orEmpty() }
    if (labels.size < 2) return null
    val series = (obj["series"] as? JsonArray ?: return null).take(6).mapNotNull { entry ->
        val item = entry as? JsonObject ?: return@mapNotNull null
        val source = item["values"] as? JsonArray ?: return@mapNotNull null
        val values = labels.indices.map { (source.getOrNull(it) as? JsonPrimitive)?.number() }
        if (values.all { it == null }) null else ChartSeriesModel(item.words("name", 60).orEmpty(), values)
    }
    if (series.isEmpty()) return null
    return ChartCardModel(
        title = obj.words("title", 120),
        unit = obj.words("unit", 16),
        note = obj.words("note", 240),
        isLine = obj.words("type", 10) == "line",
        labels = labels,
        series = series.mapIndexed { index, it -> if (it.name.isEmpty()) it.copy(name = "Series ${index + 1}") else it },
    )
}

fun parseProductCards(raw: String): ProductCardsModel? {
    val obj = parseObject(raw) ?: return null
    // Only the computer's own check adds the version, after it has dropped any
    // link the answer did not really use.
    val checked = (obj["schemaVersion"] as? JsonPrimitive)?.intOrNull == 1
    val items = (obj["items"] as? JsonArray).orEmpty().mapNotNull { entry ->
        val item = entry as? JsonObject ?: return@mapNotNull null
        ProductCardModel(
            title = item.words("title", 120) ?: return@mapNotNull null,
            badge = item.words("badge", 60),
            tone = item.words("tone", 10),
            subtitle = item.words("subtitle", 140),
            price = item.words("price", 60),
            priceNote = item.words("priceNote", 120),
            points = item.wordList("points", 5, 160),
            chips = item.wordList("chips", 5, 40),
            url = item.words("url", 2_048)?.takeIf { checked && isSafeHttpsSourceUrl(it) },
        )
    }.take(6)
    if (items.isEmpty()) return null
    return ProductCardsModel(
        title = obj.words("title", 120),
        link = obj.words("link", 60),
        linkNote = obj.words("linkNote", 100),
        items = items,
    )
}

fun parseMapCard(raw: String): MapCardModel? {
    val obj = parseObject(raw) ?: return null
    val places = (obj["places"] as? JsonArray).orEmpty().mapNotNull { entry ->
        val item = entry as? JsonObject ?: return@mapNotNull null
        MapPlaceModel(
            name = item.words("name", 120) ?: return@mapNotNull null,
            description = item.words("description", 240),
            lat = (item["lat"] as? JsonPrimitive)?.number()?.takeIf { it in -90.0..90.0 } ?: return@mapNotNull null,
            lon = (item["lon"] as? JsonPrimitive)?.number()?.takeIf { it in -180.0..180.0 } ?: return@mapNotNull null,
        )
    }.take(12)
    return if (places.isEmpty()) null else MapCardModel(obj.words("title", 120), places)
}

/** Opens whichever maps app the person uses, with the place already named. */
internal fun mapPlaceUri(place: MapPlaceModel): String {
    val spot = String.format(Locale.ROOT, "%.6f,%.6f", place.lat, place.lon)
    val name = java.net.URLEncoder.encode(place.name, "UTF-8").replace("+", "%20")
    return "geo:$spot?q=$spot($name)"
}

internal fun formatChartValue(value: Double, unit: String?, compact: Boolean = false): String {
    val size = abs(value)
    val money = unit != null && unit in setOf("£", "$", "€", "¥")
    val shorten = compact && size >= 10_000
    val (shown, suffix) = when {
        shorten && size >= 1_000_000_000 -> size / 1_000_000_000 to "B"
        shorten && size >= 1_000_000 -> size / 1_000_000 to "M"
        shorten -> size / 1_000 to "K"
        else -> size to ""
    }
    val format = NumberFormat.getNumberInstance(Locale.UK).apply {
        maximumFractionDigits = if (shorten) 1 else if (size >= 1_000) 0 else 2
        minimumFractionDigits = if (money && !shorten && size < 1_000 && value != floor(value)) 2 else 0
    }
    val text = format.format(shown) + suffix
    val sign = if (value < 0) "−" else ""
    return when {
        money -> "$sign$unit$text"
        unit == "%" || unit == "°C" || unit == "°F" -> "$sign$text$unit"
        unit != null && !compact -> "$sign$text $unit"
        else -> "$sign$text"
    }
}

/** Four or five round gridline values that cover the data. */
internal fun chartTicks(min: Double, max: Double, fromZero: Boolean): List<Double> {
    var low = if (fromZero) minOf(0.0, min) else min
    var high = if (fromZero) maxOf(0.0, max) else max
    if (low == high) {
        low -= abs(low).takeIf { it > 0 } ?: 1.0
        high += abs(high).takeIf { it > 0 } ?: 1.0
    }
    val rough = (high - low) / 4
    val power = 10.0.pow(floor(log10(rough)))
    val step = listOf(1.0, 2.0, 2.5, 5.0, 10.0).map { it * power }.firstOrNull { it >= rough } ?: (10 * power)
    val first = floor(low / step).toInt()
    val last = ceil(high / step).toInt()
    return (first..last).map { it * step }
}

/** Which labels fit under the chart without touching: always the first one. */
internal fun chartLabelStep(count: Int, widestLabel: Float, width: Float): Int {
    if (count <= 1 || width <= 0f) return 1
    val fit = floor(width / (widestLabel + 16f)).toInt().coerceAtLeast(1)
    return ceil(count.toDouble() / fit).toInt().coerceAtLeast(1)
}

private val CHART_COLOURS_LIGHT =
    listOf(0xFF0E8FB8, 0xFFF47230, 0xFF6A4CE2, 0xFFF2A600, 0xFFEE7FAC, 0xFF008A17).map { Color(it) }
private val CHART_COLOURS_DARK =
    listOf(0xFF2F9FC8, 0xFFE76624, 0xFF9887EF, 0xFFD28E05, 0xFFE24D8B, 0xFF0AAC23).map { Color(it) }

@Composable
private fun AnswerCardFrame(title: String?, content: @Composable ColumnScope.() -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(scheme.surface)
            .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        title?.let { CardHeading(it) }
        content()
    }
}

@Composable
private fun CardHeading(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
        color = MaterialTheme.colorScheme.onSurface,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AnswerChartCard(card: ChartCardModel) {
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val grid = LocalTeyrinColors.current.border
    // The person can pick a theme in Teyrin, so go by what is on screen.
    val dark = scheme.surface.luminance() < 0.5f
    val colours = if (dark) CHART_COLOURS_DARK else CHART_COLOURS_LIGHT
    val measurer = rememberTextMeasurer()
    val axisStyle = type.labelSmall.copy(color = scheme.onSurfaceVariant)
    val values = remember(card) { card.series.flatMap { it.values.filterNotNull() } }
    val ticks = remember(card) { chartTicks(values.min(), values.max(), fromZero = !card.isLine) }
    // Everything the picture shows, for someone who cannot see it.
    val spoken = remember(card) {
        card.series.joinToString(". ") { series ->
            series.name + ": " + card.labels.indices.mapNotNull { index ->
                series.values[index]?.let { "${card.labels[index]} ${formatChartValue(it, card.unit)}" }
            }.joinToString(", ")
        }
    }
    AnswerCardFrame(card.title) {
        if (card.series.size > 1) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                card.series.forEachIndexed { index, series ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Box(Modifier.size(10.dp).clip(CircleShape).background(colours[index]))
                        Text(series.name, style = type.bodySmall, color = scheme.onSurface)
                    }
                }
            }
        }
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(200.dp)
                .semantics { contentDescription = spoken },
        ) {
            val tickTexts = ticks.map { measurer.measure(formatChartValue(it, card.unit, compact = true), axisStyle) }
            val labelTexts = card.labels.map { measurer.measure(it, axisStyle, maxLines = 1) }
            val left = tickTexts.maxOf { it.size.width } + 8.dp.toPx()
            val bottom = size.height - labelTexts.maxOf { it.size.height } - 8.dp.toPx()
            val top = tickTexts.first().size.height / 2f
            val plotWidth = size.width - left
            val low = ticks.first()
            val span = ticks.last() - low
            fun y(value: Double) = bottom - ((value - low) / span).toFloat() * (bottom - top)
            ticks.forEachIndexed { index, tick ->
                drawLine(grid, Offset(left, y(tick)), Offset(size.width, y(tick)), 1.dp.toPx())
                val text = tickTexts[index]
                drawText(text, topLeft = Offset(left - 8.dp.toPx() - text.size.width, y(tick) - text.size.height / 2f))
            }
            val slot = plotWidth / card.labels.size
            fun x(index: Int) = left + slot * (index + 0.5f)
            val every = chartLabelStep(card.labels.size, labelTexts.maxOf { it.size.width }.toFloat(), plotWidth)
            labelTexts.forEachIndexed { index, text ->
                if (index % every == 0) {
                    val start = (x(index) - text.size.width / 2f)
                        .coerceIn(0f, (size.width - text.size.width).coerceAtLeast(0f))
                    drawText(text, topLeft = Offset(start, bottom + 8.dp.toPx()))
                }
            }
            if (card.isLine) {
                card.series.forEachIndexed { order, series ->
                    val path = Path()
                    var joined = false
                    series.values.forEachIndexed { index, value ->
                        if (value == null) {
                            joined = false
                        } else {
                            if (joined) path.lineTo(x(index), y(value)) else path.moveTo(x(index), y(value))
                            joined = true
                            drawCircle(colours[order], if (card.labels.size > 20) 1.5.dp.toPx() else 3.dp.toPx(), Offset(x(index), y(value)))
                        }
                    }
                    drawPath(path, colours[order], style = Stroke(2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
                }
            } else {
                val gap = 2.dp.toPx()
                val bar = ((slot * 0.72f - gap * (card.series.size - 1)) / card.series.size).coerceIn(1f, 40.dp.toPx())
                val group = bar * card.series.size + gap * (card.series.size - 1)
                card.series.forEachIndexed { order, series ->
                    series.values.forEachIndexed { index, value ->
                        if (value != null) {
                            val from = minOf(y(0.0), y(value))
                            val tall = abs(y(0.0) - y(value))
                            drawRoundRect(
                                color = colours[order],
                                topLeft = Offset(x(index) - group / 2 + order * (bar + gap), from),
                                size = Size(bar, tall),
                                cornerRadius = CornerRadius(minOf(3.dp.toPx(), bar / 2)),
                            )
                        }
                    }
                }
            }
        }
        val footer = listOfNotNull(card.unit?.takeIf { it.length > 1 && it != "°C" && it != "°F" }?.let { "In $it" }, card.note)
        if (footer.isNotEmpty()) {
            Text(footer.joinToString(" · "), style = type.bodySmall, color = scheme.onSurfaceVariant)
        }
    }
}

@Composable
fun ProductCardsBlock(card: ProductCardsModel) {
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    if (card.link != null && card.items.size > 1) {
        // Parts that make one set-up share a card, with what joins them between.
        AnswerCardFrame(card.title) {
            card.items.forEachIndexed { index, item ->
                if (index > 0) {
                    HorizontalDivider(color = LocalTeyrinColors.current.border)
                    Text(
                        text = listOfNotNull("⇅ ${card.link}", card.linkNote).joinToString(" · "),
                        style = type.labelLarge,
                        color = LocalTeyrinColors.current.success,
                    )
                    HorizontalDivider(color = LocalTeyrinColors.current.border)
                }
                ProductFacts(item)
            }
        }
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        card.title?.let { CardHeading(it) }
        for (item in card.items) {
            AnswerCardFrame(title = null) { ProductFacts(item) }
        }
        card.link?.let {
            Text(
                listOfNotNull(it, card.linkNote).joinToString(" · "),
                style = type.bodySmall,
                color = scheme.onSurfaceVariant,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ColumnScope.ProductFacts(item: ProductCardModel) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val uriHandler = LocalUriHandler.current
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        item.badge?.let {
            val (ink, paper) = when (item.tone) {
                "amber" -> sem.warning to sem.warningContainer
                "red" -> scheme.error to scheme.errorContainer
                "muted" -> scheme.onSurfaceVariant to scheme.surfaceVariant
                else -> sem.success to sem.successContainer
            }
            Pill(it, ink, paper)
        }
        CardHeading(item.title)
        item.subtitle?.let { Text(it, style = type.bodyMedium, color = scheme.onSurfaceVariant) }
        item.price?.let {
            Text(it, style = type.headlineSmall.copy(fontWeight = FontWeight.Bold), color = scheme.onSurface)
        }
        item.priceNote?.let {
            Text(it, style = type.bodySmall.copy(fontWeight = FontWeight.SemiBold), color = scheme.onSurface)
        }
    }
    if (item.chips.isNotEmpty()) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (chip in item.chips) Pill(chip, scheme.onSurface, scheme.surfaceVariant)
        }
    }
    if (item.points.isNotEmpty()) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (point in item.points) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("•", style = type.bodyMedium, color = scheme.onSurfaceVariant)
                    Text(point, style = type.bodyMedium, color = scheme.onSurface)
                }
            }
        }
    }
    item.url?.let { url ->
        val shop = remember(url) {
            runCatching { URI(url).host.removePrefix("www.") }.getOrNull() ?: "shop"
        }
        OutlinedButton(
            onClick = { runCatching { uriHandler.openUri(url) } },
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) {
            Text("View at $shop")
        }
    }
}

@Composable
private fun Pill(text: String, ink: Color, paper: Color) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium,
        color = ink,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(paper)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

@Composable
fun AnswerPlacesCard(card: MapCardModel) {
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val context = LocalContext.current
    AnswerCardFrame(card.title) {
        card.places.forEachIndexed { index, place ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClickLabel = "Open in maps", role = Role.Button) {
                        runCatching {
                            context.startActivity(
                                Intent(Intent.ACTION_VIEW, Uri.parse(mapPlaceUri(place)))
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            )
                        }
                    }
                    .heightIn(min = 48.dp)
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    Modifier.size(28.dp).clip(CircleShape).background(scheme.primary),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("${index + 1}", style = type.labelLarge, color = scheme.onPrimary)
                }
                Column(Modifier.weight(1f)) {
                    Text(
                        place.name,
                        style = type.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = scheme.onSurface,
                    )
                    place.description?.let { Text(it, style = type.bodySmall, color = scheme.onSurfaceVariant) }
                }
                Text("Map", style = type.labelLarge, color = scheme.primary)
            }
        }
    }
}
