import Foundation

/// Cross-platform E2EE Project record synced with Desktop and Android under
/// `kind: "project"` with canonical deterministic record ID:
/// `id: "proj_<24 hex of sha256(projectId)>"`
/// and payload:
/// `{ projectId, name, instructions, conversationIds, updatedAt }`.
public struct SyncedProjectRecord: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var projectId: String
    public var name: String
    public var instructions: String
    public var conversationIds: [String]
    public var updatedAt: String
    /// The project this one sits inside, by its cloud id. Only computers change it.
    public var parentProjectId: String?

    public init(
        projectId: String = "project_\(UUID().uuidString.lowercased())",
        name: String,
        instructions: String = "",
        conversationIds: [String] = [],
        updatedAt: String = Date.now.iso8601,
        parentProjectId: String? = nil
    ) {
        let cleanProjectId = Self.normalizeProjectId(projectId)
        self.projectId = cleanProjectId
        self.id = Self.syncRecordId(for: cleanProjectId)
        self.name = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
        self.instructions = String(instructions.trimmingCharacters(in: .whitespacesAndNewlines).prefix(4_000))
        self.conversationIds = Array(NSOrderedSet(array: conversationIds.filter { !$0.isEmpty })) as? [String] ?? []
        self.updatedAt = updatedAt
        self.parentProjectId = parentProjectId
    }

    /// Made on a computer, which also names it and says where it sits.
    public var belongsToComputer: Bool { projectId.hasPrefix("syncproj_") }

    public static func normalizeProjectId(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "project_\(UUID().uuidString.lowercased())" : String(trimmed.prefix(120))
    }

    public static func syncRecordId(for projectId: String) -> String {
        let normalized = normalizeProjectId(projectId)
        let hash = CloudSyncCrypto.sha256Hex(normalized)
        return "proj_\(hash.prefix(24))"
    }

    public var syncPayload: [String: JSONValue] {
        [
            "projectId": .string(projectId),
            "name": .string(name),
            "instructions": .string(instructions),
            "conversationIds": .array(conversationIds.map { .string($0) }),
            "updatedAt": .string(updatedAt),
        ]
    }

    public var asProject: Project {
        Project(
            id: projectId,
            name: name,
            description: instructions.isEmpty ? nil : instructions,
            conversationCount: conversationIds.count,
            parentProjectId: parentProjectId
        )
    }
}

public enum ProjectPromptFormatter {
    /// Formats Project custom instructions for standalone Cloud Chat.
    /// Callers MUST omit this in Incognito, Local-only, and Google Workspace isolated chats!
    public static func buildPromptBlock(_ project: SyncedProjectRecord?) -> String? {
        guard let project else { return nil }
        let clean = project.instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !CloudSyncCrypto.containsForbiddenSecret(clean) else { return nil }
        return """
        === PROJECT INSTRUCTIONS: \(project.name) ===
        \(String(clean.prefix(4_000)))
        === END PROJECT INSTRUCTIONS ===
        """
    }
}

// MARK: - On-Device Full-Text Chat Search

public struct ConversationSearchMatch: Equatable, Identifiable, Sendable {
    public let conversation: ConversationSummary
    public let snippet: String
    public let matchedInMessageBody: Bool

    public var id: String { conversation.id }

    public init(conversation: ConversationSummary, snippet: String, matchedInMessageBody: Bool) {
        self.conversation = conversation
        self.snippet = snippet
        self.matchedInMessageBody = matchedInMessageBody
    }
}

public enum ConversationSearcher {
    public static func search(
        conversations: [ConversationSummary],
        messagesById: [String: [ChatMessage]],
        query: String,
        projectIdFilter: String? = nil,
        projectConversationIds: Set<String>? = nil
    ) -> [ConversationSearchMatch] {
        let active = conversations.filter { !$0.archived }
        let filteredByProject: [ConversationSummary]
        if let projectIdFilter, !projectIdFilter.isEmpty {
            filteredByProject = active.filter { conv in
                conv.projectId == projectIdFilter || (projectConversationIds?.contains(conv.id) == true)
            }
        } else {
            filteredByProject = active
        }

        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return filteredByProject.map {
                ConversationSearchMatch(conversation: $0, snippet: $0.preview, matchedInMessageBody: false)
            }
        }

        var results: [ConversationSearchMatch] = []
        for conv in filteredByProject {
            if conv.title.localizedStandardContains(trimmed) {
                results.append(ConversationSearchMatch(conversation: conv, snippet: conv.preview, matchedInMessageBody: false))
                continue
            }
            if conv.preview.localizedStandardContains(trimmed) {
                results.append(ConversationSearchMatch(conversation: conv, snippet: conv.preview, matchedInMessageBody: false))
                continue
            }
            if let messages = messagesById[conv.id],
               let hit = messages.last(where: { $0.content.localizedStandardContains(trimmed) })
            {
                let excerpt = makeSnippet(from: hit.content, matching: trimmed)
                results.append(ConversationSearchMatch(conversation: conv, snippet: excerpt, matchedInMessageBody: true))
            }
        }
        return results
    }

    private static func makeSnippet(from text: String, matching query: String, maxLength: Int = 110) -> String {
        let flattened = text
            .replacingOccurrences(of: #"\s+"#, with: " ", options: [.regularExpression])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let range = flattened.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) else {
            return String(flattened.prefix(maxLength))
        }
        let startOffset = flattened.distance(from: flattened.startIndex, to: range.lowerBound)
        let windowStartOffset = max(0, startOffset - 28)
        let windowStart = flattened.index(flattened.startIndex, offsetBy: windowStartOffset)
        let windowEnd = flattened.index(windowStart, offsetBy: min(maxLength, flattened.distance(from: windowStart, to: flattened.endIndex)))
        var excerpt = String(flattened[windowStart..<windowEnd]).trimmingCharacters(in: .whitespaces)
        if windowStartOffset > 0 { excerpt = "…" + excerpt }
        if windowEnd < flattened.endIndex { excerpt += "…" }
        return excerpt
    }
}
