import Foundation

/// Lifecycle states for the hands-free Voice Conversation mode.
public enum VoiceConversationPhase: Equatable, Sendable {
    case idle
    case listening
    case muted
    case thinking
    case speaking
    case error(String)

    public var statusLabel: String {
        switch self {
        case .idle: "Ready"
        case .listening: "Listening…"
        case .muted: "Microphone muted"
        case .thinking: "Thinking…"
        case .speaking: "Speaking…"
        case .error(let msg): msg
        }
    }

    public var isSpeaking: Bool {
        if case .speaking = self { return true }
        return false
    }

    public var isListening: Bool {
        if case .listening = self { return true }
        return false
    }
}

/// Pure-Swift voice transcript & speech preparation helpers, unit-tested
/// across macOS and iOS without requiring audio hardware.
public enum VoiceSpeechFormatter {
    /// Common words that other languages rarely share.
    private static let englishWords = Set(
        "the and of you that it for with this are your have can was from what will would there not but which about when they how"
            .split(separator: " ").map(String.init)
    )

    /// The natural voices speak English only; other languages use the phone's voice.
    public static func readsAsEnglish(_ text: String, language: String) -> Bool {
        let deviceIsEnglish = language.lowercased().hasPrefix("en")
        let letters = text.unicodeScalars.filter(\.properties.isAlphabetic)
        guard !letters.isEmpty else { return deviceIsEnglish }
        let latin = letters.filter { $0.value < 0x250 }.count
        guard Double(latin) >= Double(letters.count) * 0.9 else { return false }
        let words = text.lowercased().split(whereSeparator: { !$0.isLetter })
        guard words.count >= 8 else { return deviceIsEnglish }
        let known = words.filter { englishWords.contains(String($0)) }.count
        return Double(known) / Double(words.count) >= 0.08
    }

    /// Converts assistant Markdown replies into crisp plain text suitable for
    /// spoken output (strips fenced rich cards, code blocks, inline citation
    /// markers, markdown punctuation, and raw URLs).
    public static func plainTextForSpeech(_ markdown: String, maxChars: Int = 3_600) -> String {
        var text = markdown
        // Remove rich card fences completely (weather/gallery/bars) so TTS doesn't read JSON.
        text = text.replacingOccurrences(
            of: #"```teyrin-(?:weather|gallery|bars|chart|cards|map|generated-image)[\s\S]*?```"#,
            with: "",
            options: [.regularExpression]
        )
        // Summarise code blocks gracefully instead of reading braces and semicolons.
        text = text.replacingOccurrences(
            of: #"```[a-zA-Z0-9_-]*\n[\s\S]*?```"#,
            with: " I have included a code snippet on screen. ",
            options: [.regularExpression]
        )
        // Strip inline citation tokens [[cite:c1]]
        text = text.replacingOccurrences(of: #"\[\[cite:[^\]]*\]\]"#, with: "", options: [.regularExpression])
        // Replace markdown links [label](url) with just label
        text = text.replacingOccurrences(of: #"\[([^\]]+)\]\(https?://[^\)]+\)"#, with: "$1", options: [.regularExpression])
        // Strip standalone URLs
        text = text.replacingOccurrences(of: #"https?://\S+"#, with: "", options: [.regularExpression])
        // Strip markdown headings, bold/italic markers, bullet prefixes, and table pipes
        text = text.replacingOccurrences(of: #"(?m)^\s{0,3}#{1,6}\s+"#, with: "", options: [.regularExpression])
        text = text.replacingOccurrences(of: #"(?m)^\s*[-*+]\s+"#, with: "", options: [.regularExpression])
        text = text.replacingOccurrences(of: #"(?m)^\s*>\s?"#, with: "", options: [.regularExpression])
        text = text.replacingOccurrences(of: #"(?m)^\s*\|[-:\s|]+\|\s*$"#, with: "", options: [.regularExpression])
        text = text.replacingOccurrences(of: #"\|"#, with: ", ", options: [.regularExpression])
        text = text.replacingOccurrences(of: #"[*_`~]"#, with: "", options: [.regularExpression])
        // Collapse excessive whitespace
        text = text.replacingOccurrences(of: #"\n{2,}"#, with: ". ", options: [.regularExpression])
        text = text.replacingOccurrences(of: #"\s+"#, with: " ", options: [.regularExpression])
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count > maxChars {
            return String(trimmed.prefix(maxChars))
        }
        return trimmed
    }

    /// Evaluates whether a transcript is ready to auto-submit after a silence window.
    public static func shouldAutoSubmit(
        transcript: String,
        lastSpeechAt: Date?,
        now: Date = .now,
        silenceThresholdSeconds: TimeInterval = 1.6
    ) -> Bool {
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let lastSpeechAt else { return false }
        return now.timeIntervalSince(lastSpeechAt) >= silenceThresholdSeconds
    }
}

/// Deep links supported by `teyrin://` URLs and iOS AppIntents.
public enum TeyrinDeepLink: Equatable, Sendable {
    case ask(prompt: String)
    case voice
    case briefings
    case chat(id: String)

    /// External `teyrin://voice` deep links must open the voice screen in a ready-to-tap
    /// idle state and NEVER start recording automatically without an explicit tap (Smaller Point #1).
    public var shouldAutoStartVoiceListening: Bool {
        false
    }

    public static func parse(_ url: URL) -> TeyrinDeepLink? {
        guard url.scheme?.lowercased() == "teyrin" else { return nil }
        let host = (url.host ?? "").lowercased()
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        switch host {
        case "ask":
            let prompt = components?.queryItems?
                .first(where: { $0.name.lowercased() == "prompt" || $0.name.lowercased() == "q" })?
                .value?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return .ask(prompt: String(prompt.prefix(2_000)))
        case "voice":
            return .voice
        case "briefings", "briefing", "automations":
            return .briefings
        case "chat":
            let pathId = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            let queryId = components?.queryItems?.first(where: { $0.name == "id" })?.value ?? ""
            let target = !pathId.isEmpty ? pathId : queryId
            guard !target.isEmpty else { return .ask(prompt: "") }
            return .chat(id: target)
        default:
            return nil
        }
    }
}
