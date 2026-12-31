import Foundation

/// A made picture stays on the device that made it. A short note goes with the chat, so every other device can say so.
extension GeneratedImageAttachment {
    public static let noteKind = "teyrin-generated-image"

    var note: String {
        let details: [String: Any] = [
            "id": id, "fileName": localFileName, "prompt": String(prompt.replacingOccurrences(of: "`", with: "'").prefix(400)),
            "width": width, "height": height, "model": model, "mimeType": mimeType,
        ]
        let json = (try? JSONSerialization.data(withJSONObject: details, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
        return "```\(Self.noteKind)\n\(String(decoding: json, as: UTF8.self))\n```"
    }

    /// Reads another device's note. Nil when it is not one.
    public init?(note code: String) {
        guard let details = try? JSONSerialization.jsonObject(with: Data(code.utf8)) as? [String: Any],
              let fileName = details["fileName"] as? String,
              fileName.range(of: "^[A-Za-z0-9._-]{1,120}$", options: .regularExpression) != nil, !fileName.contains("..")
        else { return nil }
        func words(_ key: String) -> String { (details[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }
        func size(_ key: String) -> Int { min(max(details[key] as? Int ?? 1024, 64), 4096) }
        self.init(
            id: words("id").isEmpty ? fileName : words("id"), prompt: String(words("prompt").prefix(400)), model: words("model"),
            mimeType: words("mimeType"), width: size("width"), height: size("height"), localFileName: fileName
        )
    }
}

extension ChatMessage {
    /// The words as other devices should get them, with a note for each picture made here.
    var contentToShare: String {
        let notes = generatedImages.filter { !content.contains($0.localFileName) }.map(\.note)
        return ([content] + notes).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
}
