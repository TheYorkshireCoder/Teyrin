import Foundation

public struct DirectImageAttachment: Codable, Equatable, Sendable {
    public let mimeType: String
    public let dataBase64: String
    public let fileName: String

    public init(mimeType: String = "image/jpeg", dataBase64: String, fileName: String = "image.jpg") {
        self.mimeType = mimeType
        self.dataBase64 = dataBase64
        self.fileName = fileName
    }
}

public struct DirectToolCall: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let argumentsJson: String

    public init(id: String, name: String, argumentsJson: String) {
        self.id = id
        self.name = name
        self.argumentsJson = argumentsJson
    }

    public func decodedArguments() -> [String: JSONValue] {
        guard let data = argumentsJson.data(using: .utf8),
              let dict = try? JSONDecoder().decode([String: JSONValue].self, from: data)
        else { return [:] }
        return dict
    }
}

public struct DirectToolDefinition: Equatable, Sendable {
    public let name: String
    public let description: String
    public let parametersSchema: [String: JSONValue]

    public init(name: String, description: String, parametersSchema: [String: JSONValue]) {
        self.name = name
        self.description = description
        self.parametersSchema = parametersSchema
    }
}

public struct DirectChatTurn: Codable, Equatable, Sendable {
    public let role: String
    public let content: String
    public let images: [DirectImageAttachment]
    public let toolCalls: [DirectToolCall]
    public let toolCallId: String?
    public let toolName: String?

    public init(
        role: String,
        content: String,
        images: [DirectImageAttachment] = [],
        toolCalls: [DirectToolCall] = [],
        toolCallId: String? = nil,
        toolName: String? = nil
    ) {
        self.role = role
        self.content = content
        self.images = images
        self.toolCalls = toolCalls
        self.toolCallId = toolCallId
        self.toolName = toolName
    }
}

public struct DirectModelStepResult: Equatable, Sendable {
    public let text: String
    public let toolCalls: [DirectToolCall]

    public init(text: String, toolCalls: [DirectToolCall] = []) {
        self.text = text
        self.toolCalls = toolCalls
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

public struct CloudSearchResultItem: Codable, Equatable, Sendable {
    public let title: String
    public let url: String
    public let snippet: String
    public let publishedAt: String?

    public init(title: String, url: String, snippet: String, publishedAt: String? = nil) {
        self.title = title
        self.url = url
        self.snippet = snippet
        self.publishedAt = publishedAt
    }
}

public struct CloudSearchImageItem: Codable, Equatable, Sendable {
    public let url: String
    public let alt: String
    public let sourceTitle: String?
    public let sourceUrl: String?
    public let attribution: String?

    public init(url: String, alt: String = "Photo", sourceTitle: String? = nil, sourceUrl: String? = nil, attribution: String? = nil) {
        self.url = url
        self.alt = alt
        self.sourceTitle = sourceTitle
        self.sourceUrl = sourceUrl
        self.attribution = attribution
    }
}

public struct CloudWebSearchResult: Codable, Equatable, Sendable {
    public let provider: String
    public let results: [CloudSearchResultItem]
    public let images: [CloudSearchImageItem]

    public init(provider: String = "brave", results: [CloudSearchResultItem] = [], images: [CloudSearchImageItem] = []) {
        self.provider = provider
        self.results = results
        self.images = images
    }
}

public struct CloudPageFetchResult: Codable, Equatable, Sendable {
    public let url: String
    public let finalUrl: String
    public let title: String
    public let text: String
    public let untrustedData: Bool

    public init(url: String, finalUrl: String, title: String, text: String, untrustedData: Bool = true) {
        self.url = url
        self.finalUrl = finalUrl
        self.title = title
        self.text = text
        self.untrustedData = untrustedData
    }
}

public struct IssuedActivationCode: Equatable, Sendable {
    public let code: String
    public let expiresAt: Int64

    public init(code: String, expiresAt: Int64) {
        self.code = code
        self.expiresAt = expiresAt
    }
}

public struct StorePurchaseVerificationResult: Equatable, Sendable {
    public let licence: String
    public let planId: String
    public let planName: String
    public let paidThrough: Int64
    public let productId: String?

    public init(licence: String, planId: String, planName: String, paidThrough: Int64, productId: String? = nil) {
        self.licence = licence
        self.planId = planId
        self.planName = planName
        self.paidThrough = paidThrough
        self.productId = productId
    }
}

public struct MobileWeatherSlot: Equatable, Sendable {
    public let time: String
    public let tempC: Int
    public let rainPct: Int
    public let icon: String
    public let windKmh: Int?

    public init(time: String, tempC: Int, rainPct: Int, icon: String, windKmh: Int? = nil) {
        self.time = time
        self.tempC = tempC
        self.rainPct = rainPct
        self.icon = icon
        self.windKmh = windKmh
    }
}

public struct MobileWeatherForecast: Equatable, Sendable {
    public let location: String
    public let dateLabel: String
    public let tempRangeC: String
    public let summary: String
    public let windSummary: String?
    public let bestWindow: String?
    public let hourly: [MobileWeatherSlot]
    public let sourceUrl: String

    public init(
        location: String,
        dateLabel: String,
        tempRangeC: String,
        summary: String,
        windSummary: String? = nil,
        bestWindow: String? = nil,
        hourly: [MobileWeatherSlot],
        sourceUrl: String = "https://open-meteo.com"
    ) {
        self.location = location
        self.dateLabel = dateLabel
        self.tempRangeC = tempRangeC
        self.summary = summary
        self.windSummary = windSummary
        self.bestWindow = bestWindow
        self.hourly = hourly
        self.sourceUrl = sourceUrl
    }
}

public struct GeneratedImageResult: Codable, Equatable, Sendable {
    public let id: String
    public let model: String
    public let mimeType: String
    public let imageBase64: String
    public let width: Int
    public let height: Int
    public let costMicroUsd: Int

    public init(
        id: String,
        model: String,
        mimeType: String,
        imageBase64: String,
        width: Int,
        height: Int,
        costMicroUsd: Int = 0
    ) {
        self.id = id
        self.model = model
        self.mimeType = mimeType
        self.imageBase64 = imageBase64
        self.width = width
        self.height = height
        self.costMicroUsd = costMicroUsd
    }
}

public protocol DirectAiGateway: Sendable {
    func requestFreePass(billingUrl: String, deviceId: String) async throws -> String
    func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String
    func renewPlan(billingUrl: String, licence: String) async throws -> String
    /// Models OpenRouter serves free today. The list changes often, so it is not kept in the app.
    func fetchOpenRouterFreeModels() async throws -> [ModelOption]
    func streamReply(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
        onDelta: @escaping @Sendable (String) async -> Void
    ) async throws -> String
    func streamChatStep(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        tools: [DirectToolDefinition],
        billingUrl: String,
        authToken: String,
        onDelta: @escaping @Sendable (String) async -> Void
    ) async throws -> DirectModelStepResult
    func searchWeb(
        billingUrl: String,
        authToken: String,
        query: String,
        maxResults: Int,
        includeImages: Bool
    ) async throws -> CloudWebSearchResult
    func fetchPublicPage(
        billingUrl: String,
        authToken: String,
        url: String,
        maxChars: Int
    ) async throws -> CloudPageFetchResult
    func fetchOpenMeteoWeather(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Bool
    ) async -> MobileWeatherForecast?
    /// `homeCountry` settles which town is meant when several share a name.
    func fetchOpenMeteoWeather(
        locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool, homeCountry: String?
    ) async -> MobileWeatherForecast?
    func fetchWikimediaPlacePhotos(subject: String) async -> [CloudSearchImageItem]
    func fetchWikimediaGeneralPhoto(subject: String) async -> CloudSearchImageItem?
    func issueDesktopActivationCode(billingUrl: String, licence: String) async throws -> IssuedActivationCode
    func issueStoreDeviceTransferCode(billingUrl: String, licence: String) async throws -> IssuedStoreTransferCode
    func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool
    ) async throws -> StorePurchaseVerificationResult
    func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?
    ) async throws -> StorePurchaseVerificationResult
    func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Bool
    ) async throws -> StorePurchaseVerificationResult
    func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool
    ) async throws -> StorePurchaseVerificationResult
    func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?
    ) async throws -> StorePurchaseVerificationResult
    func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Bool
    ) async throws -> StorePurchaseVerificationResult
    func updateAppleConsumptionConsent(
        billingUrl: String,
        licence: String,
        consent: Bool
    ) async throws -> Bool
    func generateImage(
        billingUrl: String,
        authToken: String,
        prompt: String,
        aspectRatio: String,
        model: String
    ) async throws -> GeneratedImageResult
    func synthesizeSpeech(
        billingUrl: String,
        authToken: String,
        text: String,
        voice: String,
        format: String
    ) async throws -> Data
}

public extension DirectAiGateway {
    func fetchOpenRouterFreeModels() async throws -> [ModelOption] { [] }

    func streamChatStep(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        tools: [DirectToolDefinition],
        billingUrl: String,
        authToken: String,
        onDelta: @escaping @Sendable (String) async -> Void
    ) async throws -> DirectModelStepResult {
        let reply = try await streamReply(
            providerId: providerId,
            modelId: modelId,
            messages: messages,
            systemPrompt: systemPrompt,
            billingUrl: billingUrl,
            authToken: authToken,
            onDelta: onDelta
        )
        return DirectModelStepResult(text: reply, toolCalls: [])
    }

    func searchWeb(
        billingUrl: String,
        authToken: String,
        query: String,
        maxResults: Int = 5,
        includeImages: Bool = false
    ) async throws -> CloudWebSearchResult {
        CloudWebSearchResult()
    }

    func fetchPublicPage(
        billingUrl: String,
        authToken: String,
        url: String,
        maxChars: Int = 6_000
    ) async throws -> CloudPageFetchResult {
        throw PlainError("Public web fetch is unavailable.")
    }

    func fetchOpenMeteoWeather(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Bool
    ) async -> MobileWeatherForecast? {
        nil
    }

    func fetchOpenMeteoWeather(
        locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool, homeCountry: String?
    ) async -> MobileWeatherForecast? {
        await fetchOpenMeteoWeather(locationQuery: locationQuery, approxLat: approxLat, approxLon: approxLon, tomorrow: tomorrow)
    }

    func fetchWikimediaPlacePhotos(subject: String) async -> [CloudSearchImageItem] {
        []
    }

    func fetchWikimediaGeneralPhoto(subject: String) async -> CloudSearchImageItem? {
        await fetchWikimediaPlacePhotos(subject: subject).first
    }

    func issueDesktopActivationCode(billingUrl: String, licence: String) async throws -> IssuedActivationCode {
        throw PlainError("Desktop activation code issuance is unavailable.")
    }

    func issueStoreDeviceTransferCode(billingUrl: String, licence: String) async throws -> IssuedStoreTransferCode {
        throw PlainError("Device transfer code issuance is unavailable.")
    }

    func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool
    ) async throws -> StorePurchaseVerificationResult {
        throw PlainError("App Store purchase verification is unavailable.")
    }

    func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?
    ) async throws -> StorePurchaseVerificationResult {
        try await verifyApplePurchase(
            billingUrl: billingUrl,
            signedTransactionInfo: signedTransactionInfo,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent
        )
    }

    func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Bool
    ) async throws -> StorePurchaseVerificationResult {
        try await verifyApplePurchase(
            billingUrl: billingUrl,
            signedTransactionInfo: signedTransactionInfo,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent,
            appAccountToken: appAccountToken,
            accountSecret: accountSecret,
            transferCode: transferCode
        )
    }

    func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool
    ) async throws -> StorePurchaseVerificationResult {
        throw PlainError("App Store restore is unavailable.")
    }

    func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?
    ) async throws -> StorePurchaseVerificationResult {
        try await restoreApplePurchases(
            billingUrl: billingUrl,
            signedTransactions: signedTransactions,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent
        )
    }

    func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Bool
    ) async throws -> StorePurchaseVerificationResult {
        try await restoreApplePurchases(
            billingUrl: billingUrl,
            signedTransactions: signedTransactions,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent,
            appAccountToken: appAccountToken,
            accountSecret: accountSecret,
            transferCode: transferCode
        )
    }

    func updateAppleConsumptionConsent(
        billingUrl: String,
        licence: String,
        consent: Bool
    ) async throws -> Bool {
        throw PlainError("Apple consumption consent sync is unavailable.")
    }

    func generateImage(
        billingUrl: String,
        authToken: String,
        prompt: String,
        aspectRatio: String = "1:1",
        model: String = "flux-schnell"
    ) async throws -> GeneratedImageResult {
        throw PlainError("Image generation is unavailable.")
    }

    func synthesizeSpeech(
        billingUrl: String,
        authToken: String,
        text: String,
        voice: String = "bf_emma",
        format: String = "mp3"
    ) async throws -> Data {
        throw PlainError("Natural voice is unavailable.")
    }
}

/// Accumulates streamed text deltas and tool calls across OpenAI/Teyrin,
/// Anthropic, and Google Gemini SSE chunks.
public struct DirectSseStepAccumulator: Sendable {
    private struct PartialToolCall: Sendable {
        var id: String
        var name: String
        var argumentsJson: String
    }

    private var fullText = ""
    private var indexedCalls: [Int: PartialToolCall] = [:]
    private var orderedCalls: [DirectToolCall] = []
    private var geminiCounter = 0

    public init() {}

    @discardableResult
    public mutating func ingest(providerId: String, jsonLine: String) -> String? {
        guard let data = jsonLine.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }

        switch providerId {
        case "anthropic":
            let eventType = obj["type"] as? String
            if eventType == "content_block_start",
               let index = (obj["index"] as? NSNumber)?.intValue,
               let block = obj["content_block"] as? [String: Any],
               (block["type"] as? String) == "tool_use"
            {
                let id = (block["id"] as? String) ?? "toolu_\(index)"
                let name = (block["name"] as? String) ?? ""
                var initialArgs = ""
                if let inputDict = block["input"] as? [String: Any], !inputDict.isEmpty,
                   let serialized = try? JSONSerialization.data(withJSONObject: inputDict),
                   let str = String(data: serialized, encoding: .utf8)
                {
                    initialArgs = str
                }
                indexedCalls[index] = PartialToolCall(id: id, name: name, argumentsJson: initialArgs)
                return nil
            }
            if eventType == "content_block_delta",
               let delta = obj["delta"] as? [String: Any]
            {
                let deltaType = delta["type"] as? String
                if deltaType == "text_delta" || delta["text"] is String,
                   let text = delta["text"] as? String, !text.isEmpty
                {
                    fullText += text
                    return text
                }
                if deltaType == "input_json_delta",
                   let index = (obj["index"] as? NSNumber)?.intValue,
                   let partial = delta["partial_json"] as? String
                {
                    var current = indexedCalls[index] ?? PartialToolCall(id: "toolu_\(index)", name: "", argumentsJson: "")
                    current.argumentsJson += partial
                    indexedCalls[index] = current
                }
            }
            return nil

        case "google":
            let candidates = obj["candidates"] as? [[String: Any]] ?? []
            let content = candidates.first?["content"] as? [String: Any]
            let parts = content?["parts"] as? [[String: Any]] ?? []
            var deltaText = ""
            for part in parts {
                if let text = part["text"] as? String, !text.isEmpty {
                    deltaText += text
                }
                if let fn = part["functionCall"] as? [String: Any],
                   let name = fn["name"] as? String, !name.isEmpty
                {
                    geminiCounter += 1
                    let argsObj = fn["args"] as? [String: Any] ?? [:]
                    let argsJson: String
                    if let d = try? JSONSerialization.data(withJSONObject: argsObj, options: [.sortedKeys]),
                       let s = String(data: d, encoding: .utf8)
                    {
                        argsJson = s
                    } else {
                        argsJson = "{}"
                    }
                    orderedCalls.append(DirectToolCall(
                        id: "gemini_call_\(geminiCounter)",
                        name: name,
                        argumentsJson: argsJson
                    ))
                }
            }
            if !deltaText.isEmpty {
                fullText += deltaText
                return deltaText
            }
            return nil

        default:
            let choices = obj["choices"] as? [[String: Any]] ?? []
            guard let first = choices.first else { return nil }
            var deltaText: String? = nil
            if let delta = first["delta"] as? [String: Any] {
                if let text = delta["content"] as? String, !text.isEmpty {
                    fullText += text
                    deltaText = text
                }
                if let toolCalls = delta["tool_calls"] as? [[String: Any]] {
                    for tc in toolCalls {
                        let idx = (tc["index"] as? NSNumber)?.intValue ?? indexedCalls.count
                        var current = indexedCalls[idx] ?? PartialToolCall(id: "call_\(idx)", name: "", argumentsJson: "")
                        if let id = tc["id"] as? String, !id.isEmpty { current.id = id }
                        if let fn = tc["function"] as? [String: Any] {
                            if let name = fn["name"] as? String, !name.isEmpty { current.name += name }
                            if let args = fn["arguments"] as? String { current.argumentsJson += args }
                        }
                        indexedCalls[idx] = current
                    }
                }
            } else if let msg = first["message"] as? [String: Any] {
                if let text = msg["content"] as? String, !text.isEmpty {
                    fullText += text
                    deltaText = text
                }
                if let toolCalls = msg["tool_calls"] as? [[String: Any]] {
                    for (offset, tc) in toolCalls.enumerated() {
                        let id = (tc["id"] as? String) ?? "call_\(offset)"
                        let fn = tc["function"] as? [String: Any]
                        let name = (fn?["name"] as? String) ?? ""
                        let args = (fn?["arguments"] as? String) ?? "{}"
                        if !name.isEmpty {
                            orderedCalls.append(DirectToolCall(id: id, name: name, argumentsJson: args))
                        }
                    }
                }
            }
            return deltaText
        }
    }

    public func finalize() -> DirectModelStepResult {
        var calls = orderedCalls
        for idx in indexedCalls.keys.sorted() {
            guard let entry = indexedCalls[idx], !entry.name.isEmpty else { continue }
            let cleanArgs = entry.argumentsJson.trimmingCharacters(in: .whitespacesAndNewlines)
            calls.append(DirectToolCall(
                id: entry.id,
                name: entry.name,
                argumentsJson: cleanArgs.isEmpty ? "{}" : cleanArgs
            ))
        }
        return DirectModelStepResult(
            text: fullText.trimmingCharacters(in: .whitespacesAndNewlines),
            toolCalls: calls
        )
    }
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

    /// OpenRouter's public list: no key or other detail is sent.
    public func fetchOpenRouterFreeModels() async throws -> [ModelOption] {
        let url = try makeURL("https://openrouter.ai/api/v1/models")
        let (data, response) = try await session.data(for: URLRequest(url: url))
        try checkStatus(response, data, fallback: "OpenRouter's model list is unavailable.")
        return try Self.parseOpenRouterFreeModels(data)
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

    public func searchWeb(
        billingUrl: String,
        authToken: String,
        query: String,
        maxResults: Int = 5,
        includeImages: Bool = false
    ) async throws -> CloudWebSearchResult {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/search")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "query": String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500)),
            "maxResults": max(1, min(8, maxResults)),
            "includeImages": includeImages,
        ])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Cloud web search failed.")
        return try JSONDecoder().decode(CloudWebSearchResult.self, from: data)
    }

    public func fetchPublicPage(
        billingUrl: String,
        authToken: String,
        url targetUrl: String,
        maxChars: Int = 6_000
    ) async throws -> CloudPageFetchResult {
        let endpoint = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/fetch")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "url": targetUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            "maxChars": max(500, min(12_000, maxChars)),
        ])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Could not fetch web page.")
        return try JSONDecoder().decode(CloudPageFetchResult.self, from: data)
    }

    public func fetchOpenMeteoWeather(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Bool
    ) async -> MobileWeatherForecast? {
        await fetchOpenMeteoWeather(
            locationQuery: locationQuery, approxLat: approxLat, approxLon: approxLon, tomorrow: tomorrow, homeCountry: nil
        )
    }

    public func fetchOpenMeteoWeather(
        locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool, homeCountry: String?
    ) async -> MobileWeatherForecast? {
        var lat = approxLat
        var lon = approxLon
        var resolvedName = locationQuery?.trimmingCharacters(in: .whitespacesAndNewlines)
        if resolvedName?.isEmpty == true { resolvedName = nil }
        if let query = resolvedName, !query.isEmpty {
            // Try full query first, then comma-separated sub-parts (e.g. "Gibside, Consett, UK" -> "Gibside", "Consett")
            let area = TownChoice.area(query, home: homeCountry)
            var candidates: [String] = [area?.town, query].compactMap(\.self)
            let commaParts = query.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { $0.count >= 2 }
            for part in commaParts where !candidates.contains(part) {
                candidates.append(part)
            }
            for candidate in candidates {
                let encoded = candidate.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? candidate
                if let geoUrl = URL(string: "https://geocoding-api.open-meteo.com/v1/search?name=\(encoded)&count=10&language=en&format=json"),
                   let (data, res) = try? await session.data(from: geoUrl),
                   let http = res as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let results = obj["results"] as? [[String: Any]],
                   let first = TownChoice.best(results, said: candidate == area?.town ? "\(candidate), UK" : query, home: homeCountry),
                   let gLat = (first["latitude"] as? NSNumber)?.doubleValue,
                   let gLon = (first["longitude"] as? NSNumber)?.doubleValue
                {
                    lat = gLat
                    lon = gLon
                    let parts = [first["name"] as? String, first["country"] as? String].compactMap { $0 }.filter { !$0.isEmpty }
                    if !parts.isEmpty { resolvedName = parts.joined(separator: ", ") }
                    if let area, candidate == area.town { resolvedName = area.name }
                    break
                }
            }
        }
        guard let finalLat = lat, let finalLon = lon else { return nil }
        let label = resolvedName ?? "Your area"
        let urlStr = "https://api.open-meteo.com/v1/forecast?latitude=\(finalLat)&longitude=\(finalLon)&hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m&forecast_days=2&timezone=auto"
        guard let url = URL(string: urlStr),
              let (data, res) = try? await session.data(from: url),
              let http = res as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let hourly = root["hourly"] as? [String: Any],
              let times = hourly["time"] as? [String],
              let temps = hourly["temperature_2m"] as? [NSNumber]
        else { return nil }
        let rains = hourly["precipitation_probability"] as? [NSNumber] ?? []
        let codes = hourly["weather_code"] as? [NSNumber] ?? []
        let winds = hourly["wind_speed_10m"] as? [NSNumber] ?? []
        let offset = tomorrow ? 24 : 0
        let sampleHours = [9, 11, 13, 15, 17]
        var slots: [MobileWeatherSlot] = []
        for h in sampleHours {
            let idx = offset + h
            guard idx < times.count, idx < temps.count else { continue }
            let tempC = Int(temps[idx].doubleValue.rounded())
            let rainPct = idx < rains.count ? max(0, min(100, Int(rains[idx].doubleValue.rounded()))) : 0
            let code = idx < codes.count ? codes[idx].intValue : 2
            let wind = idx < winds.count ? Int(winds[idx].doubleValue.rounded()) : nil
            slots.append(MobileWeatherSlot(
                time: String(format: "%02d:00", h),
                tempC: tempC,
                rainPct: rainPct,
                icon: MobileCloudResearch.openMeteoIcon(code, rainPct: rainPct),
                windKmh: wind
            ))
        }
        guard !slots.isEmpty else { return nil }
        let minT = slots.map(\.tempC).min() ?? 0
        let maxT = slots.map(\.tempC).max() ?? 0
        let maxRain = slots.map(\.rainPct).max() ?? 0
        let maxWind = slots.compactMap(\.windKmh).max()
        let summary: String
        if maxRain >= 60 { summary = "Showers likely during the day" }
        else if maxRain >= 30 { summary = "Cloudy with a chance of light rain" }
        else if maxRain >= 20 { summary = "Cloudy · up to \(maxRain)% rain chance" }
        else if maxRain > 0 { summary = "Mostly dry · up to \(maxRain)% rain chance" }
        else if slots.allSatisfy({ $0.icon == "sun" }) { summary = "Mostly dry · sunny" }
        else { summary = "Mostly dry · partly cloudy" }
        let drySlots = slots.filter { $0.rainPct <= 25 }
        let bestWindow = drySlots.count >= 2 ? "\(drySlots.first!.time)–\(drySlots.last!.time)" : nil
        return MobileWeatherForecast(
            location: label,
            dateLabel: tomorrow ? "Tomorrow" : "Today",
            tempRangeC: minT == maxT ? "\(minT)°C" : "\(minT)–\(maxT)°C",
            summary: summary,
            windSummary: maxWind.map { "Wind up to \($0) km/h" },
            bestWindow: bestWindow,
            hourly: slots
        )
    }

    /// Best-effort bounded Wikimedia / Wikipedia place photograph lookup for a
    /// confirmed public landmark or attraction. Returns ONLY validated HTTPS
    /// `upload.wikimedia.org` / `thumb.wikimedia.org` URLs (NEVER embeds base64 `data:image`).
    public func fetchWikimediaPlacePhotos(subject: String) async -> [CloudSearchImageItem] {
        let cleanSubject = String(subject.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        guard MobileCloudResearch.isSafeForPlaceImages(query: cleanSubject) else { return [] }

        let blockedExtPattern = #"\.(?:svg|ogg|ogv|webm|pdf|tif|tiff)$"#
        let nonPhotoPattern = #"\b(?:map|locator|flag|coat[_ ]of[_ ]arms|logo|icon|emblem|crest|seal|diagram|chart|plan|route|blank|stub|commons-logo|wiki|portrait|signature|badge|symbol|os[_ ]map|geograph[_ ]grid)\b"#
        let bioPattern = #"\b(?:born\s+\d{4}|politician|actor|actress|singer|songwriter|musician|footballer|cricketer|rugby|athlete|author|novelist|poet|journalist|presenter|broadcaster|businessperson|entrepreneur|comedian|scientist|professor|bishop|lawyer|judge|artist|painter|sculptor|composer|director|playwright|historian)\b"#
        let placeDescPattern = #"\b(?:estate|house|hall|manor|castle|museum|park|garden|woodland|abbey|cathedral|palace|ruins|landmark|attraction|village|town|city|beach|coast|forest|reserve|valley|gorge|waterfall|island|hill|mountain|lake|reservoir|property|trust|heritage|site|monument|bridge|pier|zoo|aquarium|farm)\b"#

        func wikiGet(_ params: [String: String]) async -> [String: Any]? {
            guard var comps = URLComponents(string: "https://en.wikipedia.org/w/api.php") else { return nil }
            comps.queryItems = params.map { URLQueryItem(name: $0.key, value: $0.value) }
            guard let url = comps.url else { return nil }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.timeoutInterval = 2.6
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue("TeyrinIOS/1.0 (https://teyrin.app)", forHTTPHeaderField: "User-Agent")
            guard let (data, res) = try? await session.data(for: req),
                  let http = res as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return nil }
            return obj
        }

        func normalizeWikimediaUrl(_ raw: String?) -> String? {
            guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  var comps = URLComponents(string: raw),
                  comps.scheme?.lowercased() == "https",
                  let host = comps.host?.lowercased(),
                  host == "upload.wikimedia.org" || host == "thumb.wikimedia.org"
            else { return nil }
            comps.query = nil
            comps.fragment = nil
            guard let out = comps.string,
                  out.range(of: blockedExtPattern, options: [.regularExpression, .caseInsensitive]) == nil
            else { return nil }
            return out
        }

        // 1. Find canonical English Wikipedia article for the exact place name (retry once on transient miss).
        var searchObj = await wikiGet([
            "action": "query",
            "list": "search",
            "srsearch": cleanSubject,
            "srlimit": "3",
            "format": "json",
        ])
        if searchObj == nil {
            searchObj = await wikiGet([
                "action": "query",
                "list": "search",
                "srsearch": cleanSubject,
                "srlimit": "3",
                "format": "json",
            ])
        }
        guard let searchResults = (searchObj?["query"] as? [String: Any])?["search"] as? [[String: Any]],
              let articleTitle = (searchResults.first?["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !articleTitle.isEmpty
        else { return [] }

        // 2. Fetch lead thumbnail + page images + description.
        guard let imgObj = await wikiGet([
            "action": "query",
            "titles": articleTitle,
            "prop": "pageimages|images|info|description",
            "inprop": "url",
            "pithumbsize": "640",
            "imlimit": "14",
            "format": "json",
        ]),
        let pages = (imgObj["query"] as? [String: Any])?["pages"] as? [String: [String: Any]],
        let page = pages.values.first
        else { return [] }

        if let desc = page["description"] as? String,
           desc.range(of: bioPattern, options: [.regularExpression, .caseInsensitive]) != nil,
           desc.range(of: placeDescPattern, options: [.regularExpression, .caseInsensitive]) == nil
        {
            return []
        }

        let fallbackSlug = articleTitle.replacingOccurrences(of: " ", with: "_")
            .addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? articleTitle
        let articleUrl: String = {
            if let full = page["fullurl"] as? String, full.hasPrefix("https://") {
                return full
            }
            return "https://en.wikipedia.org/wiki/\(fallbackSlug)"
        }()

        var items: [CloudSearchImageItem] = []
        var seen: Set<String> = []
        func appendImage(_ rawUrl: String?, alt: String) {
            guard items.count < 5, let clean = normalizeWikimediaUrl(rawUrl), seen.insert(clean).inserted else { return }
            items.append(CloudSearchImageItem(
                url: clean,
                alt: alt.isEmpty ? articleTitle : alt,
                sourceTitle: articleTitle,
                sourceUrl: articleUrl,
                attribution: "Wikipedia · Wikimedia Commons"
            ))
        }

        if let thumb = (page["thumbnail"] as? [String: Any])?["source"] as? String {
            appendImage(thumb, alt: articleTitle)
        }

        let rawImages = page["images"] as? [[String: Any]] ?? []
        let fileTitles: [String] = rawImages.compactMap { entry in
            guard let t = (entry["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  t.hasPrefix("File:"),
                  t.range(of: blockedExtPattern, options: [.regularExpression, .caseInsensitive]) == nil,
                  t.range(of: nonPhotoPattern, options: [.regularExpression, .caseInsensitive]) == nil
            else { return nil }
            return t
        }.prefix(8).map { $0 }

        if !fileTitles.isEmpty && items.count < 5 {
            if let infoObj = await wikiGet([
                "action": "query",
                "titles": fileTitles.joined(separator: "|"),
                "prop": "imageinfo",
                "iiprop": "url|size|mime",
                "iiurlwidth": "640",
                "format": "json",
            ]),
            let infoPages = (infoObj["query"] as? [String: Any])?["pages"] as? [String: [String: Any]] {
                for filePage in infoPages.values {
                    if items.count >= 5 { break }
                    guard let infoArr = filePage["imageinfo"] as? [[String: Any]],
                          let info = infoArr.first
                    else { continue }
                    let mime = (info["mime"] as? String ?? "").lowercased()
                    guard mime == "image/jpeg" || mime == "image/png" || mime == "image/webp" else { continue }
                    if let w = (info["width"] as? NSNumber)?.intValue,
                       let h = (info["height"] as? NSNumber)?.intValue,
                       (w < 320 || h < 200)
                    {
                        continue
                    }
                    let thumbUrl = (info["thumburl"] as? String) ?? (info["url"] as? String)
                    let rawTitle = (filePage["title"] as? String) ?? articleTitle
                    let cleanAlt = rawTitle
                        .replacingOccurrences(of: #"^File:"#, with: "", options: [.regularExpression, .caseInsensitive])
                        .replacingOccurrences(of: #"\.[a-z0-9]+$"#, with: "", options: [.regularExpression, .caseInsensitive])
                        .replacingOccurrences(of: #"[_-]+"#, with: " ", options: .regularExpression)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    appendImage(thumbUrl, alt: cleanAlt.isEmpty ? articleTitle : cleanAlt)
                }
            }
        }

        return items
    }

    /// Resolves a real, attributed public photograph for any generic everyday subject
    /// (Wikipedia first, then Wikimedia Commons file search), bounded within 1.5s.
    public func fetchWikimediaGeneralPhoto(subject: String) async -> CloudSearchImageItem? {
        let cleanSubject = String(subject.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines).prefix(60))
        guard cleanSubject.count >= 2 else { return nil }
        if let first = await fetchWikimediaPlacePhotos(subject: cleanSubject).first {
            return first
        }
        guard var comps = URLComponents(string: "https://commons.wikimedia.org/w/api.php") else { return nil }
        comps.queryItems = [
            URLQueryItem(name: "action", value: "query"),
            URLQueryItem(name: "generator", value: "search"),
            URLQueryItem(name: "gsrnamespace", value: "6"),
            URLQueryItem(name: "gsrsearch", value: cleanSubject),
            URLQueryItem(name: "gsrlimit", value: "6"),
            URLQueryItem(name: "prop", value: "imageinfo"),
            URLQueryItem(name: "iiprop", value: "url|size|mime"),
            URLQueryItem(name: "iiurlwidth", value: "500"),
            URLQueryItem(name: "format", value: "json"),
        ]
        guard let url = comps.url else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 1.5
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("TeyrinIOS/1.0 (https://teyrin.app)", forHTTPHeaderField: "User-Agent")
        guard let (data, res) = try? await session.data(for: req),
              let http = res as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let pages = (obj["query"] as? [String: Any])?["pages"] as? [String: [String: Any]]
        else { return nil }
        let blockedExtPattern = #"\.(?:svg|ogg|ogv|webm|pdf|tif|tiff)$"#
        let nonPhotoPattern = #"\b(?:map|locator|flag|coat[_ ]of[_ ]arms|logo|icon|emblem|crest|seal|diagram|chart|plan|route|blank|stub|commons-logo|wiki|portrait|signature|badge|symbol|os[_ ]map|geograph[_ ]grid)\b"#
        for filePage in pages.values {
            guard let title = (filePage["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  title.hasPrefix("File:"),
                  title.range(of: blockedExtPattern, options: [.regularExpression, .caseInsensitive]) == nil,
                  title.range(of: nonPhotoPattern, options: [.regularExpression, .caseInsensitive]) == nil,
                  let info = (filePage["imageinfo"] as? [[String: Any]])?.first
            else { continue }
            let mime = (info["mime"] as? String ?? "").lowercased()
            guard mime == "image/jpeg" || mime == "image/png" || mime == "image/webp" else { continue }
            if let w = (info["width"] as? NSNumber)?.intValue,
               let h = (info["height"] as? NSNumber)?.intValue,
               (w < 240 || h < 160) {
                continue
            }
            guard let rawUrl = ((info["thumburl"] as? String) ?? (info["url"] as? String))?.trimmingCharacters(in: .whitespacesAndNewlines),
                  var imgComps = URLComponents(string: rawUrl),
                  imgComps.scheme?.lowercased() == "https",
                  let host = imgComps.host?.lowercased(),
                  host == "upload.wikimedia.org" || host == "thumb.wikimedia.org"
            else { continue }
            imgComps.query = nil
            imgComps.fragment = nil
            guard let cleanUrl = imgComps.string else { continue }
            let cleanAlt = title
                .replacingOccurrences(of: #"^File:"#, with: "", options: [.regularExpression, .caseInsensitive])
                .replacingOccurrences(of: #"\.[a-z0-9]+$"#, with: "", options: [.regularExpression, .caseInsensitive])
                .replacingOccurrences(of: #"[_-]+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackSlug = title.replacingOccurrences(of: " ", with: "_")
                .addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? title
            let sourceUrl: String = {
                if let descUrl = info["descriptionurl"] as? String, descUrl.hasPrefix("https://") {
                    return descUrl
                }
                return "https://commons.wikimedia.org/wiki/\(fallbackSlug)"
            }()
            return CloudSearchImageItem(
                url: cleanUrl,
                alt: String((cleanAlt.isEmpty ? cleanSubject : cleanAlt).prefix(160)),
                sourceTitle: String((cleanAlt.isEmpty ? cleanSubject : cleanAlt).prefix(120)),
                sourceUrl: sourceUrl,
                attribution: "Wikimedia Commons"
            )
        }
        return nil
    }

    public func issueDesktopActivationCode(billingUrl: String, licence: String) async throws -> IssuedActivationCode {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/activation-codes")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["licence": licence])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Could not create a desktop activation code.")
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let code = obj?["code"] as? String, !code.isEmpty else {
            throw PlainError("Activation code missing from response.")
        }
        let expiresAt = (obj?["expiresAt"] as? NSNumber)?.int64Value ?? 0
        return IssuedActivationCode(code: code, expiresAt: expiresAt)
    }

    public func issueStoreDeviceTransferCode(billingUrl: String, licence: String) async throws -> IssuedStoreTransferCode {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/store/device-transfer-code")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(licence)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["licence": licence])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Could not create a device transfer code.")
        let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let code = obj?["transferCode"] as? String, !code.isEmpty else {
            throw PlainError("Transfer code missing from response.")
        }
        let expiresAt = (obj?["expiresAt"] as? NSNumber)?.int64Value ?? 0
        return IssuedStoreTransferCode(transferCode: code, expiresAt: expiresAt)
    }

    public func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool
    ) async throws -> StorePurchaseVerificationResult {
        try await verifyApplePurchase(
            billingUrl: billingUrl,
            signedTransactionInfo: signedTransactionInfo,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent,
            appAccountToken: nil,
            accountSecret: nil,
            transferCode: nil
        )
    }

    public func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?
    ) async throws -> StorePurchaseVerificationResult {
        try await verifyApplePurchase(
            billingUrl: billingUrl,
            signedTransactionInfo: signedTransactionInfo,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent,
            appAccountToken: appAccountToken,
            accountSecret: accountSecret,
            transferCode: transferCode,
            reclaimDevice: false
        )
    }

    public func verifyApplePurchase(
        billingUrl: String,
        signedTransactionInfo: String,
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Bool
    ) async throws -> StorePurchaseVerificationResult {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/store/apple/verify")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "signedTransactionInfo": signedTransactionInfo,
            "deviceId": deviceId,
            "deviceName": String(deviceName.prefix(80)),
            "consumptionConsent": consumptionConsent,
        ]
        if let token = appAccountToken?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !token.isEmpty {
            body["appAccountToken"] = token
        }
        if let secret = accountSecret?.trimmingCharacters(in: .whitespacesAndNewlines), !secret.isEmpty {
            body["accountSecret"] = secret
        }
        if let code = transferCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(), !code.isEmpty {
            body["transferCode"] = code
        }
        if reclaimDevice {
            body["reclaimDevice"] = true
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: req)
        try checkStoreStatus(response, data, fallback: "App Store purchase verification failed.")
        return try parseStoreVerificationResponse(data)
    }

    public func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool
    ) async throws -> StorePurchaseVerificationResult {
        try await restoreApplePurchases(
            billingUrl: billingUrl,
            signedTransactions: signedTransactions,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent,
            appAccountToken: nil,
            accountSecret: nil,
            transferCode: nil,
            reclaimDevice: false
        )
    }

    public func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?
    ) async throws -> StorePurchaseVerificationResult {
        try await restoreApplePurchases(
            billingUrl: billingUrl,
            signedTransactions: signedTransactions,
            deviceId: deviceId,
            deviceName: deviceName,
            consumptionConsent: consumptionConsent,
            appAccountToken: appAccountToken,
            accountSecret: accountSecret,
            transferCode: transferCode,
            reclaimDevice: false
        )
    }

    public func restoreApplePurchases(
        billingUrl: String,
        signedTransactions: [String],
        deviceId: String,
        deviceName: String,
        consumptionConsent: Bool,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Bool
    ) async throws -> StorePurchaseVerificationResult {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/store/restore")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "store": "apple",
            "signedTransactions": signedTransactions,
            "deviceId": deviceId,
            "deviceName": String(deviceName.prefix(80)),
            "consumptionConsent": consumptionConsent,
        ]
        if let token = appAccountToken?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !token.isEmpty {
            body["appAccountToken"] = token
        }
        if let secret = accountSecret?.trimmingCharacters(in: .whitespacesAndNewlines), !secret.isEmpty {
            body["accountSecret"] = secret
        }
        if let code = transferCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(), !code.isEmpty {
            body["transferCode"] = code
        }
        if reclaimDevice {
            body["reclaimDevice"] = true
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: req)
        try checkStoreStatus(response, data, fallback: "Could not restore App Store purchases.")
        return try parseStoreVerificationResponse(data)
    }

    private func checkStoreStatus(_ response: URLResponse, _ data: Data, fallback: String) throws {
        guard let http = response as? HTTPURLResponse else {
            throw StoreVerifyErrorResponse(statusCode: 0, message: fallback)
        }
        guard (200..<300).contains(http.statusCode) else {
            let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
            let nestedErr = obj?["error"] as? [String: Any]
            let errorCode = (nestedErr?["code"] as? String) ?? (obj?["error"] as? String)
            let message = Self.extractError(data, fallback: "\(fallback) (\(http.statusCode))")
            let genuineExpired = (obj?["genuineExpired"] as? Bool) ?? false
            let finishTransaction = (obj?["finishTransaction"] as? Bool) ?? false
            let currentActive = (obj?["currentSubscriptionActive"] as? Bool) ?? false
            throw StoreVerifyErrorResponse(
                statusCode: http.statusCode,
                errorCode: errorCode,
                message: message,
                genuineExpired: genuineExpired,
                finishTransaction: finishTransaction,
                currentSubscriptionActive: currentActive
            )
        }
    }

    public func updateAppleConsumptionConsent(
        billingUrl: String,
        licence: String,
        consent: Bool
    ) async throws -> Bool {
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/store/apple/consumption-consent")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "licence": licence,
            "consumptionConsent": consent,
        ])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Could not sync Apple consumption consent.")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PlainError("Invalid consumption consent response from billing server.")
        }
        if let ok = obj["ok"] as? Bool, !ok {
            throw PlainError("Billing server rejected the consumption consent update.")
        }
        guard let confirmed = obj["consumptionConsent"] as? Bool else {
            throw PlainError("Billing server did not confirm the updated consent value.")
        }
        return confirmed
    }

    public static let allowedImageAspectRatios: Set<String> = ["1:1", "4:3", "3:4", "16:9", "9:16"]

    public func generateImage(
        billingUrl: String,
        authToken: String,
        prompt: String,
        aspectRatio: String = "1:1",
        model: String = "flux-schnell"
    ) async throws -> GeneratedImageResult {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw PlainError("Enter a description for the image.")
        }
        let safeAspect = Self.allowedImageAspectRatios.contains(aspectRatio) ? aspectRatio : "1:1"
        let safeModel = model == "flux-dev" ? "flux-dev" : "flux-schnell"
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/images")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "prompt": String(trimmed.prefix(2_000)),
            "aspectRatio": safeAspect,
            "model": safeModel,
        ])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Image generation failed.")
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = obj["id"] as? String, !id.isEmpty,
              let imageBase64 = obj["imageBase64"] as? String, !imageBase64.isEmpty
        else {
            throw PlainError("Image generation returned an incomplete response.")
        }
        let returnedModel = (obj["model"] as? String) ?? safeModel
        let mimeType = (obj["mimeType"] as? String) ?? "image/png"
        let width = (obj["width"] as? NSNumber)?.intValue ?? 1024
        let height = (obj["height"] as? NSNumber)?.intValue ?? 1024
        let usage = obj["usage"] as? [String: Any]
        let costMicroUsd = (usage?["costMicroUsd"] as? NSNumber)?.intValue ?? 0
        return GeneratedImageResult(
            id: id,
            model: returnedModel,
            mimeType: mimeType,
            imageBase64: imageBase64,
            width: width,
            height: height,
            costMicroUsd: costMicroUsd
        )
    }

    public func synthesizeSpeech(
        billingUrl: String,
        authToken: String,
        text: String,
        voice: String = "bf_emma",
        format: String = "mp3"
    ) async throws -> Data {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw PlainError("Nothing to speak.")
        }
        let safeFormat = format == "wav" ? "wav" : "mp3"
        let url = try makeURL("\(billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/v1/audio/speech")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        // Past this, the phone's own voice is the better answer.
        req.timeoutInterval = 8
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "text": String(trimmed.prefix(4_000)),
            "voice": voice.isEmpty ? "bf_emma" : voice,
            "format": safeFormat,
        ])
        let (data, response) = try await session.data(for: req)
        try checkStatus(response, data, fallback: "Natural voice failed.")
        guard !data.isEmpty else {
            throw PlainError("Natural voice returned empty audio.")
        }
        return data
    }

    private func parseStoreVerificationResponse(_ data: Data) throws -> StorePurchaseVerificationResult {
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let licence = obj["licence"] as? String, !licence.isEmpty
        else {
            throw PlainError("Store verification response did not include a licence.")
        }
        let claims = Self.parseLicenceClaims(licence)
        let sub = obj["subscription"] as? [String: Any]
        let planId = (sub?["plan"] as? String) ?? claims?.plan ?? "cloud_sync"
        let paidThrough = (sub?["paidThrough"] as? NSNumber)?.int64Value ?? claims?.paidThrough ?? 0
        let productId = sub?["productId"] as? String
        return StorePurchaseVerificationResult(
            licence: licence,
            planId: planId,
            planName: Self.planDisplayName(planId),
            paidThrough: paidThrough,
            productId: productId
        )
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
        let step = try await streamChatStep(
            providerId: providerId,
            modelId: modelId,
            messages: messages,
            systemPrompt: systemPrompt,
            tools: [],
            billingUrl: billingUrl,
            authToken: authToken,
            onDelta: onDelta
        )
        guard !step.text.isEmpty else {
            throw PlainError("The model returned an empty reply.")
        }
        return step.text
    }

    public func streamChatStep(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        tools: [DirectToolDefinition],
        billingUrl: String,
        authToken: String,
        onDelta: @escaping @Sendable (String) async -> Void
    ) async throws -> DirectModelStepResult {
        let req = try buildRequest(
            providerId: providerId,
            modelId: modelId,
            messages: messages,
            systemPrompt: systemPrompt,
            tools: tools,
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
            let result = Self.extractNonStreamingStepResult(providerId: providerId, data: collected)
            if !result.text.isEmpty { await onDelta(result.text) }
            guard !result.text.isEmpty || !result.toolCalls.isEmpty else {
                throw PlainError("The model returned an empty reply.")
            }
            return result
        }

        var accumulator = DirectSseStepAccumulator()
        for try await line in bytes.lines {
            try Task.checkCancellation()
            guard line.hasPrefix("data:") else { continue }
            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespacesAndNewlines)
            if payload.isEmpty || payload == "[DONE]" { continue }
            if let delta = accumulator.ingest(providerId: providerId, jsonLine: payload), !delta.isEmpty {
                await onDelta(delta)
            }
        }
        let result = accumulator.finalize()
        guard !result.text.isEmpty || !result.toolCalls.isEmpty else {
            throw PlainError("The model returned an empty reply.")
        }
        return result
    }

    public static func buildChatRequestBody(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        tools: [DirectToolDefinition]
    ) -> [String: Any] {
        let sanitizedMessages = messages.map { turn in
            DirectChatTurn(
                role: turn.role,
                content: MobileCloudResearch.stripLegacyInlineImageData(from: turn.content, role: turn.role),
                images: turn.images,
                toolCalls: turn.toolCalls,
                toolCallId: turn.toolCallId,
                toolName: turn.toolName
            )
        }
        switch providerId {
        case "anthropic":
            var mapped: [[String: Any]] = []
            var pendingToolResults: [[String: Any]] = []

            func flushToolResults() {
                guard !pendingToolResults.isEmpty else { return }
                mapped.append(["role": "user", "content": pendingToolResults])
                pendingToolResults = []
            }

            for turn in sanitizedMessages {
                if turn.role == "tool" {
                    pendingToolResults.append([
                        "type": "tool_result",
                        "tool_use_id": turn.toolCallId ?? "",
                        "content": turn.content,
                    ])
                    continue
                }
                flushToolResults()
                if turn.role == "user" {
                    if turn.images.isEmpty {
                        mapped.append(["role": "user", "content": turn.content])
                    } else {
                        var blocks: [[String: Any]] = turn.images.map { img in
                            [
                                "type": "image",
                                "source": [
                                    "type": "base64",
                                    "media_type": img.mimeType,
                                    "data": img.dataBase64,
                                ],
                            ]
                        }
                        if !turn.content.isEmpty {
                            blocks.append(["type": "text", "text": turn.content])
                        }
                        mapped.append(["role": "user", "content": blocks])
                    }
                } else if turn.role == "assistant" {
                    if turn.toolCalls.isEmpty {
                        mapped.append(["role": "assistant", "content": turn.content])
                    } else {
                        var blocks: [[String: Any]] = []
                        if !turn.content.isEmpty {
                            blocks.append(["type": "text", "text": turn.content])
                        }
                        for tc in turn.toolCalls {
                            let inputObj: [String: Any] = (try? JSONSerialization.jsonObject(with: Data(tc.argumentsJson.utf8)) as? [String: Any]) ?? [:]
                            blocks.append([
                                "type": "tool_use",
                                "id": tc.id,
                                "name": tc.name,
                                "input": inputObj,
                            ])
                        }
                        mapped.append(["role": "assistant", "content": blocks])
                    }
                }
            }
            flushToolResults()

            var body: [String: Any] = [
                "model": modelId,
                "max_tokens": 4096,
                "stream": true,
                "messages": mapped,
            ]
            if let systemPrompt, !systemPrompt.isEmpty { body["system"] = systemPrompt }
            if !tools.isEmpty {
                body["tools"] = tools.map { tool -> [String: Any] in
                    [
                        "name": tool.name,
                        "description": tool.description,
                        "input_schema": JSONValue.object(tool.parametersSchema).foundationObject,
                    ]
                }
            }
            return body

        case "google":
            var contents: [[String: Any]] = []
            var pendingResponses: [[String: Any]] = []

            func flushResponses() {
                guard !pendingResponses.isEmpty else { return }
                contents.append(["role": "user", "parts": pendingResponses])
                pendingResponses = []
            }

            for turn in sanitizedMessages {
                if turn.role == "tool" {
                    pendingResponses.append([
                        "functionResponse": [
                            "name": turn.toolName ?? "tool",
                            "response": ["result": turn.content],
                        ],
                    ])
                    continue
                }
                flushResponses()
                if turn.role == "user" {
                    var parts: [[String: Any]] = turn.images.map { img in
                        [
                            "inlineData": [
                                "mimeType": img.mimeType,
                                "data": img.dataBase64,
                            ],
                        ]
                    }
                    if !turn.content.isEmpty {
                        parts.append(["text": turn.content])
                    }
                    contents.append(["role": "user", "parts": parts])
                } else if turn.role == "assistant" {
                    var parts: [[String: Any]] = []
                    if !turn.content.isEmpty {
                        parts.append(["text": turn.content])
                    }
                    for tc in turn.toolCalls {
                        let argsObj: [String: Any] = (try? JSONSerialization.jsonObject(with: Data(tc.argumentsJson.utf8)) as? [String: Any]) ?? [:]
                        parts.append([
                            "functionCall": [
                                "name": tc.name,
                                "args": argsObj,
                            ],
                        ])
                    }
                    contents.append(["role": "model", "parts": parts])
                }
            }
            flushResponses()

            var body: [String: Any] = ["contents": contents]
            if let systemPrompt, !systemPrompt.isEmpty {
                body["systemInstruction"] = ["parts": [["text": systemPrompt]]]
            }
            if !tools.isEmpty {
                body["tools"] = [[
                    "functionDeclarations": tools.map { tool -> [String: Any] in
                        [
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": geminiSanitizedSchema(JSONValue.object(tool.parametersSchema).foundationObject),
                        ]
                    },
                ]]
            }
            return body

        default:
            var msgObjects: [[String: Any]] = []
            if let systemPrompt, !systemPrompt.isEmpty {
                msgObjects.append(["role": "system", "content": systemPrompt])
            }
            for turn in sanitizedMessages {
                if turn.role == "user" {
                    if turn.images.isEmpty {
                        msgObjects.append(["role": "user", "content": turn.content])
                    } else {
                        var parts: [[String: Any]] = []
                        if !turn.content.isEmpty {
                            parts.append(["type": "text", "text": turn.content])
                        }
                        for img in turn.images {
                            parts.append([
                                "type": "image_url",
                                "image_url": ["url": "data:\(img.mimeType);base64,\(img.dataBase64)"],
                            ])
                        }
                        msgObjects.append(["role": "user", "content": parts])
                    }
                } else if turn.role == "assistant" {
                    if turn.toolCalls.isEmpty {
                        msgObjects.append(["role": "assistant", "content": turn.content])
                    } else {
                        var msg: [String: Any] = [
                            "role": "assistant",
                            "tool_calls": turn.toolCalls.map { tc -> [String: Any] in
                                [
                                    "id": tc.id,
                                    "type": "function",
                                    "function": [
                                        "name": tc.name,
                                        "arguments": tc.argumentsJson.isEmpty ? "{}" : tc.argumentsJson,
                                    ],
                                ]
                            },
                        ]
                        msg["content"] = turn.content.isEmpty ? NSNull() : turn.content
                        msgObjects.append(msg)
                    }
                } else if turn.role == "tool" {
                    msgObjects.append([
                        "role": "tool",
                        "tool_call_id": turn.toolCallId ?? "",
                        "content": turn.content,
                    ])
                }
            }
            var body: [String: Any] = [
                "model": modelId,
                "stream": true,
                "messages": msgObjects,
            ]
            if !tools.isEmpty {
                body["tools"] = tools.map { tool -> [String: Any] in
                    [
                        "type": "function",
                        "function": [
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": JSONValue.object(tool.parametersSchema).foundationObject,
                        ],
                    ]
                }
                body["tool_choice"] = "auto"
            }
            return body
        }
    }

    private static func geminiSanitizedSchema(_ obj: Any) -> Any {
        if let dict = obj as? [String: Any] {
            var out: [String: Any] = [:]
            for (k, v) in dict where k != "additionalProperties" {
                out[k] = geminiSanitizedSchema(v)
            }
            return out
        }
        if let arr = obj as? [Any] {
            return arr.map(geminiSanitizedSchema)
        }
        return obj
    }

    private func buildRequest(
        providerId: String,
        modelId: String,
        messages: [DirectChatTurn],
        systemPrompt: String?,
        tools: [DirectToolDefinition],
        billingUrl: String,
        authToken: String
    ) throws -> URLRequest {
        let body = Self.buildChatRequestBody(
            providerId: providerId,
            modelId: modelId,
            messages: messages,
            systemPrompt: systemPrompt,
            tools: tools
        )
        switch providerId {
        case "anthropic":
            var req = URLRequest(url: try makeURL("https://api.anthropic.com/v1/messages"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            req.setValue(authToken, forHTTPHeaderField: "x-api-key")
            req.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            return req

        case "google":
            // API key sent strictly via header (never query string).
            var req = URLRequest(url: try makeURL("https://generativelanguage.googleapis.com/v1beta/models/\(modelId):streamGenerateContent?alt=sse"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            req.setValue(authToken, forHTTPHeaderField: "x-goog-api-key")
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

    public static func extractNonStreamingStepResult(providerId: String, data: Data) -> DirectModelStepResult {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return DirectModelStepResult(text: "", toolCalls: [])
        }
        switch providerId {
        case "anthropic":
            let blocks = obj["content"] as? [[String: Any]] ?? []
            var text = ""
            var calls: [DirectToolCall] = []
            for (idx, block) in blocks.enumerated() {
                let kind = block["type"] as? String
                if kind == "text", let t = block["text"] as? String {
                    text += t
                } else if kind == "tool_use", let name = block["name"] as? String {
                    let id = (block["id"] as? String) ?? "toolu_\(idx)"
                    let inputObj = block["input"] as? [String: Any] ?? [:]
                    let argsJson = (try? JSONSerialization.data(withJSONObject: inputObj, options: [.sortedKeys]))
                        .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
                    calls.append(DirectToolCall(id: id, name: name, argumentsJson: argsJson))
                }
            }
            return DirectModelStepResult(text: text.trimmingCharacters(in: .whitespacesAndNewlines), toolCalls: calls)

        case "google":
            let candidates = obj["candidates"] as? [[String: Any]] ?? []
            let content = candidates.first?["content"] as? [String: Any]
            let parts = content?["parts"] as? [[String: Any]] ?? []
            var text = ""
            var calls: [DirectToolCall] = []
            for (idx, part) in parts.enumerated() {
                if let t = part["text"] as? String { text += t }
                if let fn = part["functionCall"] as? [String: Any], let name = fn["name"] as? String {
                    let argsObj = fn["args"] as? [String: Any] ?? [:]
                    let argsJson = (try? JSONSerialization.data(withJSONObject: argsObj, options: [.sortedKeys]))
                        .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
                    calls.append(DirectToolCall(id: "gemini_call_\(idx + 1)", name: name, argumentsJson: argsJson))
                }
            }
            return DirectModelStepResult(text: text.trimmingCharacters(in: .whitespacesAndNewlines), toolCalls: calls)

        default:
            let choices = obj["choices"] as? [[String: Any]] ?? []
            let msg = choices.first?["message"] as? [String: Any]
            let text = (msg?["content"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawCalls = msg?["tool_calls"] as? [[String: Any]] ?? []
            let calls: [DirectToolCall] = rawCalls.enumerated().compactMap { idx, tc in
                guard let fn = tc["function"] as? [String: Any],
                      let name = fn["name"] as? String, !name.isEmpty
                else { return nil }
                let id = (tc["id"] as? String) ?? "call_\(idx)"
                let args = (fn["arguments"] as? String) ?? "{}"
                return DirectToolCall(id: id, name: name, argumentsJson: args)
            }
            return DirectModelStepResult(text: text, toolCalls: calls)
        }
    }

    public static func parseSseDelta(providerId: String, jsonLine: String) -> String? {
        var acc = DirectSseStepAccumulator()
        return acc.ingest(providerId: providerId, jsonLine: jsonLine)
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
        configuredProviders: Set<String>,
        openRouterFreeModels: [ModelOption] = []
    ) -> [ModelOption] {
        var out: [ModelOption] = []
        if hasPaidLicence, ["professional", "pro", "business"].contains(planId ?? "") {
            out.append(makeModel("teyrin", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "Teyrin Plan"))
            out.append(makeModel("teyrin", "glm-5.3", "GLM 5.3", "Teyrin Plan"))
            out.append(makeModel("teyrin", "kimi-k3.1-pro", "Kimi K3.1 Pro", "Teyrin Plan"))
        }
        if hasPaidLicence || hasFreePass {
            out.append(makeModel("teyrin", "nemotron-3.5-lightning-free", "Nemotron 3.5 Lightning (Free)", "Teyrin Free", free: true))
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
            out.append(makeModel("openrouter", "openrouter/auto", "OpenRouter Auto", "OpenRouter"))
            // Last, so a free model is only ever used by someone who chose it.
            out.append(makeModel("openrouter", openRouterFreeRouter, "OpenRouter Free", "OpenRouter", free: true))
            out += openRouterFreeModels
        }
        return out
    }

    private static let openRouterFreeRouter = "openrouter/free"

    /// The `:free` text models in OpenRouter's public list. Its names are only ever shown as text.
    static func parseOpenRouterFreeModels(_ body: Data) throws -> [ModelOption] {
        struct Listing: Decodable {
            struct Row: Decodable {
                var id: String?
                var name: String?
            }
            var data: [Row]
        }
        var seen: Set<String> = []
        return try JSONDecoder().decode(Listing.self, from: body).data.compactMap { row -> ModelOption? in
            // The tool-call model answers with no text, so a chat with it would stay blank.
            guard let id = row.id, id.wholeMatch(of: /~?[A-Za-z0-9][A-Za-z0-9._\/\-]{0,180}:free/) != nil,
                  !id.hasSuffix("/toolcall:free"), seen.insert(id).inserted
            else { return nil }
            let name = String((row.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
            return makeModel("openrouter", id, name.isEmpty ? id : name, "OpenRouter", free: true)
        }.prefix(60).map(\.self)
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
        let supportsImages: Bool
        switch providerId {
        case "teyrin":
            supportsImages = modelId == "deepseek-v4.1-flash" || modelId == "kimi-k3.1-pro"
        case "openai", "anthropic", "mistral", "google":
            supportsImages = true
        case "openrouter":
            // Free models may keep what they are sent, so photos never go to one.
            supportsImages = modelId != openRouterFreeRouter && !modelId.hasSuffix(":free")
        default:
            supportsImages = false
        }
        return DirectRouteCapabilities(
            supportsText: true,
            supportsImages: supportsImages,
            supportsDocuments: true
        )
    }

    public static func providerDisplayName(_ providerId: String) -> String {
        if providerId == "teyrin" { return "Teyrin Cloud" }
        return supportedMobileByokProviders.first(where: { $0.id == providerId })?.label
            ?? providerId.capitalized
    }

    private static func makeModel(_ providerId: String, _ modelId: String, _ label: String, _ providerLabel: String, free: Bool = false) -> ModelOption {
        ModelOption(
            value: "\(directModelPrefix)\(providerId):\(modelId)",
            routeId: "direct:\(providerId)",
            modelId: modelId,
            label: label,
            provider: providerLabel,
            local: false,
            free: free
        )
    }

    private struct FreePassPayload: Decodable { let freePass: String }
    private struct LicencePayload: Decodable { let licence: String }
}
