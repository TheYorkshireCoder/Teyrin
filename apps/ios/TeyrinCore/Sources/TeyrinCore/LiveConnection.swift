import Foundation

public enum LiveUpdate: Sendable {
    case connected
    case waiting
    case unpaired
    case event(LiveEvent)
}

/// Follows what happens on the computer, reconnecting by itself until stopped.
public struct LiveConnection: Sendable {
    let api: CompanionAPI
    /// Nothing for this long means the connection has gone without saying so.
    var silenceLimit: Duration = .seconds(60)
    var pingEvery: Duration = .seconds(20)

    public init(api: CompanionAPI) { self.api = api }

    /// `lastSequence` is asked for at each connection, so nothing is repeated.
    public func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
        AsyncStream { continuation in
            let work = Task {
                var wait = Duration.seconds(1)
                while !Task.isCancelled {
                    let end = await follow(after: await lastSequence()) {
                        if case .connected = $0 { wait = .seconds(1) }
                        continuation.yield($0)
                    }
                    if end == .unpaired {
                        continuation.yield(.unpaired)
                        break
                    }
                    if Task.isCancelled { break }
                    continuation.yield(.waiting)
                    try? await Task.sleep(for: wait)
                    wait = min(wait * 2, .seconds(30))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in work.cancel() }
        }
    }

    private enum End { case dropped, unpaired }

    private func follow(after sequence: Int, _ yield: (LiveUpdate) -> Void) async -> End {
        let socket = api.liveSocket(after: sequence)
        socket.resume()
        let heard = LastHeard()
        let keeper = Task {
            while !Task.isCancelled {
                try await Task.sleep(for: pingEvery)
                if await heard.elapsed > silenceLimit { return socket.cancel(with: .goingAway, reason: nil) }
                try await socket.send(.string(#"{"type":"ping"}"#))
            }
        }
        defer {
            keeper.cancel()
            socket.cancel(with: .normalClosure, reason: nil)
        }
        return await withTaskCancellationHandler {
            var isConnected = false
            while true {
                do {
                    let message = try await socket.receive()
                    await heard.now()
                    if !isConnected {
                        isConnected = true
                        yield(.connected)
                    }
                    guard case .string(let text) = message,
                          let event = try? JSONDecoder().decode(LiveEvent.self, from: Data(text.utf8))
                    else { continue }
                    yield(.event(event))
                } catch {
                    let isRefused = (socket.response as? HTTPURLResponse)?.statusCode == 401
                    return socket.closeCode.rawValue == 4001 || isRefused ? .unpaired : .dropped
                }
            }
        } onCancel: {
            socket.cancel(with: .normalClosure, reason: nil)
        }
    }
}

private actor LastHeard {
    private var last = ContinuousClock.now
    var elapsed: Duration { last.duration(to: .now) }
    func now() { last = .now }
}
