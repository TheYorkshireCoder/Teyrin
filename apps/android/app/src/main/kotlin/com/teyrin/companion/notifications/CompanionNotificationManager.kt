package com.teyrin.companion.notifications

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.teyrin.companion.MainActivity
import com.teyrin.companion.R
import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.data.BriefingSummaryDto
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.intents.CompanionIntentExtras
import kotlin.math.absoluteValue

internal fun neutralApprovalNotificationText(): Pair<String, String> =
    "Teyrin needs your permission" to "Open Teyrin to review and decide."

/**
 * Fixed zero-content notification titles and bodies for cloud push kinds.
 * Never embeds private message text, email snippets, or briefing contents.
 */
fun zeroContentPushNotificationText(kind: String): Pair<String, String>? = when (kind.trim().lowercase()) {
    "approval_needed" -> "Approval needed in Teyrin" to "Open Teyrin to review and approve."
    "briefing_ready" -> "Your briefing is ready" to "Open Teyrin to read your latest briefing."
    "task_finished" -> "Task finished" to "Open Teyrin to view the result."
    "chat_reply" -> "New reply in Teyrin" to "Open Teyrin to continue."
    else -> null
}

/**
 * Pure diff helper computing which approval alerts to post and which resolved IDs to cancel.
 */
fun computeApprovalNotificationDiff(
    activeIds: Set<String>,
    pending: List<ApprovalItemDto>,
): Pair<List<ApprovalItemDto>, Set<String>> {
    val pendingIds = pending.mapTo(mutableSetOf()) { it.approvalId }
    val toCancel = activeIds - pendingIds
    return pending to toCancel
}

/**
 * Builds an approval notification action that always requires device unlock/authentication
 * before firing from the lock screen.
 */
internal fun buildApprovalNotificationAction(
    title: CharSequence,
    intent: PendingIntent?,
): NotificationCompat.Action =
    NotificationCompat.Action.Builder(0, title, intent)
        .setAuthenticationRequired(true)
        .build()

/**
 * Builds the ordered notification actions for an approval alert.
 * Every action enforces authenticationRequired = true so lock-screen interactions
 * cannot approve or deny actions without unlocking the device.
 */
internal fun buildApprovalNotificationActions(
    requireBiometric: Boolean,
    reviewPendingIntent: PendingIntent?,
    approvePendingIntent: PendingIntent?,
    denyPendingIntent: PendingIntent?,
): List<NotificationCompat.Action> = buildList {
    if (requireBiometric) {
        add(buildApprovalNotificationAction("Review & Approve", reviewPendingIntent))
    } else {
        add(buildApprovalNotificationAction("Approve", approvePendingIntent))
    }
    add(buildApprovalNotificationAction("Deny", denyPendingIntent))
}

class CompanionNotificationManager(private val context: Context) {
    private val postedApprovalIds = LinkedHashSet<String>()

    fun ensureChannels() {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_APPROVALS,
                "Action Approvals",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "Alerts when Teyrin requests approval before running an action"
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_BRIEFINGS,
                "Automations",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "When an automation finishes"
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_CHAT,
                "Cloud Chat Replies",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Alerts when a Cloud Chat reply finishes"
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_SYNC,
                "Connection",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Background connection status for live alerts"
            },
        )
    }

    fun syncPendingApprovals(pending: List<ApprovalItemDto>, requireBiometric: Boolean = true) {
        ensureChannels()
        val notifier = NotificationManagerCompat.from(context)
        val (toPost, toCancel) = synchronized(postedApprovalIds) {
            val diff = computeApprovalNotificationDiff(postedApprovalIds.toSet(), pending)
            postedApprovalIds.removeAll(toCancelSafe(diff.second))
            if (hasPostPermission()) {
                diff.first.forEach { postedApprovalIds.add(it.approvalId) }
            }
            diff
        }

        toCancel.forEach { approvalId ->
            notifier.cancel(approvalNotificationId(approvalId))
        }

        if (!hasPostPermission()) return

        toPost.forEach { approval ->
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(CompanionIntentExtras.EXTRA_OPEN_CONVERSATION_ID, approval.conversationId)
                putExtra(CompanionIntentExtras.EXTRA_OPEN_APPROVAL_ID, approval.approvalId)
            }
            val openPending = PendingIntent.getActivity(
                context,
                approvalNotificationId(approval.approvalId),
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val denyIntent = ApprovalActionReceiver.createIntent(
                context = context,
                approvalId = approval.approvalId,
                decision = "deny",
                payloadDigest = approval.payloadDigest,
            )
            val denyPending = PendingIntent.getBroadcast(
                context,
                approvalNotificationId(approval.approvalId) + 1,
                denyIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val builder = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
                .setSmallIcon(R.drawable.ic_teyrin_tile)
                .setContentTitle("Teyrin needs your permission")
                .setContentText("Open Teyrin to review and decide.")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .setContentIntent(openPending)

            val approvePending = if (requireBiometric) {
                null
            } else {
                val approveIntent = ApprovalActionReceiver.createIntent(
                    context = context,
                    approvalId = approval.approvalId,
                    decision = "allow_once",
                    payloadDigest = approval.payloadDigest,
                )
                PendingIntent.getBroadcast(
                    context,
                    approvalNotificationId(approval.approvalId) + 2,
                    approveIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }

            buildApprovalNotificationActions(
                requireBiometric = requireBiometric,
                reviewPendingIntent = openPending,
                approvePendingIntent = approvePending,
                denyPendingIntent = denyPending,
            ).forEach { action ->
                builder.addAction(action)
            }

            try {
                notifier.notify(approvalNotificationId(approval.approvalId), builder.build())
            } catch (_: SecurityException) {
                // Permission can be revoked after the check above.
                synchronized(postedApprovalIds) { postedApprovalIds.remove(approval.approvalId) }
            }
        }
    }

    fun cancelApproval(approvalId: String) {
        synchronized(postedApprovalIds) {
            postedApprovalIds.remove(approvalId)
        }
        NotificationManagerCompat.from(context).cancel(approvalNotificationId(approvalId))
    }

    fun notifyBriefingCompleted(briefing: BriefingSummaryDto) {
        ensureChannels()
        if (!hasPostPermission()) return
        val tapIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(CompanionIntentExtras.EXTRA_OPEN_TAB, "briefings")
            if (!briefing.conversationId.isNullOrBlank()) {
                putExtra(CompanionIntentExtras.EXTRA_OPEN_CONVERSATION_ID, briefing.conversationId)
            }
        }
        val tapPending = PendingIntent.getActivity(
            context,
            briefingNotificationId(briefing.runId),
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val body = briefing.summary.ifBlank { "Tap to read the latest digest." }
        val notification = NotificationCompat.Builder(context, CHANNEL_BRIEFINGS)
            .setSmallIcon(R.drawable.ic_teyrin_tile)
            .setContentTitle("${briefing.scheduleName} is ready")
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(tapPending)
            .build()

        try {
            NotificationManagerCompat.from(context)
                .notify(briefingNotificationId(briefing.runId), notification)
        } catch (_: SecurityException) {
            // Permission can be revoked after the check above.
        }
    }

    /** Zero-content lock-screen-safe alert for allowlisted cloud push kinds. */
    fun notifyZeroContentPush(kind: String, targetId: String? = null) {
        val copy = zeroContentPushNotificationText(kind) ?: return
        ensureChannels()
        if (!hasPostPermission()) return
        val normalizedKind = kind.trim().lowercase()
        val channel = when (normalizedKind) {
            "approval_needed" -> CHANNEL_APPROVALS
            "briefing_ready", "task_finished" -> CHANNEL_BRIEFINGS
            else -> CHANNEL_CHAT
        }
        val tapIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(CompanionIntentExtras.EXTRA_PUSH_KIND, normalizedKind)
            if (!targetId.isNullOrBlank()) {
                putExtra(CompanionIntentExtras.EXTRA_PUSH_TARGET_ID, targetId.trim())
            }
        }
        val notifId = 400_000 + ("$normalizedKind:${targetId.orEmpty()}".hashCode().absoluteValue % 50_000)
        val tapPending = PendingIntent.getActivity(
            context,
            notifId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_teyrin_tile)
            .setContentTitle(copy.first)
            .setContentText(copy.second)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(tapPending)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(notifId, notification)
        } catch (_: SecurityException) {
            // Permission can be revoked after the check above.
        }
    }

    /** Zero-content lock-screen-safe alert when a Cloud Chat reply finishes. */
    fun notifyCloudReplyReady(conversationId: String) {
        ensureChannels()
        if (!hasPostPermission()) return
        val tapIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(CompanionIntentExtras.EXTRA_OPEN_CONVERSATION_ID, conversationId)
        }
        val tapPending = PendingIntent.getActivity(
            context,
            cloudReplyNotificationId(conversationId),
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_CHAT)
            .setSmallIcon(R.drawable.ic_teyrin_tile)
            .setContentTitle("Reply ready in Teyrin")
            .setContentText("Open Teyrin to read your message.")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(tapPending)
            .build()
        try {
            NotificationManagerCompat.from(context)
                .notify(cloudReplyNotificationId(conversationId), notification)
        } catch (_: SecurityException) {
            // Permission can be revoked after the check above.
        }
    }

    fun buildSyncForegroundNotification(
        connectionState: ConnectionState,
        hostName: String,
    ): Notification {
        ensureChannels()
        val label = hostName.ifBlank { "your computer" }
        val text = when (connectionState) {
            ConnectionState.CONNECTED -> "Connected to $label"
            ConnectionState.CONNECTING, ConnectionState.RECONNECTING -> "Connecting to $label..."
            ConnectionState.OFFLINE -> "Computer offline. Waiting to reconnect"
            ConnectionState.REVOKED -> "Device access revoked"
            ConnectionState.UNPAIRED -> "Not paired"
        }
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            context,
            SYNC_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_SYNC)
            .setSmallIcon(R.drawable.ic_teyrin_tile)
            .setContentTitle("Teyrin Companion")
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openPending)
            .build()
    }

    private fun hasPostPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun toCancelSafe(set: Set<String>): Set<String> = set

    private fun approvalNotificationId(approvalId: String): Int =
        10_000 + (approvalId.hashCode().absoluteValue % 50_000) * 4

    private fun briefingNotificationId(runId: String): Int =
        220_000 + (runId.hashCode().absoluteValue % 50_000)

    private fun cloudReplyNotificationId(conversationId: String): Int =
        300_000 + (conversationId.hashCode().absoluteValue % 50_000)

    companion object {
        const val CHANNEL_APPROVALS = "teyrin_approvals"
        const val CHANNEL_BRIEFINGS = "teyrin_briefings"
        const val CHANNEL_CHAT = "teyrin_cloud_chat"
        const val CHANNEL_SYNC = "teyrin_sync"
        const val SYNC_NOTIFICATION_ID = 1001
    }
}
