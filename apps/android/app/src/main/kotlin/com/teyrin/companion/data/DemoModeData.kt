package com.teyrin.companion.data

import java.time.Instant
import java.time.temporal.ChronoUnit

data class DemoModeDataset(
    val models: List<ModelOptionDto>,
    val projects: List<ProjectSummaryDto>,
    val codeWorkspaces: List<CodeWorkspaceSummaryDto>,
    val activeCodeWorkspaceId: String?,
    val conversations: List<ConversationSummaryDto>,
    val messagesByConversation: Map<String, List<ChatMessageDto>>,
    val pendingApprovals: List<ApprovalItemDto>,
    val briefings: List<BriefingSummaryDto>,
    val automations: List<AutomationDto>,
    val proactiveItems: List<ProactiveInboxItemDto>,
    val missionControlCampaigns: List<MissionControlCampaignDto> = emptyList(),
    val missionControlResourcePressure: MissionControlResourcePressureDto? = null,
)

object DemoModeData {
    const val DEMO_CONV_LAUNCH = "demo_conv_launch"
    const val DEMO_CONV_ROUTING = "demo_conv_routing"
    const val DEMO_CONV_TRAVEL = "demo_conv_travel"
    const val DEMO_APPROVAL_EMAIL = "demo_appr_email_1"

    fun createDataset(now: Instant = Instant.now()): DemoModeDataset {
        val t5m = now.minus(5, ChronoUnit.MINUTES).toString()
        val t18m = now.minus(18, ChronoUnit.MINUTES).toString()
        val t1h = now.minus(1, ChronoUnit.HOURS).toString()
        val t3h = now.minus(3, ChronoUnit.HOURS).toString()
        val t6h = now.minus(6, ChronoUnit.HOURS).toString()
        val t1d = now.minus(1, ChronoUnit.DAYS).toString()

        val models = listOf(
            ModelOptionDto("auto", "auto", null, "Auto (smart routing)", "Auto", local = false),
            ModelOptionDto("anthropic|claude-sonnet-4", "anthropic", "claude-sonnet-4", "Claude Sonnet 4", "Anthropic", local = false),
            ModelOptionDto("openai|gpt-4o", "openai", "gpt-4o", "GPT-4o", "OpenAI", local = false),
            ModelOptionDto("ollama|llama3.3:8b", "ollama", "llama3.3:8b", "Llama 3.3 8B (Local)", "Local (Ollama)", local = true),
        )

        val projects = listOf(
            ProjectSummaryDto(
                id = "proj_demo_launch",
                name = "Q4 Product Launch",
                description = "Release checklist, partner emails, and rollout timeline",
                updatedAt = t18m,
                conversationCount = 2,
            ),
            ProjectSummaryDto(
                id = "proj_demo_home",
                name = "Home & Travel",
                description = "Weekend trips, bookings, and packing notes",
                updatedAt = t3h,
                conversationCount = 1,
            ),
        )

        val codeWorkspaces = listOf(
            CodeWorkspaceSummaryDto(
                id = "ws_demo_teyrin",
                name = "Teyrin",
                projectId = "proj_demo_launch",
                branch = "main",
                mode = "git",
                execution = "sandbox",
                hostPathLabel = "~/Developer/Teyrin",
            ),
            CodeWorkspaceSummaryDto(
                id = "ws_demo_notes",
                name = "personal-scripts",
                projectId = "workspace_root",
                branch = "main",
                mode = "git",
                execution = "sandbox",
                hostPathLabel = "~/Developer/personal-scripts",
            ),
        )

        val conversations = listOf(
            ConversationSummaryDto(
                id = DEMO_CONV_LAUNCH,
                title = "Q4 launch checklist & email draft",
                updatedAt = t5m,
                pinned = true,
                projectId = "proj_demo_launch",
                codeWorkspaceId = "ws_demo_teyrin",
                preview = "Drafted the rollout email for the team — waiting for your approval before sending.",
                hasActiveRun = false,
            ),
            ConversationSummaryDto(
                id = DEMO_CONV_ROUTING,
                title = "Local vs cloud model routing",
                updatedAt = t1h,
                pinned = false,
                projectId = "workspace_root",
                preview = "Sensitive files stay on local Ollama models; web research uses cloud routes.",
                hasActiveRun = false,
            ),
            ConversationSummaryDto(
                id = DEMO_CONV_TRAVEL,
                title = "Weekend itinerary for Edinburgh",
                updatedAt = t3h,
                pinned = false,
                projectId = "proj_demo_home",
                preview = "Two-day walking route covering Old Town, Dean Village, and Arthur's Seat.",
                hasActiveRun = false,
            ),
        )

        val launchMessages = listOf(
            ChatMessageDto(
                id = "demo_m1",
                role = "user",
                content = "Check our Q4 launch blockers and draft a quick status email to the team.",
                createdAt = t18m,
            ),
            ChatMessageDto(
                id = "demo_m2",
                role = "assistant",
                content = """
                    # Q4 Launch Status

                    Everything is ready for Thursday except **one sign-off**[[cite:doc_launch]].

                    | Area | Owner | Status |
                    | --- | --- | --- |
                    | Website | Marketing | Ready |
                    | Packaging | Design | Approved |
                    | Press notes | Product | Drafted |

                    I've written a short update for the team. It's below for you to approve. Nothing is sent in demo mode.
                """.trimIndent(),
                createdAt = t5m,
                thinking = "Read the launch checklist, found one item still open, and wrote an update for the team that needs approval before it is sent.",
                modelLabel = "Auto",
                costUsd = 0.0042,
                toolSteps = listOf(
                    ToolStepDto("step_1", "workspace.search", "Searched Q4 launch checklist notes", "completed"),
                    ToolStepDto("step_2", "gmail.draft", "Prepared status update email", "completed"),
                ),
                citations = listOf(
                    CitationDto("doc_launch", "Q4-Launch-Checklist.md", "workspace://Q4-Launch-Checklist.md"),
                ),
            ),
        )

        val routingMessages = listOf(
            ChatMessageDto(
                id = "demo_m3",
                role = "user",
                content = "How does Teyrin keep sensitive files private when choosing a model?",
                createdAt = t1h,
            ),
            ChatMessageDto(
                id = "demo_m4",
                role = "assistant",
                content = """
                    Teyrin inspects each file's **data classification** on your Mac or PC before sending any prompt:

                    - **Confidential / Local-only** files automatically stay on your local Ollama model.
                    - **Standard** research and coding tasks route to your configured cloud API keys.
                    - **API keys and OAuth tokens** stay encrypted on your PC and never touch your phone.

                    ```yaml
                    routing:
                      confidential: ollama/llama3.3:8b
                      default: auto
                      approval_gate: biometric_required
                    ```
                """.trimIndent(),
                createdAt = t1h,
                modelLabel = "Auto (smart routing)",
                costUsd = 0.0,
            ),
        )

        val travelMessages = listOf(
            ChatMessageDto(
                id = "demo_m5",
                role = "user",
                content = "Plan a relaxed 2-day walking itinerary in Edinburgh.",
                createdAt = t3h,
            ),
            ChatMessageDto(
                id = "demo_m6",
                role = "assistant",
                content = """
                    ## Day 1 — Old Town & Views
                    1. Start with coffee on **Victoria Street** and walk up to Edinburgh Castle.
                    2. Afternoon stroll through the Royal Mile and Calton Hill for sunset views.

                    ## Day 2 — Dean Village & Stockbridge
                    1. Follow the **Water of Leith Walkway** from Dean Village to Stockbridge Market.
                    2. Optional afternoon hike up **Arthur's Seat** if the skies are clear.

                    > Tip: pair your computer and Teyrin can save this to your notes.
                """.trimIndent(),
                createdAt = t3h,
                modelLabel = "Auto",
                costUsd = 0.0018,
            ),
        )

        val pendingApprovals = listOf(
            ApprovalItemDto(
                approvalId = DEMO_APPROVAL_EMAIL,
                conversationId = DEMO_CONV_LAUNCH,
                createdAt = t5m,
                destination = "team@acme.example",
                effectClass = "external_send",
                fields = listOf(
                    ApprovalFieldDto("To", "team@acme.example"),
                    ApprovalFieldDto("Subject", "Q4 Launch — Ready for Thursday Rollout"),
                ),
                payloadDigest = "demo-sha256-q4-launch-email",
                payloadText = """
                    To: team@acme.example
                    Subject: Q4 Launch — Ready for Thursday Rollout

                    Hi team,
                    The website and packaging are ready, and the press notes are drafted.
                    We're on track for Thursday at 09:00. Please reply if anything is in your way.
                """.trimIndent(),
                runId = "demo_run_1",
                summary = "Send status update email to team@acme.example",
                title = "Send Q4 launch update email",
                toolName = "gmail.send_email",
            ),
        )

        val proactiveItems = listOf(
            ProactiveInboxItemDto(
                id = "demo_pro_1",
                source = "email",
                severity = "urgent",
                title = "Follow-up needed: Partner renewal terms",
                summary = "Alex asked to confirm the Q4 renewal schedule before 4 PM today.",
                detail = "**Key ask:** Confirm whether annual billing stays unchanged.\n\nTap **Draft reply** to preview how Teyrin opens a chat and prepares a response.",
                draftedAction = ProactiveDraftedActionDto(
                    label = "Draft reply",
                    kind = "reply_email",
                    prompt = "Draft a brief, polite reply to Alex confirming the Q4 annual renewal terms.",
                    requiresApproval = true,
                ),
                status = "unread",
                createdAt = t18m,
                updatedAt = t18m,
            ),
            ProactiveInboxItemDto(
                id = "demo_pro_2",
                source = "calendar",
                severity = "important",
                title = "Design review starts in 45 minutes",
                summary = "3 open notes from last week's review haven't been summarized yet.",
                detail = "Teyrin can pull your workspace notes and generate a 3-bullet agenda before the call.",
                draftedAction = ProactiveDraftedActionDto(
                    label = "Prepare agenda",
                    kind = "open_chat",
                    prompt = "Summarize the 3 open design review notes into a 5-minute meeting agenda.",
                    requiresApproval = false,
                ),
                status = "unread",
                createdAt = t1h,
                updatedAt = t1h,
            ),
        )

        val automations = listOf(
            AutomationDto("demo_sched_morning", "Morning brief", timing = "Weekdays at 08:00"),
            AutomationDto("demo_sched_weekly", "Weekly reading list", timing = "Mondays at 09:00"),
            AutomationDto("demo_sched_bills", "Check bills due", enabled = false, timing = "Every day at 18:00"),
        )

        val briefings = listOf(
            BriefingSummaryDto(
                scheduleId = "demo_sched_morning",
                scheduleName = "Morning brief",
                runId = "demo_brief_1",
                status = "completed",
                completedAt = t6h,
                summary = """
                    ### Today's Highlights
                    - **1 approval waiting**: Q4 launch update email is ready for your sign-off.
                    - **Calendar**: Design review at 11:00, partner sync at 15:30.
                    - **Workspace**: All local backups completed overnight.
                """.trimIndent(),
                conversationId = DEMO_CONV_LAUNCH,
            ),
            BriefingSummaryDto(
                scheduleId = "demo_sched_weekly",
                scheduleName = "Weekly reading list",
                runId = "demo_brief_2",
                status = "completed",
                completedAt = t1d,
                summary = "Compiled 4 saved articles on local LLM quantization and Android Compose performance.",
                conversationId = DEMO_CONV_ROUTING,
            ),
        )

        val missionControlCampaigns = listOf(
            MissionControlCampaignDto(
                goalRunId = "demo_goal_parallel_1",
                conversationId = DEMO_CONV_LAUNCH,
                projectId = "proj_demo_launch",
                title = "Ship Companion team runs v1",
                status = "awaiting_merge_approval",
                activeConcurrency = 2,
                maxConcurrency = 3,
                spentUsd = 0.14,
                reservedUsd = 0.06,
                budgetUsd = 2.50,
                baseBranch = "main",
                baseHeadSha = "a1b2c3d4e5f60718293a",
                verifiedCommitSha = "9f8e7d6c5b4a3210fedc",
                worktreeBranch = "teyrin/orch-mission-control",
                verificationPassed = true,
                verificationSummary = "All 42 unit tests, lint, and typecheck passed on isolated worktree.",
                steps = listOf(
                    MissionControlStepDto(
                        stepId = "step_protocol",
                        title = "Add companion mission control schemas",
                        status = "completed",
                        health = "healthy",
                        workerRole = "architect",
                        providerId = "ollama",
                        modelId = "qwen3:8b",
                        engine = "native",
                        branch = "teyrin/step-protocol",
                        commitSha = "1234567890ab",
                        progressNote = "Protocol types and validators merged.",
                        startedAt = t18m,
                        completedAt = t5m,
                    ),
                    MissionControlStepDto(
                        stepId = "step_android_ui",
                        title = "Build team runs screen & diff sheet",
                        status = "running",
                        health = "healthy",
                        workerRole = "implementer",
                        providerId = "anthropic",
                        modelId = "claude-sonnet-4",
                        engine = "claude-cli",
                        dependencies = listOf("step_protocol"),
                        branch = "teyrin/step-android-ui",
                        progressNote = "Implementing worker controls and diff preview.",
                        startedAt = t5m,
                    ),
                    MissionControlStepDto(
                        stepId = "step_verify",
                        title = "Run integration tests & verification checks",
                        status = "paused",
                        health = "degraded",
                        workerRole = "verifier",
                        providerId = "openai",
                        modelId = "gpt-4o",
                        engine = "codex-cli",
                        dependencies = listOf("step_protocol", "step_android_ui"),
                        pausedReason = "Waiting for owner resume after UI step finishes.",
                    ),
                ),
                updatedAt = t5m,
            ),
        )

        val missionControlResourcePressure = MissionControlResourcePressureDto(
            pressureLevel = "normal",
            highSwap = false,
            heavyBuildActive = false,
            loadedModelId = "qwen3:8b",
            maxLocalConcurrent = 2,
        )

        return DemoModeDataset(
            models = models,
            projects = projects,
            codeWorkspaces = codeWorkspaces,
            activeCodeWorkspaceId = "ws_demo_notes",
            conversations = conversations,
            messagesByConversation = mapOf(
                DEMO_CONV_LAUNCH to launchMessages,
                DEMO_CONV_ROUTING to routingMessages,
                DEMO_CONV_TRAVEL to travelMessages,
            ),
            pendingApprovals = pendingApprovals,
            briefings = briefings,
            automations = automations,
            proactiveItems = proactiveItems,
            missionControlCampaigns = missionControlCampaigns,
            missionControlResourcePressure = missionControlResourcePressure,
        )
    }

    fun buildDemoDiff(goalRunId: String): MissionControlDiffResponseDto =
        MissionControlDiffResponseDto(
            goalRunId = goalRunId,
            baseHeadSha = "a1b2c3d4e5f60718293a",
            verifiedCommitSha = "9f8e7d6c5b4a3210fedc",
            files = listOf(
                MissionControlDiffFileDto(
                    path = "packages/companion-protocol/src/schemas.ts",
                    status = "modified",
                    additions = 48,
                    deletions = 2,
                ),
                MissionControlDiffFileDto(
                    path = "apps/android/app/src/main/kotlin/com/teyrin/companion/ui/MissionControlScreen.kt",
                    status = "added",
                    additions = 210,
                    deletions = 0,
                ),
            ),
            diffText = """
                diff --git a/packages/companion-protocol/src/schemas.ts b/packages/companion-protocol/src/schemas.ts
                @@ -250,4 +250,6 @@ export interface CompanionCapabilitiesV1 {
                   readonly chatModesV1?: boolean;
                   readonly codeWorkspacesV1?: boolean;
                +  readonly missionControlV1?: boolean;
                +  readonly incognitoAttachmentsV1?: boolean;
                 }
            """.trimIndent(),
            truncated = false,
        )

    fun buildDemoReply(
        prompt: String,
        conversationId: String,
        messageId: String,
        nowIso: String = Instant.now().toString(),
    ): Pair<ChatMessageDto, ApprovalItemDto?> {
        val lower = prompt.lowercase()
        val wantsApprovalPreview = lower.contains("email") ||
            lower.contains("send") ||
            lower.contains("approve") ||
            lower.contains("draft")

        if (wantsApprovalPreview) {
            val approvalId = "demo_appr_${System.currentTimeMillis()}"
            val msg = ChatMessageDto(
                id = messageId,
                role = "assistant",
                content = """
                    I drafted a preview action for your request (**demo mode**):

                    > "${prompt.take(160)}"

                    In Teyrin, any outbound message or external write pauses for your explicit sign-off. Try **Allow once** or **Deny** on the preview card below — nothing is sent until you pair your Mac or PC.
                """.trimIndent(),
                createdAt = nowIso,
                modelLabel = "Demo Preview",
                costUsd = 0.0,
            )
            val approval = ApprovalItemDto(
                approvalId = approvalId,
                conversationId = conversationId,
                createdAt = nowIso,
                destination = "preview@example.com",
                effectClass = "external_send",
                payloadDigest = "demo-digest-$approvalId",
                payloadText = "Preview action requested from Demo Mode:\n\n$prompt",
                summary = "Preview external action (demo only)",
                title = "Confirm demo action",
                toolName = "demo.preview_action",
            )
            return msg to approval
        }

        val reply = ChatMessageDto(
            id = messageId,
            role = "assistant",
            content = """
                Here's how Teyrin Companion responds once connected to your computer:

                - **Prompt received:** ${prompt.take(180)}
                - **Privacy guarantee:** Your API keys, local Ollama models, and files stay on your computer.
                - **Try approvals:** Mention *"draft an email"* to test an interactive approval card right here, or tap **Pair your computer** above to see your own chats.
            """.trimIndent(),
            createdAt = nowIso,
            modelLabel = "Demo Preview",
            costUsd = 0.0,
        )
        return reply to null
    }
}
