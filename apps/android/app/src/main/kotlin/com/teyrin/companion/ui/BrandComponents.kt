package com.teyrin.companion.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.teyrin.companion.R
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import com.teyrin.companion.ui.theme.TeyrinMarkCanvas
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Renders the Teyrin cyan-glass T emblem inside Teyrin's dark navy (#09131C) framed tile.
 */
@Composable
fun TeyrinLogoMark(
    size: Dp = 32.dp,
    cornerRadius: Dp = 9.dp,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(cornerRadius)
    val rimColor = Color(0x4738BDF8)
    Box(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(TeyrinMarkCanvas)
            .border(1.dp, rimColor, shape)
            .padding(size * 0.12f),
        contentAlignment = Alignment.Center,
    ) {
        Image(
            painter = painterResource(id = R.drawable.teyrin_mark),
            contentDescription = "Teyrin logo",
            contentScale = ContentScale.Fit,
            modifier = Modifier.fillMaxSize(),
        )
    }
}

private val LAST_UPDATED_TIME_FORMAT = DateTimeFormatter.ofPattern("HH:mm", Locale.US)

/**
 * Formats an ISO-8601 timestamp into a concise, honest "Last updated" label
 * suitable for disconnected or reconnecting banners and status pills.
 */
fun formatLastUpdatedLabel(
    isoTimestamp: String?,
    nowMs: Long = System.currentTimeMillis(),
): String {
    val clean = isoTimestamp?.trim().orEmpty()
    if (clean.isEmpty()) return "No live update yet"
    val instant = runCatching { Instant.parse(clean) }.getOrNull() ?: return "No live update yet"
    val diff = Duration.ofMillis((nowMs - instant.toEpochMilli()).coerceAtLeast(0L))
    return when {
        diff.toMinutes() < 1 -> "Updated just now"
        diff.toHours() < 1 -> "Updated ${diff.toMinutes()}m ago"
        diff.toDays() < 1 -> {
            val clock = LAST_UPDATED_TIME_FORMAT.format(instant.atZone(ZoneId.systemDefault()))
            "Updated at $clock"
        }
        diff.toDays() < 7 -> "Updated ${diff.toDays()}d ago"
        else -> "Updated ${clean.take(10)}"
    }
}

/**
 * Pure helper computing the honest connection status pill label.
 */
fun formatConnectionStatusLabel(
    state: ConnectionState,
    hostName: String,
    isDemoMode: Boolean = false,
    lastUpdatedAt: String? = null,
    nowMs: Long = System.currentTimeMillis(),
    cloudChatActive: Boolean = false,
): String {
    if (isDemoMode) return "Demo mode · Sample data"
    if (state == ConnectionState.UNPAIRED && cloudChatActive) {
        return "Cloud chat active"
    }
    val updatedSuffix = if (!lastUpdatedAt.isNullOrBlank()) {
        " · ${formatLastUpdatedLabel(lastUpdatedAt, nowMs)}"
    } else {
        ""
    }
    return when (state) {
        ConnectionState.CONNECTED -> "Connected · ${hostName.ifBlank { "your computer" }}"
        ConnectionState.CONNECTING -> "Connecting..."
        ConnectionState.RECONNECTING -> "Reconnecting...$updatedSuffix"
        ConnectionState.OFFLINE -> "Computer offline$updatedSuffix"
        ConnectionState.REVOKED -> "Access revoked"
        ConnectionState.UNPAIRED -> "Not paired"
    }
}

@Composable
fun ConnectionStatusPill(
    state: ConnectionState,
    hostName: String,
    isDemoMode: Boolean = false,
    lastUpdatedAt: String? = null,
    cloudChatActive: Boolean = false,
) {
    val sem = LocalTeyrinColors.current
    val dotColor = if (isDemoMode || (state == ConnectionState.UNPAIRED && cloudChatActive)) {
        MaterialTheme.colorScheme.primary
    } else {
        when (state) {
            ConnectionState.CONNECTED -> sem.success
            ConnectionState.CONNECTING -> MaterialTheme.colorScheme.primary
            ConnectionState.RECONNECTING -> sem.warning
            ConnectionState.OFFLINE -> MaterialTheme.colorScheme.onSurfaceVariant
            ConnectionState.REVOKED -> MaterialTheme.colorScheme.error
            ConnectionState.UNPAIRED -> MaterialTheme.colorScheme.onSurfaceVariant
        }
    }
    val label = formatConnectionStatusLabel(
        state = state,
        hostName = hostName,
        isDemoMode = isDemoMode,
        lastUpdatedAt = lastUpdatedAt,
        cloudChatActive = cloudChatActive,
    )
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
fun DemoModeBanner(
    onPairPc: () -> Unit,
    modifier: Modifier = Modifier,
) {
    NoticeBar(
        text = "You're looking at sample data",
        tone = NoticeTone.INFO,
        modifier = modifier.padding(horizontal = 16.dp, vertical = 6.dp),
        actionLabel = "Pair computer",
        onAction = onPairPc,
    )
}

/** Keeps the incognito promise in view, with the local-only switch and the way out beside it. */
@Composable
fun IncognitoBannerBar(
    localOnly: Boolean,
    busy: Boolean,
    onToggleLocalOnly: (Boolean) -> Unit,
    onClearAndExit: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(18.dp))
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(18.dp))
            .padding(start = 16.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .toggleable(value = localOnly, enabled = !busy, role = Role.Switch, onValueChange = onToggleLocalOnly),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Switch(checked = localOnly, enabled = !busy, onCheckedChange = null)
            Text(
                text = "Only use models on my computer",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.weight(1f),
            )
        }
        TextButton(onClick = onClearAndExit, enabled = !busy) { Text("Clear") }
    }
}
