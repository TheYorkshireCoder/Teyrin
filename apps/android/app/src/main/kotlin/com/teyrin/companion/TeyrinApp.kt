package com.teyrin.companion

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.LocalRegionalPreferences
import com.teyrin.companion.security.requiresBiometricGate
import com.teyrin.companion.ui.AutomationsScreen
import com.teyrin.companion.ui.ChatsScreen
import com.teyrin.companion.ui.ConnectionsScreen
import com.teyrin.companion.ui.ConversationScreen
import com.teyrin.companion.ui.DemoModeBanner
import com.teyrin.companion.ui.NoticeBar
import com.teyrin.companion.ui.NoticeTone
import com.teyrin.companion.ui.PairingScreen
import com.teyrin.companion.ui.ProjectsScreen
import com.teyrin.companion.ui.SettingsScreen
import com.teyrin.companion.ui.TeyrinNavBar
import com.teyrin.companion.ui.computeAutomationsBadgeCount
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import com.teyrin.companion.ui.theme.TeyrinTheme

enum class AppTab {
    CHATS,
    PROJECTS,
    AUTOMATIONS,
    SETTINGS,
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TeyrinApp(
    viewModel: MainViewModel,
    onVoiceInputClick: ((String) -> Unit) -> Unit,
    onRequestApprovalDecision: (ApprovalItemDto, String) -> Unit = { approval, decision ->
        viewModel.decideApproval(approval.approvalId, decision, approval.payloadDigest)
    },
    biometricFeedback: String? = null,
    onDismissBiometricFeedback: () -> Unit = {},
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val launchIntent by viewModel.launchIntent.collectAsStateWithLifecycle()
    var activeTab by rememberSaveable { mutableStateOf(AppTab.CHATS) }
    var showBuilds by rememberSaveable { mutableStateOf(false) }
    var showConnections by rememberSaveable { mutableStateOf(false) }
    var onlyActiveProject by rememberSaveable { mutableStateOf(false) }
    var highlightedGoalRunId by remember { mutableStateOf<String?>(null) }
    var inConversation by rememberSaveable { mutableStateOf(false) }
    var addingComputer by rememberSaveable { mutableStateOf(false) }
    // Android may end the app in the background. Coming back reopens the same chat, but an
    // incognito chat is gone by design, so its id is never written down.
    var savedConversationId by rememberSaveable { mutableStateOf<String?>(null) }
    var wasIncognito by rememberSaveable { mutableStateOf(false) }
    var pendingDraft by remember { mutableStateOf("") }
    var autoStartVoiceConversation by remember { mutableStateOf(false) }
    var autoStartCameraAsk by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        val restoring = inConversation && state.activeConversationId == null
        if (restoring && wasIncognito && !state.isIncognito) {
            inConversation = false
        } else if (restoring) {
            savedConversationId?.let(viewModel::openConversation)
        }
    }
    LaunchedEffect(inConversation, state.isIncognito, state.activeConversationId) {
        wasIncognito = inConversation && state.isIncognito
        savedConversationId = state.activeConversationId.takeIf { inConversation && !state.isIncognito }
    }

    LaunchedEffect(activeTab, state.connectionState, state.cloudPlanName) {
        if (activeTab == AppTab.AUTOMATIONS) {
            if (state.isDemoMode || state.connectionState == ConnectionState.CONNECTED) {
                viewModel.refreshMissionControl()
                viewModel.refreshProactiveInbox()
            }
            if (state.cloudPlanName != null) {
                viewModel.refreshCloudBriefings(silent = true)
            }
        }
    }

    val context = LocalContext.current
    LaunchedEffect(state.passkeyPageUrl) {
        val page = state.passkeyPageUrl ?: return@LaunchedEffect
        // The browser itself, so coming back lands on the screen left open here.
        val opened = runCatching {
            context.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse(page)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }.isSuccess
        viewModel.passkeyPageOpened(opened)
    }

    LaunchedEffect(showConnections, state.connectionState) {
        if (showConnections &&
            (state.isDemoMode || state.connectionState == ConnectionState.CONNECTED)
        ) {
            viewModel.refreshConnections()
        }
    }

    // Back returns to Chats before it leaves the app.
    BackHandler(enabled = addingComputer) { addingComputer = false }
    BackHandler(enabled = !addingComputer && showConnections) { showConnections = false }
    BackHandler(enabled = !addingComputer && !inConversation && !showConnections && activeTab != AppTab.CHATS) { activeTab = AppTab.CHATS }
    BackHandler(enabled = inConversation) {
        if (state.isIncognito) {
            viewModel.clearAndExitIncognito()
        }
        inConversation = false
    }

    LaunchedEffect(launchIntent, state.connectionState, state.isStandaloneCloudMode) {
        val intent = launchIntent ?: return@LaunchedEffect
        if (!state.isStandaloneCloudMode &&
            (state.connectionState == ConnectionState.UNPAIRED ||
                state.connectionState == ConnectionState.REVOKED)
        ) {
            return@LaunchedEffect
        }
        when {
            !intent.openConversationId.isNullOrBlank() -> {
                viewModel.openConversation(intent.openConversationId)
                inConversation = true
            }
            intent.openTab != null -> {
                activeTab = intent.openTab
                if (intent.openTab == AppTab.AUTOMATIONS) {
                    showBuilds = intent.openBuilds
                    highlightedGoalRunId = intent.openGoalRunId
                    if (intent.focusCloudBriefings) {
                        viewModel.refreshCloudBriefings(silent = false)
                    }
                }
                inConversation = false
            }
            intent.openNewChat || intent.startVoiceConversation || intent.startCameraAsk -> {
                viewModel.openConversation(null)
                pendingDraft = intent.prefillDraft.orEmpty()
                autoStartVoiceConversation = intent.startVoiceConversation
                autoStartCameraAsk = intent.startCameraAsk
                inConversation = true
                if (intent.startVoiceCapture && !intent.startVoiceConversation) {
                    onVoiceInputClick { spoken ->
                        pendingDraft = if (pendingDraft.isBlank()) spoken else "$pendingDraft $spoken"
                    }
                }
            }
        }
        viewModel.consumeLaunchIntent()
    }

    CompositionLocalProvider(LocalRegionalPreferences provides state.preferences) {
    TeyrinTheme(themeMode = state.preferences.themeMode) {
        if (addingComputer ||
            (!state.isDemoMode &&
                !state.isStandaloneCloudMode &&
                (state.connectionState == ConnectionState.UNPAIRED ||
                    state.connectionState == ConnectionState.REVOKED))
        ) {
            val pairedCountBefore = state.pairedComputers.size
            LaunchedEffect(state.activeComputerId, state.pairedComputers.size) {
                if (addingComputer && state.pairedComputers.size > pairedCountBefore) {
                    addingComputer = false
                }
            }
            PairingScreen(
                state = state,
                onPairWithUri = { uri, name ->
                    viewModel.pairWithUri(uri, name)
                    addingComputer = false
                },
                onStartFreeStarter = {
                    val fromOnboarding = !addingComputer
                    addingComputer = false
                    viewModel.startFreeStarter()
                    if (fromOnboarding) {
                        activeTab = AppTab.CHATS
                        showBuilds = false
                        highlightedGoalRunId = null
                        pendingDraft = ""
                        viewModel.openConversation(null)
                        inConversation = true
                    }
                },
                onActivateCloudPlan = { code ->
                    addingComputer = false
                    viewModel.activateCloudPlan(code)
                },
                onSignInWithPasskey = viewModel::signInWithPasskey,
                onSaveDirectProviderKey = { providerId, apiKey ->
                    addingComputer = false
                    viewModel.saveDirectProviderKey(providerId, apiKey)
                },
                onStartDemoMode = {
                    if (addingComputer) {
                        addingComputer = false
                    } else {
                        activeTab = AppTab.CHATS
                        showBuilds = false
                        highlightedGoalRunId = null
                        inConversation = false
                        pendingDraft = ""
                        viewModel.enterDemoMode()
                    }
                },
            )
            return@TeyrinTheme
        }

        val exitDemoToPair: () -> Unit = {
            inConversation = false
            pendingDraft = ""
            activeTab = AppTab.CHATS
            showBuilds = false
            highlightedGoalRunId = null
            viewModel.exitDemoMode()
        }

        val decideApprovalWithGate: (String, String, String?) -> Unit = { id, decision, digest ->
            val approval = state.pendingApprovals.find { it.approvalId == id }
            if (approval != null) {
                onRequestApprovalDecision(approval, decision)
            } else if (!requiresBiometricGate(state.preferences.requireBiometricForApprovals, decision)) {
                viewModel.decideApproval(id, decision, digest)
            }
        }


        val automationsBadgeCount = remember(
            state.pendingApprovals,
            state.proactiveUnreadCount,
            state.missionControlCampaigns,
        ) {
            computeAutomationsBadgeCount(state)
        }

        AnimatedContent(
            targetState = inConversation,
            transitionSpec = {
                val towards = if (targetState) 1 else -1
                (fadeIn(tween(180)) + slideInHorizontally(tween(220)) { towards * it / 10 }) togetherWith
                    (fadeOut(tween(120)) + slideOutHorizontally(tween(220)) { -towards * it / 10 })
            },
            label = "screen",
        ) { showConversation ->
            if (showConversation) {
                Box(modifier = Modifier.fillMaxSize()) {
                    ConversationScreen(
                        state = state,
                        initialDraft = pendingDraft,
                        onEditQueuedMessage = viewModel::editQueuedMessage,
                        onRetryRejectedDraft = viewModel::retryRejectedDraft,
                        onRestoreRejectedDraft = viewModel::restoreRejectedDraft,
                        onDismissRejectedDraft = viewModel::dismissRejectedDraft,
                        onBack = {
                            if (state.isIncognito) {
                                viewModel.clearAndExitIncognito()
                            }
                            inConversation = false
                            pendingDraft = ""
                        },
                        onSend = { prompt ->
                            pendingDraft = ""
                            viewModel.sendMessage(prompt)
                        },
                        onTryAgain = viewModel::retryStoppedReply,
                        onStop = viewModel::stopActiveRun,
                        onSteer = viewModel::steerActiveRun,
                        onSelectModel = viewModel::setSelectedModel,
                        onToggleFavouriteModel = viewModel::toggleFavouriteModel,
                        onToggleModelProvider = viewModel::toggleModelProvider,
                        onSelectChatMode = viewModel::setSelectedChatMode,
                        onSelectProject = viewModel::selectProject,
                        onSelectCodeWorkspace = viewModel::selectCodeWorkspace,
                        onSetBypassPermissions = viewModel::setBypassPermissions,
                        onSwitchToComputer = { viewModel.setPreferCloudChat(false) },
                        onResolveCloudConnectorApproval = viewModel::resolveCloudConnectorApproval,
                        onResolveExternalToolApproval = viewModel::resolveExternalToolApproval,
                        onConfirmMemorySuggestion = viewModel::confirmPersonalMemorySuggestion,
                        onDismissMemorySuggestion = viewModel::dismissPersonalMemorySuggestion,
                        onUndoSavedMemory = viewModel::undoSavedMemory,
                        onDismissMemoryNotice = viewModel::dismissMemoryNotice,
                        onRespondPendingSensitiveMemory = viewModel::respondToPendingSensitiveMemory,
                        onStartObjective = { prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd ->
                            pendingDraft = ""
                            viewModel.startRemoteObjective(
                                prompt = prompt,
                                projectId = projectId,
                                codeWorkspaceId = workspaceId,
                                chatMode = mode,
                                modelValue = modelValue,
                                engineId = engineId,
                                budgetUsd = budgetUsd,
                            )
                        },
                        onRefresh = viewModel::refresh,
                        onRefreshModels = viewModel::refreshModels,
                        onConsumeRestorableDraft = viewModel::consumeRestorableDraft,
                        onStartIncognito = { viewModel.startIncognitoChat() },
                        onToggleIncognitoLocalOnly = viewModel::setIncognitoLocalOnly,
                        onClearAndExitIncognito = {
                            viewModel.clearAndExitIncognito()
                            pendingDraft = ""
                            inConversation = false
                        },
                        onAddAttachment = viewModel::addPendingAttachment,
                        onRemoveAttachment = viewModel::removePendingAttachment,
                        onDecideApproval = decideApprovalWithGate,
                        onDownloadArtifact = viewModel::downloadArtifact,
                        onReportReply = viewModel::reportReply,
                        onVoiceInputClick = onVoiceInputClick,
                        isCloudVoiceEligible = viewModel::isEnhancedCloudVoiceEligibleNow,
                        onSynthesizeCloudVoice = viewModel::synthesizeCloudVoiceReply,
                        onEditAndResendLastUser = viewModel::editAndResendLastUserMessage,
                        onRegenerateLastAssistant = viewModel::regenerateLastAssistantMessage,
                        onAssignConversationToProject = viewModel::assignConversationToProject,
                        autoStartVoiceConversation = autoStartVoiceConversation,
                        autoStartCameraAsk = autoStartCameraAsk,
                        onConsumeAutoLaunchAction = {
                            autoStartVoiceConversation = false
                            autoStartCameraAsk = false
                        },
                        onDismissStatus = viewModel::clearFeedback,
                        onPairPc = if (state.isStandaloneCloudMode) {
                            { addingComputer = true }
                        } else {
                            exitDemoToPair
                        },
                        onResolveOfflineCodePrompt = viewModel::resolveOfflineCodePrompt,
                        onDismissOfflineCodePrompt = viewModel::dismissOfflineCodePrompt,
                        onResolveRouteSwitchPrompt = viewModel::resolveRouteSwitchPrompt,
                        onDismissRouteSwitchPrompt = viewModel::dismissRouteSwitchPrompt,
                    )
                    if (!biometricFeedback.isNullOrBlank()) {
                        NoticeBar(
                            text = biometricFeedback,
                            tone = NoticeTone.WARNING,
                            modifier = Modifier.statusBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp),
                            onDismiss = onDismissBiometricFeedback,
                        )
                    }
                }
            } else {
                Scaffold(
                    modifier = Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
                    containerColor = LocalTeyrinColors.current.sidebar,
                    bottomBar = {
                        TeyrinNavBar(active = activeTab, automationsBadge = automationsBadgeCount, onSelect = { activeTab = it })
                    },
                ) { innerPadding ->
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(innerPadding)
                            .consumeWindowInsets(innerPadding),
                    ) {
                        if (state.isDemoMode) {
                            DemoModeBanner(onPairPc = exitDemoToPair)
                        }

                        if (!biometricFeedback.isNullOrBlank()) {
                            NoticeBar(
                                text = biometricFeedback,
                                tone = NoticeTone.WARNING,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                onDismiss = onDismissBiometricFeedback,
                            )
                        }

                        if (state.pendingApprovals.isNotEmpty() && activeTab != AppTab.AUTOMATIONS) {
                            val reviewApprovals = {
                                activeTab = AppTab.AUTOMATIONS
                                showBuilds = false
                            }
                            val waiting = state.pendingApprovals.size
                            NoticeBar(
                                text = if (waiting == 1) "Waiting for your approval" else "$waiting things need your approval",
                                detail = state.pendingApprovals.first().title,
                                tone = NoticeTone.WARNING,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                actionLabel = "Review",
                                onAction = reviewApprovals,
                            )
                        }

                        if (state.shouldPromptComputerCloudImport) {
                            val computerLabel = state.hostName.ifBlank { "your computer" }
                            val bannerTitle = if (!state.computerCloudPlanName.isNullOrBlank()) {
                                "Your $computerLabel has Teyrin ${state.computerCloudPlanName}"
                            } else {
                                "Cloud Sync is on for $computerLabel"
                            }
                            NoticeBar(
                                text = bannerTitle,
                                detail = "Tap once to turn on your plan and encrypted Cloud Sync on this phone.",
                                tone = NoticeTone.INFO,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                actionLabel = "Turn on",
                                onAction = { viewModel.importCloudFromPairedComputer() },
                                onDismiss = viewModel::dismissComputerCloudBanner,
                            )
                        }

                        when (activeTab) {
                            AppTab.CHATS -> ChatsScreen(
                                state = state,
                                onNewChat = {
                                    viewModel.openConversation(null)
                                    pendingDraft = ""
                                    inConversation = true
                                },
                                onStartIncognito = {
                                    viewModel.startIncognitoChat()
                                    pendingDraft = ""
                                    inConversation = true
                                },
                                onOpenChat = { id ->
                                    viewModel.openConversation(id)
                                    pendingDraft = ""
                                    inConversation = true
                                },
                                onOpenProjects = { activeTab = AppTab.PROJECTS },
                                onRefresh = viewModel::refresh,
                                onRename = viewModel::renameConversation,
                                onPin = viewModel::pinConversation,
                                onArchive = viewModel::archiveConversation,
                                onArchiveBulk = viewModel::archiveConversations,
                                onDelete = viewModel::deleteConversation,
                                onDeleteBulk = viewModel::deleteConversations,
                                onlyActiveProject = onlyActiveProject,
                                onShowOnlyActiveProject = { onlyActiveProject = it },
                                onSearchLocal = viewModel::searchLocalConversations,
                            )
                            AppTab.PROJECTS -> ProjectsScreen(
                                state = state,
                                onSelectProject = { id ->
                                    viewModel.selectProject(id)
                                    onlyActiveProject = true
                                    activeTab = AppTab.CHATS
                                },
                                onSelectCodeWorkspace = viewModel::selectCodeWorkspace,
                                onCreateProject = viewModel::createStandaloneProject,
                                onUpdateProject = viewModel::updateStandaloneProject,
                                onDeleteProject = viewModel::deleteStandaloneProject,
                                onRefresh = viewModel::refresh,
                            )
                            AppTab.AUTOMATIONS -> AutomationsScreen(
                                state = state,
                                showBuilds = showBuilds,
                                onToggleFavouriteModel = viewModel::toggleFavouriteModel,
                                onToggleModelProvider = viewModel::toggleModelProvider,
                                onSetShowBuilds = { showBuilds = it },
                                highlightedGoalRunId = highlightedGoalRunId,
                                onClearHighlightedGoal = { highlightedGoalRunId = null },
                                onRefresh = {
                                    viewModel.refresh()
                                    viewModel.refreshMissionControl()
                                    viewModel.refreshProactiveInbox()
                                    viewModel.refreshCloudBriefings()
                                },
                                onRefreshCloudBriefings = { viewModel.refreshCloudBriefings(silent = false) },
                                onSaveCloudBriefing = viewModel::saveCloudBriefing,
                                onDeleteCloudBriefing = viewModel::deleteCloudBriefing,
                                onRunCloudBriefingNow = viewModel::runCloudBriefingNow,
                                onStopActiveRun = viewModel::stopActiveRun,
                                onDecideApproval = decideApprovalWithGate,
                                onRunBriefingNow = viewModel::runBriefingNow,
                                onSetAutomationEnabled = viewModel::setAutomationEnabled,
                                onApproveProactive = { itemId ->
                                    val hasPrompt = state.proactiveItems
                                        .find { it.id == itemId }
                                        ?.draftedAction
                                        ?.prompt
                                        ?.isNotBlank() == true
                                    viewModel.approveProactiveItem(itemId, runInChat = true)
                                    if (hasPrompt) {
                                        pendingDraft = ""
                                        inConversation = true
                                    }
                                },
                                onSnoozeProactive = { itemId ->
                                    viewModel.snoozeProactiveItem(itemId, 60)
                                },
                                onDismissProactive = { itemId ->
                                    viewModel.dismissProactiveItem(itemId)
                                },
                                onDismissAllProactive = viewModel::dismissAllProactiveItems,
                                onStepAction = viewModel::performMissionControlStepAction,
                                onInspectDiff = viewModel::loadMissionControlDiff,
                                onDismissDiff = viewModel::dismissMissionControlDiff,
                                onMergeGoal = viewModel::mergeMissionControlGoal,
                                onDiscardGoal = viewModel::dismissMissionControlGoal,
                                onRunBrief = viewModel::runChiefOfStaffBrief,
                                onApproveBriefProposal = viewModel::approveChiefOfStaffProposal,
                                onDismissBriefProposal = viewModel::dismissChiefOfStaffProposal,
                                onOpenConversation = { cid ->
                                    viewModel.openConversation(cid)
                                    pendingDraft = ""
                                    inConversation = true
                                },
                                onStartObjective = { prompt, projectId, workspaceId, mode, modelValue, engineId, budgetUsd ->
                                    viewModel.startRemoteObjective(
                                        prompt = prompt,
                                        projectId = projectId,
                                        codeWorkspaceId = workspaceId,
                                        chatMode = mode,
                                        modelValue = modelValue,
                                        engineId = engineId,
                                        budgetUsd = budgetUsd,
                                    )
                                    if (!state.isDemoMode) {
                                        pendingDraft = ""
                                        inConversation = true
                                    }
                                },
                                onDismissFeedback = viewModel::clearFeedback,
                                onRefreshBuildRelease = viewModel::refreshBuildRelease,
                                onPlanBuild = viewModel::planBuild,
                                onStartBuild = viewModel::startBuild,
                                onClearBuildPlan = viewModel::clearBuildPlan,
                                onCancelOperation = viewModel::cancelBuildOperation,
                                onPrepareRelease = viewModel::prepareRelease,
                                onReleaseAction = viewModel::performReleaseAction,
                                onDismissReleaseApproval = viewModel::dismissReleaseApproval,
                                onDownloadBuildArtifact = viewModel::downloadBuildArtifact,
                            )
                            AppTab.SETTINGS -> if (showConnections) {
                                ConnectionsScreen(
                                    state = state,
                                    onBack = { showConnections = false },
                                    onRefresh = viewModel::refreshConnections,
                                    onToggleConnection = viewModel::toggleConnection,
                                    onTestConnection = viewModel::testConnection,
                                    onRemoveConnection = viewModel::removeConnection,
                                    onOpenConnectionOnComputer = viewModel::openConnectionOnComputer,
                                    onRefreshCloudConnectors = viewModel::refreshCloudConnectors,
                                    onShareConnections = viewModel::shareConnections,
                                    onLinkPlan = { viewModel.importCloudFromPairedComputer() },
                                    onSaveCloudConnector = viewModel::saveCloudConnector,
                                    onTestCloudConnector = viewModel::testCloudConnector,
                                    onDeleteCloudConnector = viewModel::deleteCloudConnector,
                                    onDismissStatus = viewModel::clearFeedback,
                                )
                            } else {
                                SettingsScreen(
                                    state = state,
                                    onReconnect = if (state.isDemoMode) {
                                        exitDemoToPair
                                    } else if (state.isStandaloneCloudMode) {
                                        viewModel::syncCloudVaultNow
                                    } else {
                                        viewModel::refresh
                                    },
                                    onSwitchComputer = { id ->
                                        inConversation = false
                                        showConnections = false
                                        viewModel.switchComputer(id)
                                    },
                                    onAddComputer = { addingComputer = true },
                                    onRemoveComputer = viewModel::removeComputer,
                                    onThemeChange = viewModel::setThemeMode,
                                    onUnitSystemChange = viewModel::setUnitSystem,
                                    onRegionCountryChange = viewModel::setRegionCountry,
                                    onCurrencyDisplayChange = viewModel::setCurrencyDisplay,
                                    onDateFormatChange = viewModel::setDateFormat,
                                    onBiometricChange = viewModel::setBiometricForApprovals,
                                    onBackgroundAlertsChange = viewModel::setBackgroundAlerts,
                                    onLocationSharingChange = viewModel::setLocationSharingEnabled,
                                    onPreferCloudChatChange = viewModel::setPreferCloudChat,
                                    onCloudWebSearchChange = viewModel::setCloudWebSearchEnabled,
                                    onEnhancedCloudVoiceChange = viewModel::setEnhancedCloudVoiceEnabled,
                                    onUpdatePushPreferences = viewModel::updatePushNotificationPreferences,
                                    onStartFreeStarter = viewModel::startFreeStarter,
                                    onActivateCloudPlan = viewModel::activateCloudPlan,
                                    onSignInWithPasskey = viewModel::signInWithPasskey,
                                    onAddPasskey = viewModel::addPasskey,
                                    onRefreshPasskeys = viewModel::refreshPasskeys,
                                    onRemovePasskey = viewModel::removePasskey,
                                    onCompleteGooglePlayPurchase = viewModel::completeGooglePlayPurchase,
                                    onRestoreGooglePlayPurchases = viewModel::restoreGooglePlayPurchases,
                                    onReclaimPendingGooglePlayPurchase = viewModel::reclaimPendingGooglePlayPurchase,
                                    onDismissPendingStoreReclaim = viewModel::dismissPendingStoreReclaim,
                                    onIssueDesktopActivationCode = viewModel::issueDesktopActivationCode,
                                    onDismissIssuedActivationCode = viewModel::dismissIssuedActivationCode,
                                    onIssueDeviceTransferCode = viewModel::issueDeviceTransferCode,
                                    onDismissIssuedDeviceTransferCode = viewModel::dismissIssuedDeviceTransferCode,
                                    onShowRecoveryKey = viewModel::showRecoveryKey,
                                    onHideRecoveryKey = viewModel::hideRecoveryKey,
                                    onConnectCloudSyncVault = viewModel::connectCloudSyncVault,
                                    onSetCloudSyncEnabled = viewModel::setCloudSyncEnabled,
                                    onDeleteAllSyncedCloudData = viewModel::deleteAllSyncedCloudData,
                                    onSyncCloudVaultNow = viewModel::syncCloudVaultNow,
                                    onSetCloudSyncProviderKeys = viewModel::setCloudSyncProviderKeys,
                                    onImportCloudFromComputer = { viewModel.importCloudFromPairedComputer() },
                                    onSaveDirectProviderKey = viewModel::saveDirectProviderKey,
                                    onRemoveDirectProviderKey = viewModel::removeDirectProviderKey,
                                    onSavePersonalMemory = viewModel::savePersonalMemory,
                                    onAutomaticMemoryChange = viewModel::setAutomaticMemoryEnabled,
                                    onConfirmMemorySuggestion = viewModel::confirmPersonalMemorySuggestion,
                                    onDismissMemorySuggestion = viewModel::dismissPersonalMemorySuggestion,
                                    onDeletePersonalMemory = viewModel::deletePersonalMemory,
                                    onSignOutCloudAccount = viewModel::signOutCloudAccount,
                                    onBypassPermissionsChange = viewModel::setBypassPermissions,
                                    onOpenConnections = { showConnections = true },
                                    onUnpair = if (state.isDemoMode) {
                                        exitDemoToPair
                                    } else if (state.isStandaloneCloudMode) {
                                        viewModel::signOutCloudAccount
                                    } else {
                                        viewModel::unpair
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
    }
}
