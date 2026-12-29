package com.teyrin.companion.notifications

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.teyrin.companion.TeyrinApplication
import com.teyrin.companion.data.OkHttpCloudPushAndBriefingsClient

/**
 * Strictly zero-content Firebase Cloud Messaging receiver.
 *
 * - `onNewToken` registers rotated FCM tokens with [CompanionRepository.registerPushDeviceToken].
 * - `onMessageReceived` parses ONLY allowlisted `{ kind, targetId }` data fields and posts
 *   fixed lock-screen-safe copy via [CompanionNotificationManager.notifyZeroContentPush].
 *   Arbitrary text, titles, or bodies in push payloads are never trusted or displayed.
 */
class TeyrinFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        val clean = token.trim()
        if (clean.isEmpty()) return
        val app = application as? TeyrinApplication ?: return
        app.repository.registerPushDeviceToken(clean)
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        val payload = extractZeroContentPushPayload(remoteMessage.data) ?: return
        val app = application as? TeyrinApplication
        val manager = app?.notificationManager ?: CompanionNotificationManager(applicationContext)
        manager.notifyZeroContentPush(kind = payload.first, targetId = payload.second)
    }

    companion object {
        /**
         * Extracts strictly `{ kind, targetId }` from an FCM data map.
         * Rejects unknown kinds and ignores any arbitrary title/body/message keys.
         */
        fun extractZeroContentPushPayload(data: Map<String, String>): Pair<String, String?>? {
            val kind = data["kind"]?.trim()?.lowercase()?.takeIf {
                it in OkHttpCloudPushAndBriefingsClient.VALID_ZERO_CONTENT_PUSH_KINDS
            } ?: return null
            val targetId = data["targetId"]?.trim()?.takeIf {
                it.isNotEmpty() && it.length <= 160 && !it.any { ch -> ch.isISOControl() }
            }
            return kind to targetId
        }
    }
}
