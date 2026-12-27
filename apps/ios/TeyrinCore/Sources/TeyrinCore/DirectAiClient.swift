import Foundation

public struct DirectChatTurn: Equatable, Sendable {
    public let role: String
    public let content: String

    public init(role: String, content: String) {
        self.role = role
        self.content = content
    }
}

public struct ParsedLicenceClaims: Equatable, Sendable {
    public let subscriptionId: String
    public let deviceId: String
    public let plan: String
    public let paidThrough: Int64
    public let expiresAt: Int64
}

public struct DirectRouteCapabilities: Equatable, Sendable {
    public let supportsText: Bool
    public let supportsImages: Bool
    public let supportsDocuments: Bool

    public var supportsAttachments: Bool { supportsImages || supportsDocuments }

    public init(supportsText: Bool = true, supportsImages: Bool = false, supportsDocuments: Bool = false) {
        self.supportsText = supportsText
        self.supportsImages = supportsImages
        self.supportsDocuments = supportsDocuments
    }
}

public struct ApproximateLocation: Equatable, Sendable {
    public static let maxAgeSeconds: TimeInterval = 30 * 60
    private static let maxFutureSkewSeconds: TimeInterval = 5 * 60

    public let placeLabel: String?
    public let roundedLat: Double
    public let roundedLon: Double

    public init(placeLabel: String?, roundedLat: Double, roundedLon: Double) {
        self.placeLabel = placeLabel
        self.roundedLat = roundedLat
        self.roundedLon = roundedLon
    }

    public static func isFresh(
        timestamp: Date,
        now: Date = .now,
        maxAgeSeconds: TimeInterval = maxAgeSeconds
    ) -> Bool {
        let age = now.timeIntervalSince(timestamp)
        return age >= -maxFutureSkewSeconds && age <= maxAgeSeconds
    }

    public static func roundToApproxKm(_ degrees: Double) -> Double {
        (degrees * 100.0).rounded() / 100.0
    }

    public var displaySummary: String {
        let coords = String(format: "%.2f, %.2f", roundedLat, roundedLon)
        if let label = placeLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return "\(label) (\(coords))"
        }
        return coords
    }

    public var promptContextLine: String {
        let coords = String(format: "%.2f, %.2f", roundedLat, roundedLon)
        if let label = placeLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return "User's approximate current location: \(label) (approx. \(coords))."
        }
        return "User's approximate current location: coordinates \(coords)."
    }
}

public protocol DirectAiGateway: Sendable {
    func requestFreePass(billingUrl: String, deviceId: String) async throws -> String
    func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String
    func renewPlan(billingUrl: String, licence: String) async throws -> String
    func streamReply(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
        onDelta: @escaping @Sendable (String) async -> Void
    ) async throws -> String
}

/// Standalone mobile AI chat client for iOS:
/// - Calls Teyrin's hosted zero-retention billing service (Free Starter / Plus / Pro)
/// - Or calls OpenAI, Anthropic, Mistral AI, DeepSeek, Google Gemini, or OpenRouter
///   directly over HTTPS using the user's own API keys stored in Apple Keychain.
public final class URLSessionDirectAiClient: DirectAiGateway, Sendable {
    public static let defaultBillingUrl = "https://billing.teyrin.app"
    public static let defaultSyncUrl = "https://sync.teyrin.app"
    public static let directModelPrefix = "direct:"

    public static let supportedMobileByokProviders: [(id: String, label: String)] = [
        ("openai", "OpenAI"),
        ("anthropic", "Anthropic"),
        ("mistral", "Mistral AI"),
        ("deepseek", "DeepSeek"),
        ("google", "Google Gemini"),
        ("openrouter", "OpenRouter"),
    ]

    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func requestFreePass(billingUrl: String, deviceId: String) async throws -> String {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/free-pass")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["deviceId": deviceId])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Could not enable Teyrin Free Starter.")
        let decoded = try JSONDecoder().decode(FreePassPayload.self, from: data)
        return decoded.freePass
    }

    public func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/activate")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code.trimmingCharacters(in: .whitespacesAndNewlines),
            "deviceId": deviceId,
            "deviceKind": "mobile",
        ])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Activation failed.")
        let decoded = try JSONDecoder().decode(LicencePayload.self, from: data)
        return decoded.licence
    }

    public func renewPlan(billingUrl: String, licence: String) async throws -> String {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/renew")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["licence": licence])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Plan renewal failed.")
        let decoded = try JSONDecoder().decode(LicencePayload.self, from: data)
        return decoded.licence
    }

    public func streamReply(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
        onDelta: @escaping @Sendable (String) async -> Void
    ) async throws -> String {
        let req = try buildRequest(
            providerId: providerId,
            modelId: modelId,
            messages: messages,
            systemPrompt: systemPrompt,
            billingUrl: billingUrl,
            authToken: authToken
        )
        let (bytes, response) = try await session.bytes(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw PlainError("Unexpected response from model.")
        }
        if !(200..<300).contains(http.statusCode) {
            var collected = Data()
            for try await b in bytes {
                collected.append(b)
                if collected.count > 8_192 { break }
            }
            throw PlainError(Self.extractError(collected, fallback: "The model returned an error (\(http.statusCode))."))
        }

        let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        if !contentType.contains("text/event-stream") {
            var collected = Data()
            for try await b in bytes { collected.append(b) }
            let single = Self.extractNonStreamingReply(providerId: providerId, data: collected)
            if !single.isEmpty { await onDelta(single) }
            guard !single.isEmpty else { throw PlainError("The model returned an empty reply.") }
            return single
        }

        var full = ""
        for try await line in bytes.lines {
            try Task.checkCancellation()
            guard line.hasPrefix("data:") else { continue }
            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespacesAndNewlines)
            if payload.isEmpty || payload == "[DONE]" { continue }
            if let delta = Self.parseSseDelta(providerId: providerId, jsonLine: payload), !delta.isEmpty {
                full += delta
                await onDelta(delta)
            }
        }
        let trimmed = full.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw PlainError("The model returned an empty reply.") }
        return trimmed
    }

    private func buildRequest(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        billingUrl: String,
        authToken: String
    ) throws -> URLRequest {
        let cleanTurns = messages.filter { $0.role == "user" || $0.role == "assistant" }
        switch providerId {
        case "anthropic":
            var req = URLRequest(url: try makeURL("https://api.anthropic.com/v1/messages"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            req.setValue(authToken, forHTTPHeaderField: "x-api-key")
            req.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
            var body: [String: Any] = [
                "model": modelId,
                "max_tokens": 4096,
                "stream": true,
                "messages": cleanTurns.map { ["role": $0.role, "content": $0.content] },
            ]
            if let systemPrompt, !systemPrompt.isEmpty { body["system"] = systemPrompt }
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            return req

        case "google":
            // API key sent strictly via header (never query string).
            var req = URLRequest(url: try makeURL("https://generativelanguage.googleapis.com/v1beta/models/\(modelId):streamGenerateContent?alt=sse"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            req.setValue(authToken, forHTTPHeaderField: "x-goog-api-key")
            var body: [String: Any] = [
                "contents": cleanTurns.map { turn -> [String: Any] in
                    [
                        "role": turn.role == "assistant" ? "model" : "user",
                        "parts": [["text": turn.content]],
                    ]
                },
            ]
            if let systemPrompt, !systemPrompt.isEmpty {
                body["systemInstruction"] = ["parts": [["text": systemPrompt]]]
            }
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            return req

        default:
            let endpoint: String
            switch providerId {
            case "teyrin": endpoint = "\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/chat/completions"
            case "openai": endpoint = "https://api.openai.com/v1/chat/completions"
            case "mistral": endpoint = "https://api.mistral.ai/v1/chat/completions"
            case "deepseek": endpoint = "https://api.deepseek.com/chat/completions"
            case "openrouter": endpoint = "https://openrouter.ai/api/v1/chat/completions"
            default: throw PlainError("Unsupported direct mobile provider: \(providerId)")
            }
            var req = URLRequest(url: try makeURL(endpoint))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
            if providerId == "openrouter" {
                req.setValue("https://teyrin.app", forHTTPHeaderField: "HTTP-Referer")
                req.setValue("Teyrin", forHTTPHeaderField: "X-Title")
            }
            var msgObjects: [[String: String]] = []
            if let systemPrompt, !systemPrompt.isEmpty {
                msgObjects.append(["role": "system", "content": systemPrompt])
            }
            for turn in cleanTurns {
                msgObjects.append(["role": turn.role, "content": turn.content])
            }
            let body: [String: Any] = [
                "model": modelId,
                "stream": true,
                "messages": msgObjects,
            ]
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            return req
        }
    }

    private func makeURL(_ raw: String) throws -> URL {
        guard let url = URL(string: raw), url.scheme == "https" else {
            throw PlainError("Invalid HTTPS address.")
        }
        return url
    }

    private func checkStatus(_ response: URLResponse, _ data: Data, fallback: String) throws {
        guard let http = response as? HTTPURLResponse else { throw PlainError(fallback) }
        guard (200..<300).contains(http.statusCode) else {
            throw PlainError(Self.extractError(data, fallback: "\(fallback) (\(http.statusCode))"))
        }
    }

    private static func extractError(_ data: Data, fallback: String) -> String {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return fallback }
        if let err = obj["error"] as? [String: Any], let msg = err["message"] as? String, !msg.isEmpty {
            return String(msg.prefix(220))
        }
        if let msg = obj["message"] as? String, !msg.isEmpty { return String(msg.prefix(220)) }
        if let err = obj["error"] as? String, !err.isEmpty { return String(err.prefix(220)) }
        return fallback
    }

    private static func extractNonStreamingReply(providerId: String, data: Data) -> String {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return "" }
        switch providerId {
        case "anthropic":
            let blocks = obj["content"] as? [[String: Any]] ?? []
            return blocks.compactMap { $0["text"] as? String }.joined()
        case "google":
            let candidates = obj["candidates"] as? [[String: Any]] ?? []
            let content = candidates.first?["content"] as? [String: Any]
            let parts = content?["parts"] as? [[String: Any]] ?? []
            return parts.compactMap { $0["text"] as? String }.joined()
        default:
            let choices = obj["choices"] as? [[String: Any]] ?? []
            let msg = choices.first?["message"] as? [String: Any]
            return msg?["content"] as? String ?? ""
        }
    }

    public static func parseSseDelta(providerId: String, jsonLine: String) -> String? {
        guard let data = jsonLine.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        switch providerId {
        case "anthropic":
            guard (obj["type"] as? String) == "content_block_delta",
                  let delta = obj["delta"] as? [String: Any]
            else { return nil }
            return delta["text"] as? String
        case "google":
            let candidates = obj["candidates"] as? [[String: Any]] ?? []
            let content = candidates.first?["content"] as? [String: Any]
            let parts = content?["parts"] as? [[String: Any]] ?? []
            let joined = parts.compactMap { $0["text"] as? String }.joined()
            return joined.isEmpty ? nil : joined
        default:
            let choices = obj["choices"] as? [[String: Any]] ?? []
            if let delta = choices.first?["delta"] as? [String: Any], let text = delta["content"] as? String {
                return text
            }
            if let msg = choices.first?["message"] as? [String: Any], let text = msg["content"] as? String {
                return text
            }
            return nil
        }
    }

    public static func parseLicenceClaims(_ token: String) -> ParsedLicenceClaims? {
        let parts = token.split(separator: ".")
        guard parts.count == 3, parts[0] == "teyrin1" else { return nil }
        var b64 = String(parts[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64.append("=") }
        guard let data = Data(base64Encoded: b64),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let subId = obj["subscriptionId"] as? String,
              let devId = obj["deviceId"] as? String,
              let plan = obj["plan"] as? String,
              let paidThrough = (obj["paidThrough"] as? NSNumber)?.int64Value,
              let expiresAt = (obj["expiresAt"] as? NSNumber)?.int64Value
        else { return nil }
        return ParsedLicenceClaims(
            subscriptionId: subId,
            deviceId: devId,
            plan: plan,
            paidThrough: paidThrough,
            expiresAt: expiresAt
        )
    }

    public static func planDisplayName(_ planId: String?) -> String {
        switch planId {
        case "cloud_sync": "Cloud Sync"
        case "professional": "Plus"
        case "pro": "Pro"
        case "business": "Business"
        default: "Teyrin Plan"
        }
    }

    public static func buildAvailableDirectModels(
        planId: String?,
        hasPaidLicence: Bool,
        hasFreePass: Bool,
        configuredProviders: Set<String>
    ) -> [ModelOption] {
        var out: [ModelOption] = []
        if hasPaidLicence, ["professional", "pro", "business"].contains(planId ?? "") {
            out.append(makeModel("teyrin", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "Teyrin Plan"))
            out.append(makeModel("teyrin", "glm-5.3", "GLM 5.3", "Teyrin Plan"))
            out.append(makeModel("teyrin", "kimi-k3.1-pro", "Kimi K3.1 Pro", "Teyrin Plan"))
        }
        if hasPaidLicence || hasFreePass {
            out.append(makeModel("teyrin", "nemotron-3.5-lightning-free", "Nemotron 3.5 Lightning (Free)", "Teyrin Free"))
        }
        if configuredProviders.contains("anthropic") {
            out.append(makeModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5", "Anthropic"))
            out.append(makeModel("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5", "Anthropic"))
        }
        if configuredProviders.contains("openai") {
            out.append(makeModel("openai", "gpt-5.2", "GPT-5.2", "OpenAI"))
            out.append(makeModel("openai", "gpt-5-mini", "GPT-5 Mini", "OpenAI"))
        }
        if configuredProviders.contains("mistral") {
            out.append(makeModel("mistral", "mistral-5-flash-latest", "Mistral 5 Flash", "Mistral AI"))
            out.append(makeModel("mistral", "mistral-5-nano-latest", "Mistral 5 Nano", "Mistral AI"))
            out.append(makeModel("mistral", "mistral-large-latest", "Mistral Large", "Mistral AI"))
        }
        if configuredProviders.contains("deepseek") {
            out.append(makeModel("deepseek", "deepseek-chat", "DeepSeek Chat", "DeepSeek"))
            out.append(makeModel("deepseek", "deepseek-reasoner", "DeepSeek Reasoner", "DeepSeek"))
        }
        if configuredProviders.contains("google") {
            out.append(makeModel("google", "gemini-2.5-flash", "Gemini 2.5 Flash", "Google Gemini"))
            out.append(makeModel("google", "gemini-2.5-pro", "Gemini 2.5 Pro", "Google Gemini"))
        }
        if configuredProviders.contains("openrouter") {
            out.append(makeModel("openrouter", "anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5 (OpenRouter)", "OpenRouter"))
            out.append(makeModel("openrouter", "openai/gpt-5-mini", "GPT-5 Mini (OpenRouter)", "OpenRouter"))
            out.append(makeModel("openrouter", "google/gemini-2.5-flash", "Gemini 2.5 Flash (OpenRouter)", "OpenRouter"))
        }
        return out
    }

    public static func parseDirectModelValue(_ value: String) -> (providerId: String, modelId: String)? {
        guard value.hasPrefix(directModelPrefix) else { return nil }
        let rest = value.dropFirst(directModelPrefix.count)
        guard let idx = rest.firstIndex(of: ":") else { return nil }
        let provider = String(rest[..<idx])
        let model = String(rest[rest.index(after: idx)...])
        guard !provider.isEmpty, !model.isEmpty else { return nil }
        return (provider, model)
    }

    public static func directRouteCapabilities(providerId: String, modelId: String) -> DirectRouteCapabilities {
        DirectRouteCapabilities(supportsText: true, supportsImages: false, supportsDocuments: false)
    }

    public static func providerDisplayName(_ providerId: String) -> String {
        if providerId == "teyrin" { return "Teyrin Cloud" }
        return supportedMobileByokProviders.first(where: { $0.id == providerId })?.label
            ?? providerId.capitalized
    }

    private static func makeModel(_ providerId: String, _ modelId: String, _ label: String, _ providerLabel: String) -> ModelOption {
        ModelOption(
            value: "\(directModelPrefix)\(providerId):\(modelId)",
            routeId: "direct:\(providerId)",
            modelId: modelId,
            label: label,
            provider: providerLabel,
            local: false
        )
    }

    private struct FreePassPayload: Decodable { let freePass: String }
    private struct LicencePayload: Decodable { let licence: String }
}
