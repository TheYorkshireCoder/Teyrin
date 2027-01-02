package com.teyrin.companion.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.ArtifactRefDto
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.CitationDto
import com.teyrin.companion.data.DetectedMobileArtifact
import com.teyrin.companion.data.MemoryUsedDto
import com.teyrin.companion.data.MobileDocumentExporter
import com.teyrin.companion.data.OrchestrationStepDto
import com.teyrin.companion.data.OrchestrationSummaryDto
import com.teyrin.companion.data.ToolStepDto
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import java.time.Instant
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal data class LivePlanStep(
    val title: String,
    val status: String,
)

internal fun livePlanFromSteps(steps: List<ToolStepDto>): List<LivePlanStep> {
    val preview = steps.lastOrNull { it.name == "plan.update" && it.status !in setOf("failed", "error") }
        ?.argsPreview ?: return emptyList()
    val plan = (runCatching { Json.parseToJsonElement(preview) }.getOrNull() as? JsonObject)
        ?.get("steps") as? JsonArray ?: return emptyList()
    return plan.take(12).mapNotNull { entry ->
        val step = entry as? JsonObject ?: return@mapNotNull null
        val title = (step["title"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val rawStatus = (step["status"] as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase()
        val status = when (rawStatus) {
            "done", "completed" -> "done"
            "in_progress", "active", "running" -> "in_progress"
            "failed", "error" -> "failed"
            "skipped" -> "skipped"
            else -> "pending"
        }
        LivePlanStep(title = title, status = status)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun UserMessageBubble(
    message: ChatMessageDto,
    onEditQueued: () -> Unit = {},
    canEditAndResend: Boolean = false,
    onEditAndResend: () -> Unit = {},
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    Column(
        modifier = Modifier.fillMaxWidth().padding(start = 44.dp),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (message.attachedNames.isNotEmpty()) {
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (name in message.attachedNames) {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(12.dp))
                            .background(MaterialTheme.colorScheme.surface)
                            .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(12.dp))
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.AttachFile,
                            contentDescription = "Attached",
                            modifier = Modifier.size(16.dp),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            text = name,
                            style = MaterialTheme.typography.labelMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 200.dp),
                        )
                    }
                }
            }
        }
        Text(
            text = message.content,
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
                .alpha(if (message.queuedForRun || message.pendingOffline) 0.62f else 1f)
                .clip(RoundedCornerShape(22.dp))
                .background(MaterialTheme.colorScheme.surfaceVariant)
                .combinedClickable(
                    onClick = {},
                    onLongClickLabel = "Copy message",
                    onLongClick = {
                        copyToClipboard(context, "Your message", message.content)
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    },
                )
                .padding(horizontal = 17.dp, vertical = 11.dp),
        )
        if (message.queuedForRun) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClickLabel = "Edit queued message", onClick = onEditQueued)
                    .heightIn(min = 40.dp)
                    .padding(horizontal = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "Queued",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "Edit",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
        } else if (message.pendingOffline) {
            Text(
                text = "Sends when your computer reconnects",
                style = MaterialTheme.typography.labelMedium,
                color = LocalTeyrinColors.current.warning,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            )
        } else if (canEditAndResend) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClickLabel = "Edit and resend message", role = Role.Button, onClick = onEditAndResend)
                    .heightIn(min = 36.dp)
                    .padding(horizontal = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Edit,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = "Edit & resend",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
internal fun AssistantMessageBlock(
    message: ChatMessageDto,
    isStreaming: Boolean,
    isStopping: Boolean = false,
    isWaitingForApproval: Boolean = false,
    canRegenerate: Boolean = false,
    onRegenerate: () -> Unit = {},
    onTryAgain: (() -> Unit)? = null,
    onOpenAsDocument: (DetectedMobileArtifact) -> Unit = {},
    onArtifactClick: (ArtifactRefDto) -> Unit,
    onReport: SendReplyReport,
) {
    val uriHandler = LocalUriHandler.current
    var showActivity by remember(message.id) { mutableStateOf(false) }
    var showSources by remember(message.id) { mutableStateOf(false) }
    val uniqueCitations = remember(message.citations) {
        message.citations.distinctBy { it.locator.trim().ifEmpty { it.id } }
    }
    val detectedDocument = remember(message.id, message.content, isStreaming) {
        if (isStreaming || message.content.isBlank()) null
        else MobileDocumentExporter.detectDocumentArtifact(message.content)
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val workSteps = remember(message.toolSteps) {
            message.toolSteps.filterNot { it.name == "plan.update" }
        }
        val finishedSteps = workSteps.filterNot { isStreaming && it.status.equals("running", ignoreCase = true) }
        if (finishedSteps.isNotEmpty() || (!isStreaming && !message.thinking.isNullOrBlank())) {
            ActivityLine(
                text = summarizeActivity(finishedSteps).ifEmpty { "Thought it through" },
                onClick = { showActivity = true },
            )
        }

        if (message.orchestration != null) {
            OrchestrationStatusCard(orchestration = message.orchestration, isStreaming = isStreaming)
        }

        val plan = remember(message.toolSteps) { livePlanFromSteps(message.toolSteps) }
        if (plan.isNotEmpty()) {
            LivePlanCard(plan = plan, messageId = message.id)
        }

        if (message.content.isNotBlank()) {
            val displayContent = rememberSmoothedStreamText(
                messageId = message.id,
                targetText = message.richContent ?: message.content,
                isStreaming = isStreaming,
            )
            if (displayContent.isNotEmpty()) {
                SelectionContainer {
                    MarkdownContent(
                        text = displayContent,
                        citations = message.citations,
                        isStreaming = isStreaming,
                        trustedMedia = !isStreaming && message.richContent != null,
                        onOpenSources = if (uniqueCitations.isNotEmpty()) { { showSources = true } } else null,
                    )
                }
            }
        }

        for (artifact in message.artifacts) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(MaterialTheme.colorScheme.surface)
                    .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(18.dp))
                    .clickable(onClickLabel = "Open file", role = Role.Button) { onArtifactClick(artifact) }
                    .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Outlined.Description,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.size(22.dp),
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        artifact.title,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        "${artifact.format.uppercase()} · ${formatFileSize(artifact.sizeBytes)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        if (detectedDocument != null) {
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(MaterialTheme.colorScheme.primaryContainer)
                    .clickable(onClickLabel = "Open as document", role = Role.Button) {
                        onOpenAsDocument(detectedDocument)
                    }
                    .heightIn(min = 42.dp)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Description,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onPrimaryContainer,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = "Open as document",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                )
                Text(
                    text = "· ${detectedDocument.kindLabel}",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.78f),
                )
            }
        }

        if (uniqueCitations.isNotEmpty()) {
            val sem = LocalTeyrinColors.current
            val hasInlineCitations = message.content.contains("[[cite:") || message.content.contains("[[source:")
            val sourcesLabel = if (hasInlineCitations) "Sources" else "Pages checked"
            val primaryDomain = remember(uniqueCitations) { shortCitationDomain(uniqueCitations.first()) }
            val countLabel = if (uniqueCitations.size == 1) {
                primaryDomain
            } else {
                "$primaryDomain +${uniqueCitations.size - 1}"
            }
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(MaterialTheme.colorScheme.surface)
                    .border(1.dp, sem.border, RoundedCornerShape(999.dp))
                    .clickable(onClickLabel = "View $sourcesLabel", role = Role.Button) { showSources = true }
                    .heightIn(min = 38.dp)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Language,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = sourcesLabel,
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    text = countLabel,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (isStreaming) {
            WorkingLine(
                text = describeCurrentWork(
                    steps = message.toolSteps,
                    hasContent = message.content.isNotBlank(),
                    isStopping = isStopping,
                    isWaitingForApproval = isWaitingForApproval,
                ),
                startedAt = message.createdAt,
                onClick = if (message.toolSteps.isEmpty() && message.thinking.isNullOrBlank()) {
                    null
                } else {
                    { showActivity = true }
                },
            )
        } else if (message.outcome != null) {
            if (onTryAgain != null) {
                TextButton(onClick = onTryAgain, modifier = Modifier.offset(x = (-12).dp)) {
                    Text("Try again")
                }
            }
        } else if (message.content.isNotBlank()) {
            if (message.memoriesUsed.isNotEmpty()) {
                MemoriesUsedPillsRow(memoriesUsed = message.memoriesUsed)
            }
            ReplyFooter(
                message = message,
                onReport = onReport,
                canRegenerate = canRegenerate,
                onRegenerate = onRegenerate,
            )
        }
    }

    if (showActivity) {
        ActivitySheet(message = message, isStreaming = isStreaming, onDismiss = { showActivity = false })
    }
    if (showSources && uniqueCitations.isNotEmpty()) {
        val hasInlineCitations = message.content.contains("[[cite:") || message.content.contains("[[source:")
        SourcesSheet(
            title = if (hasInlineCitations) "Sources" else "Pages checked",
            citations = uniqueCitations,
            onOpenUrl = { url -> runCatching { uriHandler.openUri(url) } },
            onDismiss = { showSources = false },
        )
    }
}

@Composable
private fun SourcesSheet(
    title: String = "Sources",
    citations: List<CitationDto>,
    onOpenUrl: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    TeyrinSheet(title = title, onDismiss = onDismiss) {
        GroupPanel {
            Column(modifier = Modifier.padding(vertical = 6.dp)) {
                for (cite in citations) {
                    val domain = shortCitationDomain(cite)
                    val opens = cite.locator.startsWith("https://") || cite.locator.startsWith("http://")
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = opens, onClickLabel = "Open $domain") {
                                onOpenUrl(cite.locator)
                            }
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = domain,
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = cite.title.ifBlank { cite.locator },
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val claimText = cite.claim?.trim().orEmpty()
                            if (claimText.isNotEmpty()) {
                                Text(
                                    text = claimText,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (!opens) {
                                Text(
                                    text = "Unverified source — link unavailable",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                        if (opens) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Subtle expandable "Used: <shortLabel>" pill(s) showing which saved facts informed a reply. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MemoriesUsedPillsRow(memoriesUsed: List<MemoryUsedDto>) {
    var expandedId by remember(memoriesUsed) { mutableStateOf<String?>(null) }
    val sem = LocalTeyrinColors.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (mem in memoriesUsed) {
                val isExpanded = expandedId == mem.recordId
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(MaterialTheme.colorScheme.surface)
                        .border(1.dp, sem.border, RoundedCornerShape(999.dp))
                        .clickable(
                            onClickLabel = if (isExpanded) "Hide memory details" else "Show memory details",
                            role = Role.Button,
                        ) {
                            expandedId = if (isExpanded) null else mem.recordId
                        }
                        .heightIn(min = 32.dp)
                        .padding(horizontal = 11.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = "Used: ${mem.shortLabel}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Icon(
                        imageVector = if (isExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }
        }
        val selected = memoriesUsed.firstOrNull { it.recordId == expandedId }
        AnimatedVisibility(visible = selected != null) {
            selected?.let { mem ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (mem.text.isNotBlank()) {
                        Text(
                            text = mem.text,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                    val metaParts = buildList {
                        val chatTitle = mem.sourceConversationTitle?.takeIf { it.isNotBlank() }
                        val date = mem.sourceDate?.takeIf { it.isNotBlank() }
                        when {
                            chatTitle != null && date != null -> add("From \"$chatTitle\" · $date")
                            chatTitle != null -> add("From \"$chatTitle\"")
                            date != null -> add("Saved $date")
                        }
                        mem.projectName?.takeIf { it.isNotBlank() }?.let { add("Project: $it") }
                    }
                    if (metaParts.isNotEmpty()) {
                        Text(
                            text = metaParts.joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}

/** The single quiet line that stands in for everything a reply did. Tap for the detail. */
@Composable
private fun ActivityLine(text: String, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .offset(x = (-8).dp)
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClickLabel = "Show what Teyrin did", role = Role.Button, onClick = onClick)
            .heightIn(min = 40.dp)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f, fill = false),
        )
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(20.dp),
        )
    }
}

/** Moves for as long as Teyrin is working, and says what it is doing right now. */
@Composable
internal fun WorkingLine(
    text: String,
    startedAt: String?,
    onClick: (() -> Unit)? = null,
) {
    val startMs = remember(startedAt) {
        runCatching { Instant.parse(startedAt.orEmpty()).toEpochMilli() }.getOrDefault(System.currentTimeMillis())
    }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(startMs) {
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1_000)
        }
    }
    val elapsed = (nowMs - startMs).coerceAtLeast(0) / 1_000

    Row(
        modifier = Modifier
            .offset(x = (-8).dp)
            .clip(RoundedCornerShape(12.dp))
            .then(
                if (onClick != null) {
                    Modifier.clickable(onClickLabel = "Show progress", role = Role.Button, onClick = onClick)
                } else {
                    Modifier
                },
            )
            .heightIn(min = 40.dp)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PulsingDots()
        Text(
            text = text,
            style = MaterialTheme.typography.titleMedium,
            color = MaterialTheme.colorScheme.primary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        // A ticking clock would make a screen reader talk over itself every second.
        if (elapsed >= 3) {
            Text(
                text = formatElapsed(elapsed),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                modifier = Modifier.clearAndSetSemantics {},
            )
        }
    }
}

@Composable
internal fun PulsingDots() {
    val transition = rememberInfiniteTransition(label = "working")
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        repeat(3) { index ->
            val glow by transition.animateFloat(
                initialValue = 0.25f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 520, easing = FastOutSlowInEasing),
                    repeatMode = RepeatMode.Reverse,
                    initialStartOffset = StartOffset(index * 170),
                ),
                label = "dot-$index",
            )
            Box(
                Modifier
                    .size(7.dp)
                    .alpha(glow)
                    .clip(CircleShape)
                    .background(MaterialTheme.colorScheme.primary),
            )
        }
    }
}

/** Copy, regenerate (standalone), report, and which model answered. Cost and routing reason appear on request. */
@Composable
private fun ReplyFooter(
    message: ChatMessageDto,
    onReport: SendReplyReport,
    canRegenerate: Boolean = false,
    onRegenerate: () -> Unit = {},
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    var copied by remember(message.id) { mutableStateOf(false) }
    var showDetail by remember(message.id) { mutableStateOf(false) }
    var showReport by remember(message.id) { mutableStateOf(false) }
    if (showReport) {
        ReportReplySheet(reply = message.content, onSend = onReport, onDismiss = { showReport = false })
    }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1_800)
            copied = false
        }
    }
    val detail = buildList {
        message.costUsd?.let { cost -> add(if (cost == 0.0) "No cost" else "Cost $${"%.4f".format(cost)}") }
        message.routeReason?.takeIf { it.isNotBlank() }?.let(::add)
    }.joinToString(" · ")

    Column(modifier = Modifier.offset(x = (-13).dp, y = (-6).dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button) {
                        copyToClipboard(context, "Teyrin reply", message.content)
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        copied = true
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                    contentDescription = if (copied) "Copied" else "Copy reply",
                    modifier = Modifier.size(18.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (canRegenerate) {
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .clickable(role = Role.Button, onClick = onRegenerate),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Regenerate reply",
                        modifier = Modifier.size(18.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button) { showReport = true },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Flag,
                    contentDescription = "Report reply",
                    modifier = Modifier.size(18.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (!message.modelLabel.isNullOrBlank()) {
                Text(
                    text = message.modelLabel,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .clip(RoundedCornerShape(12.dp))
                        .clickable(enabled = detail.isNotEmpty(), onClickLabel = "Cost and model choice") {
                            showDetail = !showDetail
                        }
                        .padding(horizontal = 8.dp, vertical = 12.dp),
                )
            }
        }
        AnimatedVisibility(visible = showDetail && detail.isNotEmpty()) {
            Text(
                text = detail,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 13.dp),
            )
        }
    }
}

@Composable
internal fun ActivitySheet(message: ChatMessageDto, isStreaming: Boolean, onDismiss: () -> Unit) {
    TeyrinSheet(title = "What Teyrin did", onDismiss = onDismiss) {
        if (message.toolSteps.isNotEmpty()) {
            GroupPanel {
                Column(modifier = Modifier.padding(vertical = 8.dp)) {
                    for (step in message.toolSteps) ActivityStepRow(step, isStreaming)
                }
            }
        }
        if (!message.thinking.isNullOrBlank()) {
            SectionLabel("Thinking", modifier = Modifier.padding(horizontal = 6.dp))
            SelectionContainer {
                Text(
                    text = message.thinking,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
            }
        }
    }
}

@Composable
private fun ActivityStepRow(step: ToolStepDto, isStreaming: Boolean) {
    val running = isStreaming && step.status.equals("running", ignoreCase = true)
    val problem = when (step.status.lowercase()) {
        "failed" -> "Failed"
        "denied" -> "Declined"
        "stopped" -> "Stopped"
        else -> null
    }
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(modifier = Modifier.size(20.dp), contentAlignment = Alignment.Center) {
            when {
                running -> CircularProgressIndicator(modifier = Modifier.size(15.dp), strokeWidth = 2.dp)
                problem != null -> Icon(
                    Icons.Rounded.Close,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.error,
                    modifier = Modifier.size(18.dp),
                )
                else -> Icon(
                    Icons.Rounded.Check,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        Text(
            text = formatToolStepLabel(step, running),
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = problem ?: step.durationMs?.let(::formatStepDuration).orEmpty(),
            style = MaterialTheme.typography.bodySmall,
            color = if (problem != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OrchestrationStatusCard(
    orchestration: OrchestrationSummaryDto,
    isStreaming: Boolean,
) {
    val sem = LocalTeyrinColors.current
    var stepsExpanded by remember(orchestration.workPackageId, isStreaming) {
        mutableStateOf(isStreaming && orchestration.goalSteps.isNotEmpty())
    }
    val stageLabel = formatOrchestrationStageLabel(orchestration.status)
    val (stageFg, stageBg) = when (orchestration.status.lowercase()) {
        "completed" -> sem.success to sem.successContainer
        "failed", "cancelled" -> MaterialTheme.colorScheme.error to MaterialTheme.colorScheme.errorContainer
        "awaiting_merge_approval", "needs_verification", "needs_reconciliation", "paused" ->
            sem.warning to sem.warningContainer
        else -> MaterialTheme.colorScheme.onPrimaryContainer to MaterialTheme.colorScheme.primaryContainer
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.weight(1f),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Hub,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = stageLabel,
                    style = MaterialTheme.typography.labelMedium,
                    color = stageFg,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(stageBg)
                        .padding(horizontal = 8.dp, vertical = 3.dp),
                )
                if (orchestration.parallelMode && orchestration.maxConcurrency != null) {
                    val active = orchestration.activeConcurrency ?: 0
                    Text(
                        text = "Parallel · $active/${orchestration.maxConcurrency}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else if (orchestration.totalSteps != null && orchestration.totalSteps > 0) {
                    val done = orchestration.completedSteps ?: 0
                    Text(
                        text = "$done/${orchestration.totalSteps} steps",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            val spendLabel = when {
                orchestration.spentUsd <= 0.0 -> "$0"
                orchestration.maxSpendUsd <= 0.0 -> "$${"%.2f".format(orchestration.spentUsd)} spent"
                else -> "$${"%.2f".format(orchestration.spentUsd)} / $${"%.2f".format(orchestration.maxSpendUsd)}"
            }
            Text(
                text = spendLabel,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        if (!orchestration.verificationSummary.isNullOrBlank()) {
            Text(
                text = orchestration.verificationSummary,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else if (!orchestration.escalationReason.isNullOrBlank()) {
            Text(
                text = orchestration.escalationReason,
                style = MaterialTheme.typography.bodyMedium,
                color = sem.warning,
            )
        }

        if (!orchestration.mergeCommitSha.isNullOrBlank()) {
            Text(
                text = "Merged ${orchestration.mergeCommitSha.take(8)}",
                style = MaterialTheme.typography.labelSmall,
                color = sem.success,
            )
        }

        if (orchestration.checks.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (check in orchestration.checks) {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (check.passed) sem.successContainer else MaterialTheme.colorScheme.errorContainer)
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = if (check.passed) Icons.Outlined.CheckCircle else Icons.Outlined.ErrorOutline,
                            contentDescription = null,
                            tint = if (check.passed) sem.success else MaterialTheme.colorScheme.error,
                            modifier = Modifier.size(13.dp),
                        )
                        Text(
                            text = check.name,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (check.passed) sem.success else MaterialTheme.colorScheme.error,
                        )
                    }
                }
            }
        }

        if (orchestration.goalSteps.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { stepsExpanded = !stepsExpanded }
                    .heightIn(min = 40.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "${orchestration.goalSteps.size} worker step${if (orchestration.goalSteps.size == 1) "" else "s"}",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Icon(
                    imageVector = if (stepsExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            AnimatedVisibility(visible = stepsExpanded) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (step in orchestration.goalSteps) {
                        OrchestrationStepRow(step)
                    }
                }
            }
        }
    }
}

@Composable
private fun OrchestrationStepRow(step: OrchestrationStepDto) {
    val sem = LocalTeyrinColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = step.title,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (!step.engine.isNullOrBlank()) {
                    Text(
                        text = formatEngineLabel(step.engine),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(MaterialTheme.colorScheme.primaryContainer)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                if (step.health == "degraded" || step.health == "stalled") {
                    Text(
                        text = step.health.replaceFirstChar { it.uppercase() },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (step.health == "stalled") MaterialTheme.colorScheme.error else sem.warning,
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(
                                if (step.health == "stalled") MaterialTheme.colorScheme.errorContainer
                                else sem.warningContainer,
                            )
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                Text(
                    text = step.status.replace('_', ' ').replaceFirstChar { it.uppercase() },
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        val meta = listOfNotNull(step.workerRole, step.modelId ?: step.providerId).joinToString(" · ")
        if (meta.isNotBlank()) {
            Text(
                text = meta,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        val note = step.pausedReason?.takeIf { it.isNotBlank() } ?: step.progressNote
        if (!note.isNullOrBlank()) {
            Text(
                text = note,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun LivePlanCard(
    plan: List<LivePlanStep>,
    messageId: String,
) {
    val sem = LocalTeyrinColors.current
    var expanded by remember(messageId) { mutableStateOf(true) }
    val doneCount = plan.count { it.status == "done" }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, sem.border, RoundedCornerShape(14.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { expanded = !expanded },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "Plan",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    text = "$doneCount of ${plan.size} done",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = if (expanded) "Hide plan" else "Show plan",
                modifier = Modifier.size(18.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
                for (step in plan) {
                    val isActive = step.status == "in_progress"
                    val isDone = step.status == "done"
                    val isFailed = step.status == "failed"
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        when {
                            isDone -> Icon(
                                imageVector = Icons.Outlined.CheckCircle,
                                contentDescription = "Done",
                                modifier = Modifier.size(17.dp),
                                tint = sem.success,
                            )
                            isFailed -> Icon(
                                imageVector = Icons.Outlined.ErrorOutline,
                                contentDescription = "Failed",
                                modifier = Modifier.size(17.dp),
                                tint = MaterialTheme.colorScheme.error,
                            )
                            isActive -> Box(
                                modifier = Modifier
                                    .size(17.dp)
                                    .clip(CircleShape)
                                    .border(2.dp, MaterialTheme.colorScheme.primary, CircleShape),
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(MaterialTheme.colorScheme.primary),
                                )
                            }
                            else -> Box(
                                modifier = Modifier
                                    .size(17.dp)
                                    .clip(CircleShape)
                                    .border(1.5.dp, sem.border, CircleShape),
                            )
                        }
                        Text(
                            text = step.title,
                            style = if (isActive) {
                                MaterialTheme.typography.bodyMedium
                            } else {
                                MaterialTheme.typography.bodySmall
                            },
                            color = when {
                                isActive -> MaterialTheme.colorScheme.onSurface
                                isFailed -> MaterialTheme.colorScheme.error
                                isDone -> MaterialTheme.colorScheme.onSurfaceVariant
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}
