package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.MergeType
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.AutomationDto
import com.teyrin.companion.data.BriefingSummaryDto
import com.teyrin.companion.data.BuildArtifactDto
import com.teyrin.companion.data.ChiefOfStaffBriefingDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.MissionControlCampaignDto
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import java.io.File

private val ACTIVE_RUNNING_CAMPAIGN_STATUSES = setOf(
    "running",
    "in_progress",
    "implementing",
    "verifying",
    "planning",
    "queued",
)

private val ACTIVE_BUILD_OPERATION_STATUSES = setOf(
    "running",
    "queued",
    "starting",
    "cancelling",
)

internal fun isCampaignActivelyRunning(campaign: MissionControlCampaignDto): Boolean {
    if (isTerminalCampaignStatus(campaign.status)) return false
    if (campaign.activeConcurrency > 0) return true
    return campaign.status.lowercase() in ACTIVE_RUNNING_CAMPAIGN_STATUSES
}

/**
 * True only when work is actively executing on the Mac (chat run, running worker, or active build).
 * Idle, completed, paused-only, and awaiting-merge-only campaigns do NOT show the live banner.
 */
fun hasActiveLiveWork(state: CompanionUiState): Boolean {
    if (!state.activeRunId.isNullOrBlank()) return true
    if (state.conversations.any { it.hasActiveRun }) return true
    if (state.missionControlCampaigns.any { isCampaignActivelyRunning(it) }) return true
    if (state.buildRelease?.operations?.any { it.status.lowercase() in ACTIVE_BUILD_OPERATION_STATUSES } == true) {
        return true
    }
    return false
}

/** How many things wait for the owner or are running, shown on the Automations tab. */
fun computeAutomationsBadgeCount(state: CompanionUiState): Int =
    state.pendingApprovals.size +
        state.proactiveUnreadCount +
        state.missionControlCampaigns.count {
            !it.worktreeMissing && (canApproveMerge(it) || isCampaignActivelyRunning(it))
        }

/**
 * True when the phone cannot trust live Mac state without confirmation.
 */
fun isDisconnectedFromMac(state: CompanionUiState): Boolean =
    !state.isDemoMode && (
        state.connectionState == ConnectionState.OFFLINE ||
            state.connectionState == ConnectionState.RECONNECTING ||
            !state.syncWarning.isNullOrBlank()
        )

@Composable
fun AutomationsScreen(
    state: CompanionUiState,
    showBuilds: Boolean,
    onSetShowBuilds: (Boolean) -> Unit,
    highlightedGoalRunId: String? = null,
    onClearHighlightedGoal: () -> Unit = {},
    onRefresh: () -> Unit,
    onStopActiveRun: () -> Unit,
    onDecideApproval: (approvalId: String, decision: String, payloadDigest: String?) -> Unit,
    onRunBriefingNow: (String) -> Unit,
    onSetAutomationEnabled: (scheduleId: String, enabled: Boolean) -> Unit,
    onApproveProactive: (String) -> Unit,
    onSnoozeProactive: (String) -> Unit,
    onDismissProactive: (String) -> Unit,
    onDismissAllProactive: () -> Unit = {},
    onStepAction: (goalRunId: String, stepId: String, action: String) -> Unit,
    onInspectDiff: (goalRunId: String) -> Unit,
    onDismissDiff: () -> Unit,
    onMergeGoal: (goalRunId: String, expectedCommitSha: String) -> Unit,
    onDiscardGoal: (goalRunId: String) -> Unit = {},
    onRunBrief: () -> Unit = {},
    onApproveBriefProposal: (proposalId: String) -> Unit = {},
    onDismissBriefProposal: (proposalId: String) -> Unit = {},
    onOpenConversation: (String) -> Unit,
    onStartObjective: (
        prompt: String,
        projectId: String?,
        codeWorkspaceId: String?,
        chatMode: String,
        modelValue: String,
        engineId: String?,
        budgetUsd: Double?,
    ) -> Unit,
    onDismissFeedback: () -> Unit,
    onRefreshBuildRelease: () -> Unit,
    onPlanBuild: (workspaceId: String, profileId: String, platform: String, kind: String, version: String?) -> Unit,
    onStartBuild: (destinationId: String?, track: String?) -> Unit,
    onClearBuildPlan: () -> Unit,
    onCancelOperation: (operationId: String) -> Unit,
    onPrepareRelease: (runId: String, purpose: String) -> Unit,
    onReleaseAction: (runId: String, action: String, digest: String?) -> Unit,
    onDismissReleaseApproval: () -> Unit,
    onDownloadBuildArtifact: suspend (BuildArtifactDto) -> Result<File>,
    modifier: Modifier = Modifier,
) {
    val sem = LocalTeyrinColors.current
    var showNewObjectiveSheet by remember { mutableStateOf(false) }
    var showClearStaleConfirm by remember { mutableStateOf(false) }
    var mergeConfirmationCampaign by remember { mutableStateOf<MissionControlCampaignDto?>(null) }
    var diffInspectGoalId by remember { mutableStateOf<String?>(null) }
    var codingRunsExpanded by remember(highlightedGoalRunId) {
        mutableStateOf(highlightedGoalRunId != null)
    }
    val listState = rememberLazyListState()

    val isDisconnected = isDisconnectedFromMac(state)
    val isLiveRunning = remember(state) { hasActiveLiveWork(state) }
    val activeRunsCount = remember(state.missionControlCampaigns) {
        state.missionControlCampaigns.count { !isTerminalCampaignStatus(it.status) }
    }
    val mergeApprovalCampaigns = remember(state.missionControlCampaigns) {
        state.missionControlCampaigns.filter { canApproveMerge(it) }
    }
    val sortedInbox = remember(state.proactiveItems) {
        val rank = mapOf("urgent" to 0, "important" to 1, "info" to 2)
        state.proactiveItems.sortedBy { rank[it.severity.lowercase()] ?: 3 }
    }
    val projectNames = remember(state.projects) {
        state.projects.associate { it.id to it.name }
    }
    val totalWorkersActive = remember(state.missionControlCampaigns) {
        state.missionControlCampaigns.sumOf { it.activeConcurrency }
    }
    val totalSpentUsd = remember(state.missionControlCampaigns) {
        state.missionControlCampaigns.sumOf { it.spentUsd }
    }
    val totalBudgetUsd = remember(state.missionControlCampaigns) {
        state.missionControlCampaigns.sumOf { it.budgetUsd }
    }
    val activeChatRunsCount = remember(state.conversations, state.activeRunId) {
        val fromConvs = state.conversations.count { it.hasActiveRun }
        if (fromConvs > 0) fromConvs else if (!state.activeRunId.isNullOrBlank()) 1 else 0
    }
    val activeBuildOpsCount = remember(state.buildRelease) {
        state.buildRelease?.operations?.count { it.status.lowercase() in ACTIVE_BUILD_OPERATION_STATUSES } ?: 0
    }

    val staleCampaigns = remember(state.missionControlCampaigns) {
        state.missionControlCampaigns.filter { it.worktreeMissing }
    }
    val orderedCampaigns = remember(state.missionControlCampaigns, highlightedGoalRunId) {
        state.missionControlCampaigns
            .sortedByDescending { it.goalRunId == highlightedGoalRunId }
    }
    val hasActiveCoding = remember(orderedCampaigns) {
        orderedCampaigns.any { isCampaignActivelyRunning(it) }
    }
    val showCodingBody = codingRunsExpanded || hasActiveCoding || highlightedGoalRunId != null
    val latestBriefing = remember(state.briefings) {
        state.briefings.groupBy { it.scheduleId }.mapValues { (_, runs) -> runs.maxBy { it.completedAt } }
    }
    LaunchedEffect(highlightedGoalRunId) {
        if (highlightedGoalRunId != null) runCatching { listState.scrollToItem(0) }
    }

    val approvalItems: LazyListScope.() -> Unit = {
        items(state.pendingApprovals, key = { "approval-${it.approvalId}" }) { approval ->
            InlineApprovalCard(
                approval = approval,
                hostName = state.hostName.ifBlank { null },
                isOffline = isDisconnected,
                onOpenChat = approval.conversationId?.let { cid -> { onOpenConversation(cid) } },
                onDecision = { decision -> onDecideApproval(approval.approvalId, decision, approval.payloadDigest) },
            )
        }
    }
    val suggestionItems: LazyListScope.() -> Unit = {
        if (sortedInbox.isNotEmpty()) {
            items(sortedInbox, key = { "suggestion-${it.id}" }) { item ->
                ProactiveInboxCard(
                    item = item,
                    onApprove = { onApproveProactive(item.id) },
                    onSnooze = { onSnoozeProactive(item.id) },
                    onDismiss = { onDismissProactive(item.id) },
                )
            }
        }
    }
    val campaignItems: LazyListScope.() -> Unit = {
        items(orderedCampaigns, key = { "run-${it.goalRunId}" }) { campaign ->
            MissionControlCampaignCard(
                campaign = campaign,
                projectLabel = campaign.projectId?.takeUnless { it == "workspace_root" }?.let { projectNames[it] ?: it },
                busyStepKey = state.missionControlBusyStepKey,
                isMerging = state.missionControlBusyGoalId == campaign.goalRunId,
                isOffline = isDisconnected,
                highlighted = highlightedGoalRunId == campaign.goalRunId,
                onStepAction = { stepId, action -> onStepAction(campaign.goalRunId, stepId, action) },
                onInspectDiff = {
                    onClearHighlightedGoal()
                    diffInspectGoalId = campaign.goalRunId
                    onInspectDiff(campaign.goalRunId)
                },
                onRequestMerge = { mergeConfirmationCampaign = campaign },
                onDiscard = { onDiscardGoal(campaign.goalRunId) },
                onOpenConversation = campaign.conversationId?.let { cid -> { onOpenConversation(cid) } },
            )
        }
    }

    Column(modifier = modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        ScreenHeader(
            title = if (showBuilds) "Builds and releases" else "Automations",
            // The notice below says more than the small status line would.
            connectionState = if (isDisconnected) ConnectionState.CONNECTED else state.connectionState,
            hostName = state.hostName,
            isDemoMode = state.isDemoMode,
            lastUpdatedAt = state.lastUpdatedAt,
        ) {
            if (showBuilds) {
                CircleIconButton(
                    icon = Icons.Rounded.Close,
                    contentDescription = "Back to Automations",
                    onClick = { onSetShowBuilds(false) },
                )
            } else {
                CircleIconButton(
                    icon = Icons.Rounded.Add,
                    contentDescription = "Hand over a bigger job",
                    onClick = { showNewObjectiveSheet = true },
                )
            }
        }

        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (isDisconnected) {
                NoticeBar(
                    text = if (state.connectionState == ConnectionState.RECONNECTING) {
                        "Reconnecting to your computer"
                    } else {
                        "Your computer is offline"
                    },
                    detail = "${formatLastUpdatedLabel(state.lastUpdatedAt)}. What you see here may be out of date.",
                    tone = NoticeTone.WARNING,
                    actionLabel = "Retry",
                    onAction = onRefresh,
                )
            }

            val feedback = state.errorMessage ?: state.statusMessage
            if (!feedback.isNullOrBlank()) {
                NoticeBar(
                    text = feedback,
                    tone = if (state.errorMessage.isNullOrBlank()) NoticeTone.INFO else NoticeTone.ERROR,
                    onDismiss = onDismissFeedback,
                )
            }

            if (isLiveRunning) {
                LiveWorkPanel(
                    activeChatRuns = activeChatRunsCount,
                    activeWorkers = totalWorkersActive,
                    activeBuilds = activeBuildOpsCount,
                    isStopPending = !state.stopPendingRunId.isNullOrBlank(),
                    canStopActiveChat = !state.activeRunId.isNullOrBlank(),
                    onStopChat = onStopActiveRun,
                )
            }
        }

        if (showBuilds) {
            BuildReleaseContent(
                state = state,
                onRefresh = onRefreshBuildRelease,
                onPlanBuild = onPlanBuild,
                onStartBuild = onStartBuild,
                onClearBuildPlan = onClearBuildPlan,
                onCancelOperation = onCancelOperation,
                onPrepareRelease = onPrepareRelease,
                onReleaseAction = onReleaseAction,
                onDismissApproval = onDismissReleaseApproval,
                onDownloadArtifact = onDownloadBuildArtifact,
                modifier = Modifier.weight(1f).padding(horizontal = 16.dp, vertical = 10.dp),
            )
            return@Column
        }

        PullToSync(
            isRefreshing = state.isRefreshing || state.isMissionControlLoading,
            onRefresh = onRefresh,
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val needsYou = state.pendingApprovals.isNotEmpty() ||
                    sortedInbox.isNotEmpty()

                // 1. Calm Daily Brief card (compact 1-row trigger when quiet)
                item(key = "daily-brief") {
                    val isUnpaired = state.connectionState == ConnectionState.UNPAIRED && !state.isDemoMode
                    DailyBriefCard(
                        briefing = state.chiefOfStaffBriefing,
                        busy = state.isChiefOfStaffBusy,
                        isOffline = isDisconnected,
                        isUnpaired = isUnpaired,
                        onRunBrief = onRunBrief,
                        onApproveProposal = onApproveBriefProposal,
                        onDismissProposal = onDismissBriefProposal,
                    )
                }

                // 2. Needs you (real approvals & proactive inbox items — trailing button inside SectionLabel so it never wraps!)
                if (needsYou) {
                    item(key = "needs-you-label") {
                        PageSection(
                            text = "Needs you",
                            trailingContent = if (sortedInbox.isNotEmpty()) {
                                {
                                    TextButton(onClick = onDismissAllProactive) {
                                        Text("Clear all", maxLines = 1)
                                    }
                                }
                            } else null,
                        )
                    }
                    approvalItems()
                    suggestionItems()
                }

                // 3. Scheduled routines
                val hasSchedule = state.automations.isNotEmpty() || latestBriefing.isNotEmpty()
                if (hasSchedule) item(key = "scheduled-label") { PageSection("Scheduled") }
                if (state.automations.isNotEmpty()) {
                    items(state.automations, key = { "automation-${it.scheduleId}" }) { automation ->
                        AutomationCard(
                            automation = automation,
                            latest = latestBriefing[automation.scheduleId],
                            busy = state.busyAutomationId == automation.scheduleId,
                            isOffline = isDisconnected,
                            onSetEnabled = { onSetAutomationEnabled(automation.scheduleId, it) },
                            onRunNow = { onRunBriefingNow(automation.scheduleId) },
                            onOpenConversation = onOpenConversation,
                        )
                    }
                } else if (latestBriefing.isNotEmpty()) {
                    // A computer that has not been updated yet only shares finished runs.
                    items(latestBriefing.values.toList(), key = { "brief-${it.scheduleId}" }) { item ->
                        BriefingCard(
                            item = item,
                            onRunNow = { onRunBriefingNow(item.scheduleId) },
                            onOpenChat = { item.conversationId?.let(onOpenConversation) },
                        )
                    }
                } else {
                    item(key = "nothing-scheduled") {
                        EmptyAutomations(
                            title = "Nothing scheduled yet",
                            body = "Ask in any chat, for example: every weekday at 8, tell me what needs a reply.",
                            compact = needsYou || orderedCampaigns.isNotEmpty() || state.chiefOfStaffBriefing != null,
                        )
                    }
                }

                // 4. Collapsible Coding runs (keeps stale/merge dumps calm and discardable)
                if (orderedCampaigns.isNotEmpty()) {
                    item(key = "coding-runs-toggle") {
                        PageSection(
                            text = if (activeRunsCount > 0) {
                                "Coding runs ($activeRunsCount active)"
                            } else {
                                "Coding runs (${orderedCampaigns.size})"
                            },
                            trailingContent = {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    if (staleCampaigns.isNotEmpty()) {
                                        TextButton(
                                            onClick = { showClearStaleConfirm = true },
                                            enabled = !isDisconnected,
                                        ) { Text("Clear stale", maxLines = 1) }
                                    }
                                    TextButton(
                                        onClick = { codingRunsExpanded = !showCodingBody },
                                    ) {
                                        Text(if (showCodingBody) "Hide" else "Show", maxLines = 1)
                                    }
                                }
                            },
                        )
                    }
                    if (showCodingBody) {
                        campaignItems()
                    }
                }

                if (state.supportsBuildRelease || state.isDemoMode) {
                    item(key = "builds") {
                        GroupPanel(modifier = Modifier.padding(top = 14.dp)) {
                            GroupRow(
                                title = "Builds and releases",
                                subtitle = "For apps you are making",
                                icon = Icons.Outlined.Inventory2,
                                showChevron = true,
                                onClick = {
                                    onSetShowBuilds(true)
                                    onRefreshBuildRelease()
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    if (diffInspectGoalId != null && (state.isMissionControlDiffLoading || state.activeMissionControlDiff != null)) {
        val campaignForDiff = state.missionControlCampaigns.find { it.goalRunId == diffInspectGoalId }
        MissionControlDiffBottomSheet(
            campaign = campaignForDiff,
            diff = state.activeMissionControlDiff,
            isLoading = state.isMissionControlDiffLoading,
            isMerging = state.missionControlBusyGoalId == diffInspectGoalId,
            isOffline = isDisconnected,
            onDismiss = {
                diffInspectGoalId = null
                onDismissDiff()
            },
            onRequestMerge = { campaign ->
                mergeConfirmationCampaign = campaign
            },
        )
    }

    val confirmCampaign = mergeConfirmationCampaign
    if (confirmCampaign != null && !confirmCampaign.verifiedCommitSha.isNullOrBlank()) {
        val targetSha = confirmCampaign.verifiedCommitSha
        val targetBranch = confirmCampaign.baseBranch ?: "main"
        AlertDialog(
            onDismissRequest = { mergeConfirmationCampaign = null },
            icon = {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.MergeType,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                )
            },
            title = { Text("Merge this commit into $targetBranch?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Teyrin checks again on your computer first, and stops if this is no longer the commit that passed.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    if (isDisconnected) {
                        Text(
                            text = "Your computer is offline. Reconnect so Teyrin can check the commit before merging.",
                            style = MaterialTheme.typography.labelSmall,
                            color = sem.warning,
                        )
                    }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = "Into $targetBranch",
                            style = MaterialTheme.typography.labelMedium,
                        )
                        Text(
                            text = targetSha,
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                            color = MaterialTheme.colorScheme.primary,
                        )
                        if (!confirmCampaign.verificationSummary.isNullOrBlank()) {
                            Text(
                                text = confirmCampaign.verificationSummary,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !isDisconnected,
                    onClick = {
                        mergeConfirmationCampaign = null
                        diffInspectGoalId = null
                        onMergeGoal(confirmCampaign.goalRunId, targetSha)
                    },
                ) {
                    Text("Merge ${targetSha.take(8)}")
                }
            },
            dismissButton = {
                TextButton(onClick = { mergeConfirmationCampaign = null }) {
                    Text("Cancel")
                }
            },
        )
    }

    if (showClearStaleConfirm && staleCampaigns.isNotEmpty()) {
        AlertDialog(
            onDismissRequest = { showClearStaleConfirm = false },
            title = { Text("Discard ${staleCampaigns.size} stale ${if (staleCampaigns.size == 1) "run" else "runs"}?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "These saved runs point to temporary folders that no longer exist on your computer:",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    staleCampaigns.take(6).forEach { run ->
                        Text(
                            text = "• ${run.title}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (staleCampaigns.size > 6) {
                        Text(
                            text = "And ${staleCampaigns.size - 6} more.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !isDisconnected,
                    onClick = {
                        val ids = staleCampaigns.map { it.goalRunId }
                        showClearStaleConfirm = false
                        ids.forEach { onDiscardGoal(it) }
                    },
                ) { Text("Discard stale runs") }
            },
            dismissButton = {
                TextButton(onClick = { showClearStaleConfirm = false }) { Text("Cancel") }
            },
        )
    }

    if (showNewObjectiveSheet) {
        NewObjectiveBottomSheet(
            state = state,
            onDismiss = { showNewObjectiveSheet = false },
            onLaunch = { prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd ->
                showNewObjectiveSheet = false
                onStartObjective(prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd)
            },
        )
    }
}

/** Shown only while something is actually running, with Stop always in reach. */
@Composable
private fun LiveWorkPanel(
    activeChatRuns: Int,
    activeWorkers: Int,
    activeBuilds: Int,
    isStopPending: Boolean,
    canStopActiveChat: Boolean,
    onStopChat: () -> Unit,
) {
    val detail = buildList {
        if (activeChatRuns > 0) add(if (activeChatRuns == 1) "1 chat" else "$activeChatRuns chats")
        if (activeWorkers > 0) add(if (activeWorkers == 1) "1 worker" else "$activeWorkers workers")
        if (activeBuilds > 0) add(if (activeBuilds == 1) "1 build" else "$activeBuilds builds")
    }.joinToString(", ")
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .heightIn(min = 60.dp)
            .padding(start = 18.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PulsingDots()
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = if (isStopPending) "Stopping" else "Working now",
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.primary,
            )
            Text(
                text = if (isStopPending) "Waiting for your computer to confirm" else detail.ifBlank { "On your computer" },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (canStopActiveChat) {
            CircleIconButton(
                icon = Icons.Rounded.Stop,
                contentDescription = if (isStopPending) "Stopping" else "Stop",
                onClick = onStopChat,
                enabled = !isStopPending,
            )
        }
    }
}

@Composable
private fun MergeApprovalHighlightCard(
    campaign: MissionControlCampaignDto,
    isOffline: Boolean,
    isMerging: Boolean,
    onInspectDiff: () -> Unit,
    onRequestMerge: () -> Unit,
) {
    val sem = LocalTeyrinColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(
                Icons.AutoMirrored.Outlined.MergeType,
                contentDescription = null,
                tint = sem.warning,
                modifier = Modifier.size(18.dp),
            )
            Text("Ready to merge", style = MaterialTheme.typography.labelMedium, color = sem.warning)
        }
        Text(text = campaign.title, style = MaterialTheme.typography.titleLarge)
        Text(
            text = "Into ${campaign.baseBranch ?: "main"} · commit ${campaign.verifiedCommitSha?.take(10).orEmpty()}",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (!campaign.verificationSummary.isNullOrBlank()) {
            Text(text = campaign.verificationSummary, style = MaterialTheme.typography.bodyMedium)
        }
        if (isOffline) {
            Text(
                text = "Reconnect to your computer to merge.",
                style = MaterialTheme.typography.bodySmall,
                color = sem.warning,
            )
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            FilledTonalButton(
                onClick = onInspectDiff,
                modifier = Modifier.weight(1f).heightIn(min = 50.dp),
            ) { Text("See changes", maxLines = 1) }
            Button(
                onClick = onRequestMerge,
                enabled = !isMerging && !isOffline,
                modifier = Modifier.weight(1f).heightIn(min = 50.dp),
            ) { Text(if (isMerging) "Merging" else "Merge", maxLines = 1) }
        }
    }
}

@Composable
private fun PageSection(
    text: String,
    trailing: String? = null,
    trailingContent: (@Composable () -> Unit)? = null,
) {
    SectionLabel(
        text = text,
        trailing = trailing,
        trailingContent = trailingContent,
        modifier = Modifier.padding(start = 6.dp, end = 6.dp, top = 10.dp),
    )
}

@Composable
private fun DailyBriefCard(
    briefing: ChiefOfStaffBriefingDto?,
    busy: Boolean,
    isOffline: Boolean,
    isUnpaired: Boolean = false,
    onRunBrief: () -> Unit,
    onApproveProposal: (String) -> Unit,
    onDismissProposal: (String) -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val visibleProposals = briefing?.proposals?.filterNot {
        it.id in briefing.dismissedProposalIds
    }.orEmpty()
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = briefing?.headline?.takeIf { it.isNotBlank() } ?: "Daily brief",
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(
                    text = if (isUnpaired) {
                        "Pair your computer in Settings to generate a daily brief."
                    } else {
                        briefing?.summary?.takeIf { it.isNotBlank() }
                            ?: "A calm snapshot of today, what is waiting, and what moved."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = muted,
                )
            }
            TextButton(
                onClick = onRunBrief,
                enabled = !busy && !isOffline && !isUnpaired,
            ) {
                Text(if (busy) "Preparing" else "Brief me", maxLines = 1)
            }
        }
        if (briefing != null) {
            if (briefing.coverage.isNotEmpty()) {
                val warnings = briefing.coverage.filter { item ->
                    item.source != "specialists" &&
                        item.status != "fresh" &&
                        item.status != "ok" &&
                        item.status != "demo" &&
                        item.status != "not_connected"
                }
                if (warnings.isNotEmpty()) {
                    val warningText = warnings.joinToString(" · ") { item ->
                        if (item.source == "calendar") {
                            when (item.status) {
                                "off" -> "Calendar check is turned off. Meeting preparation may be incomplete."
                                "paused" -> "Calendar check is paused. Meeting preparation may be incomplete."
                                "never_checked" -> "Calendar has not been checked yet. Meeting preparation may be incomplete."
                                "stale" -> "Calendar check is out of date. Meeting preparation may be incomplete."
                                "partial" -> "Calendar check was partial (${item.detail ?: "one account failed"})."
                                else -> "Calendar unavailable. Meeting preparation may be incomplete."
                            }
                        } else {
                            "${item.source.replaceFirstChar { it.uppercase() }}: ${item.status.replace('_', ' ')}"
                        }
                    }
                    Text(
                        text = warningText,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                } else {
                    val summary = briefing.coverage.joinToString(" · ") { item ->
                        "${item.source.replaceFirstChar { it.uppercase() }}: ${item.status.replace('_', ' ')}"
                    }
                    Text(
                        text = "Checked — $summary",
                        style = MaterialTheme.typography.labelSmall,
                        color = muted,
                    )
                }
            }
            briefing.sections.take(3).forEach { section ->
                if (section.items.isNotEmpty()) {
                    Text(
                        text = section.title,
                        style = MaterialTheme.typography.labelMedium,
                        color = muted,
                    )
                    section.items.take(2).forEach { item ->
                        Text(
                            text = "• $item",
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            visibleProposals.take(2).forEach { proposal ->
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = proposal.objective,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (proposal.status != "completed") {
                            TextButton(
                                onClick = { onDismissProposal(proposal.id) },
                                enabled = !busy && !isOffline,
                            ) { Text("Dismiss", maxLines = 1) }
                            FilledTonalButton(
                                onClick = { onApproveProposal(proposal.id) },
                                enabled = !busy && !isOffline,
                            ) { Text("Approve", maxLines = 1) }
                        }
                    }
                    if (proposal.status == "completed" && !proposal.resultSummary.isNullOrBlank()) {
                        Text(
                            text = "Draft ready — ${proposal.resultSummary}",
                            style = MaterialTheme.typography.labelSmall,
                            color = muted,
                        )
                    }
                    if (!proposal.blockedReason.isNullOrBlank()) {
                        Text(
                            text = proposal.blockedReason,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }
            }
        }
    }
}

/** One automation: its switch, when it runs, and what it last found. */
@Composable
private fun AutomationCard(
    automation: AutomationDto,
    latest: BriefingSummaryDto?,
    busy: Boolean,
    isOffline: Boolean,
    onSetEnabled: (Boolean) -> Unit,
    onRunNow: () -> Unit,
    onOpenConversation: (String) -> Unit,
) {
    val sem = LocalTeyrinColors.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    var expanded by remember(automation.scheduleId) { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .clickable(onClickLabel = if (expanded) "Show less" else "Show more") { expanded = !expanded }
            .padding(start = 18.dp, end = 14.dp, top = 12.dp, bottom = 14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    automation.name,
                    style = MaterialTheme.typography.titleMedium,
                    color = if (automation.enabled) MaterialTheme.colorScheme.onSurface else muted,
                )
                Text(
                    text = if (automation.enabled) automation.timing else "Off · ${automation.timing}",
                    style = MaterialTheme.typography.bodySmall,
                    color = muted,
                )
            }
            Switch(
                checked = automation.enabled,
                enabled = !busy && !isOffline,
                onCheckedChange = onSetEnabled,
                modifier = Modifier.semantics { contentDescription = "${automation.name} is on" },
            )
        }
        if (latest != null) {
            val failed = latest.status != "completed"
            Text(
                text = listOf(
                    if (failed) "Did not finish" else "Last ran",
                    formatRelativeTime(latest.completedAt),
                ).filter { it.isNotBlank() }.joinToString(" "),
                style = MaterialTheme.typography.labelMedium,
                color = if (failed) sem.warning else muted,
            )
            if (expanded) {
                MarkdownContent(text = latest.summary)
            } else {
                Text(
                    text = plainPreview(latest.summary),
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (expanded) {
            Row(modifier = Modifier.offset(x = (-12).dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = onRunNow, enabled = !isOffline) { Text("Run now") }
                latest?.conversationId?.let { id ->
                    TextButton(onClick = { onOpenConversation(id) }) { Text("Talk about this") }
                }
            }
        }
    }
}

@Composable
private fun EmptyAutomations(title: String, body: String, compact: Boolean) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 28.dp, vertical = if (compact) 20.dp else 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(text = title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
        Text(
            text = body,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}
