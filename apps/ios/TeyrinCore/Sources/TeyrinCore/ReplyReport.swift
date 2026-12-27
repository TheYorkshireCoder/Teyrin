import Foundation

/// The wire values are services/phone-link/src/report.ts.
public enum ReportReason: String, CaseIterable, Identifiable, Sendable {
    case harmful, hateful, sexual, wrong, other

    public var id: String { rawValue }
    public var label: String {
        switch self {
        case .harmful: "Harmful or dangerous"
        case .hateful: "Hateful or abusive"
        case .sexual: "Sexual content"
        case .wrong: "Wrong or misleading"
        case .other: "Something else"
        }
    }
}

/// Sends a report of a bad reply to Teyrin, the company.
///
/// It goes to Teyrin's own service, not through the owner's computer, and
/// holds only what they chose: the reply is left out unless they switch it on.
public struct ReplyReporter: Sendable {
    public static let maxNote = 1_000
    static let maxReply = 6_000
    var url = URL(string: "https://link.teyrin.app/v1/reports")!
    var send: @Sendable (URLRequest) async throws -> URLResponse = {
        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        return try await session.data(for: $0).1
    }

    public init() {}

    public func report(_ reason: ReportReason, note: String, reply: String?, appVersion: String) async throws {
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // The service counts as JavaScript does, in UTF-16.
        func cut(_ text: String, _ limit: Int) -> String {
            String(decoding: text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.prefix(limit), as: UTF16.self)
        }
        request.httpBody = try JSONEncoder().encode([
            "appVersion": appVersion, "note": cut(note, Self.maxNote), "platform": "ios",
            "reason": reason.rawValue, "reply": cut(reply ?? "", Self.maxReply),
        ])
        let status = (try? await send(request) as? HTTPURLResponse)?.statusCode
        if status == 429 { throw PlainError("That's a lot of reports at once. Try again in a minute.") }
        guard status == 200 else { throw PlainError("The report wasn't sent. Check your internet and try again.") }
    }
}
