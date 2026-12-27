package com.teyrin.companion.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.BriefingSummaryDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ProactiveInboxItemDto
import com.teyrin.companion.ui.theme.LocalTeyrinColors

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProactiveInboxCard(
    item: ProactiveInboxItemDto,
    onApprove: () -> Unit,
    onSnooze: () -> Unit,
    onDismiss: () -> Unit,
) {
    val sem = LocalTeyrinColors.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    var expanded by remember(item.id) { mutableStateOf(false) }
    val (urgency, urgencyColor) = when (item.severity.lowercase()) {
        "urgent" -> "Urgent" to MaterialTheme.colorScheme.error
        "important" -> "Important" to sem.warning
        else -> null to muted
    }
    val context = listOfNotNull(
        item.source.replace('_', ' ').replaceFirstChar { it.uppercase() }.takeIf { it.isNotBlank() },
        formatRelativeTime(item.createdAt).takeIf { it.isNotBlank() },
    ).joinToString(" · ")
    val drafted = item.draftedAction?.prompt?.takeIf { it.isNotBlank() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .clickable(onClickLabel = if (expanded) "Show less" else "Show more") { expanded = !expanded }
            .padding(start = 18.dp, end = 18.dp, top = 16.dp, bottom = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (urgency != null) {
                Text(urgency, style = MaterialTheme.typography.labelMedium, color = urgencyColor)
            }
            Text(context, style = MaterialTheme.typography.labelMedium, color = muted)
        }
        Text(item.title, style = MaterialTheme.typography.titleMedium)
        Text(
            text = item.summary,
            style = MaterialTheme.typography.bodyMedium,
            color = muted,
            maxLines = if (expanded) Int.MAX_VALUE else 3,
            overflow = TextOverflow.Ellipsis,
        )
        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 6.dp)) {
                if (!item.detail.isNullOrBlank()) MarkdownContent(text = item.detail)
                if (drafted != null) {
                    Text(
                        text = "Teyrin will be asked to: $drafted",
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(sem.codeBackground)
                            .padding(14.dp),
                    )
                }
            }
        }
        FlowRow(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Button(onClick = onApprove, modifier = Modifier.padding(end = 6.dp)) {
                Text(item.draftedAction?.label ?: "Do it", maxLines = 1)
            }
            TextButton(onClick = onSnooze) { Text("Remind me later", maxLines = 1) }
            TextButton(onClick = onDismiss) { Text("Dismiss", maxLines = 1) }
        }
    }
}

@Composable
internal fun BriefingCard(
    item: BriefingSummaryDto,
    onRunNow: () -> Unit,
    onOpenChat: () -> Unit,
) {
    val sem = LocalTeyrinColors.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    var expanded by remember(item.runId) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .clickable(onClickLabel = if (expanded) "Show less" else "Show more") { expanded = !expanded }
            .padding(start = 18.dp, end = 18.dp, top = 16.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(item.scheduleName, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            // Success is the normal case and needs no badge.
            if (item.status == "completed") {
                Text(formatRelativeTime(item.completedAt), style = MaterialTheme.typography.labelMedium, color = muted)
            } else {
                Text(
                    text = item.status.replace('_', ' ').replaceFirstChar { it.uppercase() },
                    style = MaterialTheme.typography.labelMedium,
                    color = sem.warning,
                )
            }
        }
        if (expanded) {
            MarkdownContent(text = item.summary)
        } else {
            Text(
                text = plainPreview(item.summary),
                style = MaterialTheme.typography.bodyMedium,
                color = muted,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Row(modifier = Modifier.offset(x = (-12).dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            if (item.conversationId != null) {
                TextButton(onClick = onOpenChat) { Text("Open chat") }
            }
            TextButton(onClick = onRunNow) { Text("Run again now") }
        }
    }
}
