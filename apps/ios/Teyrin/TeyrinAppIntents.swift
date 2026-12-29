import AppIntents
import Foundation
import TeyrinCore

/// Lightweight in-app bridge connecting iOS `AppIntents` (Siri, Spotlight, Action Button,
/// Lock Screen, and Apple Shortcuts) directly to the live `AppStore` — ZERO extra Xcode
/// extension targets or provisioning profiles needed.
@MainActor
final class TeyrinIntentBridge {
    static let shared = TeyrinIntentBridge()
    private weak var store: AppStore?
    private var queuedDeepLink: TeyrinDeepLink?

    func attach(store: AppStore) {
        self.store = store
        if let queued = queuedDeepLink {
            queuedDeepLink = nil
            store.handleDeepLink(queued)
        }
    }

    func route(_ link: TeyrinDeepLink) {
        if let store {
            store.handleDeepLink(link)
        } else {
            queuedDeepLink = link
        }
    }

    func readLatestBriefingSummary() -> (title: String, spokenText: String)? {
        if let live = store?.latestBriefingSummaryForSiri() {
            return live
        }
        // Fallback: read from protected on-device cache if Siri runs before UI mounts.
        let cached = DiskCloudCacheStore().load()
        if let latest = cached.cloudBriefingRuns.first {
            let spoken = VoiceSpeechFormatter.plainTextForSpeech(latest.contentMarkdown, maxChars: 600)
            return (latest.title, spoken.isEmpty ? latest.title : spoken)
        }
        return nil
    }
}

struct AskTeyrinIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Teyrin"
    static let description = IntentDescription("Open a new Teyrin chat with your question ready to send.")
    static let openAppWhenRun: Bool = true

    @Parameter(title: "Prompt")
    var prompt: String?

    @MainActor
    func perform() async throws -> some IntentResult {
        TeyrinIntentBridge.shared.route(.ask(prompt: prompt ?? ""))
        return .result()
    }
}

struct StartVoiceChatIntent: AppIntent {
    static let title: LocalizedStringResource = "Start Voice Chat with Teyrin"
    static let description = IntentDescription("Launch hands-free Voice Conversation mode in Teyrin.")
    static let openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        TeyrinIntentBridge.shared.route(.voice)
        return .result()
    }
}

struct ReadLatestBriefingIntent: AppIntent {
    static let title: LocalizedStringResource = "Read Latest Teyrin Briefing"
    static let description = IntentDescription("Hear your latest 24/7 Cloud Briefing or Daily Brief from Teyrin.")
    static let openAppWhenRun: Bool = false

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        if let summary = TeyrinIntentBridge.shared.readLatestBriefingSummary() {
            return .result(dialog: IntentDialog("\(summary.title). \(summary.spokenText)"))
        }
        return .result(dialog: "You don't have any briefings yet. Open Teyrin to set up a 24/7 Cloud Briefing.")
    }
}

struct TeyrinShortcutsProvider: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskTeyrinIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "New chat in \(.applicationName)",
            ],
            shortTitle: "Ask Teyrin",
            systemImageName: "bubble.left.and.text.bubble.right"
        )
        AppShortcut(
            intent: StartVoiceChatIntent(),
            phrases: [
                "Start voice chat with \(.applicationName)",
                "Talk to \(.applicationName)",
            ],
            shortTitle: "Voice Chat",
            systemImageName: "waveform"
        )
        AppShortcut(
            intent: ReadLatestBriefingIntent(),
            phrases: [
                "Read latest \(.applicationName) briefing",
                "Read my \(.applicationName) briefing",
            ],
            shortTitle: "Latest Briefing",
            systemImageName: "sun.horizon"
        )
    }
}
