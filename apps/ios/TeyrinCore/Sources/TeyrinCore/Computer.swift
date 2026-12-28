import Foundation

/// What the screens need from the computer. Tests stand in for it.
public protocol Computer: Sendable {
    func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate>
    func stop()
    func bootstrap() async throws -> Bootstrap
    func renewToken() async throws -> TokenRenewal
    func conversation(_ id: String) async throws -> ConversationDetail
    func rename(_ id: String, title: String) async throws
    func pin(_ id: String, _ pinned: Bool) async throws
    func delete(_ id: String) async throws
    func startChat(_ chat: ChatStart) async throws -> ChatStarted
    func cancelChat(runId: String) async throws
    func clearIncognito(_ id: String) async throws
    func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded
    func selectProject(_ id: String) async throws -> ProjectsResponse
    func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws
    func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions
    func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse
    func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL
    func requestCloudSyncHandoff() async throws -> CloudSyncHandoffResponse
    func missionControl() async throws -> MissionControlResponse
    func dismissGoalRun(goalRunId: String) async throws -> MissionControlDismissResponse
    func chiefOfStaff() async throws -> ChiefOfStaffResponse
    func runChiefOfStaffBrief() async throws -> ChiefOfStaffResponse
    func approveChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffApproveResponse
    func dismissChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffResponse
}

public extension Computer {
    func requestCloudSyncHandoff() async throws -> CloudSyncHandoffResponse {
        throw PlainError("Cloud Sync handoff isn't supported by this computer yet. Update Teyrin on your computer.")
    }

    func missionControl() async throws -> MissionControlResponse {
        MissionControlResponse(campaigns: [])
    }

    func dismissGoalRun(goalRunId: String) async throws -> MissionControlDismissResponse {
        throw PlainError("Discarding coding runs isn't supported by this computer yet.")
    }

    func chiefOfStaff() async throws -> ChiefOfStaffResponse {
        ChiefOfStaffResponse(briefing: nil, activeSpecialistCount: 0)
    }

    func runChiefOfStaffBrief() async throws -> ChiefOfStaffResponse {
        throw PlainError("Daily brief isn't supported by this computer yet.")
    }

    func approveChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffApproveResponse {
        throw PlainError("Daily brief isn't supported by this computer yet.")
    }

    func dismissChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffResponse {
        throw PlainError("Daily brief isn't supported by this computer yet.")
    }
}

extension CompanionAPI: Computer {
    public func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
        LiveConnection(api: self).updates(lastSequence: lastSequence)
    }
}
