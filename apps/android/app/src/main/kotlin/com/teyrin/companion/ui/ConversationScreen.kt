package com.teyrin.companion.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.teyrin.companion.data.ArtifactRefDto
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.MAX_INCOGNITO_ATTACHMENT_BYTES
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.data.readAttachmentFromUri
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import java.io.File
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun ConversationScreen(
    state: CompanionUiState,
    initialDraft: String = "",
    onBack: () -> Unit,
    onSend: (String) -> Unit,
    onStop: () -> Unit,
    onSelectModel: (String) -> Unit,
    onSelectChatMode: (String) -> Unit,
    onSelectProject: (String) -> Unit = {},
    onSelectCodeWorkspace: (String?) -> Unit = {},
    onSetBypassPermissions: (Boolean) -> Unit = {},
    onSwitchToComputer: () -> Unit = {},
    onStartObjective: (
        prompt: String,
        projectId: String?,
        codeWorkspaceId: String?,
        chatMode: String,
        modelValue: String,
        engineId: String?,
        budgetUsd: Double?,
    ) -> Unit = { _, _, _, _, _, _, _ -> },
    onRefresh: () -> Unit = {},
    onRefreshModels: () -> Unit = {},
    onConsumeRestorableDraft: () -> Unit = {},
    onStartIncognito: () -> Unit = {},
    onToggleIncognitoLocalOnly: (Boolean) -> Unit = {},
    onClearAndExitIncognito: () -> Unit = {},
    onAddAttachment: (PendingAttachment) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onEditQueuedMessage: (String) -> Unit = {},
    onRetryRejectedDraft: (String) -> Unit = {},
    onRestoreRejectedDraft: (String) -> Unit = {},
    onDismissRejectedDraft: (String) -> Unit = {},
    onDecideApproval: (String, String, String?) -> Unit,
    onDownloadArtifact: suspend (ArtifactRefDto) -> Result<File>,
    onReportReply: SendReplyReport,
    onVoiceInputClick: ((String) -> Unit) -> Unit,
    onDismissStatus: () -> Unit = {},
    onPairPc: () -> Unit = {},
    onResolveOfflineCodePrompt: (Boolean) -> Unit = {},
    onDismissOfflineCodePrompt: () -> Unit = {},
    onResolveRouteSwitchPrompt: (Boolean) -> Unit = {},
    onDismissRouteSwitchPrompt: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptic = LocalHapticFeedback.current
    // Normal drafts survive activity recreation; private drafts remain memory-only.
    var draft by if (state.isIncognito) {
        remember(state.activeConversationId, initialDraft) { mutableStateOf(initialDraft) }
    } else {
        rememberSaveable(state.activeConversationId, initialDraft) { mutableStateOf(initialDraft) }
    }
    var showOptions by remember { mutableStateOf(false) }
    var showObjectiveSheet by remember { mutableStateOf(false) }
    var showBypassConfirm by remember { mutableStateOf(false) }
    var pendingDismissDraftId by remember { mutableStateOf<String?>(null) }
    var localToast by remember { mutableStateOf<String?>(null) }
    var localToastIsError by remember { mutableStateOf(false) }
    var attachingCount by remember { mutableIntStateOf(0) }
    var cameraTempUriString by if (state.isIncognito) {
        remember { mutableStateOf<String?>(null) }
    } else {
        rememberSaveable { mutableStateOf<String?>(null) }
    }
    var cameraTempFilePath by if (state.isIncognito) {
        remember { mutableStateOf<String?>(null) }
    } else {
        rememberSaveable { mutableStateOf<String?>(null) }
    }

    LaunchedEffect(state.restorableDraft) {
        val restored = state.restorableDraft
        if (!restored.isNullOrBlank()) {
            // Whatever is already typed stays; the returned text goes in front of it.
            draft = if (draft.isBlank()) restored else "$restored\n\n$draft"
            onConsumeRestorableDraft()
        }
    }

    if (showBypassConfirm) {
        BypassConfirmDialog(
            onConfirm = {
                showBypassConfirm = false
                onSetBypassPermissions(true)
            },
            onDismiss = { showBypassConfirm = false },
        )
    }

    val offlineCodePrompt = state.pendingOfflineCodePrompt
    if (offlineCodePrompt != null) {
        AlertDialog(
            onDismissRequest = onDismissOfflineCodePrompt,
            title = { Text("${offlineCodePrompt.computerName} is offline") },
            text = {
                Text(
                    "This chat is linked to ${offlineCodePrompt.workspaceName}. Ask in Cloud Chat now (without local files or coding tools), or queue your message until ${offlineCodePrompt.computerName} wakes up.",
                )
            },
            confirmButton = {
                Button(onClick = { onResolveOfflineCodePrompt(true) }) {
                    Text("Ask in Cloud Chat now")
                }
            },
            dismissButton = {
                TextButton(onClick = { onResolveOfflineCodePrompt(false) }) {
                    Text("Queue for ${offlineCodePrompt.computerName}")
                }
            },
        )
    }

    val routeSwitchPrompt = state.pendingRouteSwitchPrompt
    if (routeSwitchPrompt != null) {
        AlertDialog(
            onDismissRequest = onDismissRouteSwitchPrompt,
            title = { Text("Switch AI provider?") },
            text = {
                Text(
                    buildString {
                        append("${routeSwitchPrompt.requestedModelLabel} isn't available for this Cloud Chat. ")
                        append("Switch to ${routeSwitchPrompt.fallbackModelLabel} and send?")
                        if (routeSwitchPrompt.hasPriorHistory) {
                            append("\n\nEarlier messages in this conversation will be sent to the new provider.")
                        }
                    },
                )
            },
            confirmButton = {
                Button(onClick = { onResolveRouteSwitchPrompt(true) }) {
                    Text("Switch & send")
                }
            },
            dismissButton = {
                TextButton(onClick = { onResolveRouteSwitchPrompt(false) }) {
                    Text("Keep draft")
                }
            },
        )
    }

    val listState = rememberLazyListState()
    val relevantApprovals = remember(state.pendingApprovals, state.activeConversationId) {
        state.pendingApprovals.filter {
            it.conversationId == null || it.conversationId == state.activeConversationId
        }
    }
    val dismissedDraftId = pendingDismissDraftId
    if (dismissedDraftId != null) {
        AlertDialog(
            onDismissRequest = { pendingDismissDraftId = null },
            title = { Text("Discard unsent draft?") },
            text = { Text("This draft and its attachments will be permanently removed.") },
            confirmButton = {
                Button(
                    onClick = {
                        pendingDismissDraftId = null
                        onDismissRejectedDraft(dismissedDraftId)
                    },
                ) { Text("Discard") }
            },
            dismissButton = {
                TextButton(onClick = { pendingDismissDraftId = null }) { Text("Keep") }
            },
        )
    }
    val relevantRejectedDrafts = remember(state.outbox, state.activeConversationId, state.isIncognito) {
        if (state.isIncognito) {
            emptyList()
        } else {
            state.outbox.filter { it.rejected && it.conversationId == state.activeConversationId }
        }
    }
    val isStreamingMessage: (ChatMessageDto) -> Boolean = { msg ->
        state.activeRunId != null && (
            msg.id == "stream-${state.activeRunId}" ||
                msg.id == "${state.activeConversationId}-run-${state.activeRunId}"
            )
    }
    // Between sending and the first word there is no reply to attach progress to, so show it alone.
    val showStandaloneProgress = state.activeRunId != null && state.activeMessages.none(isStreamingMessage)

    // Follow new text only until the owner scrolls up to read; reaching the end follows again.
    var followLatest by remember(state.activeConversationId) { mutableStateOf(true) }
    LaunchedEffect(listState, state.activeConversationId) {
        snapshotFlow { listState.isScrollInProgress to listState.canScrollForward }.collect { (scrolling, canGoDown) ->
            if (!canGoDown) followLatest = true
            else if (scrolling && listState.lastScrolledBackward) followLatest = false
        }
    }
    val lastMessage = state.activeMessages.lastOrNull()
    val itemCount = maxOf(state.activeMessages.size, 1) + relevantApprovals.size +
        (if (showStandaloneProgress) 1 else 0) + 1
    LaunchedEffect(
        state.activeConversationId,
        state.activeMessages.size,
        relevantApprovals.size,
        lastMessage?.content?.length,
        lastMessage?.toolSteps?.size,
        lastMessage?.thinking?.length,
        state.activeRunId,
    ) {
        // Counted from the data: right after a change the list still reports its previous size.
        if (followLatest) listState.scrollToItem(itemCount - 1)
    }

    LaunchedEffect(state.statusMessage) {
        if (!state.statusMessage.isNullOrBlank()) {
            delay(4_000)
            onDismissStatus()
        }
    }

    fun attachUris(uris: List<Uri>, fallbackError: String, deleteTempPath: String? = null) {
        if (uris.isEmpty()) {
            deleteTempPath?.let { runCatching { File(it).delete() } }
            return
        }
        val maxBytes = if (state.isIncognito) MAX_INCOGNITO_ATTACHMENT_BYTES else 10 * 1024 * 1024
        scope.launch {
            attachingCount += uris.size
            try {
                uris.forEach { uri ->
                    readAttachmentFromUri(
                        context = context,
                        uri = uri,
                        compressIfImage = true,
                        maxAttachmentBytes = maxBytes,
                    )
                        .onSuccess {
                            localToast = null
                            localToastIsError = false
                            onAddAttachment(it)
                        }
                        .onFailure {
                            localToastIsError = true
                            localToast = it.message ?: fallbackError
                        }
                }
            } finally {
                deleteTempPath?.let { runCatching { File(it).delete() } }
                attachingCount = (attachingCount - uris.size).coerceAtLeast(0)
            }
        }
    }

    val photoPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(maxItems = 8),
    ) { uris -> attachUris(uris, "Could not attach photo.") }

    val docPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocument(),
    ) { uri -> if (uri != null) attachUris(listOf(uri), "Could not attach file.") }

    val cameraLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.TakePicture(),
    ) { ok ->
        val savedUri = cameraTempUriString?.let { runCatching { Uri.parse(it) }.getOrNull() }
        val tempPath = cameraTempFilePath
        cameraTempUriString = null
        cameraTempFilePath = null
        if (ok && savedUri != null) {
            attachUris(listOf(savedUri), "Could not read photo.", deleteTempPath = tempPath)
        } else {
            tempPath?.let { runCatching { File(it).delete() } }
        }
    }

    val selectedModelLabel = remember(state.models, state.selectedModelValue) {
        state.models.find { it.value == state.selectedModelValue }?.label ?: "Auto"
    }
    val projectNames = remember(state.projects) {
        state.projects.associate { it.id to it.name }
    }
    val activeProjectName = remember(state.activeProjectId, projectNames) {
        if (state.activeProjectId == "workspace_root") "No project"
        else projectNames[state.activeProjectId] ?: "No project"
    }
    val activeWorkspace = remember(state.codeWorkspaces, state.activeCodeWorkspaceId, state.activeProjectId) {
        state.codeWorkspaces.find {
            it.id == state.activeCodeWorkspaceId &&
                (it.projectId == null || it.projectId == state.activeProjectId)
        }
    }
    val canAttachNow = !state.isIncognito || state.isDemoMode || state.supportsIncognitoAttachments
    val contextLabel = buildList {
        add(selectedModelLabel)
        if (!state.isIncognito) {
            if (state.activeProjectId != "workspace_root") add(activeProjectName)
            activeWorkspace?.name?.takeUnless { it.equals(activeProjectName, ignoreCase = true) }?.let(::add)
        }
    }.joinToString(" · ")
    val isDisconnected = isDisconnectedFromMac(state)

    Scaffold(
        modifier = modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            ConversationTopBar(
                title = if (state.isIncognito) "Incognito chat" else state.activeConversationTitle.ifBlank { "New chat" },
                connectionState = state.connectionState,
                hostName = state.hostName,
                isDemoMode = state.isDemoMode,
                cloudChatActive = state.cloudChatActive,
                canStartIncognito = !state.isIncognito && state.activeMessages.isEmpty(),
                onBack = onBack,
                onStartIncognito = onStartIncognito,
                onOpenOptions = { showOptions = true },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            if (state.isDemoMode) {
                DemoModeBanner(onPairPc = onPairPc)
            }

            if (state.isIncognito) {
                IncognitoBannerBar(
                    localOnly = state.incognitoLocalOnly,
                    busy = state.activeRunId != null,
                    onToggleLocalOnly = onToggleIncognitoLocalOnly,
                    onClearAndExit = onClearAndExitIncognito,
                )
            }

            val bannerText = state.errorMessage ?: state.syncWarning ?: localToast ?: state.statusMessage
            if (!bannerText.isNullOrBlank()) {
                NoticeBar(
                    text = bannerText,
                    tone = when {
                        state.errorMessage != null || (localToastIsError && state.syncWarning == null) -> NoticeTone.ERROR
                        state.syncWarning != null -> NoticeTone.WARNING
                        else -> NoticeTone.INFO
                    },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    actionLabel = if (state.syncWarning != null) "Retry" else null,
                    onAction = onRefresh,
                    onDismiss = {
                        localToast = null
                        localToastIsError = false
                        onDismissStatus()
                    },
                )
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(22.dp),
                ) {
                    if (state.activeMessages.isEmpty()) {
                        item {
                            ConversationEmptyState(
                                isIncognito = state.isIncognito,
                                contextLabel = contextLabel,
                                onOpenOptions = { showOptions = true },
                                onSelectStarter = { draft = it },
                                reconnectPrompt = state.activeTranscriptReconnectPrompt,
                                modifier = Modifier.fillParentMaxHeight(0.92f),
                            )
                        }
                    } else {
                        items(state.activeMessages, key = { it.id }) { msg ->
                            if (msg.role == "user") {
                                UserMessageBubble(msg, onEditQueued = { onEditQueuedMessage(msg.id) })
                            } else {
                                AssistantMessageBlock(
                                    message = msg,
                                    isStreaming = isStreamingMessage(msg),
                                    isStopping = state.stopPendingRunId != null,
                                    isWaitingForApproval = relevantApprovals.isNotEmpty(),
                                    onReport = onReportReply,
                                    onArtifactClick = { artifact ->
                                        scope.launch {
                                            localToastIsError = false
                                            localToast = "Downloading ${artifact.title}"
                                            onDownloadArtifact(artifact)
                                                .onSuccess { file ->
                                                    localToast = null
                                                    openDownloadedFile(context, file, artifact.format)
                                                }
                                                .onFailure { err ->
                                                    localToastIsError = true
                                                    localToast = err.message ?: "Could not open file."
                                                }
                                        }
                                    },
                                )
                            }
                        }
                    }

                    if (showStandaloneProgress) {
                        item(key = "working") {
                            WorkingLine(
                                text = describeCurrentWork(
                                    steps = emptyList(),
                                    hasContent = false,
                                    isStopping = state.stopPendingRunId != null,
                                    isWaitingForApproval = relevantApprovals.isNotEmpty(),
                                ),
                                startedAt = state.activeMessages.lastOrNull { it.role == "user" && !it.queuedForRun }?.createdAt,
                            )
                        }
                    }

                    items(relevantApprovals, key = { it.approvalId }) { approval ->
                        InlineApprovalCard(
                            approval = approval,
                            hostName = state.hostName.ifBlank { null },
                            isOffline = isDisconnected,
                            isSubmitting = approval.approvalId in state.submittingApprovalIds,
                            onDecision = { decision ->
                                if (approval.approvalId !in state.submittingApprovalIds) {
                                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    onDecideApproval(approval.approvalId, decision, approval.payloadDigest)
                                }
                            },
                        )
                    }

                    items(relevantRejectedDrafts, key = { "rejected_${it.id}" }) { rejected ->
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.45f),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = rejected.error ?: "Message could not be sent.",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.error,
                                )
                                if (rejected.prompt.isNotBlank()) {
                                    Text(
                                        text = rejected.prompt,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                    )
                                }
                                if (rejected.attachments.isNotEmpty()) {
                                    Text(
                                        text = rejected.attachments.joinToString(", ") { it.fileName },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    TextButton(onClick = { onRetryRejectedDraft(rejected.id) }) {
                                        Text("Retry")
                                    }
                                    TextButton(onClick = { onRestoreRejectedDraft(rejected.id) }) {
                                        Text("Edit")
                                    }
                                    TextButton(onClick = { pendingDismissDraftId = rejected.id }) {
                                        Text("Dismiss")
                                    }
                                }
                            }
                        }
                    }

                    item(key = "bottom-anchor") {
                        Spacer(modifier = Modifier.height(1.dp))
                    }
                }

                androidx.compose.animation.AnimatedVisibility(
                    visible = !followLatest && listState.canScrollForward,
                    modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp),
                    enter = fadeIn() + scaleIn(initialScale = 0.8f),
                    exit = fadeOut() + scaleOut(targetScale = 0.8f),
                ) {
                    CircleIconButton(
                        icon = Icons.Rounded.ArrowDownward,
                        contentDescription = "Jump to latest",
                        onClick = {
                            followLatest = true
                            scope.launch {
                                val total = listState.layoutInfo.totalItemsCount
                                if (total > 0) listState.animateScrollToItem(total - 1)
                            }
                        },
                    )
                }
            }

            // Only what differs from normal is worth a place above the message box.
            val sem = LocalTeyrinColors.current
            val needsFolder = !state.isIncognito && activeWorkspace == null &&
                state.preferences.selectedChatMode in setOf("build", "orchestrate")
            val showBypassOn = !state.isIncognito && state.bypassPermissionsEnabled
            val showSwitchToComputer = !state.isIncognito &&
                !state.isStandaloneCloudMode &&
                state.cloudChatActive &&
                state.connectionState == ConnectionState.CONNECTED &&
                state.hostName.isNotBlank()
            if (state.preferences.selectedChatMode != "auto" || showBypassOn || showSwitchToComputer) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (showSwitchToComputer) {
                        ActiveOptionChip(
                            text = "Use ${state.hostName} for files & code",
                            ink = MaterialTheme.colorScheme.onPrimaryContainer,
                            fill = MaterialTheme.colorScheme.primaryContainer,
                            onClick = onSwitchToComputer,
                        )
                    }
                    if (showBypassOn) {
                        ActiveOptionChip(
                            text = "Working without asking",
                            ink = sem.warning,
                            fill = sem.warningContainer,
                            clearLabel = "Ask before acting again",
                            onClear = { onSetBypassPermissions(false) },
                        )
                    }
                    if (state.preferences.selectedChatMode != "auto") {
                        ActiveOptionChip(
                            text = "${chatModeLabel(state.preferences.selectedChatMode)} mode",
                            ink = MaterialTheme.colorScheme.onPrimaryContainer,
                            fill = MaterialTheme.colorScheme.primaryContainer,
                            clearLabel = "Go back to Auto mode",
                            onClear = { onSelectChatMode("auto") },
                        )
                    }
                    if (needsFolder) {
                        ActiveOptionChip(
                            text = "Choose a folder",
                            ink = sem.warning,
                            fill = sem.warningContainer,
                            onClick = { showOptions = true },
                        )
                    }
                }
            }

            val activeAttachments = if (state.isIncognito) {
                state.ephemeralIncognitoAttachments
            } else {
                state.pendingAttachments
            }
            ConversationComposer(
                draft = draft,
                onDraftChange = { draft = it },
                isIncognito = state.isIncognito,
                isGenerating = state.activeRunId != null,
                isStopping = state.stopPendingRunId != null && state.stopPendingRunId == state.activeRunId,
                canQueue = !state.isIncognito && !state.isDemoMode && state.activeConversationId != null,
                destinationLabel = state.activeSendDestinationLabel,
                attachingCount = attachingCount,
                pendingAttachments = activeAttachments,
                onOpenOptions = { showOptions = true },
                onRemoveAttachment = onRemoveAttachment,
                onVoiceInputClick = {
                    onVoiceInputClick { spoken ->
                        draft = if (draft.isBlank()) spoken else "$draft $spoken"
                    }
                },
                onStop = {
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    onStop()
                },
                onSend = {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    if (!state.isDemoMode && state.preferences.selectedChatMode != "auto" && !state.supportsChatModes) {
                        localToastIsError = true
                        localToast = "Update Teyrin on your computer before using this chat mode."
                    } else if (!state.isDemoMode && !state.isIncognito && state.cloudChatActive && activeAttachments.isNotEmpty()) {
                        onSend(draft)
                    } else {
                        val outgoing = draft
                        draft = ""
                        followLatest = true
                        onSend(outgoing)
                    }
                },
            )
        }
    }

    if (showOptions) {
        ChatOptionsSheet(
            state = state,
            modelLabel = selectedModelLabel,
            projectLabel = activeProjectName,
            activeWorkspace = activeWorkspace,
            canAttach = canAttachNow,
            onDismiss = { showOptions = false },
            onPickPhoto = {
                showOptions = false
                photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
            },
            onTakePhoto = {
                showOptions = false
                val camDir = File(context.cacheDir, "camera").apply { mkdirs() }
                val photoFile = File(camDir, "capture_${System.currentTimeMillis()}.jpg")
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", photoFile)
                cameraTempUriString = uri.toString()
                cameraTempFilePath = photoFile.absolutePath
                runCatching { cameraLauncher.launch(uri) }.onFailure {
                    localToastIsError = true
                    localToast = "No camera app is available."
                }
            },
            onPickDocument = {
                showOptions = false
                docPicker.launch(
                    arrayOf(
                        "application/pdf",
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                        "text/*",
                    ),
                )
            },
            onRefreshModels = onRefreshModels,
            onSelectModel = onSelectModel,
            onSelectChatMode = onSelectChatMode,
            onSelectProject = onSelectProject,
            onSelectCodeWorkspace = onSelectCodeWorkspace,
            onBypassChange = { enabled ->
                if (enabled) {
                    showOptions = false
                    showBypassConfirm = true
                } else {
                    onSetBypassPermissions(false)
                }
            },
            onStartObjective = {
                showOptions = false
                showObjectiveSheet = true
            },
        )
    }

    if (showObjectiveSheet) {
        NewObjectiveBottomSheet(
            state = state,
            onDismiss = { showObjectiveSheet = false },
            onLaunch = { prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd ->
                showObjectiveSheet = false
                draft = ""
                onStartObjective(prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd)
            },
        )
    }
}

/** A setting that is switched on for this chat, with one tap to switch it back off. */
@Composable
private fun ActiveOptionChip(
    text: String,
    ink: Color,
    fill: Color,
    clearLabel: String? = null,
    onClear: (() -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .heightIn(min = 48.dp)
            .padding(vertical = 5.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(fill)
            .clickable(onClickLabel = clearLabel, role = Role.Button) { (onClear ?: onClick)?.invoke() }
            .padding(start = 14.dp, end = if (onClear != null) 10.dp else 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(text = text, style = MaterialTheme.typography.labelLarge, color = ink, maxLines = 1)
        if (onClear != null) {
            Icon(Icons.Rounded.Close, contentDescription = null, tint = ink, modifier = Modifier.size(16.dp))
        }
    }
}

/** Shared by the chat and Settings, so both describe the same boundary in the same words. */
@Composable
internal fun BypassConfirmDialog(onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Let Teyrin work without asking?") },
        text = {
            Text(
                "Teyrin will run commands, edit files, use Git and the browser without checking with you first. " +
                    "Purchases and deleting your personal data will still ask.\n\n" +
                    "You'll confirm this on your computer, and you can turn it off here at any time.",
            )
        },
        confirmButton = { Button(onClick = onConfirm) { Text("Turn on") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

internal fun openDownloadedFile(context: Context, file: File, format: String) {
    val mime = when (format.lowercase()) {
        "pdf" -> "application/pdf"
        "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        else -> "*/*"
    }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, mime)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching {
        context.startActivity(Intent.createChooser(intent, "Open ${file.name}"))
    }
}
