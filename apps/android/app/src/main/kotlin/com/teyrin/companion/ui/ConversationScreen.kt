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
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.teyrin.companion.data.ArtifactRefDto
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.CloudConnectorApprovalDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.DetectedMobileArtifact
import com.teyrin.companion.data.MAX_INCOGNITO_ATTACHMENT_BYTES
import com.teyrin.companion.data.MobileDocumentExtractor
import com.teyrin.companion.data.OkHttpCloudConnectorClient
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.data.PendingExternalToolApproval
import com.teyrin.companion.data.MemorySavedNoticeDto
import com.teyrin.companion.data.PendingSensitiveMemoryItem
import com.teyrin.companion.data.PersonalMemoryEntryV1
import com.teyrin.companion.data.chatCodeWorkspaceId
import com.teyrin.companion.data.chatProjectId
import com.teyrin.companion.data.readAttachmentFromUri
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import java.io.File
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

private val CONSEQUENTIAL_SIDE_EFFECT_REGEX = Regex(
    "\\b(?:send|sent|post|posted|pay|paid|payment|purchase|purchased|delete|deleted|remove|removed|push|pushed|merge|merged|submit|submitted|create_order|transfer|charge|book|booked|reserve|reserved|write|update|publish|published|deploy|deployed|execute)\\b",
    RegexOption.IGNORE_CASE,
)

/** True when an assistant reply already completed a consequential/mutating action. */
internal fun replyHasCompletedSideEffect(reply: ChatMessageDto): Boolean =
    reply.toolSteps.any { step ->
        val done = step.status.equals("done", ignoreCase = true) ||
            step.status.equals("completed", ignoreCase = true) ||
            step.status.equals("success", ignoreCase = true) ||
            step.status.equals("unknown_outcome", ignoreCase = true)
        done && (
            CONSEQUENTIAL_SIDE_EFFECT_REGEX.containsMatchIn(step.name) ||
                CONSEQUENTIAL_SIDE_EFFECT_REGEX.containsMatchIn(step.label)
            )
    }

/** The question to send again when [reply] is the latest message, ended early, and completed no side effect. */
internal fun questionToTryAgain(messages: List<ChatMessageDto>, reply: ChatMessageDto): String? {
    if (reply.outcome == null || messages.lastOrNull()?.id != reply.id) return null
    if (replyHasCompletedSideEffect(reply)) return null
    return messages.lastOrNull { it.role == "user" }?.content?.takeIf { it.isNotBlank() }
}

@Composable
fun ConversationScreen(
    state: CompanionUiState,
    initialDraft: String = "",
    onBack: () -> Unit,
    onSend: (String) -> Unit,
    onTryAgain: (String) -> Unit = {},
    onStop: () -> Unit,
    onSteer: suspend (String) -> Boolean = { false },
    onSelectModel: (String) -> Unit,
    onToggleFavouriteModel: (String) -> Unit = {},
    onToggleModelProvider: (String) -> Unit = {},
    onSelectChatMode: (String) -> Unit,
    onSelectProject: (String) -> Unit = {},
    onSelectCodeWorkspace: (String?) -> Unit = {},
    onSetBypassPermissions: (Boolean) -> Unit = {},
    onSwitchToComputer: () -> Unit = {},
    onResolveCloudConnectorApproval: (com.teyrin.companion.data.CloudConnectorApprovalDto, Boolean) -> Unit = { _, _ -> },
    onResolveExternalToolApproval: (PendingExternalToolApproval, Boolean) -> Unit = { _, _ -> },
    onConfirmMemorySuggestion: (String) -> Unit = {},
    onDismissMemorySuggestion: (String) -> Unit = {},
    onUndoSavedMemory: (String, String?, String?) -> Unit = { _, _, _ -> },
    onDismissMemoryNotice: (String) -> Unit = {},
    onRespondPendingSensitiveMemory: (String, Boolean) -> Unit = { _, _ -> },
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
    isCloudVoiceEligible: () -> Boolean = { false },
    onSynthesizeCloudVoice: suspend (String, String, String) -> ByteArray = { _, _, _ -> ByteArray(0) },
    onEditAndResendLastUser: (String) -> Unit = {},
    onRegenerateLastAssistant: () -> Unit = {},
    onAssignConversationToProject: (String?, String) -> Unit = { _, _ -> },
    autoStartVoiceConversation: Boolean = false,
    autoStartCameraAsk: Boolean = false,
    onConsumeAutoLaunchAction: () -> Unit = {},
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
    var showVoiceConversation by remember { mutableStateOf(false) }
    var activeDocumentViewer by remember { mutableStateOf<Pair<DetectedMobileArtifact, List<com.teyrin.companion.data.CitationDto>>?>(null) }
    var editLastUserDialogDraft by remember { mutableStateOf<String?>(null) }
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
        val isVisionSwitch = routeSwitchPrompt.reason == "vision"
        AlertDialog(
            onDismissRequest = onDismissRouteSwitchPrompt,
            title = { Text(if (isVisionSwitch) "Switch to a vision model?" else "Switch AI provider?") },
            text = {
                Text(
                    buildString {
                        if (isVisionSwitch) {
                            append("${routeSwitchPrompt.requestedModelLabel} can't view photos. ")
                            append("Switch to ${routeSwitchPrompt.fallbackModelLabel} and send your photo?")
                        } else {
                            append("${routeSwitchPrompt.requestedModelLabel} isn't available for this Cloud Chat. ")
                            append("Switch to ${routeSwitchPrompt.fallbackModelLabel} and send?")
                        }
                        if (routeSwitchPrompt.hasPriorHistory) {
                            append("\n\nEarlier messages in this conversation will be sent to the new provider.")
                        }
                    },
                )
            },
            confirmButton = {
                Button(onClick = { onResolveRouteSwitchPrompt(true) }) {
                    Text(if (isVisionSwitch) "Switch & send photo" else "Switch & send")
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
    // Codex #8 & Claude #8: Strictly display cloud connector approvals ONLY in their originating conversation!
    val relevantCloudApprovals = remember(state.pendingCloudApprovals, state.activeConversationId) {
        state.pendingCloudApprovals.filter {
            it.conversationId != null && it.conversationId == state.activeConversationId
        }
    }
    val relevantExternalApprovals = remember(state.pendingExternalToolApprovals, state.activeConversationId) {
        state.pendingExternalToolApprovals.filter {
            it.conversationId == state.activeConversationId
        }
    }
    val relevantMemorySuggestions = remember(state.pendingMemorySuggestions, state.activeConversationId) {
        state.pendingMemorySuggestions.filter {
            it.sourceConversationId == null || it.sourceConversationId == state.activeConversationId
        }
    }
    val relevantSensitiveMemories = remember(state.pendingSensitiveMemories, state.activeConversationId) {
        state.pendingSensitiveMemories.filter {
            it.conversationId == null || it.conversationId == state.activeConversationId
        }
    }
    val relevantMemoryNotices = remember(state.activeMemoryNotices, state.activeConversationId) {
        state.activeMemoryNotices.filter {
            !it.undone && (it.conversationId == null || it.conversationId == state.activeConversationId)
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
    val itemCount = maxOf(state.activeMessages.size, 1) +
        relevantApprovals.size +
        relevantCloudApprovals.size +
        relevantExternalApprovals.size +
        relevantMemorySuggestions.size +
        relevantSensitiveMemories.size +
        relevantMemoryNotices.size +
        (if (showStandaloneProgress) 1 else 0) + 1
    LaunchedEffect(
        state.activeConversationId,
        itemCount,
        state.activeRunId,
    ) {
        // Counted from the data: right after a change the list still reports its previous size.
        if (followLatest) listState.scrollToItem(itemCount - 1)
    }
    LaunchedEffect(state.activeConversationId, state.activeRunId, followLatest) {
        if (state.activeRunId == null || !followLatest) return@LaunchedEffect
        while (kotlin.coroutines.coroutineContext.isActive) {
            if (listState.isScrollInProgress) {
                snapshotFlow { listState.isScrollInProgress }.first { !it }
                continue
            }
            if (!listState.canScrollForward) {
                snapshotFlow { listState.canScrollForward }.first { it }
                continue
            }
            withFrameNanos { }
            if (!followLatest || listState.isScrollInProgress) continue
            val lastVisible = listState.layoutInfo.visibleItemsInfo.lastOrNull()
            val lastIndex = itemCount - 1
            if (lastVisible == null || lastVisible.index < lastIndex) {
                listState.scrollToItem(lastIndex)
            } else {
                val overshoot = (lastVisible.offset + lastVisible.size) - listState.layoutInfo.viewportEndOffset
                if (overshoot > 1) {
                    val step = overshoot.toFloat().coerceAtMost(maxOf(16f, overshoot * 0.32f))
                    listState.scrollBy(step)
                }
            }
        }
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

    fun launchCameraCapture() {
        val camDir = File(context.cacheDir, "camera").apply { mkdirs() }
        val photoFile = File(camDir, "capture_${System.currentTimeMillis()}.jpg")
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", photoFile)
        cameraTempUriString = uri.toString()
        cameraTempFilePath = photoFile.absolutePath
        runCatching { cameraLauncher.launch(uri) }.onFailure {
            localToastIsError = true
            localToast = "No camera app is available."
        }
    }

    LaunchedEffect(autoStartVoiceConversation, autoStartCameraAsk) {
        if (autoStartVoiceConversation) {
            showVoiceConversation = true
            onConsumeAutoLaunchAction()
        } else if (autoStartCameraAsk) {
            onConsumeAutoLaunchAction()
            launchCameraCapture()
        }
    }

    val selectedModelLabel = remember(state.models, state.selectedModelValue) {
        state.models.find { it.value == state.selectedModelValue }?.label ?: "Auto"
    }
    val projectNames = remember(state.projects) {
        state.projects.associate { it.id to it.name }
    }
    val chatProjectId = state.chatProjectId
    val activeProjectName = remember(chatProjectId, projectNames) {
        if (chatProjectId == "workspace_root") "No project"
        else projectNames[chatProjectId] ?: "No project"
    }
    val chatFolderId = state.chatCodeWorkspaceId
    val activeWorkspace = remember(state.codeWorkspaces, chatFolderId) {
        state.codeWorkspaces.find { it.id == chatFolderId }
    }
    val canAttachNow = !state.isIncognito || state.isDemoMode || state.supportsIncognitoAttachments
    val contextLabel = buildList {
        add(selectedModelLabel)
        if (!state.isIncognito) {
            if (chatProjectId != "workspace_root") add(activeProjectName)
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

            BoxWithConstraints(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                // At least the screen, so it is centred; taller when the text is, so it scrolls.
                val welcomeMinHeight = maxHeight * 0.92f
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
                                isStandaloneCloudMode = state.isStandaloneCloudMode || state.pairedComputers.isEmpty(),
                                modifier = Modifier.heightIn(min = welcomeMinHeight),
                            )
                        }
                    } else {
                        val canEditOrRegenerate = !state.isDemoMode &&
                            !state.isIncognito &&
                            state.cloudChatActive &&
                            state.activeRunId == null
                        val lastUserMsgId = state.activeMessages.lastOrNull { it.role == "user" }?.id
                        val lastAssistantMsgId = state.activeMessages.lastOrNull { it.role == "assistant" }?.id
                        items(state.activeMessages, key = { it.id }) { msg ->
                            if (msg.role == "user") {
                                UserMessageBubble(
                                    message = msg,
                                    onEditQueued = { onEditQueuedMessage(msg.id) },
                                    canEditAndResend = canEditOrRegenerate && msg.id == lastUserMsgId && !msg.queuedForRun && !msg.pendingOffline,
                                    onEditAndResend = { editLastUserDialogDraft = msg.content },
                                )
                            } else {
                                AssistantMessageBlock(
                                    message = msg,
                                    isStreaming = isStreamingMessage(msg),
                                    isStopping = state.stopPendingRunId != null,
                                    isWaitingForApproval = relevantApprovals.isNotEmpty(),
                                    canRegenerate = canEditOrRegenerate && msg.id == lastAssistantMsgId && lastUserMsgId != null,
                                    onRegenerate = onRegenerateLastAssistant,
                                    onTryAgain = questionToTryAgain(state.activeMessages, msg)
                                        ?.takeIf { state.activeRunId == null }
                                        ?.let { { onTryAgain(msg.id) } },
                                    onOpenAsDocument = { artifact ->
                                        activeDocumentViewer = artifact to msg.citations
                                    },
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

                    items(relevantCloudApprovals, key = { "cc_${it.approvalId}" }) { cloudApproval ->
                        CloudConnectorApprovalCard(
                            approval = cloudApproval,
                            busy = state.cloudConnectorBusy,
                            onApprove = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                onResolveCloudConnectorApproval(cloudApproval, true)
                            },
                            onDeny = {
                                onResolveCloudConnectorApproval(cloudApproval, false)
                            },
                        )
                    }

                    items(relevantExternalApprovals, key = { "ext_${it.approvalId}" }) { externalApproval ->
                        ExternalToolApprovalCard(
                            approval = externalApproval,
                            busy = state.externalToolApprovalBusy,
                            onApprove = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                onResolveExternalToolApproval(externalApproval, true)
                            },
                            onDeny = {
                                onResolveExternalToolApproval(externalApproval, false)
                            },
                        )
                    }

                    items(relevantMemorySuggestions, key = { "memsug_${it.id}" }) { suggestion ->
                        PendingMemorySuggestionCard(
                            suggestion = suggestion,
                            onSave = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                onConfirmMemorySuggestion(suggestion.id)
                            },
                            onDismiss = {
                                onDismissMemorySuggestion(suggestion.id)
                            },
                        )
                    }

                    items(relevantSensitiveMemories, key = { "memsens_${it.pendingId}" }) { pending ->
                        PendingSensitiveMemoryCard(
                            item = pending,
                            onRemember = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                onRespondPendingSensitiveMemory(pending.pendingId, true)
                            },
                            onDecline = {
                                onRespondPendingSensitiveMemory(pending.pendingId, false)
                            },
                        )
                    }

                    items(relevantMemoryNotices, key = { "memnotice_${it.recordId}" }) { notice ->
                        SavedMemoryUndoNoticeCard(
                            notice = notice,
                            onUndo = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                onUndoSavedMemory(notice.recordId, notice.conversationId, notice.messageHash)
                            },
                            onDismiss = {
                                onDismissMemoryNotice(notice.recordId)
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
                        Spacer(modifier = Modifier.height(56.dp))
                    }
                }

                androidx.compose.animation.AnimatedVisibility(
                    visible = !followLatest && listState.canScrollForward,
                    // Centred, because the right-hand edge is where a table's figures are.
                    modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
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
            val activeAttachments = if (state.isIncognito) {
                state.ephemeralIncognitoAttachments
            } else {
                state.pendingAttachments
            }
            val isGoogleIsolatedChat = !state.isIncognito &&
                state.activeConversationId != null &&
                state.activeConversationId in state.googleWorkspaceIsolatedConversationIds
            val visionSwitchSuggestion = remember(
                state.cloudChatActive,
                state.isIncognito,
                state.selectedModelValue,
                state.directModels,
                activeAttachments,
                isGoogleIsolatedChat,
            ) {
                if (state.isIncognito || !state.cloudChatActive) return@remember null
                val hasImage = activeAttachments.any { MobileDocumentExtractor.isSupportedImage(it) }
                if (!hasImage) return@remember null
                val parsed = OkHttpDirectAiClient.parseDirectModelValue(state.selectedModelValue)
                val currentSupportsImages = parsed?.let { (p, m) ->
                    OkHttpDirectAiClient.directRouteCapabilities(p, m).supportsImages
                } ?: state.directModels.firstOrNull()?.let { first ->
                    OkHttpDirectAiClient.parseDirectModelValue(first.value)?.let { (p, m) ->
                        OkHttpDirectAiClient.directRouteCapabilities(p, m).supportsImages
                    }
                } ?: true
                if (currentSupportsImages) return@remember null
                state.directModels.firstOrNull { opt ->
                    val p = OkHttpDirectAiClient.parseDirectModelValue(opt.value) ?: return@firstOrNull false
                    if (isGoogleIsolatedChat && !OkHttpCloudConnectorClient.isZdrSafeDirectProvider(p.first)) {
                        return@firstOrNull false
                    }
                    OkHttpDirectAiClient.directRouteCapabilities(p.first, p.second).supportsImages
                }
            }
            val needsFolder = !state.isIncognito && activeWorkspace == null &&
                state.preferences.selectedChatMode in setOf("build", "orchestrate")
            val showBypassOn = !state.isIncognito && state.bypassPermissionsEnabled
            val showSwitchToComputer = !state.isIncognito &&
                !state.isStandaloneCloudMode &&
                state.cloudChatActive &&
                state.connectionState == ConnectionState.CONNECTED &&
                state.hostName.isNotBlank()
            if (state.preferences.selectedChatMode != "auto" ||
                showBypassOn ||
                showSwitchToComputer ||
                visionSwitchSuggestion != null ||
                isGoogleIsolatedChat
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (visionSwitchSuggestion != null) {
                        ActiveOptionChip(
                            text = "Switch to ${visionSwitchSuggestion.label} for photos",
                            ink = MaterialTheme.colorScheme.onPrimaryContainer,
                            fill = MaterialTheme.colorScheme.primaryContainer,
                            onClick = { onSelectModel(visionSwitchSuggestion.value) },
                        )
                    }
                    if (isGoogleIsolatedChat) {
                        ActiveOptionChip(
                            text = "Google Workspace ZDR · Teyrin models only",
                            ink = MaterialTheme.colorScheme.onSecondaryContainer,
                            fill = MaterialTheme.colorScheme.secondaryContainer,
                        )
                    }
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

            var steering by remember(state.activeRunId) { mutableStateOf(false) }
            if (state.activeRunId != null && !state.isIncognito && !state.isDemoMode &&
                state.connectionState == ConnectionState.CONNECTED && !state.preferCloudChat &&
                draft.isNotBlank() && activeAttachments.isEmpty() && attachingCount == 0
            ) {
                TextButton(
                    enabled = !steering && draft.trim().length <= 2_000,
                    onClick = {
                        val guidance = draft.trim()
                        steering = true
                        scope.launch {
                            try {
                                if (onSteer(guidance) && draft.trim() == guidance) draft = ""
                            } finally {
                                steering = false
                            }
                        }
                    },
                ) { Text("Steer this reply") }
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
                onStartVoiceConversation = { showVoiceConversation = true },
                onStop = {
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    onStop()
                },
                onSend = {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    if (!state.isDemoMode && state.preferences.selectedChatMode != "auto" && !state.supportsChatModes) {
                        localToastIsError = true
                        localToast = "Update Teyrin on your computer before using this chat mode."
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
                launchCameraCapture()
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
            onToggleFavouriteModel = onToggleFavouriteModel,
            onToggleModelProvider = onToggleModelProvider,
            onSelectChatMode = onSelectChatMode,
            onSelectProject = { pid ->
                if (state.isStandaloneCloudMode || (state.cloudChatActive && state.activeConversationId != null)) {
                    onAssignConversationToProject(state.activeConversationId, pid)
                } else {
                    onSelectProject(pid)
                }
            },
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
            onToggleFavouriteModel = onToggleFavouriteModel,
            onToggleModelProvider = onToggleModelProvider,
            onLaunch = { prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd ->
                showObjectiveSheet = false
                draft = ""
                onStartObjective(prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd)
            },
        )
    }

    if (showVoiceConversation) {
        VoiceConversationSheet(
            state = state,
            isCloudVoiceEligible = isCloudVoiceEligible,
            onSynthesizeCloudVoice = onSynthesizeCloudVoice,
            onSendVoicePrompt = { spoken ->
                followLatest = true
                onSend(spoken)
            },
            onDismiss = { showVoiceConversation = false },
        )
    }

    val viewerTarget = activeDocumentViewer
    if (viewerTarget != null) {
        val (artifact, cites) = viewerTarget
        ArtifactViewerSheet(
            title = artifact.title,
            markdownContent = artifact.markdownContent,
            subtitle = "${artifact.kindLabel} · ${artifact.wordCount} words",
            citations = cites,
            onDismiss = { activeDocumentViewer = null },
        )
    }

    val editDraft = editLastUserDialogDraft
    if (editDraft != null) {
        AlertDialog(
            onDismissRequest = { editLastUserDialogDraft = null },
            title = { Text("Edit & resend") },
            text = {
                OutlinedTextField(
                    value = editDraft,
                    onValueChange = { editLastUserDialogDraft = it },
                    minLines = 2,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(
                    enabled = editDraft.isNotBlank(),
                    onClick = {
                        val updated = editDraft.trim()
                        editLastUserDialogDraft = null
                        followLatest = true
                        onEditAndResendLastUser(updated)
                    },
                ) { Text("Resend") }
            },
            dismissButton = {
                TextButton(onClick = { editLastUserDialogDraft = null }) { Text("Cancel") }
            },
        )
    }
}

@Composable
internal fun CloudConnectorApprovalCard(
    approval: CloudConnectorApprovalDto,
    busy: Boolean,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    val fields = remember(approval) { approval.effectiveDisplayFields() }
    val hasLongField = remember(fields) {
        fields.any { it.value.length > 140 || it.value.contains('\n') }
    }
    var showFullDetails by remember(approval.approvalId) { mutableStateOf(!hasLongField) }
    var showRawArgs by remember(approval.approvalId) { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.45f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = buildString {
                    append("${approval.executionBadge} · Approval required")
                    approval.connectorRevision?.let { append(" · rev $it") }
                },
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary,
            )
            Text(
                text = "${approval.connectorName} · ${approval.toolName}",
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (approval.summary.isNotBlank()) {
                Text(
                    text = approval.summary,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (fields.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (field in fields) {
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = field.label,
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                text = field.value,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = if (showFullDetails) Int.MAX_VALUE else 4,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
            if (hasLongField || (approval.args != null && approval.args.isNotEmpty())) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (hasLongField) {
                        TextButton(onClick = { showFullDetails = !showFullDetails }) {
                            Text(if (showFullDetails) "Show less" else "Show full message & details")
                        }
                    }
                    if (approval.args != null && approval.args.isNotEmpty()) {
                        TextButton(onClick = { showRawArgs = !showRawArgs }) {
                            Text(if (showRawArgs) "Hide raw payload" else "Inspect full payload")
                        }
                    }
                }
            }
            if (showRawArgs && approval.args != null) {
                Text(
                    text = approval.args.toString(),
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(LocalTeyrinColors.current.codeBackground)
                        .padding(10.dp),
                )
            }
            if (approval.zdrRequired) {
                Text(
                    text = "Google Workspace ZDR isolation active (Teyrin models only; excluded from Cloud Sync)",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onApprove,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text("Approve") }
                OutlinedButton(
                    onClick = onDeny,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text("Deny") }
            }
        }
    }
}

@Composable
internal fun ExternalToolApprovalCard(
    approval: PendingExternalToolApproval,
    busy: Boolean,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, LocalTeyrinColors.current.warning.copy(alpha = 0.65f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = "External action confirmation · ${approval.toolName}",
                style = MaterialTheme.typography.labelMedium,
                color = LocalTeyrinColors.current.warning,
            )
            Text(
                text = approval.title,
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
            )
            Text(
                text = approval.summary,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = approval.targetLabel,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = approval.targetValue,
                    style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onApprove,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text("Approve") }
                OutlinedButton(
                    onClick = onDeny,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text("Deny") }
            }
        }
    }
}

@Composable
internal fun SavedMemoryUndoNoticeCard(
    notice: MemorySavedNoticeDto,
    onUndo: () -> Unit,
    onDismiss: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = when (notice.action) {
                        "updated" -> "Updated · Saved"
                        "removed" -> "Removed"
                        else -> "Saved"
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.primary,
                )
                Text(
                    text = notice.text,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TextButton(onClick = onUndo) {
                Text("Undo")
            }
            TextButton(onClick = onDismiss) {
                Text("OK")
            }
        }
    }
}

@Composable
internal fun PendingSensitiveMemoryCard(
    item: PendingSensitiveMemoryItem,
    onRemember: () -> Unit,
    onDecline: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.4f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "Remember this?",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary,
            )
            if (item.reason.isNotBlank()) {
                Text(
                    text = item.reason,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                text = item.text,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f))
                    .padding(10.dp),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onRemember,
                    modifier = Modifier.weight(1f),
                ) { Text("Remember") }
                OutlinedButton(
                    onClick = onDecline,
                    modifier = Modifier.weight(1f),
                ) { Text("No") }
            }
        }
    }
}

@Composable
internal fun PendingMemorySuggestionCard(
    suggestion: PersonalMemoryEntryV1,
    onSave: () -> Unit,
    onDismiss: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.45f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "Memory suggestion · ${suggestion.category.replaceFirstChar { it.uppercase() }}",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary,
            )
            Text(
                text = "Teyrin suggested remembering this. It stays inactive and unsynced unless you tap Save.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                text = suggestion.text,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f))
                    .padding(12.dp),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onSave,
                    modifier = Modifier.weight(1f),
                ) { Text("Save") }
                OutlinedButton(
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                ) { Text("Dismiss") }
            }
        }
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
    val clickableAction = onClear ?: onClick
    Row(
        modifier = Modifier
            .heightIn(min = 48.dp)
            .padding(vertical = 5.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(fill)
            .clickable(enabled = clickableAction != null, onClickLabel = clearLabel, role = Role.Button) {
                clickableAction?.invoke()
            }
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
