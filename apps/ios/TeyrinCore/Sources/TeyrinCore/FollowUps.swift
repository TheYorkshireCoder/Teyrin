import Foundation

/// A message sent while an answer was still being written. It goes next.
public struct FollowUp: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let text: String
    public let files: [Attachment]
}

/// What was being typed while something else is sent in its place.
struct KeptDraft {
    let id = UUID()
    let text: String
    let files: [Attachment]
}

extension AppStore {
    /// The answer is over and nothing in this chat is waiting for a yes or a choice.
    private var isReadyForFollowUp: Bool {
        !chat.isWorking && !chat.isLoading && pendingExternalToolApprovals(for: chat.id).isEmpty
            && pendingRouteSwitchPrompt == nil && pendingVisionModelSwitchPrompt == nil && pendingOfflineCodePrompt == nil
    }

    func holdFollowUp(_ text: String, _ files: [Attachment]) {
        chat.followUps.append(FollowUp(text: text, files: files))
        chat.draft = ""
        chat.attachments = []
        guard followUpTask == nil else { return }
        followUpTask = Task { [weak self] in
            var wasReady = false
            while let self, !Task.isCancelled, !self.chat.followUps.isEmpty {
                // Twice in a row, so a finished answer has settled before the next question.
                if self.isReadyForFollowUp, wasReady {
                    wasReady = false
                    await self.sendFollowUp()
                } else {
                    wasReady = self.isReadyForFollowUp
                    try? await Task.sleep(for: .milliseconds(250))
                }
            }
            self?.followUpTask = nil
        }
    }

    private func sendFollowUp() async {
        // It was written for an answer that never came, so the owner decides.
        guard chat.messages.last?.outcome == nil else { return returnFollowUps() }
        let token = chat.token
        let next = chat.followUps.removeFirst()
        let kept = KeptDraft(text: chat.draft, files: chat.attachments)
        keptDraft = kept
        chat.draft = next.text
        chat.attachments = next.files
        await send()
        // Still held, so it was not sent.
        guard keptDraft?.id == kept.id else { return }
        keptDraft = nil
        guard chat.token == token else { return }
        chat.draft = kept.text
        chat.attachments = kept.files
        chat.followUps.insert(next, at: 0)
        returnFollowUps()
    }

    /// Puts a waiting message back in the box, ahead of anything typed since.
    public func editFollowUp(_ id: UUID) { returnFollowUps { $0.id == id } }

    func returnFollowUps(_ isWanted: (FollowUp) -> Bool = { _ in true }) {
        let back = chat.followUps.filter(isWanted)
        guard !back.isEmpty else { return }
        chat.followUps.removeAll(where: isWanted)
        chat.draft = (back.map(\.text) + [chat.draft]).filter { !$0.isEmpty }.joined(separator: "\n\n")
        chat.attachments = back.flatMap(\.files) + chat.attachments
    }
}
