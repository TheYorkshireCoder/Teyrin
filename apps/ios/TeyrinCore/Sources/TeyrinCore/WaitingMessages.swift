import Foundation

/// A message written while the computer was off. It is kept on this phone, even if the app is closed, and goes by itself when the computer is back.
public struct WaitingMessage: Codable, Equatable, Identifiable, Sendable {
    struct File: Codable, Equatable, Sendable {
        let fileName: String, mimeType: String, data: Data
    }

    /// The computer ignores a second message with the same id, so one that did arrive is never answered twice.
    public let id: String
    let computerId: String
    public internal(set) var chatId: String?
    /// Which new chat it was written in, while that is still open.
    var place: UUID
    public internal(set) var text: String
    var files: [File]
    var projectId: String?
    var codeWorkspaceId: String?
    var mode: String?
    var model: String
    /// It may already have arrived, so nothing is added to it.
    var wasTried = false
    /// Why the computer would not take it. The owner decides what happens next.
    public internal(set) var problem: String?

    public var fileNames: [String] { files.map(\.fileName) }
    var attachments: [Attachment] { files.map { Attachment(fileName: $0.fileName, mimeType: $0.mimeType, data: $0.data) } }
}

extension AppStore {
    private static let mostWaitingBytes = 20 * 1024 * 1024

    private func isInOpenChat(_ message: WaitingMessage) -> Bool {
        guard !chat.isIncognito else { return false }
        return message.chatId.map { $0 == chat.id } ?? (chat.id == nil && message.place == chat.token)
    }

    /// What is waiting in the open chat. One being sent is already among its messages.
    public var waitingHere: [WaitingMessage] {
        waitingMessages.filter { message in isInOpenChat(message) && !chat.messages.contains { $0.id == message.id } }
    }

    /// Keeps a message for later. False when it has to stay in the box.
    func holdForComputer(_ message: WaitingMessage) -> Bool {
        let size = (waitingMessages.flatMap(\.files) + message.files).reduce(0) { $0 + $1.data.count }
        guard size <= Self.mostWaitingBytes else { return false }
        // One chat gives one answer at a time, so what is added before it goes joins it.
        if !message.wasTried, let last = waitingMessages.lastIndex(where: isInOpenChat), !waitingMessages[last].wasTried, waitingMessages[last].problem == nil {
            waitingMessages[last].text += "\n\n\(message.text)"
            waitingMessages[last].files += message.files
            waitingMessages[last].mode = message.mode
            waitingMessages[last].model = message.model
        } else {
            waitingMessages.append(message)
        }
        persistCloudCache()
        return true
    }

    /// Puts a waiting message back in the box, ahead of anything typed since.
    public func editWaiting(_ id: String) {
        guard let index = waitingMessages.firstIndex(where: { $0.id == id }) else { return }
        openWaiting(waitingMessages[index])
        let message = waitingMessages.remove(at: index)
        chat.draft = [message.text, chat.draft].filter { !$0.isEmpty }.joined(separator: "\n\n")
        chat.attachments = message.attachments + chat.attachments
        persistCloudCache()
    }

    /// Shows the chat a waiting message is in.
    public func openWaiting(_ message: WaitingMessage) {
        guard !isInOpenChat(message) else { return }
        if let chat = conversations.first(where: { $0.id == message.chatId }) { return open(chat) }
        newChat()
        guard let index = waitingMessages.firstIndex(where: { $0.id == message.id }) else { return }
        // Its chat is gone, so it starts a new one.
        waitingMessages[index].chatId = nil
        waitingMessages[index].place = chat.token
    }

    func dropWaiting(in chatId: String) { waitingMessages.removeAll { $0.chatId == chatId } }

    /// Sends what is waiting, oldest first, now that the computer is there.
    func sendWaiting() {
        guard waitingTask == nil, waitingMessages.contains(where: { $0.problem == nil }) else { return }
        waitingTask = Task { [weak self] in
            var busyChats: Set<String> = [], wait = 2
            while let self, !Task.isCancelled, self.phase == .paired, self.connection == .connected, let computer = self.computer {
                guard let next = self.waitingMessages.first(where: { message in
                    message.problem == nil && !(message.chatId.map(busyChats.contains) ?? false)
                        && !(self.isInOpenChat(message) && (self.chat.isWorking || self.chat.isLoading))
                }) else {
                    guard self.waitingMessages.contains(where: { $0.problem == nil }) else { break }
                    // The chat is still being answered. Ask again, less and less often.
                    try? await Task.sleep(for: .seconds(wait))
                    wait = min(wait * 2, 30)
                    busyChats = []
                    continue
                }
                switch await self.send(next, to: computer) {
                case .sent: wait = 2
                case .busy: next.chatId.map { _ = busyChats.insert($0) }
                case .refused: break
                // If the connection went too, the next one starts this again.
                case .lost:
                    try? await Task.sleep(for: .seconds(wait))
                    wait = min(wait * 2, 30)
                }
            }
            if !Task.isCancelled { self?.waitingTask = nil }
        }
    }

    private enum Sent { case sent, busy, refused, lost }

    private func send(_ message: WaitingMessage, to computer: any Computer) async -> Sent {
        func change(_ edit: (inout WaitingMessage) -> Void) {
            guard let index = waitingMessages.firstIndex(where: { $0.id == message.id }) else { return }
            edit(&waitingMessages[index])
        }
        if message.mode != nil, !capabilities.chatModesV1 {
            change { $0.problem = "Update Teyrin on your computer before using this chat mode." }
            persistCloudCache()
            return .refused
        }
        change { $0.wasTried = true }
        persistCloudCache()
        let isHere = isInOpenChat(message), token = chat.token
        if isHere { showSending(message) }
        do {
            let started = try await submit(
                message.text, message.attachments, message.mode, message.id, OpenChat(id: message.chatId), computer,
                projectId: message.projectId, codeWorkspaceId: message.codeWorkspaceId, model: message.model
            )
            waitingMessages.removeAll { $0.id == message.id }
            for index in waitingMessages.indices where message.chatId == nil && waitingMessages[index].chatId == nil && waitingMessages[index].place == message.place {
                waitingMessages[index].chatId = started.conversationId
            }
            persistCloudCache()
            if isHere, chat.token == token { showStarted(started, title: String(message.text.prefix(60))) } else { await refresh() }
            return .sent
        } catch {
            if isHere, chat.token == token { showNotSent(message.id) }
            if case CompanionError.unpaired(let expired) = error {
                forget(CompanionError.unpaired(expired: expired).localizedDescription)
                return .lost
            }
            guard case CompanionError.refused(let status, let reason) = error, (400..<500).contains(status), status != 408, status != 429 else { return .lost }
            // It did not arrive.
            change { $0.wasTried = false }
            if reason.localizedCaseInsensitiveContains("already has an active run") { return .busy }
            change { $0.problem = reason }
            persistCloudCache()
            return .refused
        }
    }
}
