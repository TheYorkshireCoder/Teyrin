import Foundation
import Testing
@testable import TeyrinCore

/// A computer and the cloud hold the same project under different ids. The
/// phone shows it once, and keeps every message in the chat's own project.
@MainActor struct ProjectCopiesTests {
    private static let early = "2026-12-30T10:00:00Z"
    private static let late = "2026-12-31T10:00:00Z"

    private final class Vault: CredentialStore, @unchecked Sendable {
        var credentials: Credentials?
        var cloud: CloudAccountVault
        init(linked: Bool) {
            credentials = linked ? Credentials(
                serverUrl: "https://mac.example", accessToken: "old", deviceId: "d", hostName: "Mac",
                fingerprint: "fp_12345678"
            ) : nil
            let plan = #"{"subscriptionId":"sub_1","deviceId":"phone","plan":"pro","paidThrough":2000000000000,"expiresAt":2000000000000}"#
            let code = Data(plan.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
            let madeUp = ["teyrin1", code, "sig"].joined(separator: ".")
            cloud = CloudAccountVault(
                licenceToken: madeUp, planId: "pro", planName: "Pro",
                recoveryKey: CloudSyncCrypto.generateRecoveryKey(), syncEnabled: true
            )
        }
        func load() -> Credentials? { credentials }
        func save(_ credentials: Credentials) throws { self.credentials = credentials }
        func clear() { credentials = nil }
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
        func clearCloudAccount() { cloud = CloudAccountVault() }
    }

    private final class Cloud: CloudSyncNetworkAPI, @unchecked Sendable {
        var waiting: [SyncPlaintextRecord] = []
        var pushed: [SyncPlaintextRecord] = []
        var pulls = 0
        private var cursor: Int64 = 0

        func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
            defer { waiting = [] }
            pulls += 1
            cursor += Int64(waiting.count)
            return SyncPullResult(nextCursor: cursor, records: waiting)
        }

        func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
            pushed += records
            return SyncPushResult(accepted: records.count, cursor: cursor, skippedIds: [])
        }

        func hasNews(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> Bool {
            !waiting.isEmpty
        }

        func lastChat(_ id: String? = nil) -> SyncPlaintextRecord? {
            pushed.last { $0.kind == "conversation_delta" && (id == nil || $0.id == id) }
        }
    }

    private final class Model: DirectAiGateway, @unchecked Sendable {
        @Locked var instructions: [String] = []
        /// Runs while the reply is still being written.
        var duringReply: (@MainActor @Sendable () async -> Void)?
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?,
            billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> String {
            instructions.append(systemPrompt ?? "")
            await duringReply?()
            await onDelta("Done.")
            return "Done."
        }
    }

    private final class Mac: Computer, @unchecked Sendable {
        var state = DemoData.bootstrap()
        var starts: [ChatStart] = []
        nonisolated func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
            AsyncStream { $0.yield(.connected) }
        }
        nonisolated func stop() {}
        func bootstrap() async throws -> Bootstrap { state }
        func renewToken() async throws -> TokenRenewal { TokenRenewal(accessToken: "new") }
        func conversation(_ id: String) async throws -> ConversationDetail {
            ConversationDetail(id: id, title: "Chat", activeRunId: nil, messages: [])
        }
        func rename(_ id: String, title: String) async throws {}
        func pin(_ id: String, _ pinned: Bool) async throws {}
        func delete(_ id: String) async throws {}
        func startChat(_ chat: ChatStart) async throws -> ChatStarted {
            starts.append(chat)
            return ChatStarted(runId: "r\(starts.count)", conversationId: chat.conversationId ?? "new", runActive: false)
        }
        func cancelChat(runId: String) async throws {}
        func clearIncognito(_ id: String) async throws {}
        func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded { throw PlainError("no") }
        func selectProject(_ id: String) async throws -> ProjectsResponse { throw PlainError("no") }
        func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {}
        func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions { throw PlainError("no") }
        func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse { throw PlainError("no") }
        func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL { throw PlainError("no") }
    }

    private let cloud = Cloud()
    private let model = Model()
    private let mac = Mac()

    private func project(_ id: String, _ name: String, in parent: String? = nil) -> Project {
        Project(id: id, name: name, description: nil, conversationCount: 0, parentProjectId: parent)
    }

    private func syncId(_ name: String) -> String { JoinedProjects.cloudProjectId(name) }

    /// What a computer puts in the cloud for a project.
    private func record(
        _ name: String, in parent: String? = nil, saysPlace: Bool = true, formerly: [String] = [],
        instructions: String = "", revision: Int = 1, updatedAt: String = early
    ) -> SyncPlaintextRecord {
        var payload: [String: JSONValue] = [
            "archived": .bool(false), "instructions": .string(instructions), "name": .string(name),
        ]
        if saysPlace { payload["parentProjectId"] = parent.map { .string(syncId($0)) } ?? .null }
        if !formerly.isEmpty { payload["formerIds"] = .array(formerly.map { .string(syncId($0)) }) }
        return SyncPlaintextRecord(id: syncId(name), kind: "project", payload: payload, revision: revision, updatedAt: updatedAt)
    }

    private func chat(_ id: String, in name: String?, revision: Int = 1, updatedAt: String = late) -> SyncPlaintextRecord {
        SyncPlaintextRecord(
            id: id, kind: "conversation_delta",
            payload: [
                "title": .string("Chat \(id)"),
                "projectId": name.map { .string(syncId($0)) } ?? .null,
                "messages": .array([.object(["role": .string("user"), "content": .string("Hello")])]),
            ],
            revision: revision, updatedAt: updatedAt
        )
    }

    private func phone(linked: Bool) async -> AppStore {
        mac.state.pendingApprovals = []
        mac.state.activeProjectId = "project_teyrin"
        mac.state.projects = [
            project("project_dev", "Development"),
            project("project_teyrin", "Teyrin", in: "project_dev"),
            project("project_meadow", "Meadow"),
            project("project_unit", "C012 Unit K, Riverside", in: "project_meadow"),
        ]
        mac.state.conversations = [
            ConversationSummary(id: "shared", title: "Shared", updatedAt: Date(iso8601: Self.early)!, projectId: "project_teyrin"),
            ConversationSummary(id: "loose", title: "Loose", updatedAt: Date(iso8601: Self.early)!),
        ]
        let defaults = UserDefaults(suiteName: "projects.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(
            vault: Vault(linked: linked), defaults: defaults, appVersion: "1.0.0", connect: { [mac] _ in mac },
            directAi: model, cloudSyncApi: cloud, cloudCache: Wave2PhaseCDTests.MemCache()
        )
        if linked {
            store.activate()
            for _ in 0..<400 where !(store.connection == .connected && store.hasLoaded) {
                try? await Task.sleep(for: .milliseconds(5))
            }
        }
        await store.syncCloudVaultNow(silent: true)
        return store
    }

    private func tree(_ store: AppStore) -> [String] {
        ProjectGroup.organise(store.projects).flatMap { group in
            [group.project.name] + group.children.map { "\(group.project.name) > \($0.name)" }
        }
    }

    private func project(of id: String, in store: AppStore) -> String? {
        store.conversations.first { $0.id == id }?.projectId
    }

    @Test func thePhoneWorksOutTheSameCloudIdAsTheComputer() {
        // From canonicalSyncProjectKey in the desktop app.
        #expect(syncId("Development") == "syncproj_875b9380866e9d56")
        #expect(syncId("  C012  Unit K,\u{a0}Riverside ") == "syncproj_441e188854896576")
        #expect(syncId("ÉCOLE Zürich") == "syncproj_7112a8fbdb695f9d")
    }

    @Test func aLinkedPhoneListsEachProjectOnceInsideItsParent() async {
        cloud.waiting = ["Development", "Teyrin", "Meadow", "C012 Unit K, Riverside", "Holiday"].map { record($0, saysPlace: false) }
        cloud.waiting += [chat("shared", in: "Teyrin"), chat("from_cloud", in: "Teyrin")]
        let store = await phone(linked: true)

        #expect(tree(store) == [
            "Development", "Development > Teyrin", "Meadow", "Meadow > C012 Unit K, Riverside", "Holiday",
        ])
        #expect(project(of: "shared", in: store) == "project_teyrin")
        #expect(project(of: "from_cloud", in: store) == "project_teyrin")
        // The computer's own projects are changed on the computer.
        #expect(store.projects.allSatisfy { store.editableProject($0.id) == nil })
    }

    @Test func theCloudAloneGivesTheSameTreeAndFollowsMovesAndNewNames() async {
        // A project can arrive before the one it sits inside.
        cloud.waiting = [
            record("Unit K", in: "Meadow", instructions: "Use metres."), record("Meadow"), record("Development"),
            record("Teyrin", in: "Development"), chat("plans", in: "Unit K"),
        ]
        let store = await phone(linked: false)
        #expect(tree(store) == ["Development", "Development > Teyrin", "Meadow", "Meadow > Unit K"])
        store.selectedProjectFilterId = syncId("Unit K")

        cloud.waiting = [
            record("C012 Unit K", in: "Meadow", formerly: ["Unit K"], instructions: "Use metres.", updatedAt: Self.late),
            record("Teyrin", revision: 2, updatedAt: Self.late),
        ]
        await store.syncCloudVaultNow(silent: true)

        #expect(tree(store) == ["Development", "Meadow", "Meadow > C012 Unit K", "Teyrin"])
        #expect(store.selectedProjectFilterId == syncId("C012 Unit K"))
        #expect(project(of: "plans", in: store) == syncId("C012 Unit K"))
        #expect(store.project(for: "plans")?.instructions == "Use metres.")
        #expect(!cloud.pushed.contains { $0.kind == "project" })
    }

    @Test func aChatTakenOutOfItsProjectOnAComputerIsOutOfItHere() async {
        cloud.waiting = [record("Roof"), chat("quote", in: "Roof")]
        let store = await phone(linked: false)
        #expect(project(of: "quote", in: store) == syncId("Roof"))

        cloud.waiting = [chat("quote", in: nil, revision: 2)]
        await store.syncCloudVaultNow(silent: true)
        #expect(store.conversations.count == 1)
        #expect(project(of: "quote", in: store) == nil)
    }

    @Test func changesMadeElsewhereArriveByThemselvesAndOnlyThenIsAnythingFetched() async {
        cloud.waiting = [record("Roof"), chat("quote", in: "Roof")]
        let store = await phone(linked: false)
        let pulls = cloud.pulls

        #expect(await store.catchUpWithCloud(everything: false))
        #expect(cloud.pulls == pulls)

        cloud.waiting = [chat("quote", in: nil, revision: 2)]
        #expect(await store.catchUpWithCloud(everything: false))
        #expect(cloud.pulls == pulls + 1)
        #expect(project(of: "quote", in: store) == nil)

        // A chat being answered is left alone, and looked at again afterwards.
        cloud.waiting = [chat("quote", in: "Roof", revision: 3)]
        store.chat.isSending = true
        #expect(await store.catchUpWithCloud(everything: true) == false)
        #expect(cloud.pulls == pulls + 1)
        store.chat.isSending = false
        #expect(await store.catchUpWithCloud(everything: false))
        #expect(project(of: "quote", in: store) == syncId("Roof"))
    }

    @Test func aChatMovedHereSaysSoToTheComputers() async {
        cloud.waiting = [record("Roof"), record("Kitchen"), chat("quote", in: "Roof")]
        let store = await phone(linked: false)

        await store.assignConversation("quote", toProject: syncId("Kitchen"))
        #expect(project(of: "quote", in: store) == syncId("Kitchen"))
        #expect(cloud.lastChat("quote")?.payload["projectId"] == .string(syncId("Kitchen")))
        #expect(cloud.lastChat("quote")?.payload["followsPlaces"] == .bool(true))

        await store.assignConversation("quote", toProject: nil)
        #expect(project(of: "quote", in: store) == nil)
        #expect(cloud.lastChat("quote")?.payload["projectId"] == .null)
        // A computer's project does not list its chats, so there is nothing to send for it.
        #expect(!cloud.pushed.contains { $0.kind == "project" })
    }

    @Test func aCloudChatInAProjectOfTheComputerKeepsItsInstructionsAndTheSharedId() async {
        cloud.waiting = [record("Teyrin", in: "Development", instructions: "Answer in rhyme.")]
        let store = await phone(linked: true)
        await store.setPreferCloudChat(true)

        store.chat.draft = "Name three rivers"
        await store.send()

        #expect(model.instructions.last?.contains("Answer in rhyme.") == true)
        let sent = cloud.lastChat()
        #expect(sent?.payload["projectId"] == .string(syncId("Teyrin")))
        #expect(project(of: sent?.id ?? "", in: store) == "project_teyrin")
    }

    @Test func cardsDrawnOnAComputerSurviveAReplyFromThePhone() async {
        let drawn = "Rent went up.\n```teyrin-chart\n{}\n```"
        var shared = chat("rent", in: nil)
        shared.payload["messages"] = .array([
            .object(["role": .string("user"), "content": .string("Chart the rent"), "richContent": .string("Not for a question")]),
            .object([
                "role": .string("assistant"), "content": .string("Rent went up."), "richContent": .string(drawn),
                "citations": .array([.object([
                    "id": .string("1"), "title": .string("Survey"), "locator": .string("https://survey.example"), "claim": .string("Up 4%"),
                ])]),
            ]),
        ])
        cloud.waiting = [shared]
        let store = await phone(linked: false)
        store.open(store.conversations.first { $0.id == "rent" }!)
        #expect(store.chat.messages.map(\.richContent) == [nil, drawn])

        store.chat.draft = "And next year?"
        await store.send()
        let sent = cloud.lastChat("rent")?.payload["messages"]?.array ?? []
        #expect(sent.count == 4)
        #expect(sent[1]["content"] == .string("Rent went up."))
        #expect(sent[1]["richContent"] == .string(drawn))
        #expect(sent[1]["citations"]?.array?.first?["claim"] == .string("Up 4%"))
    }

    @Test func aCloudReplyStaysWhereItsMessageWasSent() async {
        cloud.waiting = [record("Roof"), record("Kitchen"), chat("loose_cloud", in: nil)]
        let store = await phone(linked: false)
        let kitchen = syncId("Kitchen")
        store.selectedProjectFilterId = syncId("Roof")
        // The owner looks at another project while the reply is being written.
        model.duringReply = { store.selectedProjectFilterId = kitchen }

        store.chat.draft = "What does felt cost?"
        await store.send()
        let first = cloud.lastChat()
        #expect(first?.payload["projectId"] == .string(syncId("Roof")))

        // A chat in no project stays in none, whichever project is being looked at.
        store.open(store.conversations.first { $0.id == "loose_cloud" }!)
        store.chat.draft = "And lead?"
        await store.send()
        #expect(cloud.lastChat("loose_cloud")?.payload["projectId"] == .null)

        // A new chat can be put in no project too.
        store.newChat()
        await store.moveOpenChat(toProject: nil)
        store.chat.draft = "Hello"
        await store.send()
        #expect(cloud.lastChat()?.payload["projectId"] == .null)
    }

    @Test func aMessageToTheComputerGoesToTheChatsOwnProject() async {
        mac.state.codeWorkspaces = [
            CodeWorkspace(id: "w_teyrin", name: "Teyrin", projectId: "project_teyrin", branch: nil),
        ]
        mac.state.activeCodeWorkspaceId = "w_teyrin"
        let store = await phone(linked: true)

        store.chat.draft = "New one"
        await store.send()
        #expect(mac.starts.last?.projectId == "project_teyrin")
        #expect(mac.starts.last?.codeWorkspaceId == "w_teyrin")

        store.open(store.conversations.first { $0.id == "loose" }!)
        store.chat.draft = "Carry on"
        await store.send()
        #expect(mac.starts.last?.conversationId == "loose")
        #expect(mac.starts.last?.projectId == "workspace_root")
        #expect(mac.starts.last?.codeWorkspaceId == nil)
    }

    @Test func noProjectGoesMissingWhenThePlacesDoNotAddUp() {
        let loop = ProjectGroup.organise([project("a", "A", in: "b"), project("b", "B", in: "a")])
        #expect(loop.count == 2)
        let deep = ProjectGroup.organise([project("a", "A"), project("b", "B", in: "a"), project("c", "C", in: "b")])
        #expect(deep.flatMap { [$0.project.id] + $0.children.map(\.id) }.sorted() == ["a", "b", "c"])
    }
}
