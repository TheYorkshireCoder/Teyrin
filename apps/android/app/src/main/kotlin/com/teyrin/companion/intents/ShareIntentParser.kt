package com.teyrin.companion.intents

import android.content.Intent
import android.net.Uri
import androidx.core.content.IntentCompat
import com.teyrin.companion.AppTab

object CompanionIntentExtras {
    const val EXTRA_OPEN_TAB = "com.teyrin.companion.extra.OPEN_TAB"
    const val EXTRA_OPEN_ACTIVITY_FILTER = "com.teyrin.companion.extra.OPEN_ACTIVITY_FILTER"
    const val EXTRA_OPEN_GOAL_RUN_ID = "com.teyrin.companion.extra.OPEN_GOAL_RUN_ID"
    const val EXTRA_OPEN_CONVERSATION_ID = "com.teyrin.companion.extra.OPEN_CONVERSATION_ID"
    const val EXTRA_OPEN_APPROVAL_ID = "com.teyrin.companion.extra.OPEN_APPROVAL_ID"
    const val EXTRA_NEW_CHAT = "com.teyrin.companion.extra.NEW_CHAT"
    const val EXTRA_START_VOICE = "com.teyrin.companion.extra.START_VOICE"
}

data class ActivityDeepLinkTarget(
    val tab: AppTab,
    val goalRunId: String? = null,
    val approvalId: String? = null,
    val showBuilds: Boolean = false,
)

data class AppLaunchIntent(
    val openTab: AppTab? = null,
    val openGoalRunId: String? = null,
    val openApprovalId: String? = null,
    val openBuilds: Boolean = false,
    val openConversationId: String? = null,
    val openNewChat: Boolean = false,
    val prefillDraft: String? = null,
    val sharedUris: List<Uri> = emptyList(),
    val startVoiceCapture: Boolean = false,
)

/**
 * Resolves current and legacy tab/deep-link identifiers onto the consolidated
 * 4-tab navigation structure (Chats, Projects, Automations, Settings).
 */
fun resolveDeepLinkTarget(
    rawTab: String?,
    rawFilter: String? = null,
    rawGoalRunId: String? = null,
    rawApprovalId: String? = null,
): ActivityDeepLinkTarget? {
    val cleanGoalRunId = rawGoalRunId?.trim()?.takeIf { it.isNotEmpty() }
    val cleanApprovalId = rawApprovalId?.trim()?.takeIf { it.isNotEmpty() }
    val automations = ActivityDeepLinkTarget(
        tab = AppTab.AUTOMATIONS,
        goalRunId = cleanGoalRunId,
        approvalId = cleanApprovalId,
    )
    return when (rawTab?.trim()?.lowercase().orEmpty()) {
        "chats", "chat" -> ActivityDeepLinkTarget(tab = AppTab.CHATS)
        "projects", "project" -> ActivityDeepLinkTarget(tab = AppTab.PROJECTS)
        "settings", "setting" -> ActivityDeepLinkTarget(tab = AppTab.SETTINGS)
        "automations", "automation",
        // Names used by older versions, their notifications and widgets.
        "activity", "inbox", "briefings", "briefing", "notifications", "approvals", "approval",
        "mission", "mission_control", "mission-control", "runs", "run", "campaigns",
        -> automations
        "builds", "releases", "build_release", "build-release" -> automations.copy(showBuilds = true)
        "" -> automations.takeIf { cleanGoalRunId != null || !rawFilter.isNullOrBlank() }
        else -> null
    }
}

/**
 * Parses an optional `teyrin://` URI deep link using the same backwards-compatible
 * routing table as intent extras.
 */
fun resolveDeepLinkUri(rawUri: String?): ActivityDeepLinkTarget? {
    val clean = rawUri?.trim().orEmpty()
    if (clean.isEmpty()) return null
    val parsed = runCatching { java.net.URI(clean) }.getOrNull() ?: return null
    if (!parsed.scheme.equals("teyrin", ignoreCase = true)) return null
    val host = parsed.host?.lowercase().orEmpty()
    val pathSegments = parsed.path
        ?.split('/')
        ?.map { it.trim() }
        ?.filter { it.isNotEmpty() }
        .orEmpty()
    val query = parseUriQuery(parsed.rawQuery.orEmpty())
    val routeKey = host.ifBlank { pathSegments.firstOrNull().orEmpty() }
    val pathId = when {
        host.isNotBlank() && pathSegments.isNotEmpty() -> pathSegments.first()
        host.isBlank() && pathSegments.size > 1 -> pathSegments[1]
        else -> null
    }
    val goalRunId = query["goalRunId"] ?: query["runId"] ?: if (routeKey in setOf("mission", "mission_control", "mission-control", "runs", "campaigns")) pathId else null
    val approvalId = query["approvalId"] ?: if (routeKey in setOf("approvals", "approval")) pathId else null
    return resolveDeepLinkTarget(
        rawTab = routeKey,
        rawFilter = query["filter"] ?: query["tab"],
        rawGoalRunId = goalRunId,
        rawApprovalId = approvalId,
    )
}

private fun parseUriQuery(rawQuery: String): Map<String, String> {
    if (rawQuery.isBlank()) return emptyMap()
    return rawQuery.split('&').mapNotNull { part ->
        val idx = part.indexOf('=')
        if (idx <= 0) null
        else {
            val k = runCatching { java.net.URLDecoder.decode(part.substring(0, idx), "UTF-8") }.getOrNull() ?: return@mapNotNull null
            val v = runCatching { java.net.URLDecoder.decode(part.substring(idx + 1), "UTF-8") }.getOrNull() ?: return@mapNotNull null
            k to v
        }
    }.toMap()
}

/**
 * Combines shared Android subject and body text into a single composer draft.
 */
fun buildSharedDraft(subject: String?, text: String?): String? {
    val cleanSubject = subject?.trim().orEmpty()
    val cleanText = text?.trim().orEmpty()
    return when {
        cleanSubject.isNotEmpty() && cleanText.isNotEmpty() -> {
            if (cleanText.contains(cleanSubject)) cleanText else "$cleanSubject\n\n$cleanText"
        }
        cleanSubject.isNotEmpty() -> cleanSubject
        cleanText.isNotEmpty() -> cleanText
        else -> null
    }
}

fun parseActivityIntent(intent: Intent?): AppLaunchIntent? {
    if (intent == null) return null

    if (intent.action == Intent.ACTION_SEND) {
        val draft = buildSharedDraft(
            subject = intent.getStringExtra(Intent.EXTRA_SUBJECT),
            text = intent.getStringExtra(Intent.EXTRA_TEXT),
        )
        val streamUri = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
        val uris = listOfNotNull(streamUri)
        if (draft == null && uris.isEmpty()) return null
        return AppLaunchIntent(
            openNewChat = true,
            prefillDraft = draft,
            sharedUris = uris,
        )
    }

    if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
        val draft = buildSharedDraft(
            subject = intent.getStringExtra(Intent.EXTRA_SUBJECT),
            text = intent.getStringExtra(Intent.EXTRA_TEXT),
        )
        val uris = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            .orEmpty()
        if (draft == null && uris.isEmpty()) return null
        return AppLaunchIntent(
            openNewChat = true,
            prefillDraft = draft,
            sharedUris = uris,
        )
    }

    val convId = intent.getStringExtra(CompanionIntentExtras.EXTRA_OPEN_CONVERSATION_ID)
        ?.takeIf { it.isNotBlank() }
    val approvalId = intent.getStringExtra(CompanionIntentExtras.EXTRA_OPEN_APPROVAL_ID)
        ?.takeIf { it.isNotBlank() }
    val goalRunId = intent.getStringExtra(CompanionIntentExtras.EXTRA_OPEN_GOAL_RUN_ID)
        ?.takeIf { it.isNotBlank() }
    val tabName = intent.getStringExtra(CompanionIntentExtras.EXTRA_OPEN_TAB)
    val filterName = intent.getStringExtra(CompanionIntentExtras.EXTRA_OPEN_ACTIVITY_FILTER)
    val target = resolveDeepLinkTarget(
        rawTab = tabName,
        rawFilter = filterName,
        rawGoalRunId = goalRunId,
        rawApprovalId = approvalId,
    ) ?: resolveDeepLinkUri(intent.dataString)
    val newChat = intent.getBooleanExtra(CompanionIntentExtras.EXTRA_NEW_CHAT, false)
    val startVoice = intent.getBooleanExtra(CompanionIntentExtras.EXTRA_START_VOICE, false)
    if (convId == null && target == null && !newChat && !startVoice) {
        return null
    }
    return AppLaunchIntent(
        openTab = target?.tab,
        openGoalRunId = target?.goalRunId,
        openApprovalId = target?.approvalId ?: approvalId,
        openBuilds = target?.showBuilds == true,
        openConversationId = convId,
        openNewChat = newChat || startVoice,
        startVoiceCapture = startVoice,
    )
}
