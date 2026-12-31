import Foundation

/// Applies what happens during a reply to the messages on screen.
enum ChatStream {
    /// Nil when the event changes nothing here.
    static func apply(_ payload: JSONValue, to messages: [ChatMessage], conversationId: String) -> [ChatMessage]? {
        guard let runId = payload["runId"]?.string, let event = payload["chatEvent"],
              let type = event["type"]?.string
        else { return nil }
        var messages = messages
        let ids = ["stream-\(runId)", "\(conversationId)-run-\(runId)"]
        let index = messages.lastIndex { ids.contains($0.id) }
        var message = index.map { messages[$0] } ?? ChatMessage(id: ids[0], role: "assistant", content: "")
        switch type {
        case "chat.delta":
            let delta = event["content"]?.string ?? ""
            message.content += delta
            message.richContent? += delta
        case "chat.thinking_delta": message.thinking = (message.thinking ?? "") + (event["content"]?.string ?? "")
        case "chat.response_reset":
            message.content = ""
            message.richContent = nil
        case "chat.tool_progress": applyStep(event["toolProgress"], to: &message)
        case "chat.citation":
            let citation = event["citation"]?["citation"]
            guard let locator = citation?["locator"]?.string, let title = citation?["title"]?.string else { break }
            message.citations.removeAll { $0.locator == locator }
            message.citations.append(Citation(
                id: citation?["sourceId"]?.string ?? "cite-\(message.citations.count + 1)", title: title, locator: locator
            ))
        case "chat.routed":
            let route = event["route"]
            message.modelLabel = route?["displayName"]?.string ?? route?["model"]?.string ?? message.modelLabel
            message.routeReason = route?["reason"]?.string ?? message.routeReason
        case "chat.completed":
            let usage = event["usage"] ?? payload["usage"]
            message.costUsd = usage?["costUsd"]?.double ?? message.costUsd
            message.modelLabel = usage?["model"]?.string ?? message.modelLabel
            message.artifacts = payload["artifacts"]?.decoded(as: [ArtifactRef].self) ?? message.artifacts
        default: break
        }
        if let index { messages[index] = message } else { messages.append(message) }
        return messages
    }

    private static func applyStep(_ progress: JSONValue?, to message: inout ChatMessage) {
        guard let progress, let label = progress["label"]?.string else { return }
        let name = progress["toolName"]?.string ?? label
        let id = progress["id"]?.string ?? "\(progress["round"]?.int ?? 0)-\(name)"
        let index = message.toolSteps.firstIndex { $0.id == id }
        let previous = index.map { message.toolSteps[$0] }
        let step = ToolStep(
            id: id, name: name, label: label,
            status: progress["status"]?.string ?? progress["phase"]?.string ?? "running",
            argsPreview: progress["argsPreview"]?.string ?? previous?.argsPreview,
            durationMs: progress["durationMs"]?.int ?? previous?.durationMs
        )
        if let index { message.toolSteps[index] = step } else { message.toolSteps.append(step) }
    }
}

/// Plain sentences for what a reply did. The wording matches the Android app.
public enum ActivityText {
    /// "Read 2 files, ran 3 commands (1 failed)". Failures are always counted:
    /// the line must never read as if everything worked when it did not.
    public static func summary(_ steps: [ToolStep]) -> String {
        var kinds: [Kind] = []
        var groups: [Kind: [ToolStep]] = [:]
        for step in steps {
            let kind = Kind(step.name)
            if groups[kind] == nil { kinds.append(kind) }
            groups[kind, default: []].append(step)
        }
        let sentence = kinds.map { kind in
            let group = groups[kind] ?? []
            let files = Set(group.map { $0.path ?? $0.id }).count
            let phrase = kind.phrase(total: group.count, files: files)
            let problems = [("failed", "failed"), ("denied", "declined"), ("stopped", "stopped")].compactMap {
                (status, word) -> String? in
                let count = group.count { $0.status.lowercased() == status }
                return count > 0 ? "\(count) \(word)" : nil
            }
            return problems.isEmpty ? phrase : "\(phrase) (\(problems.joined(separator: ", ")))"
        }.joined(separator: ", ")
        return sentence.prefix(1).uppercased() + sentence.dropFirst()
    }

    /// What the live line says while a reply is being worked on.
    public static func current(_ message: ChatMessage?, isStopping: Bool, isWaiting: Bool) -> String {
        if isStopping { return "Stopping" }
        if isWaiting { return "Waiting for your approval" }
        if let running = message?.toolSteps.last(where: { $0.status.lowercased() == "running" }) {
            return running.label.trimmingCharacters(in: CharacterSet(charactersIn: "….")).trimmingCharacters(in: .whitespaces)
        }
        return message?.content.isEmpty == false ? "Writing" : "Thinking"
    }

    private enum Kind {
        case read, search, edit, delete, move, command, git, weather, webSearch, webPage, screen, other

        init(_ name: String) {
            self = switch name {
            case "code.read", "files.read", "documents.read": .read
            case "code.grep", "code.search", "code.glob", "files.search", "files.list", "workspace.search": .search
            case "code.edit", "code.replace", "documents.edit", "workspace.write_file": .edit
            case "code.delete": .delete
            case "code.move": .move
            case "code.run", "code.test", "code.process_start": .command
            case "weather.forecast": .weather
            case "web.search": .webSearch
            case "web.fetch": .webPage
            case _ where name.hasPrefix("git."): .git
            case _ where name.hasPrefix("weather."): .weather
            case _ where name.hasPrefix("browser."): .webPage
            case _ where name.hasPrefix("computer."): .screen
            default: .other
            }
        }

        func phrase(total: Int, files: Int) -> String {
            func counted(_ count: Int, _ noun: String) -> String { count == 1 ? "1 \(noun)" : "\(count) \(noun)s" }
            return switch self {
            case .read: "read \(counted(files, "file"))"
            case .search: total == 1 ? "searched files" : "searched files \(total) times"
            case .edit: "edited \(counted(files, "file"))"
            case .delete: "deleted \(counted(files, "file"))"
            case .move: "moved \(counted(files, "file"))"
            case .command: "ran \(counted(total, "command"))"
            case .git: "took \(counted(total, "Git step"))"
            case .weather: "checked the weather"
            case .webSearch: total == 1 ? "searched the web" : "searched the web \(total) times"
            case .webPage: "took \(counted(total, "browser step"))"
            case .screen: "took \(counted(total, "step")) on your computer"
            case .other: "used \(counted(total, "tool"))"
            }
        }
    }
}

extension ToolStep {
    fileprivate var path: String? {
        guard let argsPreview, let args = try? JSONDecoder().decode(JSONValue.self, from: Data(argsPreview.utf8)) else {
            return nil
        }
        return args["path"]?.string ?? args["filePath"]?.string ?? args["from"]?.string
    }
}
