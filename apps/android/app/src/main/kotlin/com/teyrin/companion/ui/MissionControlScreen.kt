package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.MergeType
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.teyrin.companion.data.BuildArtifactDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.MissionControlCampaignDto
import com.teyrin.companion.data.MissionControlDiffResponseDto
import com.teyrin.companion.data.MissionControlResourcePressureDto
import com.teyrin.companion.data.MissionControlStepDto
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import java.io.File
import java.util.Locale

private val ENGINE_OPTIONS = listOf(
    "auto" to "Auto",
    "native" to "Teyrin",
    "opencode" to "OpenCode",
    "claude-cli" to "Claude Code",
    "codex-cli" to "Codex",
    "gemini-cli" to "Gemini",
    "antigravity-cli" to "Antigravity",
)

private val BUDGET_PRESETS = listOf(1.0, 2.0, 5.0, 10.0)

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MissionControlCampaignCard(
    campaign: MissionControlCampaignDto,
    projectLabel: String?,
    busyStepKey: String?,
    isMerging: Boolean,
    isOffline: Boolean = false,
    highlighted: Boolean = false,
    onStepAction: (stepId: String, action: String) -> Unit,
    onInspectDiff: () -> Unit,
    onRequestMerge: () -> Unit,
    onDiscard: (() -> Unit)? = null,
    onOpenConversation: (() -> Unit)?,
) {
    val sem = LocalTeyrinColors.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val stepTitleById = remember(campaign.steps) { campaign.steps.associate { it.stepId to it.title } }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .then(
                if (highlighted) {
                    Modifier.border(2.dp, MaterialTheme.colorScheme.primary, RoundedCornerShape(22.dp))
                } else {
                    Modifier
                },
            )
            .padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = if (campaign.worktreeMissing) {
                    "Folder removed — safe to discard"
                } else {
                    formatOrchestrationStageLabel(campaign.status)
                },
                style = MaterialTheme.typography.labelMedium,
                color = if (campaign.worktreeMissing) sem.warning else campaignStatusColor(campaign.status),
            )
            Text(text = campaign.title, style = MaterialTheme.typography.titleMedium)
            Text(
                text = listOfNotNull(
                    projectLabel?.takeIf { it.isNotBlank() },
                    "${campaign.activeConcurrency} of ${campaign.maxConcurrency} workers",
                    if (campaign.budgetUsd > 0.0) {
                        "$${formatUsd(campaign.spentUsd)} of $${formatUsd(campaign.budgetUsd)}"
                    } else {
                        "$${formatUsd(campaign.spentUsd)}"
                    },
                    if (campaign.reservedUsd > 0.0) "$${formatUsd(campaign.reservedUsd)} held" else null,
                ).joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = muted,
            )
        }

        if (campaign.budgetUsd > 0.0) {
            val fraction = ((campaign.spentUsd + campaign.reservedUsd) / campaign.budgetUsd).toFloat().coerceIn(0f, 1f)
            LinearProgressIndicator(
                progress = { fraction },
                trackColor = MaterialTheme.colorScheme.surfaceVariant,
                gapSize = 0.dp,
                drawStopIndicator = {},
                modifier = Modifier
                    .fillMaxWidth()
                    .height(4.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .semantics { contentDescription = "Share of the spending limit used" },
            )
        }

        val route = listOfNotNull(
            campaign.worktreeBranch?.takeIf { it.isNotBlank() },
            campaign.baseBranch?.takeIf { it.isNotBlank() },
        ).joinToString(" → ")
        val commit = campaign.verifiedCommitSha?.takeIf { it.isNotBlank() }?.let { "commit ${it.take(10)}" }
        if (route.isNotEmpty() || commit != null) {
            Text(
                text = listOfNotNull(route.takeIf { it.isNotEmpty() }, commit).joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = muted,
            )
        }
        if (campaign.verificationPassed != null || !campaign.verificationSummary.isNullOrBlank()) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (campaign.verificationPassed != null) {
                    Icon(
                        imageVector = if (campaign.verificationPassed) Icons.Outlined.CheckCircle else Icons.Outlined.ErrorOutline,
                        contentDescription = if (campaign.verificationPassed) "Checks passed" else "Checks failed",
                        tint = if (campaign.verificationPassed) sem.success else MaterialTheme.colorScheme.error,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = campaign.verificationSummary
                        ?: if (campaign.verificationPassed == true) "Checks passed." else "Checks failed.",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }

        if (campaign.steps.isNotEmpty()) {
            Text(
                text = "Workers",
                style = MaterialTheme.typography.labelMedium,
                color = muted,
            )
            for (step in campaign.steps) {
                MissionControlStepCard(
                    step = step,
                    stepTitleById = stepTitleById,
                    busy = busyStepKey == "${campaign.goalRunId}:${step.stepId}",
                    onAction = { action -> onStepAction(step.stepId, action) },
                )
            }
        }

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (!campaign.worktreeMissing) {
                FilledTonalButton(onClick = onInspectDiff) { Text("See changes", maxLines = 1) }
                if (canApproveMerge(campaign)) {
                    Button(onClick = onRequestMerge, enabled = !isMerging && !isOffline) {
                        Text(
                            text = if (isMerging) "Merging" else "Merge",
                            maxLines = 1,
                        )
                    }
                }
            }
            if (onDiscard != null && !isCampaignActivelyRunning(campaign)) {
                TextButton(onClick = onDiscard, enabled = !isMerging && !isOffline) {
                    Text("Discard", maxLines = 1)
                }
            }
            if (onOpenConversation != null) {
                TextButton(onClick = onOpenConversation) { Text("Open chat", maxLines = 1) }
            }
        }
    }
}

/** A worker is one line of what and how, its latest note, and only the controls that apply now. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MissionControlStepCard(
    step: MissionControlStepDto,
    stepTitleById: Map<String, String>,
    busy: Boolean,
    onAction: (String) -> Unit,
) {
    val sem = LocalTeyrinColors.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val normalizedStatus = step.status.lowercase()
    val health = step.health?.lowercase()
    val healthColor = when (health) {
        "healthy" -> sem.success
        "degraded" -> sem.warning
        "stalled" -> MaterialTheme.colorScheme.error
        else -> muted
    }
    var expanded by remember(step.stepId) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .clickable(onClickLabel = if (expanded) "Hide details" else "Show details") { expanded = !expanded }
            .padding(start = 14.dp, end = 14.dp, top = 12.dp, bottom = 12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(healthColor))
            Text(text = step.title, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
            if (busy) {
                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
            } else {
                Text(
                    text = if (health == "degraded" || health == "stalled") {
                        health.replaceFirstChar { it.uppercase() }
                    } else {
                        step.status.replace('_', ' ').replaceFirstChar { it.uppercase() }
                    },
                    style = MaterialTheme.typography.labelMedium,
                    color = if (health == "degraded" || health == "stalled") healthColor else muted,
                )
            }
        }
        val how = listOfNotNull(
            step.engine?.takeIf { it.isNotBlank() }?.let(::formatEngineLabel),
            (step.modelId ?: step.providerId)?.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        if (how.isNotEmpty()) Text(text = how, style = MaterialTheme.typography.bodySmall, color = muted)

        val paused = step.pausedReason?.takeIf { it.isNotBlank() }
        val note = paused ?: step.progressNote?.takeIf { it.isNotBlank() }
        if (note != null) {
            Text(
                text = note,
                style = MaterialTheme.typography.bodySmall,
                color = if (paused != null) sem.warning else MaterialTheme.colorScheme.onSurface,
                maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (expanded) {
            val details = listOfNotNull(
                step.workerRole?.takeIf { it.isNotBlank() }?.let { "Role: $it" },
                step.branch?.takeIf { it.isNotBlank() }?.let { "Branch: $it" },
                step.commitSha?.takeIf { it.isNotBlank() }?.let { "Commit: ${it.take(10)}" },
                step.dependencies.takeIf { it.isNotEmpty() }
                    ?.joinToString(", ") { stepTitleById[it] ?: it }?.let { "Waits for: $it" },
                step.startedAt?.takeIf { it.isNotBlank() }?.let { "Started ${formatRelativeTime(it)}" },
                step.completedAt?.takeIf { it.isNotBlank() }?.let { "Ended ${formatRelativeTime(it)}" },
            )
            for (line in details) Text(text = line, style = MaterialTheme.typography.bodySmall, color = muted)
        }

        val showPause = normalizedStatus in setOf("running", "in_progress", "implementing", "queued", "pending", "verifying")
        val showResume = normalizedStatus == "paused"
        val showRetry = normalizedStatus in setOf("failed", "cancelled", "stalled", "paused")
        val showCancel = normalizedStatus !in setOf("completed", "cancelled", "succeeded", "done")
        if (showPause || showResume || showRetry || showCancel) {
            FlowRow(modifier = Modifier.offset(x = (-12).dp)) {
                if (showPause) TextButton(onClick = { onAction("pause") }, enabled = !busy) { Text("Pause") }
                if (showResume) TextButton(onClick = { onAction("resume") }, enabled = !busy) { Text("Resume") }
                if (showRetry) TextButton(onClick = { onAction("retry") }, enabled = !busy) { Text("Retry") }
                if (showCancel) {
                    TextButton(
                        onClick = { onAction("cancel") },
                        enabled = !busy,
                        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    ) { Text("Cancel") }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun MissionControlDiffBottomSheet(
    campaign: MissionControlCampaignDto?,
    diff: MissionControlDiffResponseDto?,
    isLoading: Boolean,
    isMerging: Boolean,
    isOffline: Boolean = false,
    onDismiss: () -> Unit,
    onRequestMerge: (MissionControlCampaignDto) -> Unit,
) {
    val sem = LocalTeyrinColors.current
    TeyrinSheet(title = campaign?.title ?: "Changes", onDismiss = onDismiss) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (isLoading) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.size(10.dp))
                    Text("Getting the changes", style = MaterialTheme.typography.bodyMedium)
                }
            } else if (diff != null) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (!diff.baseHeadSha.isNullOrBlank()) {
                        MissionChip(text = "From ${diff.baseHeadSha.take(10)}")
                    }
                    if (!diff.verifiedCommitSha.isNullOrBlank()) {
                        MissionChip(
                            text = "Checked ${diff.verifiedCommitSha.take(10)}",
                            fg = MaterialTheme.colorScheme.primary,
                            bg = MaterialTheme.colorScheme.primaryContainer,
                        )
                    }
                    MissionChip(text = "${diff.files.size} file${if (diff.files.size == 1) "" else "s"}")
                }

                if (campaign != null && !campaign.verificationSummary.isNullOrBlank()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(
                                if (campaign.verificationPassed == false) MaterialTheme.colorScheme.errorContainer
                                else sem.successContainer,
                            )
                            .padding(10.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            imageVector = if (campaign.verificationPassed == false) Icons.Outlined.WarningAmber else Icons.Outlined.CheckCircle,
                            contentDescription = null,
                            tint = if (campaign.verificationPassed == false) MaterialTheme.colorScheme.error else sem.success,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = campaign.verificationSummary,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }

                if (diff.files.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "Changed files",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        for (file in diff.files) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(MaterialTheme.colorScheme.surface)
                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = file.status.take(1).uppercase(),
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                    color = MaterialTheme.colorScheme.primary,
                                )
                                Text(
                                    text = file.path,
                                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = "+${file.additions}",
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                    color = sem.success,
                                )
                                Text(
                                    text = "-${file.deletions}",
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                    color = MaterialTheme.colorScheme.error,
                                )
                            }
                        }
                    }
                }

                if (diff.diffText.isNotBlank()) {
                    val lineCount = remember(diff.diffText) { diff.diffText.lineSequence().count() }
                    Text(
                        text = if (diff.truncated || lineCount > MAX_DIFF_LINES) "Part of the diff (open it on your computer to see it all)" else "Diff",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(sem.codeBackground)
                            .horizontalScroll(rememberScrollState())
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        for (line in diff.diffText.lineSequence().take(MAX_DIFF_LINES)) {
                            val (lineColor, lineBg) = when {
                                line.startsWith("+++") || line.startsWith("---") ->
                                    MaterialTheme.colorScheme.onSurfaceVariant to Color.Transparent
                                line.startsWith("+") ->
                                    sem.success to sem.successContainer.copy(alpha = 0.45f)
                                line.startsWith("-") ->
                                    MaterialTheme.colorScheme.error to MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.45f)
                                line.startsWith("@@") ->
                                    MaterialTheme.colorScheme.primary to MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.35f)
                                else -> sem.codeInk to Color.Transparent
                            }
                            Text(
                                text = line.ifEmpty { " " },
                                style = MaterialTheme.typography.bodySmall.copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    lineHeight = 15.sp,
                                ),
                                color = lineColor,
                                modifier = Modifier
                                    .background(lineBg)
                                    .padding(horizontal = 4.dp),
                            )
                        }
                    }
                } else {
                    Text(
                        text = "No text changes to show.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                if (campaign != null && canApproveMerge(campaign)) {
                    if (isOffline) {
                        Text(
                            text = "Reconnect to your computer to merge.",
                            style = MaterialTheme.typography.labelSmall,
                            color = sem.warning,
                        )
                    }
                    Button(
                        onClick = { onRequestMerge(campaign) },
                        enabled = !isMerging && !isOffline,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.AutoMirrored.Outlined.MergeType, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(8.dp))
                        Text(
                            "Merge into ${campaign.baseBranch ?: "main"}",
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NewObjectiveBottomSheet(
    state: CompanionUiState,
    onDismiss: () -> Unit,
    onLaunch: (
        prompt: String,
        projectId: String?,
        codeWorkspaceId: String?,
        chatMode: String,
        modelValue: String,
        engineId: String?,
        budgetUsd: Double?,
    ) -> Unit,
) {
    var prompt by remember { mutableStateOf("") }
    var selectedProjectId by remember { mutableStateOf(state.activeProjectId) }
    var selectedWorkspaceId by remember { mutableStateOf(state.activeCodeWorkspaceId) }
    var selectedMode by remember { mutableStateOf("orchestrate") }
    var selectedModel by remember { mutableStateOf(state.selectedModelValue) }
    var selectedEngine by remember { mutableStateOf("auto") }
    var budgetText by remember { mutableStateOf("2.00") }
    var showProjectMenu by remember { mutableStateOf(false) }
    var showWorkspaceMenu by remember { mutableStateOf(false) }
    var showModelMenu by remember { mutableStateOf(false) }

    val projectNames = remember(state.projects) { state.projects.associate { it.id to it.name } }
    val matchingWorkspaces = remember(state.codeWorkspaces, selectedProjectId) {
        state.codeWorkspaces.filter { it.projectId == null || it.projectId == selectedProjectId }
    }
    val activeWorkspace = matchingWorkspaces.find { it.id == selectedWorkspaceId }
    val selectedModelLabel = state.models.find { it.value == selectedModel }?.label ?: "Auto"
    val parsedBudget = budgetText.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull()
    val budgetValid = budgetText.trim().isEmpty() || (parsedBudget != null && parsedBudget > 0.0 && parsedBudget <= 500.0)

    TeyrinSheet(
        title = "Hand over a bigger job",
        subtitle = "Teyrin works on it on your computer and stops at your spending limit.",
        onDismiss = onDismiss,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            OutlinedTextField(
                value = prompt,
                onValueChange = { prompt = it },
                label = { Text("Goal") },
                placeholder = { Text("What should be done, and how will you know it worked?") },
                minLines = 3,
                maxLines = 5,
                modifier = Modifier.fillMaxWidth(),
            )

            SegmentedChoice(
                options = listOf("orchestrate" to "Several workers", "build" to "One worker"),
                selected = selectedMode,
                onSelect = { selectedMode = it },
            )

            // Project & coding folder pickers
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(modifier = Modifier.weight(1f)) {
                    val projectLabel = if (selectedProjectId == "workspace_root") {
                        "No project"
                    } else {
                        projectNames[selectedProjectId] ?: "No project"
                    }
                    PickerPillBox(
                        icon = Icons.Outlined.Folder,
                        label = "Project",
                        value = projectLabel,
                        onClick = { showProjectMenu = true },
                    )
                    DropdownMenu(expanded = showProjectMenu, onDismissRequest = { showProjectMenu = false }) {
                        DropdownMenuItem(
                            text = { Text("No project") },
                            trailingIcon = if (selectedProjectId == "workspace_root") {
                                { Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(16.dp)) }
                            } else null,
                            onClick = {
                                selectedProjectId = "workspace_root"
                                if (state.codeWorkspaces.find { it.id == selectedWorkspaceId }?.projectId !in setOf(null, "workspace_root")) {
                                    selectedWorkspaceId = state.codeWorkspaces.firstOrNull { it.projectId == null || it.projectId == "workspace_root" }?.id
                                }
                                showProjectMenu = false
                            },
                        )
                        organizeProjectsHierarchy(state.projects).forEach { item ->
                            val proj = item.project
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        text = if (item.isChild) "  ↳ ${proj.name}" else proj.name,
                                    )
                                },
                                trailingIcon = if (selectedProjectId == proj.id) {
                                    { Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(16.dp)) }
                                } else null,
                                onClick = {
                                    selectedProjectId = proj.id
                                    val valid = state.codeWorkspaces.find { it.id == selectedWorkspaceId }
                                        ?.let { it.projectId == null || it.projectId == proj.id } == true
                                    if (!valid) {
                                        selectedWorkspaceId = state.codeWorkspaces.firstOrNull { it.projectId == proj.id }?.id
                                    }
                                    showProjectMenu = false
                                },
                            )
                        }
                    }
                }

                Box(modifier = Modifier.weight(1f)) {
                    PickerPillBox(
                        icon = Icons.Outlined.Code,
                        label = "Folder",
                        value = activeWorkspace?.name ?: "None",
                        onClick = { showWorkspaceMenu = true },
                    )
                    DropdownMenu(expanded = showWorkspaceMenu, onDismissRequest = { showWorkspaceMenu = false }) {
                        DropdownMenuItem(
                            text = { Text("No folder") },
                            onClick = {
                                selectedWorkspaceId = null
                                showWorkspaceMenu = false
                            },
                        )
                        matchingWorkspaces.forEach { ws ->
                            DropdownMenuItem(
                                text = {
                                    Column {
                                        Text(ws.name)
                                        if (!ws.branch.isNullOrBlank()) {
                                            Text(
                                                ws.branch,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                },
                                trailingIcon = if (selectedWorkspaceId == ws.id) {
                                    { Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(16.dp)) }
                                } else null,
                                onClick = {
                                    selectedWorkspaceId = ws.id
                                    showWorkspaceMenu = false
                                },
                            )
                        }
                    }
                }
            }

            // Model picker
            Box(modifier = Modifier.fillMaxWidth()) {
                PickerPillBox(
                    icon = Icons.Outlined.Hub,
                    label = "Model",
                    value = selectedModelLabel,
                    onClick = { showModelMenu = true },
                )
                DropdownMenu(expanded = showModelMenu, onDismissRequest = { showModelMenu = false }) {
                    val options = state.models.ifEmpty {
                        listOf(
                            com.teyrin.companion.data.ModelOptionDto(
                                value = "auto",
                                routeId = "auto",
                                label = "Auto",
                                provider = "Auto",
                            ),
                        )
                    }
                    options.forEach { opt ->
                        DropdownMenuItem(
                            text = {
                                Column {
                                    Text(opt.label)
                                    Text(
                                        opt.provider,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            },
                            trailingIcon = if (selectedModel == opt.value) {
                                { Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(16.dp)) }
                            } else null,
                            onClick = {
                                selectedModel = opt.value
                                showModelMenu = false
                            },
                        )
                    }
                }
            }

            // Coding Engine chips
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Coding engine", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for ((engineId, label) in ENGINE_OPTIONS) {
                        FilterChipPill(label, selectedEngine == engineId) {
                            selectedEngine = engineId
                        }
                    }
                }
            }

            // Budget cap selector
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Spending limit", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (preset in BUDGET_PRESETS) {
                        val formatted = String.format(Locale.US, "%.2f", preset)
                        FilterChipPill("$$formatted", budgetText == formatted) {
                            budgetText = formatted
                        }
                    }
                }
                OutlinedTextField(
                    value = budgetText,
                    onValueChange = { budgetText = it },
                    label = { Text("US dollars, up to $500") },
                    singleLine = true,
                    isError = !budgetValid,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    supportingText = if (!budgetValid) {
                        { Text("Enter an amount from 0.01 to 500.") }
                    } else null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Button(
                onClick = {
                    onLaunch(
                        prompt.trim(),
                        selectedProjectId,
                        activeWorkspace?.id,
                        selectedMode,
                        selectedModel,
                        selectedEngine.takeUnless { it == "auto" },
                        parsedBudget,
                    )
                },
                enabled = prompt.isNotBlank() && budgetValid,
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
            ) {
                Text("Start")
            }
        }
    }
}

private const val MAX_DIFF_LINES = 400

@Composable
private fun PickerPillBox(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    value: String,
    onClick: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(MaterialTheme.colorScheme.surface)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 11.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = value,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun FilterChipPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Text(
        text = label,
        style = MaterialTheme.typography.labelMedium,
        color = if (selected) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(
                if (selected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
            )
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
    )
}

@Composable
internal fun MissionChip(
    text: String,
    fg: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    bg: Color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.8f),
) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall,
        color = fg,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .widthIn(max = 220.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

@Composable
private fun campaignStatusColor(status: String): Color {
    val sem = LocalTeyrinColors.current
    return when (status.lowercase()) {
        "completed", "merged" -> sem.success
        "failed", "cancelled" -> MaterialTheme.colorScheme.error
        "awaiting_merge_approval", "needs_verification", "needs_reconciliation", "paused" -> sem.warning
        else -> MaterialTheme.colorScheme.primary
    }
}

internal fun canApproveMerge(campaign: MissionControlCampaignDto): Boolean {
    if (campaign.worktreeMissing) return false
    if (campaign.verifiedCommitSha.isNullOrBlank()) return false
    val status = campaign.status.lowercase()
    if (status in setOf("completed", "merged", "cancelled", "failed")) return false
    return status in setOf("awaiting_merge_approval", "ready_to_merge", "verified") ||
        campaign.verificationPassed == true
}

internal fun isTerminalCampaignStatus(status: String): Boolean =
    status.lowercase() in setOf("completed", "merged", "cancelled", "failed")

internal fun formatUsd(amount: Double): String = String.format(Locale.US, "%.2f", amount)
