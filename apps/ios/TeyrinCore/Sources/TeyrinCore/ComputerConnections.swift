import Foundation

/// An app the owner has signed in to on the computer.
public struct ComputerConnection: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var name: String
    @Lenient public var connected: Bool
    /// "on", "off", or "never" when it only works through the computer.
    public var whenOff: String?
    public var cloudConnectorId: String?
}

public struct ComputerConnections: Codable, Equatable, Sendable {
    struct Sharing: Codable, Equatable, Sendable {
        var state: String
        /// The ones that could not be shared just now.
        var failed: [String]?
    }

    @Lenient public var connections: [ComputerConnection]
    /// Missing from a computer that is too old to offer it.
    var sharing: Sharing?

    public var connected: [ComputerConnection] { connections.filter(\.connected) }
    public var isShared: Bool { sharing?.state == "on" }
    /// Whether this phone may ask to use them while the computer is off.
    public var canShare: Bool { sharing?.state == "on" || sharing?.state == "off" }
}

struct ConnectionSharingRequest: Encodable {
    let enabled: Bool
    let connectionId: String?
}

extension AppStore {
    /// Apps added on this phone, so not the computer's.
    public var ownConnectors: [CloudConnector] {
        let shared = Set(computerConnections?.connections.compactMap(\.cloudConnectorId) ?? [])
        return cloudConnectors.filter { !shared.contains($0.connectorId) }
    }

    /// What using the computer's apps while it is off needs, in one line.
    public var connectionSharingNote: String? {
        guard phase == .paired else { return nil }
        let host = hostName.isEmpty ? "your computer" : hostName
        guard let computerConnections else {
            return connection == .connected ? nil : "\(host) can't be reached right now, so its apps can't be shown."
        }
        return switch computerConnections.sharing?.state {
        case "on" where cloudPlanName == nil: "\(host) is sharing its apps. Link this phone to your plan in Settings to use them."
        case "on": "Anything new you connect on \(host) works here too."
        case "off": "Let this phone keep using these while \(host) is off. You don't sign in again: just say yes once on \(host)."
        case "needs_plan": "Using these while \(host) is off comes with a Teyrin plan."
        case "needs_sync": "To use these while \(host) is off, first turn on Cloud Sync there, in Settings."
        case nil: "Update Teyrin on \(host) to use these while it is off."
        default: nil
        }
    }

    public func refreshComputerConnections() async {
        guard phase == .paired, connection == .connected, let computer else { return }
        guard let loaded = try? await computer.connections(), computer === self.computer else { return }
        computerConnections = loaded
    }

    /// Lets this phone use the computer's apps while it is off, all of them or one. The computer asks its owner first.
    public func shareComputerConnections(_ enabled: Bool, only id: String? = nil) async {
        guard let computer, connection == .connected, !isSharingConnections else { return }
        isSharingConnections = true
        defer { isSharingConnections = false }
        do {
            let answer = try await computer.shareConnections(enabled, only: id)
            guard computer === self.computer else { return }
            computerConnections = answer
            if let failed = answer.sharing?.failed, !failed.isEmpty {
                notice = "\(failed.formatted(.list(type: .and).locale(Locale(identifier: "en_GB")))) couldn't be shared just now."
            }
            await refreshCloudConnectors(silent: true)
        } catch {
            guard computer === self.computer else { return }
            notice = error.localizedDescription
        }
    }
}
