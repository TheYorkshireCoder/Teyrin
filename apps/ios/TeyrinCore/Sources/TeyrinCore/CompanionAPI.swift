import CryptoKit
import Foundation

public enum CompanionError: LocalizedError, Equatable {
    /// The computer no longer accepts this phone.
    case unpaired(expired: Bool)
    case refused(status: Int, message: String)

    public var errorDescription: String? {
        switch self {
        case .unpaired(true): "Your pairing has expired. Scan a new code on your computer to reconnect."
        case .unpaired(false): "Your computer has removed this phone. Pair again to reconnect."
        case .refused(_, let message): message
        }
    }
}

/// How the phone talks to one computer: directly, or through the link.
///
/// iOS closes the app's connections while it is in the background, so one of
/// these is made each time the app comes to the front and stopped after.
public final class CompanionAPI: Sendable {
    let credentials: Credentials
    let session: URLSession
    private let address: String
    private let proxy: LinkProxy?
    private let pin: PinnedSessionDelegate?

    public init(_ credentials: Credentials) async throws {
        self.credentials = credentials
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 60
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        if let target = try LinkTarget.of(serverUrl: credentials.serverUrl, fingerprint: credentials.fingerprint) {
            let proxy = try LinkProxy(target: target)
            configuration.proxyConfigurations = [try await proxy.start()]
            let pin = PinnedSessionDelegate(target: target)
            address = "https://\(LinkTarget.host)"
            self.proxy = proxy
            self.pin = pin
            session = URLSession(configuration: configuration, delegate: pin, delegateQueue: nil)
        } else {
            address = credentials.serverUrl
            proxy = nil
            pin = nil
            session = URLSession(configuration: configuration)
        }
    }

    public func stop() {
        session.invalidateAndCancel()
        proxy?.stop()
    }

    // MARK: Requests

    public static func pair(_ link: PairingLink, deviceName: String, appVersion: String) async throws -> (credentials: Credentials, isPlanReady: Bool) {
        var credentials = Credentials(
            serverUrl: link.serverUrl, accessToken: "", deviceId: "", hostName: link.hostName,
            fingerprint: link.fingerprint
        )
        let api = try await CompanionAPI(credentials)
        defer { api.stop() }
        let response: PairResponse = try await api.call(
            "POST", "/api/v1/pair",
            PairRequest(pairingCode: link.code, deviceName: String(deviceName.prefix(120)), appVersion: appVersion)
        )
        credentials.accessToken = response.accessToken
        credentials.deviceId = response.deviceId
        credentials.hostName = response.hostName
        return (credentials, response.cloudHandoffReady == true)
    }

    public func bootstrap() async throws -> Bootstrap { try await call("GET", "/api/v1/bootstrap") }

    public func renewToken() async throws -> TokenRenewal {
        try await call("POST", "/api/v1/token/renew", [String: String]())
    }

    public func conversation(_ id: String) async throws -> ConversationDetail {
        try await call("GET", "/api/v1/conversations/\(Self.segment(id))")
    }

    public func rename(_ id: String, title: String) async throws {
        try await send("PATCH", "/api/v1/conversations/\(Self.segment(id))", ["title": title])
    }

    public func pin(_ id: String, _ pinned: Bool) async throws {
        try await send("PATCH", "/api/v1/conversations/\(Self.segment(id))", ["pinned": pinned])
    }

    public func delete(_ id: String) async throws {
        try await send("DELETE", "/api/v1/conversations/\(Self.segment(id))")
    }

    public func startChat(_ chat: ChatStart) async throws -> ChatStarted {
        try await call("POST", "/api/v1/chat/start", chat)
    }

    public func cancelChat(runId: String) async throws {
        try await send("POST", "/api/v1/chat/cancel", ["runId": runId])
    }

    public func clearIncognito(_ id: String) async throws {
        try await send("POST", "/api/v1/incognito/clear", ["conversationId": id])
    }

    public func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded {
        try await call("POST", incognito ? "/api/v1/incognito/attachments" : "/api/v1/attachments", upload)
    }

    public func selectProject(_ id: String) async throws -> ProjectsResponse {
        try await call("POST", "/api/v1/projects/\(Self.segment(id))/select")
    }

    public func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {
        try await send(
            "POST", "/api/v1/approvals/\(Self.segment(approval.approvalId))/decide",
            ["decision": decision.rawValue, "payloadDigest": approval.payloadDigest]
        )
    }

    public func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions {
        try await call("POST", "/api/v1/safety/bypass-permissions", ["enabled": enabled])
    }

    public func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse {
        try await call("POST", "/api/v1/automations/\(Self.segment(id))/enabled", ["enabled": enabled])
    }

    /// `automatic` when nobody pressed anything, so the computer must not ask.
    public func requestCloudSyncHandoff(automatic: Bool) async throws -> CloudSyncHandoffResponse {
        try await call("POST", "/api/v1/cloud-sync/handoff", automatic ? ["automatic": true] : [:])
    }

    public func missionControl() async throws -> MissionControlResponse {
        try await call("GET", "/api/v1/mission-control")
    }

    public func dismissGoalRun(goalRunId: String) async throws -> MissionControlDismissResponse {
        try await call("POST", "/api/v1/mission-control/\(Self.segment(goalRunId))/dismiss", [String: String]())
    }

    public func chiefOfStaff() async throws -> ChiefOfStaffResponse {
        try await call("GET", "/api/v1/chief-of-staff")
    }

    public func runChiefOfStaffBrief() async throws -> ChiefOfStaffResponse {
        try await call("POST", "/api/v1/chief-of-staff/brief", [String: String]())
    }

    public func approveChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffApproveResponse {
        try await call("POST", "/api/v1/chief-of-staff/proposals/\(Self.segment(id))/approve", [String: String]())
    }

    public func dismissChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffResponse {
        try await call("POST", "/api/v1/chief-of-staff/proposals/\(Self.segment(id))/dismiss", [String: String]())
    }

    public func memories(since: String?) async throws -> SharedMemories {
        let from = since.map { "?since=\(Self.segment($0))" } ?? ""
        return try await call("GET", "/api/v1/memories/sync\(from)")
    }

    public func share(_ memories: [SharedMemory]) async throws -> SharedMemories {
        try await call("POST", "/api/v1/memories/sync", ["items": memories])
    }

    public func undoMemory(_ undo: MemoryUndo) async throws {
        try await send("POST", "/api/v1/memories/undo", undo)
    }

    public func connections() async throws -> ComputerConnections { try await call("GET", "/api/v1/connections") }

    public func shareConnections(_ enabled: Bool, only id: String?) async throws -> ComputerConnections {
        let body = try JSONEncoder().encode(ConnectionSharingRequest(enabled: enabled, connectionId: id))
        // Someone may have to walk over to the computer and say yes.
        return try JSONDecoder().decode(ComputerConnections.self, from: await raw("POST", "/api/v1/connections/sharing", body, timeout: 180))
    }

    public func answerMemoryQuestion(_ id: String, remember: Bool) async throws {
        try await send("POST", "/api/v1/memories/pending/respond", ["pendingId": id, "decision": remember ? "accept" : "dismiss"])
    }

    /// Saves a file the assistant made. What arrives must match the checksum
    /// the computer gives, or nothing is kept.
    public func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL {
        let path = "/api/v1/artifacts/\(Self.segment(artifact.artifactId))/\(Self.segment(artifact.versionId))/download"
        let (temporary, response) = try await translated { [session] in
            try await session.download(for: self.request("GET", path))
        }
        defer { try? FileManager.default.removeItem(at: temporary) }
        let http = response as? HTTPURLResponse
        let size = try temporary.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        if http?.statusCode == 401 { try check(response, (try? Data(contentsOf: temporary)) ?? Data()) }
        guard http?.statusCode == 200, size <= 50 * 1024 * 1024 else {
            throw PlainError("Couldn't download the file.")
        }
        let data = try Data(contentsOf: temporary, options: .mappedIfSafe)
        guard Data(SHA256.hash(data: data)).hex == http?.value(forHTTPHeaderField: "X-Teyrin-Content-SHA256")?.lowercased()
        else { throw PlainError("The file didn't arrive intact. Try again.") }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let destination = folder.appending(path: Self.fileName(artifact))
        try data.write(to: destination, options: [.atomic, .completeFileProtection])
        return destination
    }

    static func fileName(_ artifact: ArtifactRef) -> String {
        let banned = CharacterSet(charactersIn: "/\\:").union(.controlCharacters)
        var name = artifact.title.components(separatedBy: banned).joined(separator: "-")
        while name.hasPrefix(".") { name.removeFirst() }
        name = name.isEmpty ? "Document" : String(name.prefix(100))
        let format = artifact.format.lowercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        return format.isEmpty || name.lowercased().hasSuffix(".\(format)") ? name : "\(name).\(format)"
    }

    func liveSocket(after sequence: Int) -> URLSessionWebSocketTask {
        var request = request("GET", "/api/v1/ws?lastEventId=\(max(0, sequence))")
        request.url = request.url.flatMap {
            var parts = URLComponents(url: $0, resolvingAgainstBaseURL: false)
            parts?.scheme = $0.scheme == "http" ? "ws" : "wss"
            return parts?.url
        }
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 8 * 1024 * 1024
        return socket
    }

    // MARK: Plumbing

    static func segment(_ text: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return text.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }

    private func request(_ method: String, _ path: String) -> URLRequest {
        var request = URLRequest(url: URL(string: address + path)!)
        request.httpMethod = method
        if !credentials.accessToken.isEmpty {
            request.setValue("Bearer \(credentials.accessToken)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func call<Answer: Decodable>(_ method: String, _ path: String) async throws -> Answer {
        try JSONDecoder().decode(Answer.self, from: await raw(method, path, nil))
    }

    private func call<Answer: Decodable>(_ method: String, _ path: String, _ body: some Encodable) async throws -> Answer {
        try JSONDecoder().decode(Answer.self, from: await raw(method, path, JSONEncoder().encode(body)))
    }

    private func send(_ method: String, _ path: String) async throws { _ = try await raw(method, path, nil) }

    private func send(_ method: String, _ path: String, _ body: some Encodable) async throws {
        _ = try await raw(method, path, JSONEncoder().encode(body))
    }

    private func raw(_ method: String, _ path: String, _ body: Data?, timeout: TimeInterval? = nil) async throws -> Data {
        var request = request(method, path)
        if let timeout { request.timeoutInterval = timeout }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await translated { [session, request] in try await session.data(for: request) }
        try check(response, data)
        return data
    }

    /// Swaps "the proxy said no" for the reason the link gave.
    private func translated<Value>(_ work: () async throws -> Value) async throws -> Value {
        do {
            return try await work()
        } catch {
            if Task.isCancelled { throw CancellationError() }
            if pin?.hasSeenStranger == true {
                throw PlainError("This isn't the computer you paired with. Scan a new code to be safe.")
            }
            throw proxy?.takeFailure()
                ?? PlainError("Couldn't reach your computer. Check that it's awake and Teyrin is open.")
        }
    }

    private func check(_ response: URLResponse, _ data: Data) throws {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard !(200..<300).contains(status) else { return }
        let body = try? JSONDecoder().decode(JSONValue.self, from: data)
        if status == 401 { throw CompanionError.unpaired(expired: body?["code"]?.string == "token_expired") }
        throw CompanionError.refused(status: status, message: body?["error"]?.string ?? "Your computer couldn't do that.")
    }
}

public enum ApprovalDecision: String, Sendable {
    case allowOnce = "allow_once"
    case allowSession = "allow_session"
    case deny
}
