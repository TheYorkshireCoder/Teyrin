package com.teyrin.companion.notifications

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.teyrin.companion.TeyrinApplication
import com.teyrin.companion.data.ConnectionState

class CompanionSyncService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val app = applicationContext as? TeyrinApplication
        val stateName = intent?.getStringExtra(EXTRA_CONNECTION_STATE)
        val connectionState = runCatching {
            stateName?.let { ConnectionState.valueOf(it) }
        }.getOrNull() ?: app?.repository?.uiState?.value?.connectionState ?: ConnectionState.CONNECTING
        val hostName = intent?.getStringExtra(EXTRA_HOST_NAME)
            ?: app?.repository?.uiState?.value?.hostName
            ?: ""

        val notifManager = app?.notificationManager ?: CompanionNotificationManager(this)
        val notification = notifManager.buildSyncForegroundNotification(connectionState, hostName)

        runCatching {
            // Carries chats between the phone and the owner's computer. The
            // "data sync" type would be stopped by Android after six hours.
            ServiceCompat.startForeground(
                this,
                CompanionNotificationManager.SYNC_NOTIFICATION_ID,
                notification,
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MANIFEST
                },
            )
        }
        return START_STICKY
    }

    companion object {
        private const val EXTRA_CONNECTION_STATE = "connection_state"
        private const val EXTRA_HOST_NAME = "host_name"

        fun syncState(
            context: Context,
            enabled: Boolean,
            state: ConnectionState,
            hostName: String,
        ) {
            val intent = Intent(context, CompanionSyncService::class.java).apply {
                putExtra(EXTRA_CONNECTION_STATE, state.name)
                putExtra(EXTRA_HOST_NAME, hostName)
            }
            if (!enabled) {
                runCatching { context.stopService(intent) }
                return
            }
            runCatching {
                ContextCompat.startForegroundService(context, intent)
            }
        }
    }
}
