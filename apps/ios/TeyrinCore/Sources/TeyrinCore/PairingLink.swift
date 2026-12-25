import Foundation

/// An error whose text is written for the owner to read.
public struct PlainError: LocalizedError, Equatable {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}

/// The code shown by Teyrin on the computer.
public struct PairingLink: Equatable, Sendable {
    public let serverUrl: String
    public let code: String
    public let hostName: String
    public let fingerprint: String

    public init(_ text: String, now: Date = .now) throws {
        guard
            let parts = URLComponents(string: Self.find(in: text)),
            parts.scheme == "teyrin-pair", parts.host == "v1"
        else { throw PlainError("This isn't a Teyrin code. Open Settings, then Phone, in Teyrin on your computer.") }
        // Spaces arrive as "+", which URLComponents leaves alone.
        let query = (parts.percentEncodedQuery ?? "").split(separator: "&").reduce(into: [String: String]()) {
            let pair = $1.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2 else { return }
            $0[String(pair[0])] = pair[1].replacingOccurrences(of: "+", with: " ").removingPercentEncoding
        }
        guard query["v"] == "1" else { throw PlainError("Update this app to pair with this version of Teyrin.") }
        let code = query["code"] ?? ""
        guard
            code.range(of: "^[A-Za-z0-9_-]{12,128}$", options: .regularExpression) != nil,
            let host = query["host"], !host.isEmpty,
            let fingerprint = query["fp"], fingerprint.count >= 8,
            let expires = query["exp"].flatMap(Date.init(iso8601:))
        else { throw PlainError("This code isn't complete. Show a new one on your computer.") }
        guard now <= expires else { throw PlainError("This code has expired. Show a new one on your computer.") }
        self.serverUrl = try Self.normalise(query["url"] ?? "")
        self.code = code
        self.hostName = host
        self.fingerprint = fingerprint
    }

    /// A link sent through a message can pick up words around it, or be broken
    /// over lines. It has no spaces of its own, and ends with a time in UTC.
    private static func find(in text: String) -> String {
        guard let start = text.range(of: "teyrin-pair://") else {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let joined = String(text[start.lowerBound...].filter { !$0.isWhitespace && $0 != "\u{200B}" })
        let pattern = #"^teyrin-pair://v1\?\S*?exp=[0-9T.%A-Fa-f:-]+Z"#
        return joined.range(of: pattern, options: .regularExpression).map { String(joined[$0]) } ?? joined
    }

    /// Only ever a secure address. Plain HTTP is allowed to this same device,
    /// in test builds, and nowhere else.
    static func normalise(_ text: String) throws -> String {
        guard let url = URLComponents(string: text), let host = url.host?.lowercased(), !host.isEmpty,
              url.user == nil, url.password == nil
        else { throw PlainError("The computer's address isn't valid. Show a new code.") }
        var isAllowed = url.scheme == "https"
        #if DEBUG
        if url.scheme == "http", host == "127.0.0.1" || host == "localhost" { isAllowed = true }
        #endif
        guard isAllowed, let scheme = url.scheme else {
            throw PlainError("The computer's address isn't secure. Show a new code.")
        }
        return "\(scheme)://\(host)" + (url.port.map { ":\($0)" } ?? "")
    }
}
