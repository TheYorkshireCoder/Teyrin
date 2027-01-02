package com.teyrin.companion.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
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

data class AnswerCardImageModel(
    val url: String,
    val alt: String,
    val attribution: String?,
    val sourceTitle: String?,
    val sourceUrl: String?,
    val query: String?,
)

data class AnswerCardCalculatorModel(
    val base: Int,
    val label: String,
    val max: Int,
    val min: Int,
    val step: Int,
    val value: Int,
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
    val details: List<String> = emptyList(),
    val image: AnswerCardImageModel? = null,
    val amount: Double? = null,
    val unit: String? = null,
)

data class ProductCardsModel(
    val title: String?,
    val link: String?,
    val linkNote: String?,
    val items: List<ProductCardModel>,
    val kind: String? = null,
    val calculator: AnswerCardCalculatorModel? = null,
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

private fun parseAnswerCardCalculator(obj: JsonObject?): AnswerCardCalculatorModel? {
    if (obj == null) return null
    fun integer(name: String) = (obj[name] as? JsonPrimitive)?.intOrNull
    val base = integer("base") ?: return null
    val min = integer("min") ?: return null
    val max = integer("max") ?: return null
    val step = integer("step") ?: return null
    val requested = integer("value") ?: return null
    if (base <= 0 || base > 1_000 || min < 1 || max <= min || max > 1_000 || step <= 0 || step > 100) {
        return null
    }
    return AnswerCardCalculatorModel(
        base = base,
        label = obj.words("label", 40) ?: "Servings",
        max = max,
        min = min,
        step = step,
        value = requested.coerceIn(min, max),
    )
}

fun scaleAnswerCardAmount(amount: Double, calculator: AnswerCardCalculatorModel, servings: Int): Double {
    val selected = servings.coerceIn(calculator.min, calculator.max)
    return (amount * selected * 100.0 / calculator.base).let { kotlin.math.round(it) / 100.0 }
}

fun formatAnswerCardAmount(value: Double): String =
    NumberFormat.getNumberInstance(java.util.Locale.UK).apply { maximumFractionDigits = 2 }.format(value)

private fun parseAnswerCardImage(obj: JsonObject?): AnswerCardImageModel? {
    if (obj == null) return null
    val url = obj.words("url", 2_048)?.takeIf(::isSafeHttpsImageUrl) ?: return null
    return AnswerCardImageModel(
        url = url,
        alt = obj.words("alt", 160) ?: "Photo",
        attribution = obj.words("attribution", 120),
        sourceTitle = obj.words("sourceTitle", 120),
        sourceUrl = obj.words("sourceUrl", 2_048)?.takeIf(::isSafeHttpsSourceUrl),
        query = obj.words("query", 80),
    )
}

fun parseProductCards(raw: String, trustedMedia: Boolean = false): ProductCardsModel? {
    val obj = parseObject(raw) ?: return null
    // Only the computer's own check adds the version, after it has dropped any
    // link the answer did not really use and resolved any general photo.
    val checked = trustedMedia && (obj["schemaVersion"] as? JsonPrimitive)?.intOrNull == 1
    val photosResolved = trustedMedia && (obj["photosResolved"] as? JsonPrimitive)?.booleanOrNull == true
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
            details = item.wordList("details", 6, 240),
            image = if (checked || photosResolved) parseAnswerCardImage(item["image"] as? JsonObject) else null,
            amount = (item["amount"] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() && kotlin.math.abs(it) <= 1_000_000_000 },
            unit = item.words("unit", 16),
        )
    }.take(6)
    if (items.isEmpty()) return null
    val kind = obj.words("kind", 20)?.takeIf { it == "collection" || it == "picks" }
    return ProductCardsModel(
        title = obj.words("title", 120),
        link = obj.words("link", 60),
        linkNote = obj.words("linkNote", 100),
        items = items,
        kind = kind,
        calculator = if (kind == "collection") parseAnswerCardCalculator(obj["calculator"] as? JsonObject) else null,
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
    val calculator = card.calculator
    var servings by remember(calculator) { mutableStateOf(calculator?.value ?: 0) }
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
                ProductFacts(item, calculator, servings)
            }
        }
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        card.title?.let { CardHeading(it) }
        if (calculator != null) {
            AnswerCardCalculatorControls(calculator, servings) { servings = it }
        }
        for (item in card.items) {
            AnswerCardFrame(title = null) { ProductFacts(item, calculator, servings) }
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

@Composable
private fun AnswerCardCalculatorControls(
    calculator: AnswerCardCalculatorModel,
    servings: Int,
    onServingsChange: (Int) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        OutlinedButton(
            onClick = { onServingsChange((servings - calculator.step).coerceIn(calculator.min, calculator.max)) },
            enabled = servings > calculator.min,
            modifier = Modifier.heightIn(min = 44.dp).semantics {
                contentDescription = "Decrease ${calculator.label}"
            },
        ) {
            Text("−")
        }
        Text(
            text = "$servings ${calculator.label}",
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.weight(1f),
        )
        OutlinedButton(
            onClick = { onServingsChange((servings + calculator.step).coerceIn(calculator.min, calculator.max)) },
            enabled = servings < calculator.max,
            modifier = Modifier.heightIn(min = 44.dp).semantics {
                contentDescription = "Increase ${calculator.label}"
            },
        ) {
            Text("+")
        }
    }
}

@Composable
private fun AnswerCardStoryPhoto(image: AnswerCardImageModel) {
    var bitmap by remember(image.url) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(image.url) {
        bitmap = loadBoundedRemoteBitmap(image.url)
    }
    val loaded = bitmap ?: return
    Column(
        modifier = Modifier.width(104.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Image(
            bitmap = loaded,
            contentDescription = image.alt,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .fillMaxWidth()
                .height(88.dp)
                .clip(RoundedCornerShape(12.dp)),
        )
        image.attribution?.let {
            Text(
                text = it,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ColumnScope.ProductFacts(
    item: ProductCardModel,
    calculator: AnswerCardCalculatorModel? = null,
    servings: Int = 0,
) {
    val sem = LocalTeyrinColors.current
    val scheme = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val uriHandler = LocalUriHandler.current
    var showDetails by remember(item.title) { mutableStateOf(false) }
    val amount = item.amount?.let { base ->
        if (calculator != null) scaleAnswerCardAmount(base, calculator, servings) else base
    }
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
            amount?.let {
                Text(
                    text = formatAnswerCardAmount(it) + (item.unit?.let { unit -> " $unit" }.orEmpty()),
                    style = type.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = scheme.onSurface,
                )
            }
            item.price?.let {
                Text(it, style = type.headlineSmall.copy(fontWeight = FontWeight.Bold), color = scheme.onSurface)
            }
            item.priceNote?.let {
                Text(it, style = type.bodySmall.copy(fontWeight = FontWeight.SemiBold), color = scheme.onSurface)
            }
        }
        item.image?.let { AnswerCardStoryPhoto(it) }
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
    if (item.details.isNotEmpty()) {
        OutlinedButton(
            onClick = { showDetails = !showDetails },
            modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
        ) {
            Text(if (showDetails) "Hide details" else "Details")
        }
        if (showDetails) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for (detail in item.details) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("•", style = type.bodyMedium, color = scheme.onSurfaceVariant)
                        Text(detail, style = type.bodyMedium, color = scheme.onSurface)
                    }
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
    val measure = androidx.compose.ui.text.rememberTextMeasurer()
    AnswerCardFrame(card.title) {
        val west = card.places.minOf { it.lon }
        val east = card.places.maxOf { it.lon }
        val south = card.places.minOf { it.lat }
        val north = card.places.maxOf { it.lat }
        val longitudeSpan = (east - west).coerceAtLeast(0.001)
        val latitudeSpan = (north - south).coerceAtLeast(0.001)
        Canvas(Modifier.fillMaxWidth().height(136.dp).clip(RoundedCornerShape(12.dp))
            .background(scheme.surfaceVariant)
            .semantics { contentDescription = "Relative locations of the numbered places. Use the list for details and directions." }) {
            for (index in 1..3) {
                val x = size.width * index / 4
                val y = size.height * index / 4
                drawLine(scheme.outlineVariant, Offset(x, 0f), Offset(x, size.height))
                drawLine(scheme.outlineVariant, Offset(0f, y), Offset(size.width, y))
            }
            val margin = 24.dp.toPx()
            card.places.forEachIndexed { index, place ->
                val x = 0.5 + (place.lon - (east + west) / 2) / longitudeSpan
                val y = 0.5 - (place.lat - (north + south) / 2) / latitudeSpan
                val center = Offset(margin + x.toFloat() * (size.width - 2 * margin), margin + y.toFloat() * (size.height - 2 * margin))
                drawCircle(scheme.primary, radius = 12.dp.toPx(), center = center)
                val label = measure.measure("${index + 1}", style = type.labelSmall.copy(color = scheme.onPrimary))
                drawText(label, topLeft = center - Offset(label.size.width / 2f, label.size.height / 2f))
            }
        }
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
