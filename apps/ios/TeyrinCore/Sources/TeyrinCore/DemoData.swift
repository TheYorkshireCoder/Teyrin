import Foundation

/// Made-up chats for trying the app without a computer. Nothing here leaves
/// the phone.
enum DemoData {
    static func bootstrap(now: Date = .now) -> Bootstrap {
        func ago(_ minutes: Double) -> Date { now - minutes * 60 }
        func project(_ id: String, _ name: String, _ about: String, _ chats: Int) -> Project {
            Project(id: id, name: name, description: about, conversationCount: chats, parentProjectId: nil)
        }
        func automation(_ id: String, _ name: String, _ when: String, _ enabled: Bool = true) -> Automation {
            Automation(scheduleId: id, name: name, enabled: enabled, when: when)
        }
        func model(_ value: String, _ label: String, _ provider: String, _ local: Bool = false) -> ModelOption {
            ModelOption(value: value, routeId: value, modelId: nil, label: label,
                        provider: provider, local: local)
        }
        return Bootstrap(
            hostName: "Demo computer",
            capabilities: Capabilities(chatModes: true, bypassPermissions: true, incognitoAttachments: true),
            latestSeq: 0,
            models: [
                model("auto", "Auto", "Teyrin chooses"), model("demo-cloud", "Cloud model", "Your own API key"),
                model("demo-local", "Local model", "Runs on your computer", true),
            ],
            conversations: [
                ConversationSummary(id: "demo-quote", title: "Compare the kitchen quotes", updatedAt: ago(6), pinned: true,
                                    projectId: "demo-house", preview: "Harrow is cheapest once fitting is included."),
                ConversationSummary(id: "demo-report", title: "Weekly sales summary", updatedAt: ago(75),
                                    projectId: "demo-work", preview: "Sales rose 8% on last week."),
                ConversationSummary(id: "demo-trip", title: "Weekend in Edinburgh", updatedAt: ago(60 * 26),
                                    preview: "Two easy days on foot."),
            ],
            projects: [
                project("workspace_root", "General", "Everything else", 1),
                project("demo-house", "House", "Quotes, plans and bills", 1),
                project("demo-work", "Work", "Reports and customer emails", 1),
            ],
            activeProjectId: "workspace_root", codeWorkspaces: [], activeCodeWorkspaceId: nil,
            pendingApprovals: [approval],
            automations: [
                automation("demo-morning", "Morning brief", "Weekdays at 08:00"),
                automation("demo-weekly", "Weekly sales summary", "Mondays at 09:00"),
                automation("demo-bills", "Check bills due", "Every day at 18:00", false),
            ],
            bypassPermissions: false, tokenExpiresAt: nil
        )
    }

    static let approval = Approval(
        allowAlwaysPermitted: false, approvalId: "demo-approval", conversationId: "demo-quote",
        destination: "hello@harrow.example", expectedHeadSha: nil,
        fields: [
            ApprovalField(label: "To", value: "hello@harrow.example"),
            ApprovalField(label: "Subject", value: "Your kitchen quote"),
        ],
        payloadDigest: "demo",
        payloadText: """
            Hello,

            Thank you for the quote. Before we go ahead, could you confirm that the \
            price includes removing the old units, and when you could start?

            Kind regards
            """,
        scope: nil, summary: "Asks Harrow two questions before you accept.", title: "Send an email"
    )

    static let messages: [String: [ChatMessage]] = [
        "demo-quote": [
            ChatMessage(id: "q1", role: "user", content: "Compare these three quotes and write to the best one.",
                        attachedNames: ["Harrow.pdf", "Oakline.pdf", "Millbrook.pdf"]),
            ChatMessage(
                id: "q2", role: "assistant",
                content: """
                **Harrow is the best value.** Oakline looks cheaper until you add fitting, which it leaves out.

                | Firm | Units | Fitting | Total |
                | --- | --- | --- | --- |
                | Harrow | £6,200 | £1,150 | **£7,350** |
                | Oakline | £5,900 | £1,900 | £7,800 |
                | Millbrook | £8,400 | Included | £8,400 |

                Two things to settle first:

                1. Harrow doesn't say whether removing the old units is included.
                2. Its price is held until the end of the month.

                I've written an email asking about both. It's below for you to approve.
                """,
                modelLabel: "Auto", costUsd: 0.004,
                toolSteps: [
                    ToolStep(id: "1", name: "documents.read", label: "Read Harrow.pdf", status: "completed"),
                    ToolStep(id: "2", name: "documents.read", label: "Read Oakline.pdf", status: "completed"),
                    ToolStep(id: "3", name: "documents.read", label: "Read Millbrook.pdf", status: "completed"),
                ]
            ),
        ],
        "demo-report": [
            ChatMessage(id: "r1", role: "user", content: "Summarise this week's sales for the team."),
            ChatMessage(
                id: "r2", role: "assistant",
                content: """
                ## This week

                Sales rose **8%** on last week, to £42,300.

                - Online orders did most of it, up 14%.
                - The shop was level.
                - Returns fell from 31 to 22.

                > One to watch: stock of the blue range will run out in about ten days.
                """,
                modelLabel: "Local model", costUsd: 0,
                toolSteps: [ToolStep(id: "1", name: "files.read", label: "Read sales.xlsx", status: "completed")]
            ),
        ],
        "demo-trip": [
            ChatMessage(id: "t1", role: "user", content: "Plan two easy days in Edinburgh, mostly walking."),
            ChatMessage(
                id: "t2", role: "assistant",
                content: """
                ### Saturday
                1. Coffee on **Victoria Street**, then up to the castle.
                2. The Royal Mile in the afternoon, and Calton Hill for sunset.

                ### Sunday
                1. The **Water of Leith** path from Dean Village to Stockbridge market.
                2. Arthur's Seat, if it's dry.
                """,
                modelLabel: "Auto", costUsd: 0.002
            ),
        ],
    ]

    static func reply(to prompt: String) -> ChatMessage {
        ChatMessage(
            id: UUID().uuidString, role: "assistant",
            content: """
            This is demo mode, so no AI has read your message.

            With your computer paired, Teyrin does the work there, using your own files and the model you choose. \
            You'd see each step here, and it would ask before sending or changing anything that matters.
            """,
            modelLabel: "Demo"
        )
    }
}
