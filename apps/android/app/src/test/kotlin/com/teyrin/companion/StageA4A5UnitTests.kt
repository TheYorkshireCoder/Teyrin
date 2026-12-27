package com.teyrin.companion

import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.data.BriefingSummaryDto
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.intents.buildSharedDraft
import com.teyrin.companion.notifications.buildApprovalNotificationAction
import com.teyrin.companion.notifications.buildApprovalNotificationActions
import com.teyrin.companion.notifications.computeApprovalNotificationDiff
import com.teyrin.companion.notifications.neutralApprovalNotificationText
import com.teyrin.companion.security.requiresBiometricGate
import com.teyrin.companion.widget.formatWidgetModel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StageA4A5UnitTests {
    private fun sampleApproval(id: String, convId: String = "conv-1") = ApprovalItemDto(
        approvalId = id,
        conversationId = convId,
        createdAt = "2026-11-27T10:00:00Z",
        payloadDigest = "sha-$id",
        payloadText = "git push origin main",
        summary = "Push commit",
        title = "Approve command",
        toolName = "shell",
    )

    @Test
    fun buildSharedDraftHandlesSubjectAndUrl() {
        assertNull(buildSharedDraft("   ", ""))
        assertEquals(
            "https://example.com",
            buildSharedDraft(null, " https://example.com "),
        )
        assertEquals(
            "Quarterly Notes\n\nhttps://example.com",
            buildSharedDraft("Quarterly Notes", "https://example.com"),
        )
        assertEquals(
            "Read https://example.com",
            buildSharedDraft("example.com", "Read https://example.com"),
        )
    }

    @Test
    fun computeApprovalNotificationDiffCancelsResolvedIds() {
        val active = setOf("appr-1", "appr-2")
        val pending = listOf(sampleApproval("appr-2"), sampleApproval("appr-3"))
        val (toPost, toCancel) = computeApprovalNotificationDiff(active, pending)
        assertEquals(listOf("appr-2", "appr-3"), toPost.map { it.approvalId })
        assertEquals(setOf("appr-1"), toCancel)
    }

    @Test
    fun requireBiometricForApprovalsDefaultsToTrue() {
        val defaultPrefs = CompanionPreferences()
        assertTrue(defaultPrefs.requireBiometricForApprovals)
        val defaultUiState = CompanionUiState()
        assertTrue(defaultUiState.preferences.requireBiometricForApprovals)
        assertTrue(requiresBiometricGate(defaultPrefs.requireBiometricForApprovals, "allow_once"))
        assertTrue(requiresBiometricGate(defaultPrefs.requireBiometricForApprovals, "allow_session"))
        assertFalse(requiresBiometricGate(defaultPrefs.requireBiometricForApprovals, "deny"))
    }

    @Test
    fun neutralApprovalNotificationHidesSensitivePayloadDetails() {
        val sample = sampleApproval("appr-secret")
        val (title, body) = neutralApprovalNotificationText()
        assertFalse(title.contains(sample.title))
        assertFalse(title.contains(sample.toolName))
        assertFalse(body.contains(sample.summary))
        assertFalse(body.contains(sample.payloadText))
        assertFalse(body.contains("git push"))
    }

    @Test
    fun approvalNotificationActionsAlwaysRequireAuthentication() {
        val singleAction = buildApprovalNotificationAction("Approve", null)
        assertTrue(singleAction.isAuthenticationRequired)
        assertEquals("Approve", singleAction.title)

        val biometricActions = buildApprovalNotificationActions(
            requireBiometric = true,
            reviewPendingIntent = null,
            approvePendingIntent = null,
            denyPendingIntent = null,
        )
        assertEquals(listOf("Review & Approve", "Deny"), biometricActions.map { it.title?.toString() })
        assertTrue(biometricActions.all { it.isAuthenticationRequired })

        val oneTapActions = buildApprovalNotificationActions(
            requireBiometric = false,
            reviewPendingIntent = null,
            approvePendingIntent = null,
            denyPendingIntent = null,
        )
        assertEquals(listOf("Approve", "Deny"), oneTapActions.map { it.title?.toString() })
        assertTrue(oneTapActions.all { it.isAuthenticationRequired })
    }

    @Test
    fun requiresBiometricGateEnforcesApproveOnlyWhenEnabled() {
        assertTrue(requiresBiometricGate(requireBiometricPref = true, decision = "allow_once"))
        assertTrue(requiresBiometricGate(requireBiometricPref = true, decision = "allow_session"))
        assertFalse(requiresBiometricGate(requireBiometricPref = true, decision = "deny"))
        assertFalse(requiresBiometricGate(requireBiometricPref = false, decision = "allow_once"))
    }

    @Test
    fun formatWidgetModelDoesNotLeakDemoState() {
        val demoState = CompanionUiState(
            connectionState = ConnectionState.UNPAIRED,
            isDemoMode = true,
            hostName = "Demo computer",
            pendingApprovals = listOf(sampleApproval("demo-1")),
        )
        val model = formatWidgetModel(demoState)
        assertEquals("Tap to pair with Teyrin", model.statusLine)
        assertEquals(0, model.pendingApprovalCount)
    }

    @Test
    fun formatWidgetModelReflectsConnectionApprovalsAndBriefings() {
        val unpaired = formatWidgetModel(CompanionUiState(connectionState = ConnectionState.UNPAIRED))
        assertEquals("Tap to pair with Teyrin", unpaired.statusLine)
        assertEquals(0, unpaired.pendingApprovalCount)

        val offline = formatWidgetModel(
            CompanionUiState(connectionState = ConnectionState.OFFLINE, hostName = "TEYRIN-HOST"),
        )
        assertEquals("Computer offline. Messages will wait", offline.statusLine)

        val connected = formatWidgetModel(
            CompanionUiState(
                connectionState = ConnectionState.CONNECTED,
                hostName = "TEYRIN-HOST",
                pendingApprovals = listOf(sampleApproval("appr-9", convId = "conv-42")),
                briefings = listOf(
                    BriefingSummaryDto(
                        scheduleId = "sched-1",
                        scheduleName = "Morning Brief",
                        runId = "run-7",
                        status = "completed",
                        completedAt = "2026-11-27T08:00:00Z",
                        summary = "Three inbox threads need a reply.",
                    ),
                ),
            ),
        )
        assertEquals("Connected to TEYRIN-HOST", connected.statusLine)
        assertEquals(1, connected.pendingApprovalCount)
        assertEquals("conv-42", connected.pendingApprovalConversationId)
        assertEquals("Morning Brief", connected.latestBriefingTitle)
        assertEquals("Three inbox threads need a reply.", connected.latestBriefingSummary)
    }
}
