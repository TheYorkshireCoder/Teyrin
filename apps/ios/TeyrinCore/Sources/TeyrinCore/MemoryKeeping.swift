import Foundation

/// "Saved · Undo" under an answer.
public struct MemoryNotice: Identifiable, Equatable, Sendable {
    public enum Action: String, Sendable { case saved = "added", updated, removed }
    /// The memory's own id.
    public let id: String
    public let text: String
    public let action: Action
    public let conversationId: String?
    /// The facts this one replaced or removed, so Undo can bring them back.
    var before: [PersonalMemoryRecord] = []
    var messageKey: String?
    /// The computer saved it, so the computer undoes it.
    var isOnComputer = false
}

/// "Remember this?" for a sensitive fact. Never written to disk or sent anywhere before a yes.
public struct MemoryQuestion: Identifiable, Equatable, Sendable {
    public let id: String
    public var text: String { draft.text }
    public let reason: String
    public var conversationId: String? { draft.conversationId }
    let draft: MemoryDraft
    var isOnComputer = false
}

struct MemoryDraft: Equatable, Sendable {
    var text: String
    var category = "fact"
    var slot: String?
    var scope = "user_private"
    var conversationId: String?
    var title: String?
    var projectId: String?
    var projectName: String?
    var messageKey: String?
    var expiresAt: String?
    var replacesId: String?
    /// When the owner asked for this to be remembered. It outranks an earlier Undo.
    var askedAt: Date?
}

/// Something the owner wrote that has not been checked for lasting facts yet.
struct UnreadMessage {
    let text: String
    let key: String
    let title: String
    let projectId: String?
    let route: (providerId: String, modelId: String, token: String)
    let billingUrl: String
    let sentAt = Date.now
    var attempts = 0
}

/// A memory as it travels between this phone and a linked computer.
public struct SharedMemory: Codable, Equatable, Sendable {
    public var recordId: String
    public var text: String
    public var category: String
    public var scope: String
    public var projectId: String?
    public var projectName: String?
    public var pinned: Bool?
    public var updatedAt: String
    public var expiresAt: String?
    public var sourceConversationId: String?
    public var sourceConversationTitle: String?
    public var deleted: Bool?
    public var deletedAt: String?
    public var restoredFromUndo: Bool?

    init(_ memory: PersonalMemoryRecord, isForgotten: Bool = false) {
        recordId = memory.id
        text = isForgotten ? "" : memory.text
        category = MemoryRules.directCategory(memory.category)
        scope = memory.scope == "workspace_private" ? "workspace_private" : "user_private"
        projectId = memory.projectId
        projectName = memory.projectName
        pinned = memory.pinned
        updatedAt = memory.updatedAt
        expiresAt = memory.expiresAt
        sourceConversationId = memory.sourceConversationId
        sourceConversationTitle = memory.sourceConversationTitle
        deleted = isForgotten ? true : nil
        deletedAt = isForgotten ? memory.updatedAt : nil
        restoredFromUndo = isForgotten ? nil : memory.restoredFromUndo
    }

    func record(slot: String) -> PersonalMemoryRecord {
        var memory = PersonalMemoryRecord(
            id: recordId, slot: slot, category: category, text: deleted == true ? "" : text, updatedAt: updatedAt,
            expiresAt: expiresAt, sourceConversationId: sourceConversationId
        )
        memory.pinned = pinned == true ? true : nil
        memory.scope = scope == "workspace_private" ? scope : nil
        memory.projectId = projectId
        memory.projectName = projectName
        memory.sourceConversationTitle = sourceConversationTitle
        memory.restoredFromUndo = restoredFromUndo
        return memory
    }
}

public struct SharedMemories: Codable, Sendable {
    public var serverTime: String
    @Lenient public var items: [SharedMemory]

    public init(serverTime: String = "", items: [SharedMemory] = []) {
        self.serverTime = serverTime
        self.items = items
    }
}

public struct MemoryUndo: Codable, Equatable, Sendable {
    public var recordId: String
    public var conversationId: String?
    public var messageHash: String?
    /// Brings back a fact Teyrin removed, instead of undoing a save.
    public var restore: Bool
}

extension AppStore {
    public func memoryQuestions(for conversationId: String?) -> [MemoryQuestion] {
        guard let conversationId else { return [] }
        return memoryQuestions.filter { $0.conversationId == conversationId }
    }

    public func memoryNotices(for conversationId: String?) -> [MemoryNotice] {
        guard let conversationId else { return [] }
        return memoryNotices.filter { $0.conversationId == conversationId }
    }

    func clearMemories() {
        personalMemories = []
        forgottenMemories = []
        declinedMemories = [:]
        memoryQuestions = []
        memoryNotices = []
        unreadMessages = [:]
        memoryTimers.values.forEach { $0.cancel() }
        memoryTimers = [:]
        memoriesSharedUntil = nil
    }

    /// The chat was deleted or became private, so nothing in it may be remembered from now on.
    func dropUnsavedMemories(from conversationId: String) {
        memoryQuestions.removeAll { $0.conversationId == conversationId }
        unreadMessages[conversationId] = nil
        memoryTimers.removeValue(forKey: conversationId)?.cancel()
    }

    private func isPrivateToMemory(_ conversationId: String?) -> Bool {
        guard let conversationId else { return false }
        return conversationId.hasPrefix("incog_") || conversationId.hasPrefix("vault_") || isGoogleWorkspaceIsolated(conversationId)
    }

    // MARK: Added by hand

    @discardableResult
    public func savePersonalMemory(slot: String? = nil, category: String = "general", text: String) async -> PersonalMemoryRecord? {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            notice = "Enter something to remember first."
            return nil
        }
        guard !MemoryRules.holdsSecret(text), !CloudSyncCrypto.containsForbiddenSecret(text) else {
            notice = "Passwords, PINs, bank and ID numbers are never saved in memory. Keep them in a password manager."
            return nil
        }
        let slot = slot.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
            ?? PersonalMemoryRecord.makeSlotFromText(text, category: category)
        return await keep(MemoryDraft(text: text, category: category, slot: slot, askedAt: .now), tells: false)
    }

    public func deletePersonalMemory(id: String) async {
        guard let memory = personalMemories.first(where: { $0.id == id }) else { return }
        memoryNotices.removeAll { $0.id == id }
        forget(memory)
        persistCloudCache()
        await send(kept: [], forgotten: [memory])
    }

    // MARK: Saving, with Undo

    /// Saves a fact, unless the owner said no to it before.
    @discardableResult
    func keep(_ draft: MemoryDraft, tells: Bool = true) async -> PersonalMemoryRecord? {
        guard !isPrivateToMemory(draft.conversationId), !isDeclined(draft),
              !MemoryRules.holdsSecret(draft.text), !CloudSyncCrypto.containsForbiddenSecret(draft.text)
        else { return nil }
        let slot = PersonalMemoryRecord.normalizeSlot(draft.slot ?? MemoryRules.slot(category: draft.category, text: draft.text))
        let sameTopic = personalMemories.first { $0.slot == slot }
        let before = personalMemories.filter { $0.id == draft.replacesId || $0.slot == slot }
        let id = sameTopic?.id ?? PersonalMemoryRecord.stableId(forSlot: slot)
        var memory = PersonalMemoryRecord(
            id: id, slot: slot, category: draft.category, text: String(draft.text.prefix(500)),
            expiresAt: draft.expiresAt, sourceConversationId: draft.conversationId
        )
        memory.scope = draft.scope == "workspace_private" ? draft.scope : nil
        memory.projectId = draft.projectId
        memory.projectName = draft.projectName
        memory.sourceConversationTitle = draft.title
        memory.pinned = before.contains { $0.pinned == true } ? true : nil
        // Asked for again after an Undo: other devices must accept it back.
        memory.restoredFromUndo = forgottenMemories.contains { $0.id == id } ? true : nil

        let replaced = before.filter { $0.id != id }
        replaced.forEach(forget)
        bringIn([memory])
        if tells {
            tell(MemoryNotice(
                id: id, text: memory.text, action: before.isEmpty ? .saved : .updated, conversationId: draft.conversationId,
                before: before, messageKey: draft.messageKey
            ))
        }
        persistCloudCache()
        await send(kept: [memory], forgotten: replaced)
        return memory
    }

    private func bringIn(_ memories: [PersonalMemoryRecord]) {
        let ids = Set(memories.map(\.id))
        forgottenMemories.removeAll { ids.contains($0.id) }
        personalMemories.removeAll { ids.contains($0.id) }
        personalMemories = (memories + personalMemories).sorted { $0.updatedAt > $1.updatedAt }
    }

    /// Takes a fact out, keeping only a mark without its words so a computer hears of it.
    private func forget(_ memory: PersonalMemoryRecord) {
        personalMemories.removeAll { $0.id == memory.id }
        forgottenMemories.removeAll { $0.id == memory.id }
        forgottenMemories.append(PersonalMemoryRecord(id: memory.id, slot: memory.slot, category: memory.category, text: ""))
    }

    private func tell(_ notice: MemoryNotice) {
        memoryNotices = [notice] + memoryNotices.filter { $0.id != notice.id }.prefix(4)
    }

    private func send(kept: [PersonalMemoryRecord], forgotten: [PersonalMemoryRecord]) async {
        for memory in kept { await pushPersonalMemoryRecord(memory, deleted: false) }
        for memory in forgotten { await pushPersonalMemoryRecord(memory, deleted: true) }
        await shareMemories()
    }

    private func isDeclined(_ draft: MemoryDraft) -> Bool {
        let keys = [MemoryRules.factKey(draft.text), draft.messageKey].compactMap(\.self)
        return keys.compactMap { declinedMemories[$0] }.contains { said in draft.askedAt.map { $0 <= said } ?? true }
    }

    private func decline(_ keys: String?...) {
        for key in keys.compactMap(\.self) { declinedMemories[key] = .now }
    }

    public func dismissMemoryNotice(_ id: String) { memoryNotices.removeAll { $0.id == id } }

    public func undoMemory(_ id: String) async {
        guard let told = memoryNotices.first(where: { $0.id == id }) else { return }
        dismissMemoryNotice(id)
        let restores = told.action == .removed
        if told.isOnComputer {
            guard let computer else {
                tell(told)
                notice = "Reconnect to your computer to undo this."
                return
            }
            do {
                try await computer.undoMemory(MemoryUndo(
                    recordId: id, conversationId: told.conversationId, messageHash: told.messageKey, restore: restores
                ))
            } catch {
                tell(told)
                notice = error.localizedDescription
                return
            }
            return await shareMemories()
        }
        if restores {
            decline(MemoryRules.factKey("removed \(told.text)"))
        } else {
            decline(MemoryRules.factKey(told.text), told.messageKey)
        }
        let undone = restores ? nil : personalMemories.first { $0.id == id }
        if let undone { forget(undone) }
        let restored = told.before.map { memory in
            var memory = memory
            memory.updatedAt = Date.now.iso8601
            memory.restoredFromUndo = true
            return memory
        }
        bringIn(restored)
        persistCloudCache()
        await send(kept: restored, forgotten: [undone].compactMap(\.self).filter { old in !restored.contains { $0.id == old.id } })
    }

    // MARK: Asking first

    /// Returns false when the owner already said no.
    @discardableResult
    func ask(_ draft: MemoryDraft, reason: String, id: String = "ask_\(UUID().uuidString)", isOnComputer: Bool = false) -> Bool {
        guard !draft.text.isEmpty, !isPrivateToMemory(draft.conversationId), !isDeclined(draft) else { return false }
        // Ask once, however the same fact was worded.
        memoryQuestions.removeAll { $0.id == id || MemoryRules.compare($0.text, draft.text) == .same }
        memoryQuestions.append(MemoryQuestion(id: id, reason: reason, draft: draft, isOnComputer: isOnComputer))
        return true
    }

    public func answerMemoryQuestion(_ id: String, remember: Bool) async {
        guard let question = memoryQuestions.first(where: { $0.id == id }) else { return }
        memoryQuestions.removeAll { $0.id == id }
        if question.isOnComputer {
            do {
                guard let computer else { throw PlainError("Reconnect to your computer to answer this.") }
                try await computer.answerMemoryQuestion(id, remember: remember)
                await shareMemories()
            } catch {
                memoryQuestions.append(question)
                notice = error.localizedDescription
            }
            return
        }
        guard remember else {
            decline(MemoryRules.factKey(question.text), question.draft.messageKey)
            return persistCloudCache()
        }
        var draft = question.draft
        draft.askedAt = .now
        await keep(draft)
    }

    /// The model asked to save something while it was answering.
    func rememberForModel(
        _ text: String, slot: String?, category: String?, said message: String, in conversationId: String, title: String,
        project projectId: String?
    ) async -> (answer: String, label: String?) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return ("There was nothing to save.", nil) }
        let decision = MemoryRules.decide(text, said: message, modelSaysSensitive: false)
        let draft = MemoryDraft(
            text: text, category: category ?? "fact", slot: slot, conversationId: conversationId, title: title,
            projectId: projectId, projectName: userProjects.first { $0.projectId == projectId }?.name,
            messageKey: MemoryRules.messageKey(message),
            expiresAt: MemoryRules.expiry(of: message) ?? MemoryRules.expiry(of: text),
            askedAt: MemoryRules.explicitRequest(in: message) == nil ? nil : .now
        )
        switch decision.policy {
        case .neverSave: return ("Refused: \(decision.reason)", nil)
        case .askFirst:
            return ask(draft, reason: decision.reason)
                ? ("Not saved yet. The user is being asked \"Remember this?\" first.", "Asked before saving a sensitive detail")
                : ("Skipped: the user said no to this before.", nil)
        case .autoSave:
            return await keep(draft) != nil
                ? ("Saved. The user can tap Undo.", "Saved · Undo")
                : ("Skipped: the user said no to this before.", nil)
        }
    }

    // MARK: Picking facts up from the owner's own messages

    /// Only the owner's own words come here: never web pages, files, emails or answers.
    func noteForMemory(
        _ message: String, in conversationId: String, title: String, project projectId: String?,
        route: (providerId: String, modelId: String, token: String), billingUrl: String
    ) {
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard remembersByItself, phase != .demo, !isPrivateToMemory(conversationId), text.count >= 6,
              !MemoryRules.isPassingRemark(text), !MemoryRules.holdsSecret(text), !CloudSyncCrypto.containsForbiddenSecret(text)
        else { return }
        let key = MemoryRules.messageKey(text)
        let wasAsked = MemoryRules.explicitRequest(in: text) != nil
        guard wasAsked || declinedMemories[key] == nil else { return }
        if unreadMessages[conversationId]?.contains(where: { $0.key == key }) != true {
            unreadMessages[conversationId, default: []].append(UnreadMessage(
                text: String(text.prefix(600)), key: key, title: title, projectId: projectId, route: route, billingUrl: billingUrl
            ))
        }
        let isReady = wasAsked || unreadMessages[conversationId, default: []].count >= 3
        readForMemory(conversationId, after: isReady ? .zero : memoryQuietTime)
    }

    private func readForMemory(_ conversationId: String, after delay: Duration) {
        memoryTimers[conversationId]?.cancel()
        memoryTimers[conversationId] = Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard !Task.isCancelled, let self else { return }
            self.memoryTimers[conversationId] = nil
            await self.readWaitingMessages(in: conversationId)
        }
    }

    /// Reads what is still waiting, so a short chat is remembered even if the app is closed straight after it.
    public func finishRemembering() async {
        for conversationId in Array(unreadMessages.keys) where unreadMessages[conversationId]?.contains(where: { $0.attempts == 0 }) == true {
            memoryTimers.removeValue(forKey: conversationId)?.cancel()
            await readWaitingMessages(in: conversationId)
        }
        await memoryPass?.value
    }

    private func readWaitingMessages(in conversationId: String) async {
        // One at a time, so a second pass sees what the first one saved.
        let earlier = memoryPass
        let pass = Task {
            await earlier?.value
            await self.pickUpFacts(from: conversationId)
        }
        memoryPass = pass
        await pass.value
    }

    private func pickUpFacts(from conversationId: String) async {
        let batch = unreadMessages.removeValue(forKey: conversationId) ?? []
        guard remembersByItself, !isPrivateToMemory(conversationId), let latest = batch.last else { return }
        let messages = batch.map(\.text)
        let offered = MemoryRules.related(personalMemories, to: messages)
        let account = vault.loadCloudAccount().deviceId
        let model = MemoryRules.smallModel(providerId: latest.route.providerId, modelId: latest.route.modelId)
        let question = MemoryRules.prompt(today: MemoryRules.today, facts: offered, messages: messages)
        let reply = try? await directAi.streamChatStep(
            providerId: model.providerId, modelId: model.modelId, messages: [DirectChatTurn(role: "user", content: question)],
            systemPrompt: MemoryWords.prompt, tools: [], billingUrl: latest.billingUrl, authToken: latest.route.token,
            onDelta: { _ in }
        ).text
        // The owner may have switched memory off, made the chat private or changed account meanwhile.
        guard remembersByItself, !isPrivateToMemory(conversationId), vault.loadCloudAccount().deviceId == account else { return }
        guard let reply, !reply.isEmpty else {
            // No answer, for example no signal or an account at its limit: try again later.
            let again = batch.map { message in
                var message = message
                message.attempts += 1
                return message
            }.filter { $0.attempts < 3 }
            guard let attempts = again.first?.attempts else { return }
            unreadMessages[conversationId, default: []].insert(contentsOf: again, at: 0)
            return readForMemory(conversationId, after: .seconds(300 * attempts))
        }
        for operation in MemoryRules.operations(from: reply) where operation.action != .noop {
            await apply(operation, offered: offered, source: batch[MemoryRules.source(of: operation, in: messages)], in: conversationId)
        }
    }

    private func apply(
        _ operation: MemoryOperation, offered: [PersonalMemoryRecord], source: UnreadMessage, in conversationId: String
    ) async {
        // Only change a fact that was offered and that has not been edited since.
        let target = personalMemories.first { fact in
            fact.id == operation.replacesId && offered.contains { $0.id == fact.id && $0.text == fact.text }
        }
        if operation.action == .delete {
            guard let target, declinedMemories[MemoryRules.factKey("removed \(target.text)")] == nil else { return }
            await deletePersonalMemory(id: target.id)
            return tell(MemoryNotice(
                id: target.id, text: target.text, action: .removed, conversationId: conversationId, before: [target],
                messageKey: source.key
            ))
        }
        let decision = MemoryRules.decide(operation.text, said: source.text, modelSaysSensitive: operation.isSensitive)
        let wasAsked = decision.policy == .autoSave && MemoryRules.explicitRequest(in: source.text) != nil
        guard decision.policy != .neverSave, wasAsked || !MemoryRules.isPassingFact(operation.text) else { return }

        let related = personalMemories.map { ($0, MemoryRules.compare(operation.text, $0.text)) }.filter { $0.1 != .different }
        func isFromThisExchange(_ fact: PersonalMemoryRecord) -> Bool {
            fact.sourceConversationId == conversationId
                && (Date(iso8601: fact.updatedAt) ?? .distantPast) > .now.addingTimeInterval(-15 * 60)
        }
        guard !related.contains(where: { $0.1 == .same || ($0.1 == .narrower && isFromThisExchange($0.0)) }) else { return }
        let draft = MemoryDraft(
            text: operation.text, category: operation.category, scope: operation.scope, conversationId: conversationId,
            title: source.title, projectId: source.projectId,
            projectName: userProjects.first { $0.projectId == source.projectId }?.name, messageKey: source.key,
            expiresAt: operation.expiresAt ?? MemoryRules.expiry(of: operation.text),
            replacesId: target?.id ?? (decision.policy == .autoSave ? related.first { isFromThisExchange($0.0) }?.0.id : nil),
            askedAt: wasAsked ? source.sentAt : nil
        )
        if decision.policy == .askFirst { ask(draft, reason: decision.reason) } else { await keep(draft) }
    }

    // MARK: A linked computer

    func shareMemoriesSoon() { Task { await shareMemories() } }

    /// Brings this phone and a linked computer level over their own link, with or without Teyrin Cloud.
    func shareMemories() async {
        guard let computer, let theirs = try? await computer.memories(since: memoriesSharedUntil) else { return }
        merge(theirs)
        let mine = personalMemories.map { SharedMemory($0) } + forgottenMemories.map { SharedMemory($0, isForgotten: true) }
        let allowed = mine.filter { !isPrivateToMemory($0.sourceConversationId) }.sorted { $0.updatedAt > $1.updatedAt }
        guard !allowed.isEmpty, let after = try? await computer.share(Array(allowed.prefix(500))) else { return }
        merge(after)
    }

    private func merge(_ theirs: SharedMemories) {
        guard !theirs.serverTime.isEmpty || !theirs.items.isEmpty else { return }
        if !theirs.serverTime.isEmpty { memoriesSharedUntil = theirs.serverTime }
        for item in theirs.items where !isPrivateToMemory(item.sourceConversationId) { take(item) }
        personalMemories.sort { $0.updatedAt > $1.updatedAt }
        persistCloudCache()
    }

    private func take(_ item: SharedMemory) {
        let theirDate = Date(iso8601: item.updatedAt) ?? .distantPast
        func date(_ memory: PersonalMemoryRecord) -> Date { Date(iso8601: memory.updatedAt) ?? .distantPast }
        if let gone = forgottenMemories.first(where: { $0.id == item.recordId }) {
            // Something removed only comes back when it was brought back on purpose, later.
            guard item.deleted != true, item.restoredFromUndo == true, theirDate > date(gone) else { return }
            forgottenMemories.removeAll { $0.id == item.recordId }
            return personalMemories.append(item.record(slot: gone.slot))
        }
        let mine = personalMemories.first { $0.id == item.recordId }
        if item.deleted == true {
            guard let mine, theirDate >= date(mine) else { return }
            personalMemories.removeAll { $0.id == mine.id }
            var gone = item.record(slot: mine.slot)
            gone.text = ""
            return forgottenMemories.append(gone)
        }
        guard !item.text.isEmpty, !CloudSyncCrypto.containsForbiddenSecret(item.text), !MemoryRules.holdsSecret(item.text) else { return }
        if let mine {
            guard theirDate > date(mine) else { return }
            personalMemories.removeAll { $0.id == mine.id }
            return personalMemories.append(item.record(slot: mine.slot))
        }
        // The same fact reached this phone another way: keep one copy under the computer's id and
        // the old topic. It is not a removal, so nothing is told to forget it.
        let twin = personalMemories.first {
            ($0.scope ?? "user_private") == item.scope && $0.projectId == item.projectId
                && MemoryRules.compare($0.text, item.text) == .same
        }
        if let twin { personalMemories.removeAll { $0.id == twin.id } }
        personalMemories.append(item.record(slot: twin?.slot ?? MemoryRules.slot(category: item.category, text: item.text)))
    }

    /// The computer remembered something, or wants to ask first, in a chat both share.
    func receiveMemoryNotice(_ payload: JSONValue) {
        guard let text = payload["text"]?.string, !text.isEmpty else { return }
        let conversationId = payload["conversationId"]?.string
        switch payload["kind"]?.string {
        case "saved":
            guard let id = payload["recordId"]?.string else { return }
            tell(MemoryNotice(
                id: id, text: text, action: payload["action"]?.string.flatMap(MemoryNotice.Action.init) ?? .saved,
                conversationId: conversationId, messageKey: payload["messageHash"]?.string, isOnComputer: true
            ))
            shareMemoriesSoon()
        case "ask_sensitive":
            guard let id = payload["pendingId"]?.string else { return }
            ask(
                MemoryDraft(text: text, conversationId: conversationId),
                reason: payload["reason"]?.string ?? "Teyrin asks before saving sensitive details.", id: id, isOnComputer: true
            )
        default: break
        }
    }
}
