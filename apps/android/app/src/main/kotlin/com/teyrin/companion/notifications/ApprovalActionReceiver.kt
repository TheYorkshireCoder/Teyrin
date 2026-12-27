package com.teyrin.companion.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.teyrin.companion.TeyrinApplication
import com.teyrin.companion.security.requiresBiometricGate
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class ApprovalActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != ACTION_APPROVAL_DECISION) return
        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID)?.takeIf { it.isNotBlank() } ?: return
        val decision = intent.getStringExtra(EXTRA_DECISION)?.takeIf {
            it == "allow_once" || it == "deny"
        } ?: return
        val digest = intent.getStringExtra(EXTRA_PAYLOAD_DIGEST)

        val app = context.applicationContext as? TeyrinApplication ?: return
        if (requiresBiometricGate(app.repository.uiState.value.preferences.requireBiometricForApprovals, decision)) {
            return
        }

        val pendingResult = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                app.repository.decideApprovalNow(approvalId, decision, digest)
                app.notificationManager.cancelApproval(approvalId)
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        const val ACTION_APPROVAL_DECISION = "com.teyrin.companion.action.APPROVAL_DECISION"
        const val EXTRA_APPROVAL_ID = "approval_id"
        const val EXTRA_DECISION = "decision"
        const val EXTRA_PAYLOAD_DIGEST = "payload_digest"

        fun createIntent(
            context: Context,
            approvalId: String,
            decision: String,
            payloadDigest: String?,
        ): Intent = Intent(context, ApprovalActionReceiver::class.java).apply {
            action = ACTION_APPROVAL_DECISION
            putExtra(EXTRA_APPROVAL_ID, approvalId)
            putExtra(EXTRA_DECISION, decision)
            if (payloadDigest != null) {
                putExtra(EXTRA_PAYLOAD_DIGEST, payloadDigest)
            }
        }
    }
}
