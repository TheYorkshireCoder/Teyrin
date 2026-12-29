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
    const val EXTRA_START_VOICE_CONVERSATION = "com.teyrin.companion.extra.START_VOICE_CONVERSATION"
    const val EXTRA_START_CAMERA = "com.teyrin.companion.extra.START_CAMERA"
    const val EXTRA_PUSH_KIND = "com.teyrin.companion.extra.PUSH_KIND"
    const val EXTRA_PUSH_TARGET_ID = "com.teyrin.companion.extra.PUSH_TARGET_ID"
}

data class ActivityDeepLinkTarget(
    val tab: AppTab,
    val goalRunId: String? = null,
    val approvalId: String? = null,
    val showBuilds: Boolean = false,
    val focusCloudBriefings: Boolean = false,
)

data class AppLaunchIntent(
    val openTab: AppTab? = null,
    val openGoalRunId: String? = null,
    val openApprovalId: String? = null,
    val openBuilds: Boolean = false,
    val focusCloudBriefings: Boolean = false,
    val openConversationId: String? = null,
    val openNewChat: Boolean = false,
    val prefillDraft: String? = null,
    val sharedUris: List<Uri> = emptyList(),
    val startVoiceCapture: Boolean = false,
    val startVoiceConversation: Boolean = false,
    val startCameraAsk: Boolean = false,
)

/**
 * Resolves a zero-content push notification payload (`kind` + optional `targetId`)
 * into the right in-app destination without ever reading or assuming sensitive body text.
 */
fun resolveZeroContentPushTarget(
    rawKind: String?,
    rawTargetId: String?,
): AppLaunchIntent? {
    val kind = rawKind?.trim()?.lowercase().orEmpty()
    val targetId = rawTargetId?.trim()?.takeIf { it.isNotEmpty() }
    return when (kind) {
        "briefing_ready" -> AppLaunchIntent(
            openTab = AppTab.AUTOMATIONS,
            focusCloudBriefings = true,
        )
        "approval_needed" -> AppLaunchIntent(
            openTab = AppTab.AUTOMATIONS,
            openApprovalId = targetId,
        )
        "task_finished" -> AppLaunchIntent(
            openTab = AppTab.AUTOMATIONS,
            openGoalRunId = targetId,
        )
        "chat_reply" -> if (targetId != null) {
            AppLaunchIntent(openConversationId = targetId)
        } else {
            AppLaunchIntent(openTab = AppTab.CHATS)
        }
        else -> null
    }
}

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
        "briefings", "briefing", "cloud_briefings", "cloud-briefings" ->
            automations.copy(focusCloudBriefings = true)
        "automations", "automation",
        // Names used by older versions, their notifications and widgets.
        "activity", "inbox", "notifications", "approvals", "approval",
        "mission", "mission_control", "mission-control", "runs", "run", "campaigns",
        -> automations
        "builds", "releases", "build_release", "build-release" -> automations.copy(showBuilds = true)
        "" -> automations.takeIf { cleanGoalRunId != null || !rawFilter.isNullOrBlank() }
        else -> null
    }
}

/**
 * Parses a `teyrin://` URI deep link or launcher shortcut URI into an [AppLaunchIntent].
 * Supports:
 * - `teyrin://new-chat` / `teyrin://ask?prompt=...`
 * - `teyrin://voice` (launches hands-free Voice Conversation mode)
 * - `teyrin://camera` (opens new chat & launches Camera Ask)
 * - `teyrin://briefings`, `teyrin://approvals`, `teyrin://projects`, `teyrin://settings`
 */
fun resolveLaunchUri(rawUri: String?): AppLaunchIntent? {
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

    when (routeKey) {
        "new-chat", "new_chat", "ask" -> {
            val prompt = query["prompt"]?.trim()?.takeIf { it.isNotEmpty() }
            return AppLaunchIntent(
                openNewChat = true,
                prefillDraft = prompt,
            )
        }
        "voice", "voice-chat", "voice_chat" -> {
            return AppLaunchIntent(
                openNewChat = true,
                startVoiceConversation = true,
            )
        }
        "camera", "camera-ask", "camera_ask" -> {
            return AppLaunchIntent(
                openNewChat = true,
                startCameraAsk = true,
            )
        }
        "push" -> {
            return resolveZeroContentPushTarget(
                rawKind = query["kind"],
                rawTargetId = query["targetId"],
            )
        }
    }

    val target = resolveDeepLinkUri(clean) ?: return null
    return AppLaunchIntent(
        openTab = target.tab,
        openGoalRunId = target.goalRunId,
        openApprovalId = target.approvalId,
        openBuilds = target.showBuilds,
        focusCloudBriefings = target.focusCloudBriefings,
    )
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
 * Combines shared Android subject and body text (including URLs) into a clean "Ask Teyrin" draft.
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

private fun extractSharedUris(intent: Intent, multiple: Boolean): List<Uri> {
    val uris = LinkedHashSet<Uri>()
    if (multiple) {
        IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            .orEmpty()
            .forEach { uris.add(it) }
    } else {
        IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            ?.let { uris.add(it) }
    }
    val clip = intent.clipData
    if (clip != null) {
        for (i in 0 until clip.itemCount) {
            clip.getItemAt(i)?.uri?.let { uris.add(it) }
        }
    }
    return uris.toList()
}

private fun extractSharedTextFromClip(intent: Intent): String? {
    val clip = intent.clipData ?: return null
    val parts = mutableListOf<String>()
    for (i in 0 until clip.itemCount) {
        val text = clip.getItemAt(i)?.text?.toString()?.trim()
        if (!text.isNullOrEmpty()) parts.add(text)
    }
    return parts.joinToString("\n\n").takeIf { it.isNotBlank() }
}

fun parseActivityIntent(intent: Intent?): AppLaunchIntent? {
    if (intent == null) return null

    if (intent.action == Intent.ACTION_SEND) {
        val draft = buildSharedDraft(
            subject = intent.getStringExtra(Intent.EXTRA_SUBJECT),
            text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: extractSharedTextFromClip(intent),
        )
        val uris = extractSharedUris(intent, multiple = false)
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
            text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: extractSharedTextFromClip(intent),
        )
        val uris = extractSharedUris(intent, multiple = true)
        if (draft == null && uris.isEmpty()) return null
        return AppLaunchIntent(
            openNewChat = true,
            prefillDraft = draft,
            sharedUris = uris,
        )
    }

    // Zero-content push notification extras (from FCM data payload or local notification tap)
    val pushKind = intent.getStringExtra(CompanionIntentExtras.EXTRA_PUSH_KIND)
        ?: intent.getStringExtra("kind")
    val pushTargetId = intent.getStringExtra(CompanionIntentExtras.EXTRA_PUSH_TARGET_ID)
        ?: intent.getStringExtra("targetId")
    if (!pushKind.isNullOrBlank()) {
        resolveZeroContentPushTarget(pushKind, pushTargetId)?.let { return it }
    }

    // `teyrin://` URI launcher shortcuts and deep links
    intent.dataString?.let { raw ->
        resolveLaunchUri(raw)?.let { return it }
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
    )
    val newChat = intent.getBooleanExtra(CompanionIntentExtras.EXTRA_NEW_CHAT, false)
    val startVoice = intent.getBooleanExtra(CompanionIntentExtras.EXTRA_START_VOICE, false)
    val startVoiceConv = intent.getBooleanExtra(CompanionIntentExtras.EXTRA_START_VOICE_CONVERSATION, false)
    val startCamera = intent.getBooleanExtra(CompanionIntentExtras.EXTRA_START_CAMERA, false)
    if (convId == null && target == null && !newChat && !startVoice && !startVoiceConv && !startCamera) {
        return null
    }
    return AppLaunchIntent(
        openTab = target?.tab,
        openGoalRunId = target?.goalRunId,
        openApprovalId = target?.approvalId ?: approvalId,
        openBuilds = target?.showBuilds == true,
        focusCloudBriefings = target?.focusCloudBriefings == true,
        openConversationId = convId,
        openNewChat = newChat || startVoice || startVoiceConv || startCamera,
        startVoiceCapture = startVoice,
        startVoiceConversation = startVoiceConv,
        startCameraAsk = startCamera,
    )
}
