import Foundation

/// Activation state for a Personal Memory record.
/// Model-initiated `memory_save` calls MUST start as `.pendingConfirmation`
/// (never active, never injected into prompts, never synced to cloud) until
/// the owner explicitly taps Save (Finding 1, Rule 2).
public enum PersonalMemoryStatus: String, Codable, Equatable, Sendable {
    case active
    case pendingConfirmation = "pending_confirmation"
}

/// Cross-platform E2EE Personal Memory record synced with Desktop and Android
/// under `kind: "memory"` (`{ slot, category, text, updatedAt }`).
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
    public var status: PersonalMemoryStatus
    public var sourceConversationId: String?

    public init(
        id: String? = nil,
        slot: String,
        category: String = "general",
        text: String,
        updatedAt: String = Date.now.iso8601,
        status: PersonalMemoryStatus = .active,
        sourceConversationId: String? = nil
    ) {
        let cleanSlot = Self.normalizeSlot(slot)
        self.id = id ?? Self.stableId(forSlot: cleanSlot)
        self.slot = cleanSlot
        self.category = Self.normalizeCategory(category, slot: cleanSlot)
        self.text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.updatedAt = updatedAt
        self.status = status
        self.sourceConversationId = sourceConversationId
    }

    private enum CodingKeys: String, CodingKey {
        case id, slot, category, text, updatedAt, status, sourceConversationId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        slot = try c.decode(String.self, forKey: .slot)
        category = try c.decode(String.self, forKey: .category)
        text = try c.decode(String.self, forKey: .text)
        updatedAt = try c.decode(String.self, forKey: .updatedAt)
        status = try c.decodeIfPresent(PersonalMemoryStatus.self, forKey: .status) ?? .active
        sourceConversationId = try c.decodeIfPresent(String.self, forKey: .sourceConversationId)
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
        [
            "slot": .string(slot),
            "category": .string(category),
            "text": .string(text),
            "updatedAt": .string(updatedAt),
        ]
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
            .filter { $0.status == .active && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .sorted { $0.updatedAt > $1.updatedAt }
            .prefix(maxItems)
        guard !sorted.isEmpty else { return nil }
        var lines: [String] = []
        var total = 0
        for mem in sorted {
            let cleanText = mem.text
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let line = "- [\(mem.category)] \(String(cleanText.prefix(200)))"
            if total + line.count + 1 > maxChars { break }
            lines.append(line)
            total += line.count + 1
        }
        guard !lines.isEmpty else { return nil }
        return """
        === PERSONAL MEMORIES (USER CONTEXT — USE ONLY WHEN RELEVANT, NEVER INVENT FACTS) ===
        \(lines.joined(separator: "\n"))
        === END PERSONAL MEMORIES ===
        """
    }
}
