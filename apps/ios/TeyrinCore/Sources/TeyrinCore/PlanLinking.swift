import Foundation

/// What the paired computer says about its own plan.
public struct ComputerCloudStatus: Codable, Equatable, Sendable {
    @Lenient public var hasPaidPlan: Bool
    public var planId: String?
    public var planName: String?
    @Lenient public var syncEnabled: Bool
    /// The plan covers this phone, so it links without anyone being asked.
    @Lenient public var phonesLinkThemselves: Bool
}

/// One code sets up another of the owner's devices: the plan's single-use code,
/// then the key that opens their synced chats. Teyrin's servers only ever see the
/// first half. Either half is accepted alone, as older versions gave.
public struct PlanCode: Equatable, Sendable {
    public var activationCode: String?
    public var recoveryKey: String?

    public var text: String { [activationCode, recoveryKey].compactMap { $0 }.joined(separator: "-") }

    public init(activationCode: String?, recoveryKey: String?) {
        self.activationCode = activationCode
        self.recoveryKey = recoveryKey
    }

    public init(reading raw: String) throws {
        // A long code picks up line breaks when it is sent in a message.
        var text = raw.uppercased().replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        if let key = text.range(of: "TEYRIN-SYNC-(?:[0-9A-F]{8}-){8}[0-9A-F]{4}", options: .regularExpression) {
            recoveryKey = String(text[key])
            text.removeSubrange(key)
        } else if text.contains("TEYRIN-SYNC-") {
            throw PlainError("Part of that code is missing. Copy it again and paste all of it.")
        }
        let rest = text.trimmingCharacters(in: CharacterSet(charactersIn: "-."))
        activationCode = rest.isEmpty ? nil : rest
        if activationCode == nil, recoveryKey == nil { throw PlainError("Paste the code from your other device.") }
    }
}

/// What a plan starts by itself, in the same words as on the computer.
public let planCovers = "your chats, projects, memories and AI model keys sync to your other devices, locked with a key that only your devices hold. Apps you connect also work here while your computer is off, so Teyrin Cloud keeps an encrypted copy of those sign-ins to use for you. Sending, changing, deleting and paying still ask you first. Private and Incognito chats are never synced."

extension AppStore {
    private static let staysSignedOutKey = "staysOutOfComputerPlan"

    /// Clearing the cloud from this phone lasts until the owner links it again.
    var staysOutOfComputerPlan: Bool {
        get { defaults.bool(forKey: Self.staysSignedOutKey) }
        set { defaults.set(newValue, forKey: Self.staysSignedOutKey) }
    }

    /// The computer has a plan or synced chats that this phone does not have yet.
    public var canLinkToComputerPlan: Bool {
        guard phase == .paired, let status = computerCloudStatus else { return false }
        let needsPlan = !(status.planName ?? "").isEmpty && (cloudPlanName ?? "").isEmpty
        let needsSync = status.syncEnabled && !cloudSyncEnabled && !hasConfiguredRecoveryKey
        return needsPlan || needsSync
    }

    /// Subscribing on the computer covers this phone, so it links by itself. Tried
    /// once: if it does not work, the button in Settings is still there to press.
    func linkToComputerPlan(_ status: ComputerCloudStatus?) {
        computerCloudStatus = status
        guard let status, canLinkToComputerPlan, !cloudSyncBusy, !staysOutOfComputerPlan,
              status.phonesLinkThemselves || pairedWithPlanReady
        else { return }
        let key = "\(vault.load()?.deviceId ?? ""):\(status.planId ?? ""):\(status.syncEnabled)"
        guard triedLinkingTo.insert(key).inserted else { return }
        pairedWithPlanReady = false
        Task { await importCloudFromPairedComputer(automatic: true) }
    }

    /// Only wanted if every device is lost, so it is there to find, not pushed at people.
    public func showRecoveryKey() { shownRecoveryKey = vault.loadCloudAccount().recoveryKey }

    public func hideRecoveryKey() { shownRecoveryKey = nil }
}
