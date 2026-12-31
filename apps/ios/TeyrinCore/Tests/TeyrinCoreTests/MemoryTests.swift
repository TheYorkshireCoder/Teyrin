import Foundation
import Testing
@testable import TeyrinCore

/// The same cases the computer and Android are held to.
struct MemoryRulesTests {
    private static let cases: JSONValue = {
        let file = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../../../../../packages/contracts/fixtures/memory-steps-3-6-cases.json")
        return try! JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: file))
    }()

    private func list(_ name: String) -> [JSONValue] { Self.cases[name]?.array ?? [] }
    private func text(_ item: JSONValue, _ key: String = "text") -> String { item[key]?.string ?? "" }

    @Test(arguments: [
        ("neverSaveCases", MemoryPolicy.neverSave, 25), ("sensitiveCases", .askFirst, 38),
        ("explicitRememberSensitiveCases", .autoSave, 7), ("clearAutoSaveCases", .autoSave, 22),
    ])
    func whatMayBeSaved(_ name: String, _ expected: MemoryPolicy, _ count: Int) {
        #expect(list(name).count >= count)
        for item in list(name) {
            let decision = MemoryRules.decide(text(item), said: text(item, "userPrompt"))
            #expect(decision.policy == expected, "\(text(item, "id")): \(decision.reason)")
        }
    }

    @Test func everydaySentences() {
        #expect(list("sentences35").count == 35)
        for item in list("sentences35") {
            let isPassing = item["isThrowaway"]?.bool == true
            #expect(MemoryRules.isPassingRemark(text(item)) == isPassing, "\(text(item))")
            if !isPassing { #expect(MemoryRules.decide(text(item)).policy.rawValue == text(item, "expectedPolicy"), "\(text(item))") }
        }
    }

    @Test func endDates() {
        #expect(!list("temporalCases").isEmpty)
        for item in list("temporalCases") {
            let day = item["referenceDate"]?.string ?? text(Self.cases, "referenceDate")
            let expiry = MemoryRules.expiry(of: text(item), today: day)
            guard item["expectedTemporal"]?.bool == true else {
                #expect(expiry == nil, "\(text(item))")
                continue
            }
            #expect((expiry ?? "") > text(item, "expectedExpiresAfter"), "\(text(item)): \(expiry ?? "none")")
            #expect((expiry ?? "9") <= text(item, "expectedExpiresOnOrBefore"), "\(text(item)): \(expiry ?? "none")")
        }
        // 31 December 2026 is a Thursday.
        let day = "2026-12-31"
        #expect(MemoryRules.expiry(of: "Dinner tonight", today: day) == "2027-01-01")
        #expect(MemoryRules.expiry(of: "Away this weekend", today: day) == "2027-01-04")
        #expect(MemoryRules.expiry(of: "Away next weekend", today: day) == "2027-01-11")
        #expect(MemoryRules.expiry(of: "Away next week", today: day) == "2027-01-10")
        #expect(MemoryRules.expiry(of: "Moving next month", today: day) == "2027-01-31")
        #expect(MemoryRules.expiry(of: "MOT is booked for 4 January", today: day) == "2027-01-05")
        #expect(MemoryRules.expiry(of: "My birthday is 4 January", today: day) == nil)
        #expect(MemoryRules.expiry(of: "Exam on 31 February 2027", today: day) == nil)
        #expect(MemoryRules.hasExpired("2026-12-30", today: day) && !MemoryRules.hasExpired("2026-12-31T23:59:59Z", today: day))
    }

    @Test func aHomeOfficeIsNotImmigration() {
        #expect(!list("everydayWordingCases").isEmpty)
        for item in list("everydayWordingCases") {
            let decided = MemoryRules.decide(text(item, "text"), said: text(item, "userPrompt"), modelSaysSensitive: false).policy
            #expect(decided == (text(item, "expectedPolicy") == "auto_save" ? .autoSave : .askFirst), "\(text(item, "text"))")
        }
    }

    @Test func factsInOtherWords() {
        #expect(!list("comparisonCases").isEmpty)
        for item in list("comparisonCases") {
            #expect("\(MemoryRules.compare(text(item, "left"), text(item, "right")))" == text(item, "expected"), "\(text(item, "left"))")
        }
    }

    @Test func thePromptIsTheOneTheComputerUses() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../../../../android/app/src/main/kotlin/com/teyrin/companion/data/MemoryExtractionPolicy.kt")
        #expect(try String(contentsOf: file, encoding: .utf8).contains(MemoryWords.prompt))
    }

    @Test func readsTheSmallModelsAnswer() {
        let found = MemoryRules.operations(from: """
        ```json
        {"operations":[{"action":"UPDATE","text":"You live in York.","supersedesId":"m1","expiresAt":null,"sensitive":false,"messageIndex":2},
        {"op":"ADD","text":"You are going to Alnwick.","supersedesId":"m9","validTo":"2027-01-10T00:00:00Z"},
        {"action":"ADD","text":" "},{"action":"DELETE","supersedesId":"m2"},{"action":"DANCE","text":"x"},7]}
        ```
        """)
        #expect(found.map(\.action) == [.update, .add, .delete])
        #expect(found[0].replacesId == "m1" && found[0].isSensitive == false && found[0].messageNumber == 2 && found[0].expiresAt == nil)
        #expect(found[1].replacesId == nil && found[1].expiresAt == "2027-01-10" && found[1].isSensitive == nil)
        #expect(MemoryRules.operations(from: "Sorry, I can't.").isEmpty)
    }

    @Test func someoneOnAFreeModelIsNotCharged() {
        #expect(MemoryRules.smallModel(providerId: "openrouter", modelId: "z-ai/glm-5.3:free").modelId == "z-ai/glm-5.3:free")
        #expect(MemoryRules.smallModel(providerId: "openrouter", modelId: "openrouter/free").modelId == "openrouter/free")
        #expect(MemoryRules.smallModel(providerId: "openrouter", modelId: "x/big").modelId == "openai/gpt-5-mini")
    }
}

@MainActor struct MemoryKeepingTests {
    private final class Vault: CredentialStore, @unchecked Sendable {
        var credentials: Credentials?
        var cloud: CloudAccountVault
        init(linked: Bool) {
            credentials = linked
                ? Credentials(serverUrl: "https://mac.example", accessToken: "old", deviceId: "d", hostName: "Mac", fingerprint: "fp_12345678")
                : nil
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
        private var cursor: Int64 = 0
        var memories: [SyncPlaintextRecord] { pushed.filter { $0.kind == "memory" } }

        func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
            defer { waiting = [] }
            cursor += Int64(waiting.count)
            return SyncPullResult(nextCursor: cursor, records: waiting)
        }
        func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
            pushed += records
            return SyncPushResult(accepted: records.count, cursor: cursor, skippedIds: [])
        }
        func hasNews(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> Bool { !waiting.isEmpty }
    }

    private final class Model: DirectAiGateway, @unchecked Sendable {
        /// What the small model answers, in turn. When it runs out it does not answer.
        @Locked var found: [String] = []
        @Locked var asked: [(model: String, question: String)] = []
        @Locked var instructions: [String] = []
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?,
            billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> String {
            if systemPrompt == MemoryWords.prompt {
                asked.append((modelId, messages.last?.content ?? ""))
                guard !found.isEmpty else { throw PlainError("No signal") }
                return found.removeFirst()
            }
            instructions.append(systemPrompt ?? "")
            return "Done."
        }
    }

    private final class Mac: Computer, @unchecked Sendable {
        var held: [SharedMemory] = []
        var given: [SharedMemory] = []
        var undone: [MemoryUndo] = []
        var answers: [String: Bool] = [:]
        nonisolated func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> { AsyncStream { $0.finish() } }
        nonisolated func stop() {}
        func bootstrap() async throws -> Bootstrap { DemoData.bootstrap() }
        func renewToken() async throws -> TokenRenewal { TokenRenewal(accessToken: "new") }
        func conversation(_ id: String) async throws -> ConversationDetail { throw PlainError("no") }
        func rename(_ id: String, title: String) async throws {}
        func pin(_ id: String, _ pinned: Bool) async throws {}
        func delete(_ id: String) async throws {}
        func startChat(_ chat: ChatStart) async throws -> ChatStarted { throw PlainError("no") }
        func cancelChat(runId: String) async throws {}
        func clearIncognito(_ id: String) async throws {}
        func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded { throw PlainError("no") }
        func selectProject(_ id: String) async throws -> ProjectsResponse { throw PlainError("no") }
        func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {}
        func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions { throw PlainError("no") }
        func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse { throw PlainError("no") }
        func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL { throw PlainError("no") }
        func memories(since: String?) async throws -> SharedMemories {
            SharedMemories(serverTime: "2026-12-31T12:00:00Z", items: held)
        }
        func share(_ memories: [SharedMemory]) async throws -> SharedMemories {
            given = memories
            return SharedMemories(serverTime: "2026-12-31T12:00:00Z")
        }
        func undoMemory(_ undo: MemoryUndo) async throws { undone.append(undo) }
        func answerMemoryQuestion(_ id: String, remember: Bool) async throws { answers[id] = remember }
    }

    private let cloud = Cloud()
    private let model = Model()
    private let cache = InMemoryCloudCacheStore()
    private let vault = Vault(linked: false)

    private func phone() -> AppStore {
        let defaults = UserDefaults(suiteName: "memory.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        return AppStore(vault: vault, defaults: defaults, appVersion: "1.0.0", directAi: model, cloudSyncApi: cloud, cloudCache: cache)
    }

    private func say(_ message: String, to store: AppStore) async {
        store.chat.draft = message
        await store.send()
    }

    private func adds(_ text: String, sensitive: Bool = false, extra: String = "") -> String {
        #"{"operations":[{"action":"ADD","text":"\#(text)","sensitive":\#(sensitive)\#(extra)}]}"#
    }

    @Test func anEverydayFactIsSavedWithUndoAndUndoneForGood() async throws {
        let store = phone()
        model.found = [adds("You have a dog called Mylo."), adds("Your dog is called Mylo.")]
        await say("We've got a dog called Mylo", to: store)
        #expect(store.personalMemories.isEmpty, "Waits for a quiet moment")
        await store.finishRemembering()

        let saved = try #require(store.personalMemories.first)
        #expect(saved.text == "You have a dog called Mylo.")
        #expect(store.memoryNotices(for: store.chat.id).map(\.action) == [.saved])
        #expect(cloud.memories.last?.payload["text"]?.string == saved.text)
        #expect(model.asked.first?.model == "nemotron-3.5-lightning-free")

        await store.undoMemory(saved.id)
        #expect(store.personalMemories.isEmpty && store.memoryNotices.isEmpty)
        #expect(cloud.memories.last?.deleted == true)

        // Not saved again in other words, not even after the app starts afresh.
        let later = phone()
        await say("Mylo our dog is lovely by the way", to: later)
        await later.finishRemembering()
        #expect(model.asked.count == 2)
        #expect(later.personalMemories.isEmpty && later.memoryNotices.isEmpty)
        // Asking outright is a new yes.
        model.found = [adds("Your dog is called Mylo.")]
        await say("Remember that our dog is called Mylo", to: later)
        await later.finishRemembering()
        #expect(later.personalMemories.map(\.text) == ["Your dog is called Mylo."])
    }

    @Test func aSensitiveFactIsKeptNowhereUntilTheOwnerSaysYes() async throws {
        let store = phone()
        model.found = [adds("You have a penicillin allergy.", sensitive: true)]
        await say("I have a penicillin allergy", to: store)
        await store.finishRemembering()
        let question = try #require(store.memoryQuestions(for: store.chat.id).first)
        #expect(store.personalMemories.isEmpty && cloud.memories.isEmpty)
        #expect(String(data: try JSONEncoder().encode(cache.load().personalMemories), encoding: .utf8) == "[]")

        await store.answerMemoryQuestion(question.id, remember: true)
        #expect(store.memoryQuestions.isEmpty)
        #expect(store.personalMemories.map(\.text) == ["You have a penicillin allergy."])
        #expect(cloud.memories.count == 1)
    }

    @Test func noMeansItIsNotAskedAgain() async throws {
        let store = phone()
        model.found = [adds("You have asthma.", sensitive: true), adds("Your asthma is a condition you have.", sensitive: true)]
        await say("My asthma is playing up a bit", to: store)
        await store.finishRemembering()
        await store.answerMemoryQuestion(try #require(store.memoryQuestions.first).id, remember: false)
        model.found = [adds("You have asthma.", sensitive: true)]
        await say("Cold air sets my asthma off", to: store)
        await store.finishRemembering()
        #expect(store.memoryQuestions.isEmpty && store.personalMemories.isEmpty && cloud.memories.isEmpty)
        #expect(!cache.load().declinedMemories.keys.contains { $0.contains("asthma") })
    }

    @Test func secretsAndPrivateChatsNeverReachTheSmallModel() async {
        let store = phone()
        await say("My email password is Hunter22 so you know", to: store)
        await say("What's the capital of France?", to: store)
        await store.finishRemembering()
        store.newChat(incognito: true)
        await say("We've got a dog called Mylo", to: store)
        await store.finishRemembering()
        store.newChat()
        store.remembersByItself = false
        await say("We've got a cat called Tibbs", to: store)
        await store.finishRemembering()
        #expect(model.asked.isEmpty && store.personalMemories.isEmpty)
        #expect(await store.savePersonalMemory(text: "The alarm code is 4821") == nil)
    }

    @Test func aNewerFactReplacesTheOldOneAndUndoBringsItBack() async throws {
        let store = phone()
        let old = try #require(await store.savePersonalMemory(slot: "user.home", category: "profile", text: "You live in Leeds."))
        model.found = [#"{"operations":[{"action":"UPDATE","text":"You live in York.","sensitive":false,"supersedesId":"\#(old.id)"}]}"#]
        await say("I live in York now", to: store)
        await store.finishRemembering()
        #expect(model.asked.last?.question.contains("[id=\(old.id)]") == true)
        #expect(store.personalMemories.map(\.text) == ["You live in York."])
        #expect(cloud.memories.last?.id == old.id && cloud.memories.last?.deleted == true)

        await store.undoMemory(try #require(store.memoryNotices.first).id)
        #expect(store.personalMemories.map(\.text) == ["You live in Leeds."])
        let back = try #require(cloud.memories.last { $0.id == old.id })
        #expect(back.deleted != true && back.payload["restoredFromUndo"]?.bool == true)
    }

    @Test func aFactThatIsNoLongerTrueIsRemovedWithUndo() async throws {
        let store = phone()
        let old = try #require(await store.savePersonalMemory(text: "You drive a Fiesta."))
        let gone = #"{"operations":[{"action":"DELETE","supersedesId":"\#(old.id)"}]}"#
        model.found = [gone]
        await say("I sold the Fiesta last week", to: store)
        await store.finishRemembering()
        #expect(store.personalMemories.isEmpty && store.memoryNotices.map(\.action) == [.removed])
        await store.undoMemory(old.id)
        #expect(store.personalMemories.map(\.text) == ["You drive a Fiesta."])
        // It is not removed a second time.
        model.found = [gone]
        await say("Still thinking about that Fiesta I sold", to: store)
        await store.finishRemembering()
        #expect(store.personalMemories.count == 1)
    }

    @Test func aPassingPlanEndsOnEveryDevice() async throws {
        let store = phone()
        model.found = [adds("You are going to Alnwick.", extra: #","expiresAt":"2099-01-10""#)]
        await say("We're going to Alnwick then", to: store)
        await store.finishRemembering()
        #expect(cloud.memories.last?.payload["expiresAt"]?.string == "2099-01-10")

        cloud.waiting = [("old", "You were staying in Whitby.", "2026-01-02"), ("new", "You are staying in Kendal.", "2099-01-02")].map { id, text, end in
            SyncPlaintextRecord(
                id: "mem_\(id)", kind: "memory",
                payload: [
                    "slot": .string("user.fact.\(id)"), "category": .string("general"), "text": .string(text),
                    "updatedAt": .string("2026-12-31T10:00:00Z"), "expiresAt": .string(end),
                ],
                revision: 1, updatedAt: "2026-12-31T10:00:00Z"
            )
        }
        let sent = cloud.memories.count
        await store.syncCloudVaultNow(silent: true)
        #expect(cloud.memories.count == sent, "What arrives is not sent back")
        await say("Any ideas for tea?", to: store)
        #expect(model.instructions.last?.contains("Kendal") == true)
        #expect(model.instructions.last?.contains("Whitby") == false)
    }

    @Test func aComputerThatLeavesTheEndDateOutDoesNotRemoveIt() async {
        let store = phone()
        func arrive(_ text: String, _ time: String, _ extra: [String: JSONValue] = [:]) async {
            var payload: [String: JSONValue] = [
                "slot": .string("user.trip"), "category": .string("general"), "text": .string(text), "updatedAt": .string(time),
            ]
            payload.merge(extra) { $1 }
            cloud.waiting = [SyncPlaintextRecord(id: "mem_trip", kind: "memory", payload: payload, revision: 1, updatedAt: time)]
            await store.syncCloudVaultNow(silent: true)
        }
        await arrive("You are staying in Kendal.", "2026-12-31T10:00:00Z", ["expiresAt": .string("2099-01-02")])
        await arrive("You are staying in Kendal.", "2026-12-31T10:01:00Z")
        #expect(store.personalMemories.map(\.expiresAt) == ["2099-01-02"])
        await arrive("You live in Kendal.", "2026-12-31T10:02:00Z")
        #expect(store.personalMemories.map(\.text) == ["You live in Kendal."] && store.personalMemories[0].expiresAt == nil)
    }

    @Test(arguments: [
        ("I have a penicillin allergy", "your penicillin allergy"),
        ("My daughter is allergic to nuts", "your daughter's nut allergy"),
        ("Your dog is called Mylo.", "your dog Mylo"),
        ("We've got a dog called Biscuit", "your dog Biscuit"),
        ("I live in York now", "your home in York"),
        ("I’ve just started a new job at Nissan", "your job at Nissan"),
        ("My wife is called Jo", "your wife Jo"),
        ("I'm a type 1 diabetic", "your type 1 diabetes"),
        ("You are staying near Kendal.", "your stay near Kendal"),
        ("You prefer window seats.", "“window seats”"),
    ])
    func aUsedFactHasAShortName(text: String, label: String) {
        #expect(MemoryUsed.label(text) == label)
    }

    @Test func anAnswerShowsTheFactsItHadToHand() async {
        let store = phone()
        for text in ["You have a dog called Mylo.", "You live in York.", "You work at Nissan.", "You are allergic to nuts."] {
            _ = await store.savePersonalMemory(text: text)
        }
        await say("Where can we go for a walk this weekend?", to: store)
        #expect(Set(store.chat.messages.last?.memoriesUsed.map(\.label) ?? []) == ["your dog Mylo", "your home in York"])
        await say("Write a haiku about snow", to: store)
        #expect(store.chat.messages.last?.memoriesUsed.isEmpty == true)
        await say("Suggest a dinner recipe", to: store)
        #expect(store.chat.messages.last?.memoriesUsed.map(\.label) == ["your nut allergy"])

        store.chat.isIncognito = true
        await say("Suggest a dinner recipe", to: store)
        #expect(store.chat.messages.last?.memoriesUsed.isEmpty == true)
    }

    @Test func regionAndUnitsAreTheSameOnEveryDevice() async {
        let store = phone()
        func sent() -> [SyncPlaintextRecord] { cloud.pushed.filter { $0.id == "prefs_regional_v1" } }
        await store.syncCloudVaultNow(silent: true)
        #expect(sent().isEmpty, "Nothing was chosen, so nothing is sent over another device's choice")

        cloud.waiting = [SyncPlaintextRecord(id: "prefs_regional_v1", kind: "favourite_models", payload: [
            "preferenceKind": .string("regional"), "schemaVersion": .number(1), "unitSystem": .string("us"), "regionCountry": .string("AUTO"),
            "currencyDisplay": .string("USD"), "dateFormat": .string("mdy"), "updatedAt": .string("2026-01-02T10:00:00Z"),
        ], revision: 3, updatedAt: "2026-01-02T10:00:00Z")]
        await store.syncCloudVaultNow(silent: true)
        #expect(store.region.units == "us" && store.region.currency == "USD" && sent().isEmpty)
        await say("What should I pack?", to: store)
        #expect(model.instructions.last?.contains("Preferred units: US (°F, mph, miles). Preferred currency: USD.") == true)
        #expect(model.instructions.last?.contains("Today is ") == true)

        store.setRegion { $0.units = "uk" }
        await store.syncCloudVaultNow(silent: true)
        #expect(sent().last?.payload["unitSystem"]?.string == "uk" && sent().last?.payload["dateFormat"]?.string == "mdy")
        let count = sent().count
        await store.syncCloudVaultNow(silent: true)
        #expect(sent().count == count)
        #expect((sent().last?.revision ?? 0) > 3)
    }

    @Test func noSignalTriesAgainLaterWithoutLosingTheMessage() async {
        let store = phone()
        await say("We've got a dog called Mylo", to: store)
        await store.finishRemembering()
        #expect(model.asked.count == 1 && store.personalMemories.isEmpty)
        #expect(store.unreadMessages.values.first?.first?.attempts == 1)
        // Closing the app again does not hurry the retry.
        await store.finishRemembering()
        #expect(model.asked.count == 1)
    }

    /// With both the cloud and a linked computer, the same fact arrives twice under two ids.
    @Test func aFactThatArrivesTwiceIsKeptOnceAndNeverDeletedElsewhere() async throws {
        let store = phone()
        cloud.waiting = [SyncPlaintextRecord(
            id: "mem_cloud", kind: "memory",
            payload: [
                "slot": .string("user.pet.dog"), "category": .string("family"), "text": .string("You have a dog called Mylo."),
                "updatedAt": .string("2026-12-31T10:00:00Z"),
            ],
            revision: 1, updatedAt: "2026-12-31T10:00:00Z"
        )]
        await store.syncCloudVaultNow(silent: true)
        let mac = Mac()
        var same = PersonalMemoryRecord(id: "memory_mac", slot: "x", text: "Your dog is called Mylo", updatedAt: "2026-12-31T10:00:00Z")
        same.expiresAt = nil
        mac.held = [SharedMemory(same)]
        store.computer = mac
        await store.shareMemories()
        await store.syncCloudVaultNow(silent: true)

        #expect(store.personalMemories.map(\.id) == ["memory_mac"])
        #expect(store.personalMemories.first?.slot == "user.pet.dog")
        #expect(!cloud.memories.contains { $0.deleted == true })
        #expect(!mac.given.contains { $0.deleted == true })
    }

    @Test func aLinkedComputerHearsOfRemovalsAndTheyDoNotComeBack() async throws {
        let store = phone()
        let mac = Mac()
        let fact = PersonalMemoryRecord(id: "memory_mac", slot: "x", text: "You support Leeds", updatedAt: "2026-12-31T10:00:00Z")
        mac.held = [SharedMemory(fact)]
        store.computer = mac
        await store.shareMemories()
        #expect(store.personalMemories.map(\.text) == ["You support Leeds"])
        await store.deletePersonalMemory(id: "memory_mac")
        #expect(store.personalMemories.isEmpty)
        #expect(mac.given.first?.recordId == "memory_mac" && mac.given.first?.deleted == true && mac.given.first?.text == "")
    }

    @Test func theComputersNoticesCanBeUndoneAndAnsweredFromThePhone() async throws {
        let store = phone()
        let mac = Mac()
        store.computer = mac
        store.receiveMemoryNotice(.object([
            "kind": .string("saved"), "recordId": .string("m1"), "text": .string("You like tea."), "conversationId": .string("c1"),
        ]))
        store.receiveMemoryNotice(.object([
            "kind": .string("ask_sensitive"), "pendingId": .string("p1"), "text": .string("You have asthma."), "conversationId": .string("c1"),
        ]))
        #expect(store.memoryNotices(for: "c1").count == 1 && store.memoryQuestions(for: "c1").count == 1)
        await store.undoMemory("m1")
        await store.answerMemoryQuestion("p1", remember: true)
        #expect(mac.undone.map(\.recordId) == ["m1"] && mac.answers == ["p1": true])
        #expect(store.memoryNotices.isEmpty && store.memoryQuestions.isEmpty && store.personalMemories.isEmpty)
    }
}
