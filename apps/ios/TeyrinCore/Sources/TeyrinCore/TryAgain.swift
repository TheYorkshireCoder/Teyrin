import Foundation

extension ChatMessage {
    /// Says why an answer written on this phone ended early. A computer puts this in the answer itself.
    public var earlyEndNote: String? {
        guard let outcome, id.hasPrefix("stream-direct_") else { return nil }
        if outcome == "stopped" { return "You stopped this answer." }
        return content.isEmpty ? "The model didn't return a reply." : "This answer couldn't be finished."
    }

    /// It sent, bought, deleted or changed something, so asking again could do that twice.
    var hasChangedSomething: Bool {
        let words = #"\b(?:send|sent|post|posted|pay|paid|payment|purchase|purchased|delete|deleted|remove|removed|push|pushed|merge|merged"#
            + "|submit|submitted|create_order|transfer|charge|book|booked|reserve|reserved|write|update|publish|published|deploy|deployed"
            + #"|execute)\b"#
        return toolSteps.contains { step in
            ["done", "completed", "success", "unknown_outcome"].contains(step.status.lowercased())
                && "\(step.name) \(step.label)".range(of: words, options: [.regularExpression, .caseInsensitive]) != nil
        }
    }
}

extension AppStore {
    /// The answer ended early, is the latest, and is safe to ask for again.
    public func canTryAgain(_ reply: ChatMessage) -> Bool {
        reply.outcome != nil && !chat.isWorking && phase != .demo && chat.messages.last?.id == reply.id
            && !reply.hasChangedSomething && chat.messages.contains { $0.role == "user" && !$0.content.isEmpty }
    }

    /// Asks the same question again, with its files. Anything being typed stays as it is.
    public func tryAgain(_ reply: ChatMessage) async {
        guard canTryAgain(reply), let index = chat.messages.lastIndex(where: { $0.role == "user" }) else { return }
        // A computer keeps its own record of the first attempt.
        await askAgain(from: index, isReplacing: reply.id.hasPrefix("stream-direct_"))
    }

    func askAgain(from index: Int, isReplacing: Bool) async {
        let question = chat.messages[index]
        let files = question.attachedNames.isEmpty ? [] : sentFiles.last { $0.question == question.content }?.files ?? []
        guard files.map(\.fileName) == question.attachedNames else {
            notice = "Add \(question.attachedNames.formatted(.list(type: .and))) again and resend. This phone no longer has the file."
            return
        }
        let before = chat
        if isReplacing {
            let removed = chat.messages[index...].map(\.id)
            chat.messages.removeSubrange(index...)
            removed.forEach { chat.messageOrigins.removeValue(forKey: $0) }
            recomputeTranscriptOrigin()
        }
        let kept = KeptDraft(text: before.draft, files: before.attachments)
        keptDraft = kept
        chat.draft = question.content
        chat.attachments = files
        await send()
        // Still held, so it was not sent: put everything back.
        guard keptDraft?.id == kept.id else { return }
        keptDraft = nil
        guard chat.token == before.token else { return }
        chat = before
    }
}
