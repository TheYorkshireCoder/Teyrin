package com.teyrin.companion.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import com.teyrin.companion.MainActivity
import com.teyrin.companion.R
import com.teyrin.companion.TeyrinApplication
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.intents.CompanionIntentExtras

data class WidgetDisplayModel(
    val statusLine: String,
    val pendingApprovalCount: Int,
    val pendingApprovalConversationId: String?,
    val latestBriefingTitle: String,
    val latestBriefingSummary: String,
)

/**
 * Pure formatter deriving concise widget display state from repository UI state.
 */
fun formatWidgetModel(state: CompanionUiState): WidgetDisplayModel {
    if (state.isDemoMode) {
        return WidgetDisplayModel(
            statusLine = "Tap to pair with Teyrin",
            pendingApprovalCount = 0,
            pendingApprovalConversationId = null,
            latestBriefingTitle = "Nothing has run yet",
            latestBriefingSummary = "Tap Ask Teyrin to start a conversation",
        )
    }
    val host = state.hostName.ifBlank { "your computer" }
    val statusLine = when (state.connectionState) {
        ConnectionState.UNPAIRED, ConnectionState.REVOKED -> "Tap to pair with Teyrin"
        ConnectionState.CONNECTED -> "Connected to $host"
        ConnectionState.CONNECTING, ConnectionState.RECONNECTING -> "Connecting to $host..."
        ConnectionState.OFFLINE -> "Computer offline. Messages will wait"
    }
    val latestBriefing = state.briefings.firstOrNull()
    val firstApproval = state.pendingApprovals.firstOrNull()
    return WidgetDisplayModel(
        statusLine = statusLine,
        pendingApprovalCount = state.pendingApprovals.size,
        pendingApprovalConversationId = firstApproval?.conversationId,
        latestBriefingTitle = latestBriefing?.scheduleName ?: "Nothing has run yet",
        latestBriefingSummary = latestBriefing?.summary?.ifBlank { "Finished" }
            ?: "Tap Ask Teyrin to start a conversation",
    )
}

class TeyrinWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        val state = (context.applicationContext as? TeyrinApplication)
            ?.repository
            ?.uiState
            ?.value
            ?: CompanionUiState()
        val model = formatWidgetModel(state)

        appWidgetIds.forEach { widgetId ->
            val views = RemoteViews(context.packageName, R.layout.widget_teyrin)
            views.setTextViewText(R.id.widget_status, model.statusLine)
            views.setTextViewText(R.id.widget_briefing_title, model.latestBriefingTitle)
            views.setTextViewText(R.id.widget_briefing_summary, model.latestBriefingSummary)

            if (model.pendingApprovalCount > 0) {
                views.setViewVisibility(R.id.widget_approval_badge, View.VISIBLE)
                views.setTextViewText(
                    R.id.widget_approval_badge,
                    "${model.pendingApprovalCount} approval",
                )
            } else {
                views.setViewVisibility(R.id.widget_approval_badge, View.GONE)
            }

            val askIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(CompanionIntentExtras.EXTRA_NEW_CHAT, true)
            }
            views.setOnClickPendingIntent(
                R.id.widget_quick_ask,
                PendingIntent.getActivity(
                    context,
                    widgetId * 10 + 1,
                    askIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )

            val voiceIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(CompanionIntentExtras.EXTRA_NEW_CHAT, true)
                putExtra(CompanionIntentExtras.EXTRA_START_VOICE, true)
            }
            views.setOnClickPendingIntent(
                R.id.widget_voice_button,
                PendingIntent.getActivity(
                    context,
                    widgetId * 10 + 2,
                    voiceIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )

            val approvalIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                if (!model.pendingApprovalConversationId.isNullOrBlank()) {
                    putExtra(
                        CompanionIntentExtras.EXTRA_OPEN_CONVERSATION_ID,
                        model.pendingApprovalConversationId,
                    )
                }
            }
            views.setOnClickPendingIntent(
                R.id.widget_approval_badge,
                PendingIntent.getActivity(
                    context,
                    widgetId * 10 + 3,
                    approvalIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )

            val briefingIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(CompanionIntentExtras.EXTRA_OPEN_TAB, "briefings")
            }
            views.setOnClickPendingIntent(
                R.id.widget_briefing_container,
                PendingIntent.getActivity(
                    context,
                    widgetId * 10 + 4,
                    briefingIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )

            appWidgetManager.updateAppWidget(widgetId, views)
        }
    }

    companion object {
        fun requestUpdate(context: Context) {
            runCatching {
                val manager = AppWidgetManager.getInstance(context) ?: return
                val component = ComponentName(context, TeyrinWidgetProvider::class.java)
                val ids = manager.getAppWidgetIds(component)
                if (ids.isEmpty()) return
                val intent = Intent(context, TeyrinWidgetProvider::class.java).apply {
                    action = AppWidgetManager.ACTION_APPWIDGET_UPDATE
                    putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
                }
                context.sendBroadcast(intent)
            }
        }
    }
}
