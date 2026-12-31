import Foundation

/// Cross-platform E2EE Personal Memory record synced with Desktop and Android
/// under `kind: "memory"` (`{ slot, category, text, updatedAt }` and, when set, the details below).
public struct PersonalMemoryRecord: Codable, Equatable, Identifiable, Sendable {
    public static let allowedCategories: [String] = [
        "profile",
        "preferences",
        "family",
        "projects",
        "general",
    ]

    public var id: String
    public var slot: String
    public var category: String
    public var text: String
    public var updatedAt: String
    /// The last day a passing plan matters.
    public var expiresAt: String?
    public var pinned: Bool?
    public var scope: String?
    public var projectId: String?
    public var projectName: String?
    public var sourceConversationId: String?
    public var sourceConversationTitle: String?
    /// Brought back with Undo, so other devices accept it after having removed it.
    public var restoredFromUndo: Bool?

    public init(
        id: String? = nil,
        slot: String,
        category: String = "general",
        text: String,
        updatedAt: String = Date.now.iso8601,
        expiresAt: String? = nil,
        sourceConversationId: String? = nil
    ) {
        let cleanSlot = Self.normalizeSlot(slot)
        self.id = id ?? Self.stableId(forSlot: cleanSlot)
        self.slot = cleanSlot
        self.category = Self.normalizeCategory(category, slot: cleanSlot)
        self.text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.updatedAt = updatedAt
        self.expiresAt = expiresAt
        self.sourceConversationId = sourceConversationId
    }

    /// Reads a record another device put in the cloud.
    init(id: String, slot: String, text: String, updatedAt: String, payload: [String: JSONValue]) {
        self.init(id: id, slot: slot, category: payload["category"]?.string ?? "general", text: text, updatedAt: updatedAt)
        expiresAt = payload["expiresAt"]?.string
        pinned = payload["pinned"]?.bool == true ? true : nil
        scope = payload["scope"]?.string
        projectId = payload["projectId"]?.string
        projectName = payload["projectName"]?.string
        sourceConversationId = payload["sourceConversationId"]?.string
        sourceConversationTitle = payload["sourceConversationTitle"]?.string
        restoredFromUndo = payload["restoredFromUndo"]?.bool == true ? true : nil
    }

    /// Computers and older versions leave out details they do not keep, so for the same words the ones known here stay.
    mutating func keepDetails(from known: PersonalMemoryRecord) {
        guard known.text == text else { return }
        expiresAt = expiresAt ?? known.expiresAt
        pinned = pinned ?? known.pinned
        scope = scope ?? known.scope
        projectId = projectId ?? known.projectId
        projectName = projectName ?? known.projectName
        sourceConversationId = sourceConversationId ?? known.sourceConversationId
        sourceConversationTitle = sourceConversationTitle ?? known.sourceConversationTitle
    }

    public static func normalizeSlot(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleaned = trimmed
            .replacingOccurrences(of: #"[^a-z0-9._-]+"#, with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "._-"))
        return cleaned.isEmpty ? "general.\(UUID().uuidString.prefix(8).lowercased())" : String(cleaned.prefix(80))
    }

    public static func normalizeCategory(_ raw: String, slot: String? = nil) -> String {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if allowedCategories.contains(lower) {
            return lower
        }
        switch lower {
        case "preference":
            return "preferences"
        case "relationship":
            return "family"
        case "decision", "open_item", "project":
            return "projects"
        case "fact", "procedure", "":
            let s = (slot ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if s.hasPrefix("user.profile") || s.hasPrefix("user.home") || s == "user.name" || s.hasPrefix("user.name.") {
                return "profile"
            }
            if s.hasPrefix("user.family") || s.hasPrefix("user.pet") {
                return "family"
            }
            if s.hasPrefix("user.preference") {
                return "preferences"
            }
            if s.hasPrefix("user.project") || s.hasPrefix("project.") {
                return "projects"
            }
            return "general"
        default:
            return "general"
        }
    }

    public static func stableId(forSlot slot: String) -> String {
        let normalized = normalizeSlot(slot)
        let hash = CloudSyncCrypto.sha256Hex(normalized)
        return "mem_\(hash.prefix(24))"
    }

    public static func makeSlotFromText(_ text: String, category: String) -> String {
        let cat = normalizeCategory(category)
        let slug = text
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9]+"#, with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
        let prefix = String(slug.prefix(32))
        let shortHash = String(CloudSyncCrypto.sha256Hex(text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()).prefix(8))
        return prefix.isEmpty ? "user.\(cat).\(shortHash)" : "user.\(cat).\(prefix)_\(shortHash)"
    }

    public var syncPayload: [String: JSONValue] {
        var payload: [String: JSONValue] = [
            "slot": .string(slot),
            "category": .string(category),
            "text": .string(text),
            "updatedAt": .string(updatedAt),
        ]
        payload["expiresAt"] = expiresAt.map(JSONValue.string)
        payload["pinned"] = pinned.map(JSONValue.bool)
        payload["scope"] = scope.map(JSONValue.string)
        payload["projectId"] = projectId.map(JSONValue.string)
        payload["projectName"] = projectName.map(JSONValue.string)
        payload["sourceConversationId"] = sourceConversationId.map(JSONValue.string)
        payload["sourceConversationTitle"] = sourceConversationTitle.map(JSONValue.string)
        payload["restoredFromUndo"] = restoredFromUndo.map(JSONValue.bool)
        return payload
    }
}

public enum PersonalMemoryFormatter {
    /// Builds a compact, strictly bounded prompt block for standalone Cloud Chat.
    /// Callers MUST omit this completely in Incognito, Local-only, and Google
    /// Workspace isolated chats.
    public static func buildPromptSummary(
        _ memories: [PersonalMemoryRecord],
        maxItems: Int = 30,
        maxChars: Int = 1_800
    ) -> String? {
        let sorted = memories
            .filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !MemoryRules.hasExpired($0.expiresAt) }
            .sorted { ($0.pinned == true ? 1 : 0, $0.updatedAt) > ($1.pinned == true ? 1 : 0, $1.updatedAt) }
            .prefix(maxItems)
        guard !sorted.isEmpty else { return nil }
        var lines: [String] = []
        var total = 0
        for mem in sorted {
            let cleanText = mem.text
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let line = "- [\(mem.category)] \(String(cleanText.prefix(200)))\(mem.projectName.map { " [Project: \($0)]" } ?? "")"
            if total + line.count + 1 > maxChars { break }
            lines.append(line)
            total += line.count + 1
        }
        guard !lines.isEmpty else { return nil }
        return """
        === PERSONAL MEMORIES (USER CONTEXT — USE ONLY WHEN RELEVANT, NEVER INVENT FACTS) ===
        \(lines.joined(separator: "\n"))
        === END PERSONAL MEMORIES ===
        Use only the memories that materially improve this answer. Do not bring unrelated family or personal details into technical questions or advice for someone else, and NEVER put personal names or private memories in web_search queries.
        """
    }
}
