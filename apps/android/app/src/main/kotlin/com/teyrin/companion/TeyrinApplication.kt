package com.teyrin.companion

import android.app.Application
import com.google.firebase.messaging.FirebaseMessaging
import com.teyrin.companion.data.AndroidLocationContextProvider
import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.data.BriefingSummaryDto
import com.teyrin.companion.data.CompanionNotificationCallbacks
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionTransport
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.KeystoreVault
import com.teyrin.companion.data.OkHttpCompanionApi
import com.teyrin.companion.data.OkHttpCompanionSocket
import com.teyrin.companion.data.ReplyReporter
import com.teyrin.companion.data.SqliteCacheStore
import com.teyrin.companion.notifications.CompanionNotificationManager
import com.teyrin.companion.notifications.CompanionSyncService
import com.teyrin.companion.widget.TeyrinWidgetProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

private data class SyncSummaryKey(
    val connectionState: ConnectionState,
    val isDemoMode: Boolean,
    val hostName: String,
    val approvalCount: Int,
    val latestBriefingRunId: String?,
    val backgroundAlertsEnabled: Boolean,
)

class TeyrinApplication : Application() {
    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    lateinit var notificationManager: CompanionNotificationManager
        private set
    lateinit var repository: CompanionRepository
        private set
    val replyReporter by lazy { ReplyReporter(OkHttpCompanionApi.defaultOkHttpClient()) }

    override fun onCreate() {
        super.onCreate()
        notificationManager = CompanionNotificationManager(this)
        notificationManager.ensureChannels()

        val transport = CompanionTransport(OkHttpCompanionApi.defaultOkHttpClient())
        repository = CompanionRepository(
            scope = appScope,
            credentialStore = KeystoreVault(this),
            cacheStore = SqliteCacheStore(this),
            api = OkHttpCompanionApi(transport),
            socket = OkHttpCompanionSocket(appScope, transport),
            cacheDir = cacheDir,
            notifications = object : CompanionNotificationCallbacks {
                override fun onApprovalsUpdated(pending: List<ApprovalItemDto>) {
                    val requireBio = repository.uiState.value.preferences.requireBiometricForApprovals
                    notificationManager.syncPendingApprovals(pending, requireBiometric = requireBio)
                    TeyrinWidgetProvider.requestUpdate(this@TeyrinApplication)
                }

                override fun onBriefingCompleted(briefing: BriefingSummaryDto) {
                    notificationManager.notifyBriefingCompleted(briefing)
                    TeyrinWidgetProvider.requestUpdate(this@TeyrinApplication)
                }

                override fun onCloudReplyReady(conversationId: String) {
                    notificationManager.notifyCloudReplyReady(conversationId)
                }
            },
            locationSource = AndroidLocationContextProvider(this),
            attachmentAccessChecker = { att ->
                val rawUri = att.sourceUri
                if (rawUri.isNullOrBlank()) {
                    att.dataBase64.isNotBlank()
                } else {
                    try {
                        contentResolver.openInputStream(android.net.Uri.parse(rawUri))?.use { true } ?: false
                    } catch (_: SecurityException) {
                        false
                    } catch (_: Exception) {
                        false
                    }
                }
            },
        )
        repository.start()

        if (BuildConfig.CLOUD_PUSH_CONFIGURED) {
            runCatching {
                FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                    val clean = token?.trim().orEmpty()
                    if (clean.isNotEmpty()) {
                        repository.registerPushDeviceToken(clean)
                    }
                }
            }
        }

        appScope.launch {
            repository.uiState
                .map { state ->
                    SyncSummaryKey(
                        connectionState = state.connectionState,
                        isDemoMode = state.isDemoMode,
                        hostName = state.hostName,
                        approvalCount = state.pendingApprovals.size,
                        latestBriefingRunId = state.briefings.firstOrNull()?.runId,
                        backgroundAlertsEnabled = state.preferences.backgroundAlertsEnabled,
                    )
                }
                .distinctUntilChanged()
                .collect {
                    TeyrinWidgetProvider.requestUpdate(this@TeyrinApplication)
                    syncBackgroundConnection()
                }
        }
    }

    /**
     * Starts or stops the background connection and shows its notification.
     * Also called once notifications are allowed: pairing starts the connection
     * before Android asks, and a notification posted until then is dropped.
     */
    fun syncBackgroundConnection() {
        val state = repository.uiState.value
        val paired = !state.isDemoMode &&
            state.connectionState != ConnectionState.UNPAIRED &&
            state.connectionState != ConnectionState.REVOKED
        CompanionSyncService.syncState(
            context = this,
            enabled = paired && state.preferences.backgroundAlertsEnabled,
            state = state.connectionState,
            hostName = state.hostName,
        )
    }
}
