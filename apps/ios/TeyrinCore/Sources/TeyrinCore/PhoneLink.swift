import CryptoKit
import Foundation
import Network
import os
import Security

/*
 Reaching the computer through Teyrin's hosted phone link.

 The phone and the computer each open a connection to the link, which passes
 bytes between them. Inside runs ordinary TLS that ends on the computer. The
 phone accepts only the certificate named in the code it scanned, so the link
 can't read what passes, change it, or pretend to be the computer.

 URLSession can't be given a connection of our own, but it can be given a
 proxy. So the app runs a tiny one, for itself, inside itself: URLSession asks
 it for the computer, and it hands back a connection through the link.

 The wire format is packages/companion-protocol/src/link.ts.
 */

enum LinkFrame {
    static let data: UInt8 = 1
    static let credit: UInt8 = 2
    static let maxChunk = 64 * 1024
    static let window = 1024 * 1024
    static let creditStep = 256 * 1024
}

/// A computer on the link, and the certificate it must show.
struct LinkTarget: Equatable, Sendable {
    /// What the computer is called inside the app. The name is never looked up
    /// and never leaves the phone. Its real address can't be used: every name
    /// ending in .app is on Apple's strict list, where a certificate of our own
    /// is refused whatever the app says. Info.plist makes the exception for
    /// this name only.
    static let host = "computer.internal"

    let relayUrl: URL
    let certificateSha256: Data

    /// Nil when the computer is reached directly. An address on the link
    /// without a usable certificate is refused, never tried without one.
    static func of(serverUrl: String, fingerprint: String) throws -> LinkTarget? {
        let url = URLComponents(string: serverUrl)
        let host = url?.host ?? ""
        let dot = host.firstIndex(of: ".") ?? host.endIndex
        let linkId = String(host[..<dot])
        let relayHost = host[dot...].dropFirst()
        let isLink = linkId.range(of: "^[a-z2-7]{32}$", options: .regularExpression) != nil && !relayHost.isEmpty
        let isNamed = fingerprint.hasPrefix("cert_")
        if !isLink, !isNamed { return nil }
        guard isLink, isNamed, url?.scheme == "https",
              let sha256 = Data(base64URL: String(fingerprint.dropFirst(5))), sha256.count == 32
        else { throw PlainError("Scan the code on your computer to connect this way.") }
        var relay = URLComponents()
        relay.scheme = "wss"
        #if DEBUG
        if relayHost == "localhost" { relay.scheme = "ws" }
        #endif
        relay.host = String(relayHost)
        relay.port = url?.port
        relay.path = "/v1/phone/\(linkId)"
        guard let relayUrl = relay.url else { throw PlainError("The computer's address isn't valid.") }
        return LinkTarget(relayUrl: relayUrl, certificateSha256: sha256)
    }
}

extension Data {
    init?(base64URL text: String) {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        self.init(base64Encoded: base64)
    }

    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

/// Accepts one certificate and nothing else, whoever signed it. The TLS
/// handshake proves the other end holds its private key.
final class PinnedSessionDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, Sendable {
    let target: LinkTarget
    private let sawStranger = OSAllocatedUnfairLock(initialState: false)

    init(target: LinkTarget) { self.target = target }

    /// Whether something other than the paired computer has answered.
    var hasSeenStranger: Bool { sawStranger.withLock { $0 } }

    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
            return (.performDefaultHandling, nil)
        }
        guard space.host == LinkTarget.host, let trust = space.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first,
              Data(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)) == target.certificateSha256
        else {
            sawStranger.withLock { $0 = true }
            return (.cancelAuthenticationChallenge, nil)
        }
        return (.useCredential, URLCredential(trust: trust))
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? { nil }
}

/// The proxy inside the app. It answers only this app, and leads only to the
/// one computer.
final class LinkProxy: @unchecked Sendable {
    // Everything below is touched only on `queue`.
    private let queue = DispatchQueue(label: "app.teyrin.link")
    private let target: LinkTarget
    private let relay: URLSession
    private let listener: NWListener
    private let username = UUID().uuidString
    private let password = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).hex }
    private var tunnels: [ObjectIdentifier: LinkTunnel] = [:]
    private var starting: CheckedContinuation<NWEndpoint.Port, Error>?
    private var isStopped = false
    private var failure: PlainError?

    init(target: LinkTarget) throws {
        self.target = target
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        relay = URLSession(configuration: configuration)
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        listener = try NWListener(using: parameters)
    }

    /// Waits for the proxy to be listening and says how URLSession uses it.
    func start() async throws -> ProxyConfiguration {
        let port: NWEndpoint.Port = try await withCheckedThrowingContinuation { continuation in
            queue.async { [self] in
                starting = continuation
                listener.stateUpdateHandler = { [weak self] in self?.listenerChanged($0) }
                listener.newConnectionHandler = { [weak self] in self?.accept($0) }
                listener.start(queue: queue)
            }
        }
        let proxy = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: .ipv4(.loopback), port: port))
        proxy.applyCredential(username: username, password: password)
        return proxy
    }

    func stop() {
        queue.async { [self] in
            isStopped = true
            listener.cancel()
            tunnels.values.forEach { $0.close() }
            tunnels = [:]
            relay.invalidateAndCancel()
        }
    }

    /// Why the link last refused, for a request that has just failed.
    func takeFailure() -> PlainError? {
        queue.sync {
            defer { failure = nil }
            return failure
        }
    }

    private func listenerChanged(_ state: NWListener.State) {
        switch state {
        case .ready: starting?.resume(returning: listener.port ?? .any)
        case .failed(let error): starting?.resume(throwing: error)
        case .cancelled: starting?.resume(throwing: CancellationError())
        default: return
        }
        starting = nil
    }

    private func accept(_ connection: NWConnection) {
        guard !isStopped else { return connection.cancel() }
        connection.start(queue: queue)
        readRequest(connection, soFar: Data())
    }

    private func readRequest(_ connection: NWConnection, soFar: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8 * 1024) { [weak self] data, _, isOver, error in
            guard let self, let data, error == nil else { return connection.cancel() }
            let head = soFar + data
            guard head.suffix(4) == Data("\r\n\r\n".utf8) else {
                // Nothing may follow the request until it has been answered.
                if isOver || head.count > 8 * 1024 { return connection.cancel() }
                return readRequest(connection, soFar: head)
            }
            answer(connection, request: String(decoding: head, as: UTF8.self))
        }
    }

    private func answer(_ connection: NWConnection, request: String) {
        let lines = request.components(separatedBy: "\r\n")
        let expected = "Basic " + Data("\(username):\(password)".utf8).base64EncodedString()
        let isOurs = lines.dropFirst().contains {
            let field = $0.split(separator: ":", maxSplits: 1)
            return field.count == 2 && field[0].lowercased() == "proxy-authorization"
                && field[1].trimmingCharacters(in: .whitespaces) == expected
        }
        guard isOurs else {
            let refusal = "HTTP/1.1 407 Proxy Authentication Required\r\n"
                + "Proxy-Authenticate: Basic realm=\"Teyrin\"\r\nContent-Length: 0\r\n\r\n"
            connection.send(content: Data(refusal.utf8), completion: .contentProcessed { [weak self] _ in
                self?.readRequest(connection, soFar: Data())
            })
            return
        }
        guard lines[0].hasPrefix("CONNECT \(LinkTarget.host):443 ") else { return connection.cancel() }
        let tunnel = LinkTunnel(
            connection: connection, socket: relay.webSocketTask(with: target.relayUrl), queue: queue
        ) { [weak self] tunnel, error in
            if let error { self?.failure = error }
            self?.tunnels[ObjectIdentifier(tunnel)] = nil
        }
        tunnels[ObjectIdentifier(tunnel)] = tunnel
        tunnel.open()
    }
}

/// Carries one connection's bytes over a WebSocket to the link.
private final class LinkTunnel: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    // Everything below is touched only on `queue`.
    private let connection: NWConnection
    private let socket: URLSessionWebSocketTask
    private let queue: DispatchQueue
    private let onOver: (LinkTunnel, PlainError?) -> Void
    private var isOpen = false
    private var isClosed = false
    private var isReading = false
    private var credit = LinkFrame.window
    private var unread = 0
    private var written = 0

    init(
        connection: NWConnection, socket: URLSessionWebSocketTask, queue: DispatchQueue,
        onOver: @escaping (LinkTunnel, PlainError?) -> Void
    ) {
        self.connection = connection
        self.socket = socket
        self.queue = queue
        self.onOver = onOver
    }

    func open() {
        socket.delegate = self
        socket.resume()
    }

    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
    ) {
        queue.async { [self] in
            guard !isClosed else { return }
            isOpen = true
            connection.send(
                content: Data("HTTP/1.1 200 Connection established\r\n\r\n".utf8), completion: .contentProcessed { _ in }
            )
            readFromApp()
            readFromLink()
        }
    }

    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
    ) {
        queue.async { [self] in close() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async { [self] in
            guard !isOpen, !isClosed else { return close() }
            let status = (task.response as? HTTPURLResponse)?.statusCode
            let message = switch status {
            case 503: "Your computer isn't connected. Check that it's awake and Teyrin is open."
            case 429: "The phone connection is busy. Try again in a few minutes."
            default: "Couldn't reach Teyrin's phone connection. Check your internet and try again."
            }
            close(PlainError(message))
        }
    }

    private func readFromApp() {
        guard !isClosed, !isReading, credit > 0 else { return }
        isReading = true
        connection.receive(
            minimumIncompleteLength: 1, maximumLength: min(credit, LinkFrame.maxChunk)
        ) { [self] data, _, isOver, error in
            isReading = false
            if let data, !data.isEmpty, !isClosed {
                credit -= data.count
                socket.send(.data(Data([LinkFrame.data]) + data)) { [self] error in
                    queue.async { [self] in
                        if error != nil { close() } else { readFromApp() }
                    }
                }
                if isOver { close() }
            } else if isOver || error != nil {
                close()
            }
        }
    }

    private func readFromLink() {
        socket.receive { [self] result in
            queue.async { [self] in
                guard !isClosed else { return }
                guard case .success(.data(let frame)) = result, accept(frame) else { return close() }
                readFromLink()
            }
        }
    }

    private func accept(_ frame: Data) -> Bool {
        let payload = frame.dropFirst()
        switch frame.first {
        case LinkFrame.data where (1...LinkFrame.maxChunk).contains(payload.count):
            unread += payload.count
            guard unread <= LinkFrame.window else { return false }
            connection.send(content: payload, completion: .contentProcessed { [self] error in
                guard error == nil else { return close() }
                written += payload.count
                guard written >= LinkFrame.creditStep, !isClosed else { return }
                unread -= written
                let amount = withUnsafeBytes(of: UInt32(written).bigEndian) { Data($0) }
                written = 0
                socket.send(.data(Data([LinkFrame.credit]) + amount)) { _ in }
            })
            return true
        case LinkFrame.credit where payload.count == 4:
            let more = Int(payload.reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
            credit += more
            guard more > 0, credit <= LinkFrame.window else { return false }
            readFromApp()
            return true
        default:
            return false
        }
    }

    func close() { close(nil) }

    private func close(_ failure: PlainError?) {
        guard !isClosed else { return }
        isClosed = true
        socket.cancel(with: .normalClosure, reason: nil)
        if let failure {
            let refusal = Data("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
            connection.send(content: refusal, completion: .contentProcessed { _ in })
            onOver(self, failure)
        } else {
            onOver(self, nil)
        }
        // Say it's over, then give the app a moment to read what already came.
        connection.send(
            content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in }
        )
        queue.asyncAfter(deadline: .now() + 5) { [connection] in connection.cancel() }
    }
}
