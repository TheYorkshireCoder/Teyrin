package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material3.Button
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.ApprovalFieldDto
import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.ui.theme.LocalTeyrinColors

private val STARTERS = listOf(
    "Summarise my day",
    "What needs my attention?",
    "Search the web",
    "Help me draft a message",
)

private val STANDALONE_STARTERS = listOf(
    "Search the web",
    "Compare prices or quotes",
    "Plan a day out",
    "Help me draft a message",
)

@Composable
internal fun ConversationEmptyState(
    isIncognito: Boolean,
    contextLabel: String,
    onOpenOptions: () -> Unit,
    onSelectStarter: (String) -> Unit,
    modifier: Modifier = Modifier,
    reconnectPrompt: String? = null,
    isStandaloneCloudMode: Boolean = false,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val largeText = stacksChoices(LocalDensity.current.fontScale)
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (!reconnectPrompt.isNullOrBlank()) {
            Icon(Icons.Outlined.CloudOff, contentDescription = null, tint = muted, modifier = Modifier.size(44.dp))
            Text(
                text = "Messages unavailable offline",
                style = MaterialTheme.typography.headlineSmall,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(top = 10.dp).semantics { heading() },
            )
            Text(
                text = reconnectPrompt,
                style = MaterialTheme.typography.bodyMedium,
                color = muted,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(horizontal = 24.dp),
            )
            return@Column
        }
        if (isIncognito) {
            Icon(Icons.Outlined.VisibilityOff, contentDescription = null, tint = muted, modifier = Modifier.size(44.dp))
        } else {
            TeyrinLogoMark(size = if (largeText) 40.dp else 56.dp, cornerRadius = if (largeText) 12.dp else 17.dp)
        }
        Text(
            text = if (isIncognito) "Incognito chat" else "What can I help with?",
            style = MaterialTheme.typography.headlineSmall,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 10.dp).semantics { heading() },
        )
        if (isIncognito) {
            Text(
                text = "Not saved to your history or Teyrin's memory. It is cleared when you leave.",
                style = MaterialTheme.typography.bodyMedium,
                color = muted,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(horizontal = 24.dp),
            )
        }
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .clickable(onClickLabel = "Change model, project or folder", role = Role.Button, onClick = onOpenOptions)
                .heightIn(min = 44.dp)
                .padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = contextLabel,
                style = MaterialTheme.typography.bodyMedium,
                color = muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Icon(Icons.Rounded.KeyboardArrowDown, contentDescription = null, tint = muted, modifier = Modifier.size(18.dp))
        }
        if (!isIncognito) {
            val starters = if (isStandaloneCloudMode) STANDALONE_STARTERS else STARTERS
            Column(
                modifier = Modifier.padding(top = 14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                for (pair in starters.chunked(if (largeText) 1 else 2)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Min),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for (starter in pair) {
                            Text(
                                text = starter,
                                style = MaterialTheme.typography.labelLarge,
                                textAlign = TextAlign.Center,
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxHeight()
                                    .clip(RoundedCornerShape(18.dp))
                                    .background(MaterialTheme.colorScheme.surface)
                                    .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(18.dp))
                                    .clickable(role = Role.Button) { onSelectStarter(starter) }
                                    .heightIn(min = 48.dp)
                                    .padding(horizontal = 12.dp, vertical = 14.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

private const val COLLAPSED_PAYLOAD_LINES = 8

/**
 * The one approval card, used in chats and in Activity. Everything Teyrin wants to do can be read
 * in full before deciding, and "always allow" is never offered on the phone.
 */
@Composable
fun InlineApprovalCard(
    approval: ApprovalItemDto,
    hostName: String? = null,
    isOffline: Boolean = false,
    isSubmitting: Boolean = false,
    onOpenChat: (() -> Unit)? = null,
    onDecision: (String) -> Unit,
) {
    val sem = LocalTeyrinColors.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val scopeFacts = buildList {
        approval.scope?.let { scope ->
            val folder = scope.worktreePath?.split('/', '\\')?.lastOrNull { it.isNotBlank() }
            when {
                !folder.isNullOrBlank() -> add("Folder" to folder)
                !scope.workspaceId.isNullOrBlank() -> add("Workspace" to scope.workspaceId)
            }
            if (!scope.targetBranch.isNullOrBlank()) add("Branch" to scope.targetBranch)
            if (!scope.targetOrigin.isNullOrBlank()) add("Target" to scope.targetOrigin)
            if (scope.permittedDomains.isNotEmpty()) add("Websites" to scope.permittedDomains.joinToString(", "))
        }
        if (!approval.expectedHeadSha.isNullOrBlank()) add("Commit" to approval.expectedHeadSha.take(12))
    }
    // Session scope only when the Mac explicitly permits it, and never for merges pinned to a commit.
    val allowSessionPermitted = approval.allowAlwaysPermitted && approval.expectedHeadSha.isNullOrBlank()
    val payload = approval.payloadText.trim()
    val payloadRepeatsFields = remember(approval) {
        approval.fields.isNotEmpty() &&
            isApprovalPayloadRedundant(approval.summary, approval.destination, approval.fields, approval.payloadText)
    }
    var showPayload by remember(approval.approvalId) { mutableStateOf(!payloadRepeatsFields) }
    var showAll by remember(approval.approvalId) { mutableStateOf(false) }
    var isCut by remember(approval.approvalId) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(22.dp))
            .padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Outlined.Shield, contentDescription = null, tint = sem.warning, modifier = Modifier.size(18.dp))
            Text(
                text = if (!hostName.isNullOrBlank()) "Needs your approval · on $hostName" else "Needs your approval",
                style = MaterialTheme.typography.labelMedium,
                color = sem.warning,
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(approval.title, style = MaterialTheme.typography.titleLarge)
            if (approval.summary.isNotBlank() && approval.summary.trim() != approval.title.trim()) {
                Text(approval.summary, style = MaterialTheme.typography.bodyMedium, color = muted)
            }
        }
        val facts = approval.fields.map { it.label to it.value } + scopeFacts
        if (facts.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for ((label, value) in facts) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.bodySmall,
                            color = muted,
                            modifier = Modifier.weight(0.32f),
                        )
                        Text(text = value, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(0.68f))
                    }
                }
            }
        }
        if (payload.isNotEmpty()) {
            if (showPayload) {
                Text(
                    text = payload,
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    maxLines = if (showAll) Int.MAX_VALUE else COLLAPSED_PAYLOAD_LINES,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = { if (!showAll) isCut = it.hasVisualOverflow },
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(sem.codeBackground)
                        .padding(14.dp),
                )
            }
            if (!showPayload || isCut) {
                TextButton(
                    modifier = Modifier.offset(x = (-12).dp),
                    onClick = {
                        if (!showPayload) showPayload = true else showAll = !showAll
                    },
                ) {
                    Text(
                        when {
                            !showPayload -> "Show exactly what will be sent"
                            showAll -> "Show less"
                            else -> "Show everything"
                        },
                    )
                }
            }
        }
        if (isOffline) {
            Text(
                text = "Reconnect to your computer to answer this.",
                style = MaterialTheme.typography.bodySmall,
                color = sem.warning,
            )
        }
        val actionsEnabled = !isOffline && !isSubmitting
        val allowLabel = if (isSubmitting) "Sending…" else "Allow once"
        // Large text gets one button per line, so neither answer is ever cut short.
        if (stacksChoices(LocalDensity.current.fontScale)) {
            Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                DenyButton(actionsEnabled, Modifier.fillMaxWidth()) { onDecision("deny") }
                AllowOnceButton(allowLabel, actionsEnabled, Modifier.fillMaxWidth()) { onDecision("allow_once") }
            }
        } else {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                DenyButton(actionsEnabled, Modifier.weight(1f)) { onDecision("deny") }
                AllowOnceButton(allowLabel, actionsEnabled, Modifier.weight(1f)) { onDecision("allow_once") }
            }
        }
        if (allowSessionPermitted || onOpenChat != null) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.offset(x = (-12).dp)) {
                if (allowSessionPermitted) {
                    TextButton(onClick = { onDecision("allow_session") }, enabled = actionsEnabled) {
                        Text("Allow for this session")
                    }
                }
                if (onOpenChat != null) {
                    TextButton(onClick = onOpenChat) { Text("Open chat") }
                }
            }
        }
    }
}

@Composable
private fun DenyButton(enabled: Boolean, modifier: Modifier, onClick: () -> Unit) {
    FilledTonalButton(onClick = onClick, enabled = enabled, modifier = modifier.heightIn(min = 50.dp)) { Text("Deny") }
}

@Composable
private fun AllowOnceButton(label: String, enabled: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Button(onClick = onClick, enabled = enabled, modifier = modifier.heightIn(min = 50.dp)) { Text(label) }
}

/** From here two short choices no longer sit side by side on a phone without being cut. */
internal fun stacksChoices(fontScale: Float): Boolean = fontScale >= 1.3f

internal fun isApprovalPayloadRedundant(
    summary: String,
    destination: String?,
    fields: List<ApprovalFieldDto>,
    payloadText: String,
): Boolean {
    val lines = payloadText.lines().map { it.trim() }.filter { it.isNotEmpty() }
    if (lines.isEmpty()) return true
    val knownFragments = buildSet {
        if (summary.isNotBlank()) add(summary.trim())
        if (!destination.isNullOrBlank()) add(destination.trim())
        for (field in fields) {
            val label = field.label.trim()
            val value = field.value.trim()
            if (value.isNotEmpty()) add(value)
            if (label.isNotEmpty() && value.isNotEmpty()) add("$label: $value")
        }
    }
    return lines.all { line ->
        // A line that says more than the summary is never redundant: it may carry an extra recipient.
        line in knownFragments || knownFragments.any { fragment -> fragment.contains(line) }
    }
}
