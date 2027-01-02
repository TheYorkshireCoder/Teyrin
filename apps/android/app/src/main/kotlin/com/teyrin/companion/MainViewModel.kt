package com.teyrin.companion

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import com.teyrin.companion.data.ArtifactRefDto
import com.teyrin.companion.data.BuildArtifactDto
import com.teyrin.companion.data.CloudBriefingSaveRequest
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConversationSearchMatch
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.data.ReportReason
import com.teyrin.companion.intents.AppLaunchIntent
import com.teyrin.companion.ui.theme.ThemeMode
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

class MainViewModel(application: Application) : AndroidViewModel(application) {
    private val repository = (application as TeyrinApplication).repository
    private val replyReporter = (application as TeyrinApplication).replyReporter
    val uiState: StateFlow<CompanionUiState> = repository.uiState

    private val _launchIntent = MutableStateFlow<AppLaunchIntent?>(null)
    val launchIntent: StateFlow<AppLaunchIntent?> = _launchIntent.asStateFlow()

    init {
        repository.start()
    }

    fun handleLaunchIntent(intent: AppLaunchIntent) {
        _launchIntent.value = intent
    }

    fun consumeLaunchIntent() {
        _launchIntent.value = null
    }

    fun pairWithUri(uri: String, deviceName: String) = repository.pairWithUri(uri, deviceName)
    fun pairManual(serverUrl: String, code: String, deviceName: String) =
        repository.pairManual(serverUrl, code, deviceName)
    fun enterDemoMode() = repository.enterDemoMode()
    fun exitDemoMode() = repository.exitDemoMode()
    fun refresh() = repository.refresh()
    fun refreshSummaryOnly() = repository.refreshSummaryOnly()
    suspend fun keepInStep() = repository.keepInStep()
    fun refreshModels() = repository.refreshModels()
    fun openConversation(id: String?) = repository.openConversation(id)
    fun startIncognitoChat(localOnly: Boolean = false) = repository.startIncognitoChat(localOnly)
    fun setIncognitoLocalOnly(enabled: Boolean) = repository.setIncognitoLocalOnly(enabled)
    fun clearAndExitIncognito() = repository.clearAndExitIncognito()
    fun sendMessage(prompt: String) = repository.sendMessage(prompt)
    fun retryStoppedReply(replyMessageId: String) = repository.retryStoppedReply(replyMessageId)
    fun editQueuedMessage(messageId: String) = repository.editQueuedMessage(messageId)
    fun retryRejectedDraft(itemId: String) = repository.retryRejectedDraft(itemId)
    fun restoreRejectedDraft(itemId: String) = repository.restoreRejectedDraft(itemId)
    fun dismissRejectedDraft(itemId: String) = repository.dismissRejectedDraft(itemId)
    fun stopActiveRun() = repository.stopActiveRun()
    suspend fun steerActiveRun(note: String) = repository.steerActiveRun(note)
    fun decideApproval(id: String, decision: String, digest: String?) =
        repository.decideApproval(id, decision, digest)
    fun selectProject(projectId: String) = repository.selectProject(projectId)
    fun selectCodeWorkspace(codeWorkspaceId: String?) = repository.selectCodeWorkspace(codeWorkspaceId)
    fun consumeRestorableDraft() = repository.consumeRestorableDraft()
    fun renameConversation(id: String, title: String) = repository.renameConversation(id, title)
    fun pinConversation(id: String, pinned: Boolean) = repository.pinConversation(id, pinned)
    fun archiveConversation(id: String, archived: Boolean) = repository.archiveConversation(id, archived)
    fun archiveConversations(ids: Collection<String>, archived: Boolean) = repository.archiveConversations(ids, archived)
    fun deleteConversation(id: String, deleteEverywhere: Boolean = true) =
        repository.deleteConversation(id, deleteEverywhere)
    fun deleteConversations(ids: Collection<String>, deleteEverywhere: Boolean = true) =
        repository.deleteConversations(ids, deleteEverywhere)
    fun refreshConnections() = repository.refreshConnections()
    fun toggleConnection(id: String, enabled: Boolean) = repository.toggleConnection(id, enabled)
    fun testConnection(id: String) = repository.testConnection(id)
    fun removeConnection(id: String) = repository.removeConnection(id)
    fun openConnectionOnComputer(id: String, name: String) = repository.openConnectionOnComputer(id, name)
    fun dismissAllProactiveItems() = repository.dismissAllProactiveItems()
    fun setAutomationEnabled(scheduleId: String, enabled: Boolean) =
        repository.setAutomationEnabled(scheduleId, enabled)

    fun runBriefingNow(scheduleId: String) = repository.runBriefingNow(scheduleId)
    fun refreshProactiveInbox() = repository.refreshProactiveInbox()
    fun refreshMissionControl() = repository.refreshMissionControl()
    fun performMissionControlStepAction(goalRunId: String, stepId: String, action: String) =
        repository.performMissionControlStepAction(goalRunId, stepId, action)
    fun loadMissionControlDiff(goalRunId: String) = repository.loadMissionControlDiff(goalRunId)
    fun dismissMissionControlDiff() = repository.dismissMissionControlDiff()
    fun mergeMissionControlGoal(goalRunId: String, expectedCommitSha: String) =
        repository.mergeMissionControlGoal(goalRunId, expectedCommitSha)
    fun dismissMissionControlGoal(goalRunId: String) =
        repository.dismissMissionControlGoal(goalRunId)
    fun refreshChiefOfStaff() = repository.refreshChiefOfStaff()
    fun runChiefOfStaffBrief() = repository.runChiefOfStaffBrief()
    fun approveChiefOfStaffProposal(proposalId: String) =
        repository.approveChiefOfStaffProposal(proposalId)
    fun dismissChiefOfStaffProposal(proposalId: String) =
        repository.dismissChiefOfStaffProposal(proposalId)
    fun refreshBuildRelease() = repository.refreshBuildRelease()
    fun planBuild(
        workspaceId: String,
        profileId: String,
        platform: String,
        kind: String,
        version: String? = null,
    ) = repository.planBuild(workspaceId, profileId, platform, kind, version)
    fun startBuild(destinationId: String? = null, track: String? = null) =
        repository.startBuild(destinationId, track)
    fun cancelBuildOperation(operationId: String) =
        repository.cancelBuildOperation(operationId)
    fun clearBuildPlan() = repository.clearBuildPlan()
    fun prepareRelease(runId: String, purpose: String) =
        repository.prepareRelease(runId, purpose)
    fun performReleaseAction(runId: String, action: String, digest: String? = null) =
        repository.performReleaseAction(runId, action, digest)
    fun dismissReleaseApproval() = repository.dismissReleaseApproval()
    suspend fun downloadBuildArtifact(artifact: BuildArtifactDto): Result<File> =
        repository.downloadBuildArtifact(artifact)
    fun startRemoteObjective(
        prompt: String,
        projectId: String?,
        codeWorkspaceId: String?,
        chatMode: String = "orchestrate",
        modelValue: String = uiState.value.selectedModelValue,
        engineId: String? = null,
        budgetUsd: Double? = null,
    ) = repository.startRemoteObjective(
        rawPrompt = prompt,
        projectId = projectId,
        codeWorkspaceId = codeWorkspaceId,
        chatMode = chatMode,
        modelValue = modelValue,
        engineId = engineId,
        budgetUsd = budgetUsd,
    )
    fun approveProactiveItem(itemId: String, runInChat: Boolean = true) =
        repository.approveProactiveItem(itemId, runInChat)
    fun dismissProactiveItem(itemId: String) = repository.dismissProactiveItem(itemId)
    fun snoozeProactiveItem(itemId: String, minutes: Int = 60) =
        repository.snoozeProactiveItem(itemId, minutes)
    suspend fun reportReply(reason: ReportReason, note: String, reply: String?): Result<Unit> =
        replyReporter.send(reason, note, reply)
    suspend fun downloadArtifact(artifact: ArtifactRefDto): Result<File> =
        repository.downloadArtifact(artifact)
    fun addPendingAttachment(attachment: PendingAttachment) =
        repository.addPendingAttachment(attachment)
    fun removePendingAttachment(localId: String) =
        repository.removePendingAttachment(localId)
    fun setSelectedModel(value: String) = repository.setSelectedModel(value)
    fun toggleFavouriteModel(value: String) = repository.toggleFavouriteModel(value)
    fun toggleModelProvider(provider: String) = repository.toggleModelProvider(provider)
    fun setSelectedChatMode(value: String) = repository.setSelectedChatMode(value)
    fun setThemeMode(mode: ThemeMode) = repository.setThemeMode(mode)
    fun setUnitSystem(unitSystem: String) = repository.setUnitSystem(unitSystem)
    fun setRegionCountry(regionCountry: String) = repository.setRegionCountry(regionCountry)
    fun setCurrencyDisplay(currencyDisplay: String) = repository.setCurrencyDisplay(currencyDisplay)
    fun setDateFormat(dateFormat: String) = repository.setDateFormat(dateFormat)
    fun setBiometricForApprovals(enabled: Boolean) =
        repository.setBiometricForApprovals(enabled)
    fun setBackgroundAlerts(enabled: Boolean) = repository.setBackgroundAlerts(enabled)
    fun setLocationSharingEnabled(enabled: Boolean) = repository.setLocationSharingEnabled(enabled)
    fun refreshLocationPreview() = repository.refreshLocationPreview()
    fun setPreferCloudChat(enabled: Boolean) = repository.setPreferCloudChat(enabled)
    fun setCloudWebSearchEnabled(enabled: Boolean) = repository.setCloudWebSearchEnabled(enabled)
    fun setEnhancedCloudVoiceEnabled(enabled: Boolean) = repository.setEnhancedCloudVoiceEnabled(enabled)
    fun isEnhancedCloudVoiceEligibleNow(): Boolean = repository.isEnhancedCloudVoiceEligibleNow()
    suspend fun synthesizeCloudVoiceReply(text: String, voice: String, format: String): ByteArray =
        repository.synthesizeCloudVoiceReply(text, voice, format)
    fun updatePushNotificationPreferences(
        enabled: Boolean,
        quietHoursEnabled: Boolean,
        quietHoursStartHour: Int?,
        quietHoursEndHour: Int?,
    ) = repository.updatePushNotificationPreferences(enabled, quietHoursEnabled, quietHoursStartHour, quietHoursEndHour)
    fun refreshCloudBriefings(silent: Boolean = false) = repository.refreshCloudBriefings(silent)
    fun saveCloudBriefing(request: CloudBriefingSaveRequest) = repository.saveCloudBriefing(request)
    fun deleteCloudBriefing(briefingId: String) = repository.deleteCloudBriefing(briefingId)
    fun runCloudBriefingNow(briefingId: String) = repository.runCloudBriefingNow(briefingId)
    fun createStandaloneProject(name: String, instructions: String) =
        repository.createStandaloneProject(name, instructions)
    fun updateStandaloneProject(projectId: String, name: String, instructions: String) =
        repository.updateStandaloneProject(projectId, name, instructions)
    fun deleteStandaloneProject(projectId: String) = repository.deleteStandaloneProject(projectId)
    fun assignConversationToProject(conversationId: String?, projectId: String) =
        repository.assignConversationToProject(conversationId, projectId)
    fun editAndResendLastUserMessage(editedPrompt: String) =
        repository.editAndResendLastUserMessage(editedPrompt)
    fun regenerateLastAssistantMessage() = repository.regenerateLastAssistantMessage()
    fun searchLocalConversations(
        query: String,
        showArchived: Boolean = false,
        filterToActiveProject: Boolean = false,
    ): List<ConversationSearchMatch> =
        repository.searchLocalConversations(query, showArchived, filterToActiveProject)
    fun completeGooglePlayPurchase(
        purchaseToken: String,
        productId: String,
        transferCode: String? = null,
    ) = repository.completeGooglePlayPurchase(purchaseToken, productId, transferCode)
    fun restoreGooglePlayPurchases(
        purchases: List<Pair<String, String>>,
        transferCode: String? = null,
    ) = repository.restoreGooglePlayPurchases(purchases, transferCode)
    fun reclaimGooglePlayPurchase(purchaseToken: String, productId: String) =
        repository.reclaimGooglePlayPurchase(purchaseToken, productId)
    fun reclaimPendingGooglePlayPurchase() = repository.reclaimPendingGooglePlayPurchase()
    fun dismissPendingStoreReclaim() = repository.dismissPendingStoreReclaim()
    fun issueDesktopActivationCode() = repository.issueDesktopActivationCode()
    fun dismissIssuedActivationCode() = repository.dismissIssuedActivationCode()
    fun issueDeviceTransferCode() = repository.issueDeviceTransferCode()
    fun dismissIssuedDeviceTransferCode() = repository.dismissIssuedDeviceTransferCode()
    fun showRecoveryKey() = repository.showRecoveryKey()
    fun hideRecoveryKey() = repository.hideRecoveryKey()
    fun refreshCloudConnectors() = repository.refreshCloudConnectors(silent = true)
    fun shareConnections(enabled: Boolean, connectionId: String?) =
        repository.shareConnections(enabled, connectionId)
    fun saveCloudConnector(
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Boolean = true,
    ) = repository.saveCloudConnector(connectorId, providerKind, displayName, endpointUrl, secret, enabled)
    fun testCloudConnector(connectorId: String) = repository.testCloudConnector(connectorId)
    fun deleteCloudConnector(connectorId: String) = repository.deleteCloudConnector(connectorId)
    fun resolveCloudConnectorApproval(
        approval: com.teyrin.companion.data.CloudConnectorApprovalDto,
        approve: Boolean,
    ) = repository.resolveCloudConnectorApproval(approval, approve)
    fun resolveExternalToolApproval(
        approval: com.teyrin.companion.data.PendingExternalToolApproval,
        approve: Boolean,
    ) = repository.resolveExternalToolApproval(approval, approve)
    fun savePersonalMemory(slot: String, category: String, text: String) =
        repository.savePersonalMemory(slot, category, text)
    fun setAutomaticMemoryEnabled(enabled: Boolean) =
        repository.setAutomaticMemoryEnabled(enabled)
    fun undoSavedMemory(recordId: String, conversationId: String? = null, messageHash: String? = null) =
        repository.undoSavedMemory(recordId, conversationId, messageHash)
    fun dismissMemoryNotice(recordId: String) =
        repository.dismissMemoryNotice(recordId)
    fun respondToPendingSensitiveMemory(pendingId: String, accept: Boolean) =
        repository.respondToPendingSensitiveMemory(pendingId, accept)
    fun confirmPersonalMemorySuggestion(suggestionId: String) =
        repository.confirmPersonalMemorySuggestion(suggestionId)
    fun dismissPersonalMemorySuggestion(suggestionId: String) =
        repository.dismissPersonalMemorySuggestion(suggestionId)
    fun deletePersonalMemory(idOrSlot: String) =
        repository.deletePersonalMemory(idOrSlot)
    fun resolveOfflineCodePrompt(useCloudChat: Boolean) = repository.resolveOfflineCodePrompt(useCloudChat)
    fun dismissOfflineCodePrompt() = repository.dismissOfflineCodePrompt()
    fun resolveRouteSwitchPrompt(confirmSwitch: Boolean) = repository.resolveRouteSwitchPrompt(confirmSwitch)
    fun dismissRouteSwitchPrompt() = repository.dismissRouteSwitchPrompt()
    fun startFreeStarter() = repository.startFreeStarter()
    fun activateCloudPlan(code: String) = repository.activateCloudPlan(code)
    fun signInWithPasskey() = repository.signInWithPasskey()
    fun addPasskey() = repository.addPasskey()
    fun passkeyPageOpened(opened: Boolean) = repository.passkeyPageOpened(opened)
    fun finishPasskey(code: String, state: String) = repository.finishPasskey(code, state)
    fun refreshPasskeys() = repository.refreshPasskeys()
    fun removePasskey(id: String) = repository.removePasskey(id)
    fun saveDirectProviderKey(providerId: String, apiKey: String) =
        repository.saveDirectProviderKey(providerId, apiKey)
    fun removeDirectProviderKey(providerId: String, removeFromAllSyncedDevices: Boolean = false) =
        repository.removeDirectProviderKey(providerId, removeFromAllSyncedDevices)
    fun connectCloudSyncVault(recoveryKey: String) = repository.connectCloudSyncVault(recoveryKey)
    fun setCloudSyncEnabled(enabled: Boolean) = repository.setCloudSyncEnabled(enabled)
    fun deleteAllSyncedCloudData() = repository.deleteAllSyncedCloudData()
    fun setCloudSyncProviderKeys(enabled: Boolean) = repository.setCloudSyncProviderKeys(enabled)
    fun syncCloudVaultNow() = repository.syncCloudVaultNow()
    fun importCloudFromPairedComputer() = repository.importCloudFromPairedComputer()
    fun dismissComputerCloudBanner() = repository.dismissComputerCloudBanner()
    fun signOutCloudAccount() = repository.signOutCloudAccount()
    fun setBypassPermissions(enabled: Boolean) = repository.setBypassPermissions(enabled)
    fun clearFeedback() = repository.clearFeedback()
    fun switchComputer(deviceId: String) = repository.switchComputer(deviceId)
    fun removeComputer(deviceId: String) = repository.removeComputer(deviceId)
    fun unpair() = repository.unpair()
}
