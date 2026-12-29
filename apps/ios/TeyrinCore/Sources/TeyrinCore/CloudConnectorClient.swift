import Foundation

public struct CloudConnectorTool: Codable, Equatable, Sendable {
    public let name: String
    public let description: String
    public let readOnly: Bool

    public init(name: String, description: String = "", readOnly: Bool = false) {
        self.name = name
        self.description = description
        self.readOnly = readOnly
    }
}

public struct CloudConnectorProviderSpec: Equatable, Identifiable, Sendable {
    public let kind: String
    public let name: String
    public let subtitle: String
    /// Google Workspace stays gated/disabled in Cloud Connectors UI until Google CASA Tier 2 clears.
    public let cloudOptInAvailable: Bool

    public var id: String { kind }

    public init(kind: String, name: String, subtitle: String, cloudOptInAvailable: Bool = true) {
        self.kind = kind
        self.name = name
        self.subtitle = subtitle
        self.cloudOptInAvailable = cloudOptInAvailable
    }
}

public struct CloudConnector: Codable, Equatable, Identifiable, Sendable {
    public let connectorId: String
    public let providerKind: String
    public let displayName: String
    public let endpointUrl: String?
    public let enabled: Bool
    public let hasSecret: Bool
    public let zdrRequired: Bool
    public let executionBadge: String
    public let tools: [CloudConnectorTool]
    public let lastTestedAt: String?
    public let updatedAt: String
    public let revision: Int

    public var id: String { connectorId }

    public init(
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String? = nil,
        enabled: Bool = true,
        hasSecret: Bool = false,
        zdrRequired: Bool = false,
        executionBadge: String = "Via Teyrin Cloud",
        tools: [CloudConnectorTool] = [],
        lastTestedAt: String? = nil,
        updatedAt: String = "",
        revision: Int = 1
    ) {
        self.connectorId = connectorId
        self.providerKind = providerKind
        self.displayName = displayName
        self.endpointUrl = endpointUrl
        self.enabled = enabled
        self.hasSecret = hasSecret
        self.zdrRequired = zdrRequired
        self.executionBadge = executionBadge
        self.tools = tools
        self.lastTestedAt = lastTestedAt
        self.updatedAt = updatedAt
        self.revision = revision
    }

    private enum CodingKeys: String, CodingKey {
        case connectorId, providerKind, displayName, endpointUrl, enabled, hasSecret, zdrRequired
        case executionBadge, tools, lastTestedAt, updatedAt, revision
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        connectorId = try c.decode(String.self, forKey: .connectorId)
        providerKind = try c.decode(String.self, forKey: .providerKind)
        displayName = try c.decode(String.self, forKey: .displayName)
        endpointUrl = try c.decodeIfPresent(String.self, forKey: .endpointUrl)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        hasSecret = try c.decodeIfPresent(Bool.self, forKey: .hasSecret) ?? false
        zdrRequired = try c.decodeIfPresent(Bool.self, forKey: .zdrRequired) ?? (providerKind == "google_workspace")
        executionBadge = try c.decodeIfPresent(String.self, forKey: .executionBadge) ?? "Via Teyrin Cloud"
        tools = try c.decodeIfPresent([CloudConnectorTool].self, forKey: .tools) ?? []
        lastTestedAt = try c.decodeIfPresent(String.self, forKey: .lastTestedAt)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        revision = try c.decodeIfPresent(Int.self, forKey: .revision) ?? 1
    }
}

public struct CloudConnectorApproval: Codable, Equatable, Identifiable, Sendable {
    public let approvalId: String
    public let connectorId: String
    public let connectorName: String
    public let toolName: String
    public let summary: String
    public let argsDigest: String
    public let executionBadge: String
    public let expiresAt: String
    public let zdrRequired: Bool
    /// Full ordered approval details (recipient/to, amount, account/repo, subject, complete body, destination endpoint).
    /// NEVER truncated at 80 characters!
    public let displayFields: [ApprovalField]
    /// Complete structured arguments object pinned by `argsDigest`.
    public let args: [String: JSONValue]
    public let endpointUrl: String?
    public let connectorRevision: Int?
    public let conversationId: String?
    public let providerKind: String?

    public var id: String { approvalId }

    public init(
        approvalId: String,
        connectorId: String,
        connectorName: String,
        toolName: String,
        summary: String,
        argsDigest: String,
        executionBadge: String = "Via Teyrin Cloud",
        expiresAt: String = "",
        zdrRequired: Bool = false,
        displayFields: [ApprovalField] = [],
        args: [String: JSONValue] = [:],
        endpointUrl: String? = nil,
        connectorRevision: Int? = nil,
        conversationId: String? = nil,
        providerKind: String? = nil
    ) {
        self.approvalId = approvalId
        self.connectorId = connectorId
        self.connectorName = connectorName
        self.toolName = toolName
        self.summary = summary
        self.argsDigest = argsDigest
        self.executionBadge = executionBadge
        self.expiresAt = expiresAt
        self.zdrRequired = zdrRequired
        self.displayFields = displayFields
        self.args = args
        self.endpointUrl = endpointUrl
        self.connectorRevision = connectorRevision
        self.conversationId = conversationId
        self.providerKind = providerKind
    }

    private enum CodingKeys: String, CodingKey {
        case approvalId, connectorId, connectorName, toolName, summary, argsDigest
        case executionBadge, expiresAt, zdrRequired, displayFields, args, endpointUrl
        case connectorRevision, conversationId, providerKind
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        approvalId = try c.decode(String.self, forKey: .approvalId)
        connectorId = try c.decode(String.self, forKey: .connectorId)
        connectorName = try c.decode(String.self, forKey: .connectorName)
        toolName = try c.decode(String.self, forKey: .toolName)
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        argsDigest = try c.decode(String.self, forKey: .argsDigest)
        executionBadge = try c.decodeIfPresent(String.self, forKey: .executionBadge) ?? "Via Teyrin Cloud"
        expiresAt = try c.decodeIfPresent(String.self, forKey: .expiresAt) ?? ""
        zdrRequired = try c.decodeIfPresent(Bool.self, forKey: .zdrRequired) ?? false
        displayFields = try c.decodeIfPresent([ApprovalField].self, forKey: .displayFields) ?? []
        args = try c.decodeIfPresent([String: JSONValue].self, forKey: .args) ?? [:]
        endpointUrl = try c.decodeIfPresent(String.self, forKey: .endpointUrl)
        connectorRevision = try c.decodeIfPresent(Int.self, forKey: .connectorRevision)
        conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId)
        providerKind = try c.decodeIfPresent(String.self, forKey: .providerKind)
    }

    /// Returns a copy bound to a specific conversation and connector revision if not already set.
    public func bound(conversationId: String?, connectorRevision: Int?, endpointUrl: String? = nil) -> CloudConnectorApproval {
        CloudConnectorApproval(
            approvalId: approvalId,
            connectorId: connectorId,
            connectorName: connectorName,
            toolName: toolName,
            summary: summary,
            argsDigest: argsDigest,
            executionBadge: executionBadge,
            expiresAt: expiresAt,
            zdrRequired: zdrRequired,
            displayFields: displayFields,
            args: args,
            endpointUrl: self.endpointUrl ?? endpointUrl,
            connectorRevision: self.connectorRevision ?? connectorRevision,
            conversationId: self.conversationId ?? conversationId,
            providerKind: providerKind
        )
    }

    /// Full ordered approval fields guaranteed never to drop or truncate content after 80 chars.
    public var effectiveDisplayFields: [ApprovalField] {
        var out: [ApprovalField]
        if !displayFields.isEmpty {
            out = displayFields
        } else {
            let priorityKeys: [(key: String, label: String)] = [
                ("to", "Recipient"),
                ("recipient", "Recipient"),
                ("amount", "Amount"),
                ("charge", "Charge"),
                ("payment_intent", "Payment intent"),
                ("account", "Account"),
                ("repo", "Repository"),
                ("teamId", "Team"),
                ("teamName", "Team"),
                ("parentPageId", "Parent page"),
                ("subject", "Subject"),
                ("title", "Title"),
                ("body", "Body"),
                ("content", "Content"),
                ("description", "Description"),
                ("reason", "Reason"),
            ]
            out = []
            var seen: Set<String> = []
            for entry in priorityKeys {
                if let val = args[entry.key] {
                    let rendered = val.displayString
                    if !rendered.isEmpty {
                        out.append(ApprovalField(label: entry.label, value: rendered))
                        seen.insert(entry.key)
                    }
                }
            }
            for key in args.keys.sorted() where !seen.contains(key) {
                if let val = args[key] {
                    let rendered = val.displayString
                    if !rendered.isEmpty {
                        out.append(ApprovalField(label: key, value: rendered))
                    }
                }
            }
        }
        if let ep = endpointUrl, !ep.isEmpty,
           !out.contains(where: { $0.value == ep })
        {
            out.append(ApprovalField(label: "Destination endpoint", value: ep))
        }
        return out
    }

    public var fullPayloadPrettyJson: String {
        guard !args.isEmpty else { return "" }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(args),
              let text = String(data: data, encoding: .utf8)
        else { return "" }
        return text
    }
}

public struct CloudConnectorResult: Codable, Equatable, Sendable {
    public let toolName: String
    public let content: String
    public let executionLocation: String
    public let executionBadge: String
    public let untrustedData: Bool
    public let zdrRequired: Bool

    public init(
        toolName: String,
        content: String,
        executionLocation: String = "cloud",
        executionBadge: String = "Via Teyrin Cloud",
        untrustedData: Bool = true,
        zdrRequired: Bool = false
    ) {
        self.toolName = toolName
        self.content = content
        self.executionLocation = executionLocation
        self.executionBadge = executionBadge
        self.untrustedData = untrustedData
        self.zdrRequired = zdrRequired
    }
}

public struct CloudConnectorApprovalResolution: Equatable, Sendable {
    /// Server-confirmed status: `"executed"`, `"denied"`, `"failed"`, `"unknown_outcome"`, or `"in_progress"`.
    public let status: String
    public let result: CloudConnectorResult?
    public let message: String?

    public init(status: String, result: CloudConnectorResult? = nil, message: String? = nil) {
        self.status = status
        self.result = result
        self.message = message
    }
}

public enum CloudConnectorInvokeOutcome: Equatable, Sendable {
    case completed(CloudConnectorResult)
    case approvalRequired(CloudConnectorApproval)
    case missingArguments(missingFields: [String], message: String)
}

public struct CloudConnectorTestResult: Equatable, Sendable {
    public let ok: Bool
    public let message: String
    public let connector: CloudConnector?

    public init(ok: Bool, message: String, connector: CloudConnector? = nil) {
        self.ok = ok
        self.message = message
        self.connector = connector
    }
}

public protocol CloudConnectorGateway: Sendable {
    func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector]
    func listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnector]
    func saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Bool
    ) async throws -> CloudConnector
    func saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Bool,
        ownerId: String?
    ) async throws -> CloudConnector
    func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String) async throws -> Bool
    func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> Bool
    func testConnector(syncUrl: String, licenceToken: String, connectorId: String) async throws -> CloudConnectorTestResult
    func testConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> CloudConnectorTestResult
    func invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: [String: JSONValue],
        conversationId: String?
    ) async throws -> CloudConnectorInvokeOutcome
    func invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: [String: JSONValue],
        conversationId: String?,
        ownerId: String?
    ) async throws -> CloudConnectorInvokeOutcome
    func listPendingApprovals(syncUrl: String, licenceToken: String) async throws -> [CloudConnectorApproval]
    func listPendingApprovals(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnectorApproval]
    func resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Bool,
        conversationId: String?
    ) async throws -> CloudConnectorApprovalResolution
    func resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Bool,
        conversationId: String?,
        ownerId: String?
    ) async throws -> CloudConnectorApprovalResolution
}

public extension CloudConnectorGateway {
    func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] { [] }
    func listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnector] {
        try await listConnectors(syncUrl: syncUrl, licenceToken: licenceToken)
    }
    func saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Bool
    ) async throws -> CloudConnector {
        throw PlainError("Cloud connectors unavailable.")
    }
    func saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Bool,
        ownerId: String?
    ) async throws -> CloudConnector {
        try await saveConnector(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            connectorId: connectorId,
            providerKind: providerKind,
            displayName: displayName,
            endpointUrl: endpointUrl,
            secret: secret,
            enabled: enabled
        )
    }
    func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String) async throws -> Bool { false }
    func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> Bool {
        try await deleteConnector(syncUrl: syncUrl, licenceToken: licenceToken, connectorId: connectorId)
    }
    func testConnector(syncUrl: String, licenceToken: String, connectorId: String) async throws -> CloudConnectorTestResult {
        CloudConnectorTestResult(ok: false, message: "Cloud connectors unavailable.")
    }
    func testConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> CloudConnectorTestResult {
        try await testConnector(syncUrl: syncUrl, licenceToken: licenceToken, connectorId: connectorId)
    }
    func invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: [String: JSONValue],
        conversationId: String?
    ) async throws -> CloudConnectorInvokeOutcome {
        throw PlainError("Cloud connectors unavailable.")
    }
    func invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: [String: JSONValue],
        conversationId: String?,
        ownerId: String?
    ) async throws -> CloudConnectorInvokeOutcome {
        try await invokeTool(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            connectorId: connectorId,
            toolName: toolName,
            args: args,
            conversationId: conversationId
        )
    }
    func listPendingApprovals(syncUrl: String, licenceToken: String) async throws -> [CloudConnectorApproval] { [] }
    func listPendingApprovals(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnectorApproval] {
        try await listPendingApprovals(syncUrl: syncUrl, licenceToken: licenceToken)
    }
    func resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Bool,
        conversationId: String? = nil
    ) async throws -> CloudConnectorApprovalResolution {
        CloudConnectorApprovalResolution(status: approve ? "executed" : "denied")
    }
    func resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Bool,
        conversationId: String? = nil,
        ownerId: String?
    ) async throws -> CloudConnectorApprovalResolution {
        try await resolveApproval(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            approvalId: approvalId,
            argsDigest: argsDigest,
            approve: approve,
            conversationId: conversationId
        )
    }
}

public final class URLSessionCloudConnectorClient: CloudConnectorGateway, Sendable {
    public static let providerSpecs: [CloudConnectorProviderSpec] = [
        CloudConnectorProviderSpec(kind: "github", name: "GitHub", subtitle: "Issues & PRs via Teyrin Cloud"),
        CloudConnectorProviderSpec(kind: "notion", name: "Notion", subtitle: "Pages & wikis via Teyrin Cloud"),
        CloudConnectorProviderSpec(kind: "linear", name: "Linear", subtitle: "Issues & projects via Teyrin Cloud"),
        CloudConnectorProviderSpec(kind: "microsoft_365", name: "Microsoft 365", subtitle: "Outlook mail & calendar via Teyrin Cloud"),
        CloudConnectorProviderSpec(kind: "stripe", name: "Stripe", subtitle: "Charges & refunds (approvals always required)"),
        CloudConnectorProviderSpec(kind: "remote_mcp", name: "Custom Remote MCP (HTTPS)", subtitle: "Streamable HTTP MCP server via Teyrin Cloud"),
        CloudConnectorProviderSpec(
            kind: "google_workspace",
            name: "Google Workspace (Desktop-only)",
            subtitle: "Paused in Teyrin Cloud until Google CASA Tier 2 verification completes",
            cloudOptInAvailable: false
        ),
    ]

    public static var availableCloudProviders: [CloudConnectorProviderSpec] {
        providerSpecs.filter(\.cloudOptInAvailable)
    }

    public static func isZdrSafeDirectProvider(_ providerId: String) -> Bool {
        providerId == "teyrin"
    }

    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    private func makeReq(_ raw: String, method: String, token: String, ownerId: String? = nil) throws -> URLRequest {
        guard let url = URL(string: raw), url.scheme == "https" else {
            throw PlainError("Invalid HTTPS address.")
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
        if let cleanOwner = ownerId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanOwner.isEmpty {
            req.setValue(cleanOwner, forHTTPHeaderField: "X-Teyrin-Owner-Id")
        }
        return req
    }

    public func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
        try await listConnectors(syncUrl: syncUrl, licenceToken: licenceToken, ownerId: nil)
    }

    public func listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnector] {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let req = try makeReq("\(base)/v1/cloud-connectors", method: "GET", token: licenceToken, ownerId: ownerId)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not load cloud connectors.")
        return try JSONDecoder().decode(ListWrap.self, from: data).connectors
    }

    public func saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Bool
    ) async throws -> CloudConnector {
        try await saveConnector(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            connectorId: connectorId,
            providerKind: providerKind,
            displayName: displayName,
            endpointUrl: endpointUrl,
            secret: secret,
            enabled: enabled,
            ownerId: nil
        )
    }

    public func saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Bool,
        ownerId: String?
    ) async throws -> CloudConnector {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var req = try makeReq("\(base)/v1/cloud-connectors/\(connectorId)", method: "PUT", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "providerKind": providerKind,
            "displayName": displayName,
            "enabled": enabled,
            "explicitOptIn": true,
        ]
        if let ep = endpointUrl, !ep.isEmpty { body["endpointUrl"] = ep }
        if let sec = secret, !sec.isEmpty { body["secret"] = sec }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not save cloud connector.")
        return try JSONDecoder().decode(SaveWrap.self, from: data).connector
    }

    public func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String) async throws -> Bool {
        try await deleteConnector(syncUrl: syncUrl, licenceToken: licenceToken, connectorId: connectorId, ownerId: nil)
    }

    public func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> Bool {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let req = try makeReq("\(base)/v1/cloud-connectors/\(connectorId)", method: "DELETE", token: licenceToken, ownerId: ownerId)
        let (_, res) = try await session.data(for: req)
        guard let http = res as? HTTPURLResponse else { return false }
        return (200..<300).contains(http.statusCode)
    }

    public func testConnector(syncUrl: String, licenceToken: String, connectorId: String) async throws -> CloudConnectorTestResult {
        try await testConnector(syncUrl: syncUrl, licenceToken: licenceToken, connectorId: connectorId, ownerId: nil)
    }

    public func testConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> CloudConnectorTestResult {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var req = try makeReq("\(base)/v1/cloud-connectors/\(connectorId)/test", method: "POST", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        let (data, res) = try await session.data(for: req)
        let httpOk = (res as? HTTPURLResponse).map { (200..<300).contains($0.statusCode) } ?? false
        let decoded = try? JSONDecoder().decode(TestWrap.self, from: data)
        return CloudConnectorTestResult(
            ok: httpOk && (decoded?.ok ?? false),
            message: decoded?.message ?? (httpOk ? "Connected via Teyrin Cloud." : "Cloud connector test failed."),
            connector: decoded?.connector
        )
    }

    public func invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: [String: JSONValue],
        conversationId: String?
    ) async throws -> CloudConnectorInvokeOutcome {
        try await invokeTool(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            connectorId: connectorId,
            toolName: toolName,
            args: args,
            conversationId: conversationId,
            ownerId: nil
        )
    }

    public func invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: [String: JSONValue],
        conversationId: String?,
        ownerId: String?
    ) async throws -> CloudConnectorInvokeOutcome {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var req = try makeReq("\(base)/v1/cloud-connectors/\(connectorId)/invoke", method: "POST", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "toolName": toolName,
            "args": args.mapValues(\.foundationObject),
        ]
        if let conversationId, !conversationId.isEmpty {
            body["conversationId"] = conversationId
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, res) = try await session.data(for: req)
        if let http = res as? HTTPURLResponse {
            if http.statusCode == 202 {
                let wrap = try JSONDecoder().decode(ApprovalWrap.self, from: data)
                return .approvalRequired(wrap.approval)
            }
            if http.statusCode == 400,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let errCode = obj["error"] as? String,
               errCode == "missing_arguments" || errCode == "invalid_arguments"
            {
                let fields = (obj["missingFields"] as? [String]) ?? (obj["invalidFields"] as? [String]) ?? []
                let message = (obj["message"] as? String)
                    ?? (errCode == "invalid_arguments"
                        ? "Invalid argument values: \(fields.joined(separator: ", "))."
                        : "Missing required details: \(fields.joined(separator: ", ")).")
                return .missingArguments(missingFields: fields, message: message)
            }
        }
        try checkStatus(res, data, fallback: "Cloud connector call failed.")
        let wrap = try JSONDecoder().decode(ResultWrap.self, from: data)
        return .completed(wrap.result)
    }

    public func listPendingApprovals(syncUrl: String, licenceToken: String) async throws -> [CloudConnectorApproval] {
        try await listPendingApprovals(syncUrl: syncUrl, licenceToken: licenceToken, ownerId: nil)
    }

    public func listPendingApprovals(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnectorApproval] {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let req = try makeReq("\(base)/v1/cloud-connectors/approvals", method: "GET", token: licenceToken, ownerId: ownerId)
        let (data, res) = try await session.data(for: req)
        guard let http = res as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return [] }
        return (try? JSONDecoder().decode(ApprovalsWrap.self, from: data).approvals) ?? []
    }

    public func resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Bool,
        conversationId: String? = nil
    ) async throws -> CloudConnectorApprovalResolution {
        try await resolveApproval(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            approvalId: approvalId,
            argsDigest: argsDigest,
            approve: approve,
            conversationId: conversationId,
            ownerId: nil
        )
    }

    public func resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Bool,
        conversationId: String? = nil,
        ownerId: String?
    ) async throws -> CloudConnectorApprovalResolution {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var req = try makeReq("\(base)/v1/cloud-connectors/approvals/\(approvalId)/resolve", method: "POST", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "decision": approve ? "approve" : "deny",
            "argsDigest": argsDigest,
        ]
        if let conversationId, !conversationId.isEmpty {
            body["conversationId"] = conversationId
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, res) = try await session.data(for: req)
        if let http = res as? HTTPURLResponse, !(200..<300).contains(http.statusCode),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        {
            if let status = obj["status"] as? String,
               ["failed", "unknown_outcome"].contains(status)
            {
                let msg = (obj["message"] as? String) ?? (obj["error"] as? String)
                return CloudConnectorApprovalResolution(status: status, result: nil, message: msg)
            }
            if http.statusCode == 409 || http.statusCode == 410,
               let errCode = obj["error"] as? String,
               [
                   "approval_expired",
                   "approval_already_resolved",
                   "approval_digest_mismatch",
                   "connector_revision_changed",
                   "approval_stale_connector_changed",
                   "approval_conversation_mismatch",
               ].contains(errCode)
            {
                let msg = (obj["message"] as? String) ?? "This approval is no longer valid (\(errCode))."
                return CloudConnectorApprovalResolution(status: "stale", result: nil, message: msg)
            }
        }
        try checkStatus(res, data, fallback: "Could not resolve approval.")
        let wrap = try JSONDecoder().decode(ResolveWrap.self, from: data)
        return CloudConnectorApprovalResolution(
            status: wrap.status ?? (approve ? "executed" : "denied"),
            result: wrap.result,
            message: wrap.message
        )
    }

    private func checkStatus(_ response: URLResponse, _ data: Data, fallback: String) throws {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let statusCode = (response as? HTTPURLResponse)?.statusCode
            let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
            let rawMsg = (obj?["message"] as? String) ?? (obj?["error"] as? String) ?? fallback
            if let statusCode, !rawMsg.contains("\(statusCode)") {
                throw PlainError("\(rawMsg) (HTTP \(statusCode))")
            }
            throw PlainError(rawMsg)
        }
    }

    private struct ListWrap: Decodable { let connectors: [CloudConnector] }
    private struct SaveWrap: Decodable { let connector: CloudConnector }
    private struct TestWrap: Decodable { let ok: Bool; let message: String?; let connector: CloudConnector? }
    private struct ApprovalWrap: Decodable { let approval: CloudConnectorApproval }
    private struct ResultWrap: Decodable { let result: CloudConnectorResult }
    private struct ApprovalsWrap: Decodable { let approvals: [CloudConnectorApproval] }
    private struct ResolveWrap: Decodable { let status: String?; let result: CloudConnectorResult?; let message: String? }
}
