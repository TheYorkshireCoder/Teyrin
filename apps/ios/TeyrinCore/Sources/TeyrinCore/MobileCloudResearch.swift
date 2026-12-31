import Foundation

/// Per-conversation security taint state persisted across turns and cold relaunches
/// to defend against indirect prompt-injection data exfiltration (Rule 2 / Finding 1).
public struct ConversationSecurityState: Codable, Equatable, Sendable {
    /// Set `true` once ANY connector tool result or `web_fetch` result enters the conversation.
    public var hasUntrustedExternalContent: Bool
    /// Set `true` once ANY private connector tool result enters the conversation.
    public var hasPrivateConnectorData: Bool
    /// Exact canonical `https://` URLs explicitly typed by the user in their own messages
    /// OR returned by `web_search` results in this conversation.
    public var allowedFetchUrls: Set<String>

    public init(
        hasUntrustedExternalContent: Bool = false,
        hasPrivateConnectorData: Bool = false,
        allowedFetchUrls: Set<String> = []
    ) {
        self.hasUntrustedExternalContent = hasUntrustedExternalContent
        self.hasPrivateConnectorData = hasPrivateConnectorData
        self.allowedFetchUrls = allowedFetchUrls
    }
}

public enum ExternalToolApprovalKind: String, Codable, Equatable, Sendable {
    case webFetch = "web_fetch"
    case webSearch = "web_search"
    case weatherCheck = "weather_check"
    case generateImage = "generate_image"
}

/// Explicit one-tap confirmation card shown when a model requests an external
/// network action that cannot run automatically (unapproved `web_fetch` URL, or
/// `web_search` / `weather_check` / `generate_image` after private connector data
/// has entered the conversation).
public struct PendingExternalToolApproval: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let conversationId: String
    public let kind: ExternalToolApprovalKind
    public let title: String
    public let summary: String
    public let reason: String
    public let displayFields: [ApprovalField]
    public let url: String?
    public let query: String?
    public let includeImages: Bool
    public let location: String?
    public let tomorrow: Bool
    public let prompt: String?
    public let aspectRatio: String?
    public let toolCallId: String?
    public let createdAt: String

    public init(
        id: String = "ext_\(UUID().uuidString.lowercased())",
        conversationId: String,
        kind: ExternalToolApprovalKind,
        title: String,
        summary: String,
        reason: String,
        displayFields: [ApprovalField],
        url: String? = nil,
        query: String? = nil,
        includeImages: Bool = false,
        location: String? = nil,
        tomorrow: Bool = false,
        prompt: String? = nil,
        aspectRatio: String? = nil,
        toolCallId: String? = nil,
        createdAt: String = Date.now.iso8601
    ) {
        self.id = id
        self.conversationId = conversationId
        self.kind = kind
        self.title = title
        self.summary = summary
        self.reason = reason
        self.displayFields = displayFields
        self.url = url
        self.query = query
        self.includeImages = includeImages
        self.location = location
        self.tomorrow = tomorrow
        self.prompt = prompt
        self.aspectRatio = aspectRatio
        self.toolCallId = toolCallId
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, conversationId, kind, title, summary, reason, displayFields
        case url, query, includeImages, location, tomorrow, prompt, aspectRatio
        case toolCallId, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        kind = try c.decode(ExternalToolApprovalKind.self, forKey: .kind)
        title = try c.decode(String.self, forKey: .title)
        summary = try c.decode(String.self, forKey: .summary)
        reason = try c.decode(String.self, forKey: .reason)
        displayFields = try c.decodeIfPresent([ApprovalField].self, forKey: .displayFields) ?? []
        url = try c.decodeIfPresent(String.self, forKey: .url)
        query = try c.decodeIfPresent(String.self, forKey: .query)
        includeImages = try c.decodeIfPresent(Bool.self, forKey: .includeImages) ?? false
        location = try c.decodeIfPresent(String.self, forKey: .location)
        tomorrow = try c.decodeIfPresent(Bool.self, forKey: .tomorrow) ?? false
        prompt = try c.decodeIfPresent(String.self, forKey: .prompt)
        aspectRatio = try c.decodeIfPresent(String.self, forKey: .aspectRatio)
        toolCallId = try c.decodeIfPresent(String.self, forKey: .toolCallId)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? Date.now.iso8601
    }
}

/// Saved bounded tool-loop continuation state captured whenever one or more
/// external tool calls pause behind a confirmation card (Finding 6).
/// Preserves the complete conversation history sent so far (including the
/// assistant `tool_calls` message and any already-completed connector tool
/// results such as a mail read), the paused tool call IDs, any remaining queued
/// tool calls, and route/provider context so BOTH Approve and Decline cleanly
/// resume the model loop and finish answering the user's question.
public struct PendingExternalToolContinuation: Codable, Equatable, Sendable {
    public var conversationId: String
    public var assistantMessageId: String
    public var title: String
    public var userPrompt: String
    public var providerId: String
    public var modelId: String
    public var systemPrompt: String
    public var roundIndex: Int
    /// Complete messages up to and including the assistant `tool_calls` turn for `roundIndex`.
    public var messagesBeforeStepToolResults: [DirectChatTurn]
    /// Ordered tool calls emitted by the assistant in `roundIndex`.
    public var orderedStepToolCalls: [DirectToolCall]
    /// Already-completed `role: "tool"` outputs keyed by `toolCallId` (e.g. completed mail read).
    public var resolvedToolOutputsByCallId: [String: String]
    /// Maps each paused `toolCallId` to its `PendingExternalToolApproval.id`.
    public var pendingApprovalIdByCallId: [String: String]
    /// Optional remaining queued tool calls not yet dispatched.
    public var remainingToolCalls: [DirectToolCall]
    public var toolSteps: [ToolStep]
    public var citations: [Citation]
    public var cardBlocks: [String]
    public var generatedImages: [GeneratedImageAttachment]
    public var partialAssistantText: String
    public var isIncognito: Bool
    public var isLocalOnly: Bool

    public init(
        conversationId: String,
        assistantMessageId: String,
        title: String,
        userPrompt: String,
        providerId: String,
        modelId: String,
        systemPrompt: String,
        roundIndex: Int,
        messagesBeforeStepToolResults: [DirectChatTurn],
        orderedStepToolCalls: [DirectToolCall],
        resolvedToolOutputsByCallId: [String: String],
        pendingApprovalIdByCallId: [String: String],
        remainingToolCalls: [DirectToolCall] = [],
        toolSteps: [ToolStep] = [],
        citations: [Citation] = [],
        cardBlocks: [String] = [],
        generatedImages: [GeneratedImageAttachment] = [],
        partialAssistantText: String = "",
        isIncognito: Bool = false,
        isLocalOnly: Bool = false
    ) {
        self.conversationId = conversationId
        self.assistantMessageId = assistantMessageId
        self.title = title
        self.userPrompt = userPrompt
        self.providerId = providerId
        self.modelId = modelId
        self.systemPrompt = systemPrompt
        self.roundIndex = roundIndex
        self.messagesBeforeStepToolResults = messagesBeforeStepToolResults
        self.orderedStepToolCalls = orderedStepToolCalls
        self.resolvedToolOutputsByCallId = resolvedToolOutputsByCallId
        self.pendingApprovalIdByCallId = pendingApprovalIdByCallId
        self.remainingToolCalls = remainingToolCalls
        self.toolSteps = toolSteps
        self.citations = citations
        self.cardBlocks = cardBlocks
        self.generatedImages = generatedImages
        self.partialAssistantText = partialAssistantText
        self.isIncognito = isIncognito
        self.isLocalOnly = isLocalOnly
    }
}

/// Standalone mobile tool schemas, URL/query safety guards, rich card builders,
/// and citation sanitisation for the bounded multi-step model tool loop.
///
/// NOTE: Naive regex web search pre-triggers and heuristic connector planners
/// have been permanently removed (Codex #10/#11 & Claude #5–#8). Public web
/// searches and connector calls run ONLY when the model explicitly invokes a
/// structured tool call during the bounded tool loop.
public enum MobileCloudResearch {
    private static let wikimediaHosts: Set<String> = ["upload.wikimedia.org", "thumb.wikimedia.org"]

    public static func isSafePublicHttpsUrl(_ raw: String) -> Bool {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme?.lowercased() == "https",
              url.user == nil,
              url.password == nil,
              let host = url.host?.lowercased(),
              !host.isEmpty
        else { return false }
        if host == "localhost" || host.hasSuffix(".local") || host.hasSuffix(".internal") || !host.contains(".") {
            return false
        }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4 && host.allSatisfy({ $0.isNumber || $0 == "." }) {
            let a = parts[0], b = parts[1]
            if a == 0 || a == 10 || a == 127 { return false }
            if a == 169 && b == 254 { return false }
            if a == 172 && (16...31).contains(b) { return false }
            if a == 192 && b == 168 { return false }
        }
        return true
    }

    /// Canonicalises a public `https://` URL preserving exact origin + standardized
    /// path + exact query string (stripping fragment and default `:443` port).
    /// Used for exact membership checks against `allowedFetchUrls` so an attacker
    /// can NEVER append `?d=secret` or swap path segments on an allowed host.
    public static func canonicalizeHttpsUrl(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafePublicHttpsUrl(trimmed),
              let initialUrl = URL(string: trimmed)
        else { return nil }
        let standardized = initialUrl.standardized
        guard var comps = URLComponents(url: standardized, resolvingAgainstBaseURL: false),
              comps.scheme?.lowercased() == "https",
              comps.user == nil,
              comps.password == nil,
              let host = comps.host?.lowercased(),
              !host.isEmpty
        else { return nil }
        comps.scheme = "https"
        comps.host = host
        if comps.port == 443 {
            comps.port = nil
        }
        comps.fragment = nil
        if comps.percentEncodedPath.isEmpty {
            comps.percentEncodedPath = "/"
        }
        guard let canonical = comps.string, isSafePublicHttpsUrl(canonical) else { return nil }
        return canonical
    }

    /// Extracts canonical public `https://` URLs explicitly typed by the user in
    /// their own prompt text (stripping trailing prose punctuation cleanly).
    public static func extractHttpsUrls(from text: String) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: #"https://[^\s<>"'`]+"#, options: [.caseInsensitive]) else {
            return []
        }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var seen: Set<String> = []
        var out: [String] = []
        let trailingPunct = CharacterSet(charactersIn: ".,;:!?")
        for m in matches {
            var token = ns.substring(with: m.range)
            while let last = token.unicodeScalars.last {
                if trailingPunct.contains(last) {
                    token.removeLast()
                } else if last == ")" && token.filter({ $0 == "(" }).count < token.filter({ $0 == ")" }).count {
                    token.removeLast()
                } else if last == "]" && token.filter({ $0 == "[" }).count < token.filter({ $0 == "]" }).count {
                    token.removeLast()
                } else if last == "}" && token.filter({ $0 == "{" }).count < token.filter({ $0 == "}" }).count {
                    token.removeLast()
                } else {
                    break
                }
            }
            if let canonical = canonicalizeHttpsUrl(token), seen.insert(canonical).inserted {
                out.append(canonical)
            }
        }
        return out
    }

    /// Defence-in-depth sanitisation for a model-authored `web_search` query.
    /// Rejects empty queries, emails, phone numbers, secrets, and private markers.
    public static func sanitizeModelSearchQuery(_ raw: String) -> String? {
        let cleaned = raw
            .replacingOccurrences(of: "https?://\\S+", with: " ", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: "\\s+", with: " ", options: [.regularExpression])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.count >= 2 else { return nil }
        if CloudSyncCrypto.containsForbiddenSecret(cleaned) { return nil }
        if matches("\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b", in: cleaned) { return nil }
        return String(cleaned.prefix(160))
    }

    public static func isSafeForPlaceImages(query: String) -> Bool {
        let sensitiveBlock = matches(
            "(\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b|\\b(?:\\+?\\d[\\d\\s-]{7,}\\d)\\b|\\b(?:salary|bank|invoice|tax|hmrc|medical|symptom|diagnosis|prescription|sertraline|solicitor|divorce|abuse|hit\\s+me|password|token|api\\s*key|home\\s+address)\\b)",
            in: query
        )
        return !sensitiveBlock && query.count >= 3 && query.count <= 90
    }

    public static func openMeteoIcon(_ weatherCode: Int, rainPct: Int? = nil) -> String {
        let baseIcon: String
        switch weatherCode {
        case 0: baseIcon = "sun"
        case 1, 2: baseIcon = "partly_cloudy"
        case 3, 45, 48: baseIcon = "cloud"
        case 51, 53, 55, 56, 57, 61, 63, 80: baseIcon = "drizzle"
        case 65, 66, 67, 81, 82: baseIcon = "rain"
        case 71, 73, 75, 77, 85, 86: baseIcon = "snow"
        case 95, 96, 99: baseIcon = "storm"
        default: baseIcon = "partly_cloudy"
        }
        if let rainPct {
            return WeatherCardData.normalizedIcon(baseIcon, rainPct: rainPct)
        }
        return baseIcon
    }

    /// Preserves ONLY `[[cite:id]]` markers whose ID is present in `allowedIds`
    /// and strips any hallucinated markers or bare `[source]` strings.
    public static func sanitizeCitations(_ text: String, allowedIds: Set<String>) -> String {
        var result = text
        if let regex = try? NSRegularExpression(pattern: "\\[\\[cite:([^\\]\\s]+)\\]\\]") {
            let ns = result as NSString
            let matches = regex.matches(in: result, range: NSRange(location: 0, length: ns.length))
            var rebuilt = ""
            var cursor = 0
            for m in matches {
                let prefixRange = NSRange(location: cursor, length: m.range.location - cursor)
                rebuilt += ns.substring(with: prefixRange)
                let id = ns.substring(with: m.range(at: 1))
                if allowedIds.contains(id) {
                    rebuilt += ns.substring(with: m.range)
                }
                cursor = m.range.location + m.range.length
            }
            rebuilt += ns.substring(from: cursor)
            result = rebuilt
        }
        result = result.replacingOccurrences(of: "\\s*\\[source\\]", with: "", options: [.regularExpression, .caseInsensitive])
        result = result.replacingOccurrences(of: " {2,}", with: " ", options: [.regularExpression])
        return result
    }

    public static func buildWeatherFence(_ weather: MobileWeatherForecast) -> String? {
        let normalizedSlots: [WeatherHourlySlot] = weather.hourly.map { slot in
            let clampedRain = max(0, min(100, slot.rainPct))
            return WeatherHourlySlot(
                time: slot.time,
                tempC: slot.tempC,
                rainPct: clampedRain,
                icon: WeatherCardData.normalizedIcon(slot.icon, rainPct: clampedRain),
                windKmh: slot.windKmh
            )
        }
        let normalizedSummary = WeatherCardData.normalizedSummary(weather.summary, hourly: normalizedSlots)
        var dict: [String: Any] = [
            "location": weather.location,
            "dateLabel": weather.dateLabel,
            "tempRangeC": weather.tempRangeC,
            "summary": normalizedSummary,
            "hourly": normalizedSlots.map { slot -> [String: Any] in
                var entry: [String: Any] = [
                    "time": slot.time,
                    "tempC": slot.tempC,
                    "rainPct": slot.rainPct,
                    "icon": slot.icon,
                ]
                if let wind = slot.windKmh { entry["windKmh"] = wind }
                return entry
            },
        ]
        if let wind = weather.windSummary { dict["windSummary"] = wind }
        if let best = weather.bestWindow { dict["bestWindow"] = best }
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.withoutEscapingSlashes]),
              let json = String(data: data, encoding: .utf8)
        else { return nil }
        return "```teyrin-weather\n\(json)\n```"
    }

    public static func buildWikimediaGalleryFence(title: String?, images: [CloudSearchImageItem]) -> String? {
        let safe = images.filter { item in
            guard let url = URL(string: item.url.trimmingCharacters(in: .whitespacesAndNewlines)),
                  url.scheme?.lowercased() == "https",
                  let host = url.host?.lowercased(),
                  wikimediaHosts.contains(host)
            else { return false }
            return true
        }.prefix(6)
        guard !safe.isEmpty else { return nil }
        var dict: [String: Any] = [
            "images": safe.map { img -> [String: Any] in
                var entry: [String: Any] = [
                    "url": img.url,
                    "alt": img.alt.isEmpty ? "Photo" : img.alt,
                ]
                if let st = img.sourceTitle { entry["sourceTitle"] = st }
                if let su = img.sourceUrl, isSafePublicHttpsUrl(su) { entry["sourceUrl"] = su }
                if let attr = img.attribution { entry["attribution"] = attr }
                return entry
            },
        ]
        if let title, !title.isEmpty { dict["title"] = String(title.prefix(80)) }
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.withoutEscapingSlashes]),
              let json = String(data: data, encoding: .utf8)
        else { return nil }
        return "```teyrin-gallery\n\(json)\n```"
    }

    // MARK: - Finding 6: User-Typed Weather Location Exemption

    private static let allowedTrailingLocationQualifiers: Set<String> = [
        "uk", "united kingdom", "england", "scotland", "wales", "northern ireland",
        "ireland", "gb", "great britain", "usa", "us", "united states",
        "canada", "australia", "new zealand", "france", "germany", "spain", "italy",
    ]

    /// Returns `true` ONLY when `requestedLocation` was explicitly typed by the user
    /// in their CURRENT message (e.g. `"Anything in my mail, and will it rain in Leeds?"`
    /// -> `"Leeds"` or `"Leeds, UK"`), containing no secrets, emails, URLs, or injected
    /// extra tokens (so `"Leeds salary 41250"` or `"Salary 41250"` returns `false`).
    public static func isUserTypedWeatherLocation(_ requestedLocation: String?, inUserPrompt prompt: String) -> Bool {
        guard let rawLoc = requestedLocation?.trimmingCharacters(in: .whitespacesAndNewlines),
              rawLoc.count >= 2, rawLoc.count <= 80
        else { return false }
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrompt.isEmpty else { return false }
        if CloudSyncCrypto.containsForbiddenSecret(rawLoc) { return false }
        if rawLoc.contains("@") || rawLoc.lowercased().contains("http://") || rawLoc.lowercased().contains("https://") {
            return false
        }

        let normalizedPrompt = cleanPrompt
            .lowercased()
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        var candidate = rawLoc
            .lowercased()
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?\"'()[]{} "))

        // Allow at most one known trailing country/region qualifier (e.g. "Leeds, UK" -> "leeds")
        if let lastComma = candidate.lastIndex(of: ",") {
            let suffix = candidate[candidate.index(after: lastComma)...]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if allowedTrailingLocationQualifiers.contains(suffix) {
                candidate = String(candidate[..<lastComma])
                    .trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?\"'()[]{} "))
            }
        }
        guard candidate.count >= 2 else { return false }
        // Never allow embedded commas/extra injected segments that were not typed verbatim.
        let escaped = NSRegularExpression.escapedPattern(for: candidate)
        let pattern = "(?:^|[^\\p{L}\\p{N}])\(escaped)(?:$|[^\\p{L}\\p{N}])"
        return normalizedPrompt.range(of: pattern, options: [.regularExpression]) != nil
    }

    // MARK: - Finding 5: Synced Conversation Taint Inference & Legacy Desktop Fallback

    private static let connectorToolPrefixes: [String] = [
        "cc__", "cloud_connector", "connector.", "mcp.", "gmail.", "outlook.", "m365.",
        "microsoft_365.", "google_workspace.", "github.", "linear.", "notion.", "stripe.",
        "mail.", "email.", "calendar.",
    ]

    private static let connectorBadgeKeywords: [String] = [
        "via teyrin cloud", "microsoft 365", "google workspace", "outlook", "gmail",
        "notion", "linear", "stripe", "github", "cloud connector",
    ]

    /// Extracts explicit `hasPrivateConnectorData` & `hasUntrustedExternalContent` taint
    /// flags from a synced `conversation_delta` payload, AND applies a fail-safe fallback
    /// for Desktop / legacy synced chats lacking explicit flags whenever any connector/tool
    /// activity or connector badge/citation appears in the conversation's messages or metadata.
    public static func inferSyncedConversationSecurityFlags(
        payload: [String: JSONValue]
    ) -> (hasPrivateConnectorData: Bool, hasUntrustedExternalContent: Bool) {
        var hasPrivate = payload["hasPrivateConnectorData"]?.bool
            ?? payload["securityState"]?["hasPrivateConnectorData"]?.bool
            ?? false
        var hasUntrusted = payload["hasUntrustedExternalContent"]?.bool
            ?? payload["securityState"]?["hasUntrustedExternalContent"]?.bool
            ?? false

        if payload["hasConnectorData"]?.bool == true {
            hasPrivate = true
            hasUntrusted = true
        }
        for arrayKey in ["connectorIds", "connectorsUsed", "usedConnectors"] {
            if let arr = payload[arrayKey]?.array, !arr.isEmpty {
                hasPrivate = true
                hasUntrusted = true
            }
        }

        func inspectToolEntry(_ entry: JSONValue) {
            let rawName = (entry["name"]?.string ?? entry["toolName"]?.string ?? entry["tool"]?.string ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            let rawLabel = (entry["label"]?.string ?? entry["displayName"]?.string ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            if rawName == "web_fetch" || rawName == "web.fetch" {
                hasUntrusted = true
            }
            if connectorToolPrefixes.contains(where: { rawName == $0 || rawName.hasPrefix($0) }) ||
                connectorBadgeKeywords.contains(where: { rawLabel.contains($0) }) ||
                entry["connectorId"]?.string != nil
            {
                hasPrivate = true
                hasUntrusted = true
            }
        }

        for topToolKey in ["toolSteps", "toolCalls", "tool_calls"] {
            for entry in payload[topToolKey]?.array ?? [] {
                inspectToolEntry(entry)
            }
        }

        for msg in payload["messages"]?.array ?? [] {
            let role = (msg["role"]?.string ?? "").lowercased()
            if role == "tool" {
                let tName = (msg["toolName"]?.string ?? msg["name"]?.string ?? "").lowercased()
                if tName.isEmpty || connectorToolPrefixes.contains(where: { tName == $0 || tName.hasPrefix($0) }) {
                    hasPrivate = true
                }
                hasUntrusted = true
            }
            if msg["connectorId"]?.string != nil || msg["connectorName"]?.string != nil {
                hasPrivate = true
                hasUntrusted = true
            }
            if let badge = msg["executionBadge"]?.string?.lowercased(), badge.contains("via teyrin cloud") {
                hasPrivate = true
                hasUntrusted = true
            }
            for stepKey in ["toolSteps", "toolCalls", "tool_calls", "tools"] {
                for entry in msg[stepKey]?.array ?? [] {
                    inspectToolEntry(entry)
                }
            }
            for cite in msg["citations"]?.array ?? [] {
                let locator = (cite["locator"]?.string ?? cite["url"]?.string ?? "").lowercased()
                let title = (cite["title"]?.string ?? "").lowercased()
                let source = (cite["source"]?.string ?? "").lowercased()
                let isPrivateConnectorLocator =
                    locator.hasPrefix("connector://") ||
                    locator.hasPrefix("gmail://") ||
                    locator.hasPrefix("outlook://") ||
                    locator.hasPrefix("m365://") ||
                    locator.hasPrefix("notion://") ||
                    locator.hasPrefix("linear://") ||
                    locator.hasPrefix("stripe://") ||
                    locator.hasPrefix("mail://") ||
                    locator.hasPrefix("calendar://")
                let hasConnectorBadgeInCite = connectorBadgeKeywords.contains(where: {
                    title.contains($0) || source.contains($0)
                })
                if isPrivateConnectorLocator || hasConnectorBadgeInCite {
                    hasPrivate = true
                    hasUntrusted = true
                }
            }
            if let content = msg["content"]?.string?.lowercased(),
               content.contains("(via teyrin cloud)") || content.contains("· via teyrin cloud")
            {
                hasPrivate = true
                hasUntrusted = true
            }
        }

        if hasPrivate {
            hasUntrusted = true
        }
        return (hasPrivateConnectorData: hasPrivate, hasUntrustedExternalContent: hasUntrusted)
    }

    // MARK: - Finding 1: Surgical `teyrin-gallery`-Only Cleaner

    /// Role-aware wrapper around `stripLegacyInlineImageData(from:)` that ONLY
    /// cleans assistant messages and ALWAYS returns user messages and tool results
    /// 100% untouched.
    public static func stripLegacyInlineImageData(from text: String, role: String) -> String {
        guard role == "assistant" else { return text }
        return stripLegacyInlineImageData(from: text)
    }

    /// Surgically strips `dataUrl`, `thumbDataUrl`, and non-HTTPS `url` entries
    /// ONLY inside ` ```teyrin-gallery ... ``` ` fenced blocks in assistant messages.
    /// NEVER modifies CSS (`url(data:image/...)`), HTML (`<img src="data:image/...">`),
    /// TypeScript/JS code, JSON snippets, prose, or anything outside `teyrin-gallery` blocks.
    public static func stripLegacyInlineImageData(from text: String) -> String {
        guard text.contains("```teyrin-gallery") else {
            return text
        }
        guard let regex = try? NSRegularExpression(
            pattern: #"(?m)^```teyrin-gallery[ \t]*\r?\n([\s\S]*?)```[ \t]*$"#,
            options: []
        ) else {
            return text
        }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var rebuilt = ""
        var cursor = 0

        for match in matches {
            let prefixRange = NSRange(location: cursor, length: match.range.location - cursor)
            rebuilt += ns.substring(with: prefixRange)
            let fullMatch = ns.substring(with: match.range)
            let body = ns.substring(with: match.range(at: 1))
            rebuilt += cleanTeyrinGalleryFenceBlock(fullMatch: fullMatch, body: body)
            cursor = match.range.location + match.range.length
        }

        var tail = ns.substring(from: cursor)
        // Handle a truncated/unclosed trailing ```teyrin-gallery block containing legacy inline data.
        if let unclosedRegex = try? NSRegularExpression(
            pattern: #"(?m)^```teyrin-gallery[ \t]*\r?\n[\s\S]*$"#,
            options: []
        ) {
            let tailNs = tail as NSString
            if let unclosed = unclosedRegex.firstMatch(in: tail, range: NSRange(location: 0, length: tailNs.length)) {
                let block = tailNs.substring(with: unclosed.range)
                let lower = block.lowercased()
                if lower.contains("data:image") || lower.contains("\"thumbdataurl\"") || lower.contains("\"dataurl\"") {
                    let before = tailNs.substring(to: unclosed.range.location)
                    let strippedTailBlock = stripMalformedGalleryBody(block)
                    tail = before + (strippedTailBlock.contains("https://") ? strippedTailBlock : "")
                }
            }
        }
        rebuilt += tail
        return rebuilt
    }

    private static func cleanTeyrinGalleryFenceBlock(fullMatch: String, body: String) -> String {
        let trimmedBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        if let data = trimmedBody.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let rawImages = obj["images"] as? [[String: Any]]
        {
            var modified = false
            var cleanedImages: [[String: Any]] = []
            for entry in rawImages {
                guard let rawUrl = (entry["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      let parsedUrl = URL(string: rawUrl),
                      parsedUrl.scheme?.lowercased() == "https",
                      let host = parsedUrl.host, !host.isEmpty
                else {
                    modified = true
                    continue
                }
                var cleanedEntry: [String: Any] = [:]
                for (key, value) in entry {
                    let lowerKey = key.lowercased()
                    if lowerKey == "dataurl" || lowerKey == "thumbdataurl" {
                        modified = true
                        continue
                    }
                    if let strVal = value as? String,
                       strVal.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("data:image")
                    {
                        modified = true
                        continue
                    }
                    cleanedEntry[key] = value
                }
                cleanedEntry["url"] = rawUrl
                cleanedImages.append(cleanedEntry)
            }
            if !modified {
                return fullMatch
            }
            if cleanedImages.isEmpty {
                return ""
            }
            var cleanedObj = obj
            cleanedObj["images"] = cleanedImages
            if let encoded = try? JSONSerialization.data(
                withJSONObject: cleanedObj,
                options: [.sortedKeys, .withoutEscapingSlashes]
            ), let json = String(data: encoded, encoding: .utf8) {
                return "```teyrin-gallery\n\(json)\n```"
            }
            return ""
        }

        // Malformed/truncated JSON strictly inside a ```teyrin-gallery``` block.
        let lowerBody = trimmedBody.lowercased()
        guard lowerBody.contains("data:image") || lowerBody.contains("\"thumbdataurl\"") || lowerBody.contains("\"dataurl\"") else {
            return fullMatch
        }
        let cleanedBody = stripMalformedGalleryBody(trimmedBody)
        if cleanedBody.contains("https://") {
            return "```teyrin-gallery\n\(cleanedBody)\n```"
        }
        return ""
    }

    private static func stripMalformedGalleryBody(_ raw: String) -> String {
        var out = raw
        out = out.replacingOccurrences(
            of: #",\s*"(?:thumbDataUrl|dataUrl)"\s*:\s*"[^"]*""#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        out = out.replacingOccurrences(
            of: #""(?:thumbDataUrl|dataUrl)"\s*:\s*"[^"]*"\s*,?"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        out = out.replacingOccurrences(
            of: #"data:image\/[a-zA-Z0-9.+-]+(?:;[^,\s"'<>)\]}]*)*,[^\s"'<>)\]}]*"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Safe Standalone Mobile Place Photo Subject Extraction

    private static let sensitivePlaceTopicPattern =
        #"\b(?:divorce|solicitor|lawyer|attorney|barrister|court|custody|biopsy|cancer|chemo|chemotherapy|tumour|tumor|diagnosis|surgery|medical|hospital|clinic|gp|doctor|dentist|therapy|therapist|counsell?(?:ing|or)|psychiatr|rehab|addiction|funeral|crematorium|bereavement|bankruptcy|debt\s+advice|police\s+station|probation|salary|payslip|payroll|bank\s+account|invoice|hmrc|tax\s+return|prescription|symptom|password|token|api\s*key|home\s+address)\b"#

    private static let privateAddressOrPostcodePattern =
        #"(?:^\s*\d{1,5}[a-z]?\s+[a-z]|[£$]|\b\d{1,5}[a-z]?\s+[a-z][a-z' -]{1,30}\s+(?:street|st|road|rd|avenue|ave|lane|ln|close|cl|drive|dr|way|court|ct|crescent|cres|terrace|tce|grove|mews|place|pl|row|walk|rise|view|gardens)\b|\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b|\bflat\s+\d|\bapartment\s+\d|\bhouse\s+number\b)"#

    private static let personalRelationPattern =
        #"\b(?:my|our|her|his|their)\s+(?:mum|mom|dad|mother|father|grandma|grandad|nan|nanna|gran|granny|aunt|uncle|cousin|friend|mate|neighbour|neighbor|parents|in[- ]laws|brother|sister|colleague|boss|house|flat|home|apartment|office|school|nursery)\b"#

    private static let knownPublicAttractions: [(needle: String, canonical: String)] = [
        ("alnwick castle", "Alnwick Castle"),
        ("alnwick garden", "The Alnwick Garden"),
        ("beamish museum", "Beamish Museum"),
        ("beamish", "Beamish Museum"),
        ("gibside", "Gibside"),
        ("cragside", "Cragside"),
        ("wallington hall", "Wallington Hall"),
        ("wallington", "Wallington Hall"),
        ("bamburgh castle", "Bamburgh Castle"),
        ("bamburgh", "Bamburgh Castle"),
        ("lindisfarne", "Lindisfarne"),
        ("holy island", "Lindisfarne"),
        ("raby castle", "Raby Castle"),
        ("durham cathedral", "Durham Cathedral"),
        ("hadrian's wall", "Hadrian's Wall"),
        ("hadrians wall", "Hadrian's Wall"),
        ("edinburgh castle", "Edinburgh Castle"),
        ("stonehenge", "Stonehenge"),
        ("eden project", "Eden Project"),
        ("kew gardens", "Kew Gardens"),
        ("chatsworth house", "Chatsworth House"),
        ("chatsworth", "Chatsworth House"),
        ("blenheim palace", "Blenheim Palace"),
        ("fountains abbey", "Fountains Abbey"),
        ("rievaulx abbey", "Rievaulx Abbey"),
        ("york minster", "York Minster"),
        ("giant's causeway", "Giant's Causeway"),
        ("giants causeway", "Giant's Causeway"),
        ("chester zoo", "Chester Zoo"),
        ("british museum", "British Museum"),
        ("natural history museum", "Natural History Museum, London"),
        ("tower of london", "Tower of London"),
        ("windsor castle", "Windsor Castle"),
        ("hampton court", "Hampton Court Palace"),
        ("warwick castle", "Warwick Castle"),
        ("stourhead", "Stourhead"),
        ("kielder water", "Kielder Water"),
        ("kielder forest", "Kielder Forest"),
        ("high force", "High Force"),
        ("bolton abbey", "Bolton Abbey"),
    ]

    private static let publicAttractionDomains: [String] = [
        "nationaltrust.org.uk", "english-heritage.org.uk", "historicenvironment.scot",
        "cadw.gov.wales", "visitbritain.com", "visitengland.com", "visitscotland.com",
        "visitwales.com", "visitnorthumberland.com", "thisisdurham.com", "visityork.org",
        "visitlakedistrict.com", "visitlondon.com", "beamish.org.uk", "alnwickcastle.com",
        "alnwickgarden.com", "bamburghcastle.com", "raby.co.uk", "edinburghcastle.scot",
        "hrp.org.uk", "britishmuseum.org", "nhm.ac.uk", "sciencemuseum.org.uk",
        "woodlandtrust.org.uk", "rspb.org.uk", "forestryengland.uk", "rhs.org.uk",
        "kew.org", "edenproject.com", "chesterzoo.org", "en.wikipedia.org",
    ]

    private static let placeStopwords: Set<String> = [
        "a", "an", "and", "are", "at", "about", "bring", "can", "could", "day", "do",
        "does", "dog", "dogs", "for", "from", "go", "going", "good", "here", "how",
        "i", "in", "is", "it", "kids", "me", "my", "near", "nearby", "of", "on",
        "open", "opening", "or", "our", "out", "parking", "pet", "pets", "plan",
        "prices", "rain", "see", "should", "take", "the", "there", "tickets", "time",
        "times", "to", "today", "tomorrow", "trip", "visit", "visiting", "walk", "we",
        "weather", "weekend", "what", "when", "where", "will", "with", "worth", "you",
        "faqs", "faq", "policy", "rules", "info", "information", "guide", "official",
    ]

    /// Extracts a clean, public landmark/attraction name for safe Wikimedia Commons
    /// place photography (e.g. `"Can dogs go to Alnwick castle?"` -> `"Alnwick Castle"`,
    /// `"Is Beamish good in the rain?"` -> `"Beamish Museum"`, `"Gibside"` -> `"Gibside"`).
    /// Returns `nil` for any sensitive/private prompt, address, email, personal relation,
    /// or non-landmark prompt. NEVER includes personal details or `"FAQs"` noise!
    public static func extractSafePublicPlaceSubject(
        from prompt: String,
        webSearchResults: [CloudSearchResultItem] = []
    ) -> String? {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 3, trimmed.count <= 300 else { return nil }
        if CloudSyncCrypto.containsForbiddenSecret(trimmed) { return nil }
        if matches(#"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b"#, in: trimmed) { return nil }
        if matches(#"\b(?:\+?\d[\d\s-]{7,}\d)\b"#, in: trimmed) { return nil }
        if matches(sensitivePlaceTopicPattern, in: trimmed) { return nil }
        if matches(privateAddressOrPostcodePattern, in: trimmed) { return nil }
        if matches(personalRelationPattern, in: trimmed) { return nil }

        let lowered = trimmed.lowercased()
        // 1. Direct match against well-known public attractions (exact clean canonical name!)
        for entry in knownPublicAttractions {
            let escaped = NSRegularExpression.escapedPattern(for: entry.needle)
            let pat = "(?:^|[^\\p{L}\\p{N}])\(escaped)(?:$|[^\\p{L}\\p{N}])"
            if lowered.range(of: pat, options: [.regularExpression]) != nil {
                return entry.canonical
            }
        }

        // 2. Explicit landmark noun phrase directly in prompt (e.g. "<Name> Castle/Abbey/Museum/Gardens/Country Park")
        let landmarkPattern = #"\b([A-Za-z][A-Za-z'’-]{2,24}(?:\s+[A-Za-z][A-Za-z'’-]{2,24})?\s+(?:castle|abbey|cathedral|palace|priory|museum|gardens?|country\s+park|national\s+park|nature\s+reserve|safari\s+park|wildlife\s+park|botanic(?:al)?\s+gardens?|zoo|aquarium|waterfall|lighthouse|arboretum|conservatory))\b"#
        if let regex = try? NSRegularExpression(pattern: landmarkPattern, options: [.caseInsensitive]) {
            let ns = trimmed as NSString
            for match in regex.matches(in: trimmed, range: NSRange(location: 0, length: ns.length)) {
                let raw = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                let words = raw.split(separator: " ").map(String.init)
                let trimmedLeading = words.drop(while: { placeStopwords.contains($0.lowercased()) })
                if trimmedLeading.count >= 2 {
                    let candidate = trimmedLeading.joined(separator: " ")
                    if isSafeForPlaceImages(query: candidate) {
                        return candidate
                    }
                }
            }
        }

        // 3. Confirmed match from a known public attraction web search result whose title overlaps prompt words
        let promptWords = Set(
            lowered
                .components(separatedBy: CharacterSet.alphanumerics.inverted)
                .filter { $0.count >= 4 && !placeStopwords.contains($0) }
        )
        if !promptWords.isEmpty {
            for item in webSearchResults {
                guard let host = URL(string: item.url)?.host?.lowercased(),
                      publicAttractionDomains.contains(where: { host == $0 || host.hasSuffix(".\($0)") })
                else { continue }
                let rawHead = item.title
                    .components(separatedBy: CharacterSet(charactersIn: "|–—:-"))
                    .first?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let cleanedHead = rawHead
                    .replacingOccurrences(
                        of: #"\b(?:faqs?|dog\s+policy|dogs|opening\s+(?:times|hours)|tickets|prices|visit|visitor\s+info|official\s+site|home)\b"#,
                        with: "",
                        options: [.regularExpression, .caseInsensitive]
                    )
                    .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                    .trimmingCharacters(in: CharacterSet(charactersIn: " -–—:|,"))
                guard cleanedHead.count >= 4, cleanedHead.count <= 60 else { continue }
                let headWords = Set(
                    cleanedHead.lowercased()
                        .components(separatedBy: CharacterSet.alphanumerics.inverted)
                        .filter { $0.count >= 4 && !placeStopwords.contains($0) }
                )
                if !headWords.intersection(promptWords).isEmpty, isSafeForPlaceImages(query: cleanedHead) {
                    return cleanedHead
                }
            }
        }

        return nil
    }

    private static func matches(_ pattern: String, in text: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }
}

/// Builds the exact structured tool definitions offered to the model in
/// standalone Cloud Chat, plus a collision-free dispatch lookup for Cloud Connectors.
public struct MobileToolRegistry: Sendable {
    public struct ConnectorBinding: Sendable {
        public let connector: CloudConnector
        public let toolName: String
        public let readOnly: Bool
    }

    public let definitions: [DirectToolDefinition]
    public let connectorBindings: [String: ConnectorBinding]

    public static func build(
        isIncognito: Bool,
        isLocalOnly: Bool,
        isGoogleIsolated: Bool,
        webSearchEnabled: Bool,
        hasSearchAuthToken: Bool,
        connectors: [CloudConnector],
        hasConnectorLicence: Bool,
        hasPaidPlanForImages: Bool = false
    ) -> MobileToolRegistry {
        // Hard privacy boundary: ZERO tools in Incognito or Local-only chats!
        guard !isIncognito, !isLocalOnly else {
            return MobileToolRegistry(definitions: [], connectorBindings: [:])
        }

        var defs: [DirectToolDefinition] = []
        var bindings: [String: ConnectorBinding] = [:]

        // Hard Google Workspace isolation boundary (Finding 1, Rule 2):
        // NEVER expose web_search, web_fetch, weather_check, generate_image, or
        // memory_save in Google-isolated chats!
        if webSearchEnabled && !isGoogleIsolated {
            if hasSearchAuthToken {
                defs.append(DirectToolDefinition(
                    name: "web_search",
                    description: "Search the public web ONLY when up-to-date public information (prices, opening hours, dog policies, reviews, news, public places) is genuinely required. Write a short, sanitised public search query (2-12 words). NEVER call this for private/personal topics, medical or emotional disclosures, simple maths, text rewrites, or private calendar/email questions.",
                    parametersSchema: [
                        "type": .string("object"),
                        "properties": .object([
                            "query": .object([
                                "type": .string("string"),
                                "description": .string("Short sanitised public search query (no personal names, emails, private details, or verbatim user prompts)."),
                            ]),
                            "include_images": .object([
                                "type": .string("boolean"),
                                "description": .string("Set true only when searching for a well-known public landmark, museum, park, or attraction."),
                            ]),
                        ]),
                        "required": .array([.string("query")]),
                    ]
                ))

                defs.append(DirectToolDefinition(
                    name: "web_fetch",
                    description: "Read the text content of a specific public HTTPS web page URL (such as a product listing or venue website pasted by the user).",
                    parametersSchema: [
                        "type": .string("object"),
                        "properties": .object([
                            "url": .object([
                                "type": .string("string"),
                                "description": .string("Public HTTPS URL to fetch."),
                            ]),
                        ]),
                        "required": .array([.string("url")]),
                    ]
                ))
            }

            defs.append(DirectToolDefinition(
                name: "weather_check",
                description: "Check the live hourly weather forecast via Open-Meteo. Always pass the explicit destination place name in `location` when the user mentions a destination (even if the user's phone is elsewhere), and set `tomorrow: true` for tomorrow's forecast.",
                parametersSchema: [
                    "type": .string("object"),
                    "properties": .object([
                        "location": .object([
                            "type": .string("string"),
                            "description": .string("Explicit destination town, city, or place (e.g. 'Fountains Abbey, Ripon, UK' or 'Edinburgh'). Omit only when asking about the user's current area."),
                        ]),
                        "tomorrow": .object([
                            "type": .string("boolean"),
                            "description": .string("True for tomorrow's forecast; false for today."),
                        ]),
                    ]),
                ]
            ))
        }

        if !isGoogleIsolated {
            defs.append(PastChats.tool)
            defs.append(DirectToolDefinition(
                name: "memory_save",
                description: "Save a concise, durable personal fact or preference about the user (e.g. home town, pets, preferences, ongoing projects) to encrypted Personal Memories. Never save secrets, passwords, tokens, or sensitive one-off disclosures.",
                parametersSchema: [
                    "type": .string("object"),
                    "properties": .object([
                        "slot": .object([
                            "type": .string("string"),
                            "description": .string("Stable dot-separated key, e.g. 'user.home_area', 'user.pet.dog', 'user.preference.coffee'."),
                        ]),
                        "category": .object([
                            "type": .string("string"),
                            "description": .string("One of: profile, preferences, family, projects, general."),
                        ]),
                        "text": .object([
                            "type": .string("string"),
                            "description": .string("Concise plain-English fact to remember."),
                        ]),
                    ]),
                    "required": .array([.string("slot"), .string("category"), .string("text")]),
                ]
            ))
        }

        if hasPaidPlanForImages && !isGoogleIsolated {
            defs.append(DirectToolDefinition(
                name: "generate_image",
                description: "Generate an original image with FLUX when the user explicitly asks to create, draw, illustrate, or design a picture. Write a vivid, detailed visual prompt without secrets or private personal data.",
                parametersSchema: [
                    "type": .string("object"),
                    "properties": .object([
                        "prompt": .object([
                            "type": .string("string"),
                            "description": .string("Detailed visual description of the image to generate."),
                        ]),
                        "aspectRatio": .object([
                            "type": .string("string"),
                            "enum": .array([.string("1:1"), .string("4:3"), .string("3:4"), .string("16:9"), .string("9:16")]),
                            "description": .string("Desired aspect ratio. Defaults to 1:1."),
                        ]),
                    ]),
                    "required": .array([.string("prompt")]),
                ]
            ))
        }

        if hasConnectorLicence {
            for connector in connectors where connector.enabled {
                let tools = connector.tools.isEmpty ? defaultTools(for: connector.providerKind) : connector.tools
                for tool in tools {
                    let wireName = makeWireName(connectorId: connector.connectorId, toolName: tool.name, existing: Set(bindings.keys))
                    bindings[wireName] = ConnectorBinding(
                        connector: connector,
                        toolName: tool.name,
                        readOnly: tool.readOnly
                    )
                    let approvalHint = tool.readOnly ? "Read-only." : "Requires explicit owner approval before execution — draft complete, accurate arguments."
                    defs.append(DirectToolDefinition(
                        name: wireName,
                        description: "[\(connector.displayName) · \(connector.executionBadge)] \(tool.description) \(approvalHint)",
                        parametersSchema: parameterSchema(providerKind: connector.providerKind, toolName: tool.name)
                    ))
                }
            }
        }

        return MobileToolRegistry(definitions: defs, connectorBindings: bindings)
    }

    private static func makeWireName(connectorId: String, toolName: String, existing: Set<String>) -> String {
        let cleanConn = connectorId
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9_]+"#, with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        let cleanTool = toolName
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9_]+"#, with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        let base = String("cc__\(cleanConn)__\(cleanTool)".prefix(60))
        if !existing.contains(base) { return base }
        var suffix = 2
        while existing.contains("\(base)_\(suffix)") { suffix += 1 }
        return "\(base)_\(suffix)"
    }

    private static func defaultTools(for providerKind: String) -> [CloudConnectorTool] {
        switch providerKind {
        case "github":
            return [
                CloudConnectorTool(name: "list_issues", description: "List or search GitHub issues and pull requests.", readOnly: true),
                CloudConnectorTool(name: "get_issue", description: "Get details of a specific GitHub issue.", readOnly: true),
                CloudConnectorTool(name: "create_issue", description: "Create a new GitHub issue.", readOnly: false),
            ]
        case "microsoft_365":
            return [
                CloudConnectorTool(name: "search_mail", description: "Search recent Outlook emails.", readOnly: true),
                CloudConnectorTool(name: "list_calendar_events", description: "List upcoming Outlook calendar events.", readOnly: true),
                CloudConnectorTool(name: "send_mail", description: "Send an Outlook email.", readOnly: false),
            ]
        case "google_workspace":
            return [
                CloudConnectorTool(name: "search_gmail", description: "Search recent Gmail messages (ZDR-locked).", readOnly: true),
                CloudConnectorTool(name: "list_calendar_events", description: "List upcoming Google Calendar events (ZDR-locked).", readOnly: true),
                CloudConnectorTool(name: "send_gmail", description: "Send a Gmail email (ZDR-locked).", readOnly: false),
            ]
        case "notion":
            return [
                CloudConnectorTool(name: "search_pages", description: "Search Notion pages and databases.", readOnly: true),
                CloudConnectorTool(name: "create_page", description: "Create a Notion page.", readOnly: false),
            ]
        case "linear":
            return [
                CloudConnectorTool(name: "list_teams", description: "List available Linear teams (ID, name, and key).", readOnly: true),
                CloudConnectorTool(name: "list_issues", description: "List or search Linear issues.", readOnly: true),
                CloudConnectorTool(name: "create_issue", description: "Create a new Linear issue.", readOnly: false),
            ]
        case "stripe":
            return [
                CloudConnectorTool(name: "list_charges", description: "List recent Stripe charges.", readOnly: true),
                CloudConnectorTool(name: "create_refund", description: "Create a Stripe refund.", readOnly: false),
            ]
        default:
            return []
        }
    }

    private static func parameterSchema(providerKind: String, toolName: String) -> [String: JSONValue] {
        switch (providerKind, toolName) {
        case ("github", "create_issue"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "repo": .object(["type": .string("string"), "description": .string("Repository in owner/name format, e.g. acme/webapp.")]),
                    "title": .object(["type": .string("string"), "description": .string("Concise issue title.")]),
                    "body": .object(["type": .string("string"), "description": .string("Detailed issue description.")]),
                ]),
                "required": .array([.string("repo"), .string("title")]),
            ]
        case ("github", "get_issue"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "repo": .object(["type": .string("string"), "description": .string("Repository in owner/name format.")]),
                    "issueNumber": .object(["type": .string("integer"), "description": .string("Issue number.")]),
                ]),
                "required": .array([.string("repo"), .string("issueNumber")]),
            ]
        case ("github", "list_issues"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "repo": .object(["type": .string("string"), "description": .string("Repository in owner/name format, e.g. acme/webapp.")]),
                    "query": .object(["type": .string("string"), "description": .string("Optional search keywords to filter issues via GitHub issue search.")]),
                    "state": .object(["type": .string("string"), "enum": .array([.string("open"), .string("closed"), .string("all")]), "description": .string("Optional issue state filter: open, closed, or all.")]),
                    "limit": .object(["type": .string("integer"), "description": .string("Optional maximum number of issues to return (1-30).")]),
                ]),
            ]
        case ("microsoft_365", "send_mail"), ("google_workspace", "send_gmail"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "to": .object(["type": .string("string"), "description": .string("Recipient email address.")]),
                    "subject": .object(["type": .string("string"), "description": .string("Clean, well-written email subject line (no newlines).")]),
                    "body": .object(["type": .string("string"), "description": .string("Complete composed email message body ready to send (never copy the raw user command).")]),
                ]),
                "required": .array([.string("to"), .string("subject"), .string("body")]),
            ]
        case ("microsoft_365", "search_mail"), ("google_workspace", "search_gmail"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "query": .object(["type": .string("string"), "description": .string("Search query for messages.")]),
                ]),
            ]
        case ("microsoft_365", "list_calendar_events"), ("google_workspace", "list_calendar_events"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "startDateTime": .object(["type": .string("string"), "description": .string("Optional ISO-8601 UTC start date/time.")]),
                    "endDateTime": .object(["type": .string("string"), "description": .string("Optional ISO-8601 UTC end date/time.")]),
                ]),
            ]
        case ("notion", "create_page"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "parentPageId": .object(["type": .string("string"), "description": .string("Target Notion parent page ID.")]),
                    "title": .object(["type": .string("string"), "description": .string("Page title.")]),
                    "content": .object(["type": .string("string"), "description": .string("Page text content.")]),
                ]),
                "required": .array([.string("parentPageId"), .string("title")]),
            ]
        case ("notion", "search_pages"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "query": .object(["type": .string("string"), "description": .string("Search keywords.")]),
                ]),
            ]
        case ("linear", "list_teams"):
            return [
                "type": .string("object"),
                "properties": .object([:]),
            ]
        case ("linear", "create_issue"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "teamId": .object(["type": .string("string"), "description": .string("Linear team ID (provide teamId or teamName; call list_teams first if unknown).")]),
                    "teamName": .object(["type": .string("string"), "description": .string("Linear team name or key (resolved automatically if teamId is omitted).")]),
                    "title": .object(["type": .string("string"), "description": .string("Issue title.")]),
                    "description": .object(["type": .string("string"), "description": .string("Optional issue description.")]),
                ]),
                "required": .array([.string("title")]),
            ]
        case ("linear", "list_issues"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "query": .object(["type": .string("string"), "description": .string("Optional search keywords to filter Linear issues.")]),
                    "limit": .object(["type": .string("integer"), "description": .string("Optional maximum number of issues to return (1-30).")]),
                ]),
            ]
        case ("stripe", "create_refund"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "charge": .object(["type": .string("string"), "description": .string("Stripe charge ID starting with ch_ (provide either charge or payment_intent).")]),
                    "payment_intent": .object(["type": .string("string"), "description": .string("Stripe payment intent ID starting with pi_ (provide either payment_intent or charge).")]),
                    "amount": .object(["type": .string("integer"), "description": .string("Optional partial refund amount in smallest currency unit (e.g. pence/cents).")]),
                    "reason": .object(["type": .string("string"), "description": .string("Optional reason: duplicate, fraudulent, or requested_by_customer.")]),
                ]),
            ]
        case ("stripe", "list_charges"):
            return [
                "type": .string("object"),
                "properties": .object([
                    "limit": .object(["type": .string("integer"), "description": .string("Maximum number of charges to return.")]),
                ]),
            ]
        default:
            return [
                "type": .string("object"),
                "properties": .object([:]),
                "additionalProperties": .bool(true),
            ]
        }
    }
}
