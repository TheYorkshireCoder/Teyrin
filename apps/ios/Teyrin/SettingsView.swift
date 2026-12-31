import SwiftUI
import TeyrinCore

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(StoreKitSubscriptionManager.self) private var storeKitManager
    @Environment(\.dismiss) private var dismiss
    @AppStorage("theme") private var theme = Theme.system
    @State private var isUnpairing = false
    @State private var isConfirmingNoAsking = false
    @State private var isConfirmingKeySync = false
    @State private var isConfirmingReclaimPlan = false
    @State private var isConfirmingDeleteCloudData = false
    @State private var showPlanCodePrompt = false
    @State private var planCode = ""
    @State private var showApiKeySheet = false
    @State private var selectedKeyProvider = "openai"
    @State private var apiKeyInput = ""
    @State private var pendingRemoveKeyProvider: String?
    @State private var showStorePlansSheet = false
    @State private var showCloudConnectorsSheet = false
    @State private var showPersonalMemoriesSheet = false
    @State private var showAutomationsSheet = false
    @State private var pairing: PairingWay?

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            Form {
                Section("Your computer") {
                    if store.phase == .standalone {
                        Button { pairing = .scan } label: {
                            SettingsRow("Pair a computer", "For your files, coding and the apps on it")
                        }
                        .disabled(store.isPairing)
                        Button("Pair without the camera") { pairing = .paste }.disabled(store.isPairing)
                    } else {
                        LabeledContent(store.hostName.isEmpty ? "Not paired" : store.hostName, value: status)
                    }
                    if store.phase == .demo { Text("Sample data only. Pair your computer for real chats.") }
                }
                if store.phase != .demo {
                    PlanAndSyncSection(open: show)
                    ChatAndMemorySection(open: show)
                }
                Section("Region and units") {
                    regionPicker("Units", RegionChoices.unitChoices, \.units)
                    regionPicker("Region", RegionChoices.countryChoices, \.country)
                    regionPicker("Currency", RegionChoices.currencyChoices, \.currency)
                    regionPicker("Dates", RegionChoices.dateChoices, \.dates)
                }
                Section {
                    Toggle(isOn: Binding(get: { store.asksForFace }, set: setAsksForFace)) {
                        Text("Face ID or passcode to approve")
                        Text("Unlock before approving anything from this phone.")
                    }
                    Toggle(isOn: Binding(
                        get: { store.notificationsEnabled },
                        set: { enabled in
                            if enabled {
                                Task {
                                    let granted = await IOSNotificationService.shared.requestAuthorization()
                                    store.notificationsEnabled = granted
                                }
                            } else {
                                store.notificationsEnabled = false
                            }
                        }
                    )) {
                        Text("Notifications")
                        Text("When a reply, brief or job is ready, or something needs your approval. They never show what it says.")
                    }
                    if store.notificationsEnabled {
                        Toggle(isOn: Binding(
                            get: { store.quietHoursEnabled },
                            set: { next in
                                Task {
                                    await store.updateQuietHours(
                                        enabled: next,
                                        start: store.quietHoursStart,
                                        end: store.quietHoursEnd
                                    )
                                }
                            }
                        )) {
                            Text("Quiet hours")
                            Text("No alerts during the hours you choose.")
                        }
                        if store.quietHoursEnabled {
                            Picker("Quiet hours start", selection: Binding(
                                get: { store.quietHoursStart },
                                set: { next in
                                    Task {
                                        await store.updateQuietHours(enabled: true, start: next, end: store.quietHoursEnd)
                                    }
                                }
                            )) {
                                ForEach(0..<24, id: \.self) { hour in
                                    Text(String(format: "%02d:00", hour)).tag(hour)
                                }
                            }
                            Picker("Quiet hours end", selection: Binding(
                                get: { store.quietHoursEnd },
                                set: { next in
                                    Task {
                                        await store.updateQuietHours(enabled: true, start: store.quietHoursStart, end: next)
                                    }
                                }
                            )) {
                                ForEach(0..<24, id: \.self) { hour in
                                    Text(String(format: "%02d:00", hour)).tag(hour)
                                }
                            }
                        }
                    }
                    Toggle(isOn: Binding(
                        get: { store.locationSharingEnabled },
                        set: { enabled in
                            if enabled {
                                Task {
                                    let granted = await IOSLocationService.shared.requestWhenInUseAuthorization()
                                    store.locationSharingEnabled = granted
                                    if granted {
                                        await store.refreshLocationPreview()
                                    }
                                }
                            } else {
                                store.locationSharingEnabled = false
                            }
                        }
                    )) {
                        Text("Share approximate location in chats")
                        if store.locationSharingEnabled {
                            if let place = store.approximateLocationPreview {
                                Text("Sharing \(place) while the app is open. Never in Incognito or Local-only chats.")
                            } else {
                                Text("On. Finding roughly where you are. Never in Incognito or Local-only chats.")
                            }
                        } else {
                            Text("Your town or city only, while the app is open. Never in Incognito or Local-only chats.")
                        }
                    }
                    if store.capabilities.bypassPermissionsV1 {
                        Toggle(isOn: Binding(get: { store.isWorkingWithoutAsking }, set: setNoAsking)) {
                            Text("Work without asking")
                            Text("Teyrin runs commands, edits files and uses Git without checking first. "
                                + "Purchases and deleting personal data still ask.")
                        }
                    }
                } header: { Text("Safety and alerts") }
                Section("Appearance") {
                    Picker("Theme", selection: $theme) { ForEach(Theme.allCases) { Text($0.label).tag($0) } }
                }
                if store.phase != .demo { ManualSetupSection(open: show) }
                Section {
                    Link("Privacy policy", destination: AppInfo.privacy)
                    if store.phase == .demo {
                        Button("Leave demo mode") {
                            dismiss()
                            store.leaveDemo()
                        }
                    } else if store.phase == .paired {
                        Button("Unpair this phone", role: .destructive) { isUnpairing = true }
                    }
                } footer: { Text("Teyrin \(AppInfo.version)") }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .pairsComputer($pairing)
            .showsNotices(from: store, when: store.isShowingSettings)
            .onAppear { store.isShowingSettings = true }
            .onDisappear { store.isShowingSettings = false }
            .alert("Use a code or recovery key", isPresented: $showPlanCodePrompt) {
                TextField("Paste the code", text: $planCode)
                Button("Cancel", role: .cancel) {}
                Button("Turn on") {
                    let clean = planCode
                    planCode = ""
                    Task { await store.activateCloudPlan(clean) }
                }
            } message: {
                Text("In Teyrin on your computer, open Settings, then Plans & Usage, and copy the code for another device. A recovery key works here too. A code turns this on: \(planCovers) You can turn any of it off in Settings.")
            }
            .confirmationDialog("Sync AI model API keys?", isPresented: $isConfirmingKeySync, titleVisibility: .visible) {
                Button("Turn on key sync") { Task { await store.setCloudSyncProviderKeys(true) } }
            } message: {
                Text("Your keys are locked on this phone before they are synced, so Teyrin can never read them, and backups never include them. If you lose a device, make new keys with your AI provider.")
            }
            .sheet(isPresented: $showStorePlansSheet) {
                SubscriptionSheetView()
            }
            .sheet(isPresented: $showCloudConnectorsSheet) {
                CloudConnectorsView()
            }
            .sheet(isPresented: $showPersonalMemoriesSheet) {
                PersonalMemoriesView()
            }
            .sheet(isPresented: $showAutomationsSheet) {
                AutomationsView()
            }
            .alert(
                "Add a computer",
                isPresented: Binding(
                    get: { store.issuedDesktopActivationCode != nil },
                    set: { if !$0 { store.dismissIssuedActivationCode() } }
                )
            ) {
                if let code = store.issuedDesktopActivationCode {
                    Button("Copy code") {
                        UIPasteboard.general.string = code
                        store.dismissIssuedActivationCode()
                    }
                }
                Button("Done", role: .cancel) { store.dismissIssuedActivationCode() }
            } message: {
                Text("Copy this code. In Teyrin on your computer, open Settings, then Plans & Usage, and paste it there.\n\n\(store.issuedDesktopActivationCode ?? "")\n\nIt brings your plan and your chats, so only use it on a computer that is yours. The plan part works once, for 24 hours.")
            }
            .alert(
                "Transfer subscription to another phone",
                isPresented: Binding(
                    get: { store.issuedStoreTransferCode != nil },
                    set: { if !$0 { store.dismissIssuedStoreTransferCode() } }
                )
            ) {
                if let code = store.issuedStoreTransferCode {
                    Button("Copy code") {
                        UIPasteboard.general.string = code
                        store.dismissIssuedStoreTransferCode()
                    }
                }
                Button("Done", role: .cancel) { store.dismissIssuedStoreTransferCode() }
            } message: {
                Text("On your other phone, open Teyrin Plans → enter this one-time transfer code and tap Restore purchases:\n\n\(store.issuedStoreTransferCode ?? "")\n\nSingle-use code valid for 10 minutes.")
            }
            .alert(
                "Your recovery key",
                isPresented: Binding(
                    get: { store.shownRecoveryKey != nil },
                    set: { if !$0 { store.hideRecoveryKey() } }
                )
            ) {
                if let key = store.shownRecoveryKey {
                    Button("Copy key") {
                        UIPasteboard.general.string = key
                        store.hideRecoveryKey()
                    }
                }
                Button("Done", role: .cancel) { store.hideRecoveryKey() }
            } message: {
                Text("You only need this if you lose every device you use Teyrin on. Keep it in a password manager. Nobody at Teyrin has a copy, so it can't be replaced.\n\n\(store.shownRecoveryKey ?? "")")
            }
            .sheet(isPresented: $showApiKeySheet) {
                NavigationStack {
                    Form {
                        Section("Add provider API key") {
                            Picker("Provider", selection: $selectedKeyProvider) {
                                ForEach(URLSessionDirectAiClient.supportedMobileByokProviders, id: \.id) { entry in
                                    Text(entry.label).tag(entry.id)
                                }
                            }
                            SecureField("API key (stored in Keychain)", text: $apiKeyInput)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            Button("Save key") {
                                store.saveDirectProviderKey(providerId: selectedKeyProvider, apiKey: apiKeyInput)
                                apiKeyInput = ""
                            }
                            .disabled(apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).count < 16)
                        }
                        if !store.configuredDirectProviders.isEmpty {
                            Section("Saved on this iPhone") {
                                ForEach(store.configuredDirectProviders, id: \.self) { pid in
                                    HStack {
                                        Text(URLSessionDirectAiClient.providerDisplayName(pid))
                                        Spacer()
                                        Button("Remove", role: .destructive) {
                                            pendingRemoveKeyProvider = pid
                                        }
                                    }
                                }
                            }
                        }
                    }
                    .scrollContentBackground(.hidden)
                    .background(Color.sidebar)
                    .navigationTitle("AI model API keys")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showApiKeySheet = false } } }
                    .confirmationDialog(
                        "Remove \(pendingRemoveKeyProvider.map(URLSessionDirectAiClient.providerDisplayName) ?? "provider") API key?",
                        isPresented: Binding(
                            get: { pendingRemoveKeyProvider != nil },
                            set: { if !$0 { pendingRemoveKeyProvider = nil } }
                        ),
                        titleVisibility: .visible
                    ) {
                        if let pid = pendingRemoveKeyProvider {
                            if store.cloudSyncEnabled && store.cloudSyncProviderKeys {
                                Button("Remove from all synced devices", role: .destructive) {
                                    pendingRemoveKeyProvider = nil
                                    store.removeDirectProviderKey(pid, removeFromAllSyncedDevices: true)
                                }
                                Button("Remove on this iPhone only") {
                                    pendingRemoveKeyProvider = nil
                                    store.removeDirectProviderKey(pid, removeFromAllSyncedDevices: false)
                                }
                            } else {
                                Button("Remove on this iPhone", role: .destructive) {
                                    pendingRemoveKeyProvider = nil
                                    store.removeDirectProviderKey(pid, removeFromAllSyncedDevices: false)
                                }
                            }
                        }
                    } message: {
                        Text("Removing a key in Teyrin does not revoke it at your AI provider. To invalidate the key itself, revoke it in your provider's dashboard.")
                    }
                }
            }
            .confirmationDialog("Unpair this phone?", isPresented: $isUnpairing, titleVisibility: .visible) {
                Button("Unpair", role: .destructive) {
                    dismiss()
                    store.unpair()
                }
            } message: {
                Text("Any unsent messages are removed. Everything stays on your computer. "
                    + "You'll need to scan a new code to reconnect.")
            }
            .confirmationDialog("Work without asking?", isPresented: $isConfirmingNoAsking, titleVisibility: .visible) {
                Button("Turn on", role: .destructive) {
                    Task {
                        guard await isOwner("Let Teyrin work without asking") else { return }
                        await store.setWorkingWithoutAsking(true)
                    }
                }
            } message: {
                Text("Teyrin will run commands and change files on your computer without checking with you first.")
            }
            .confirmationDialog(
                "Move your plan to this phone?",
                isPresented: $isConfirmingReclaimPlan,
                titleVisibility: .visible
            ) {
                Button("Move my plan to this phone", role: .destructive) {
                    Task {
                        let jwsList = await storeKitManager.collectCurrentEntitlementJws()
                        _ = await store.reclaimAppleStorePurchases(signedTransactions: jwsList)
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Moving your plan signs out the previous phone linked to this App Store subscription and activates this iPhone instead. Limited to 3 moves per 30 days.")
            }
            .confirmationDialog(
                "Delete your synced cloud data?",
                isPresented: $isConfirmingDeleteCloudData,
                titleVisibility: .visible
            ) {
                Button("Delete my synced cloud data", role: .destructive) {
                    Task { _ = await store.deleteSyncedCloudData() }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This removes only your own synced chats, memories, backups, cloud connectors, and briefings from Teyrin Cloud. On Team plans, teammates' data is untouched.")
            }
        }
        .preferredColorScheme(theme.colorScheme)
    }

    private func show(_ panel: SettingsPanel) {
        switch panel {
        case .apiKeys: showApiKeySheet = true
        case .automations: showAutomationsSheet = true
        case .connections: showCloudConnectorsSheet = true
        case .deleteCloudData: isConfirmingDeleteCloudData = true
        case .keySync: isConfirmingKeySync = true
        case .memories: showPersonalMemoriesSheet = true
        case .movePlan: isConfirmingReclaimPlan = true
        case .plans: showStorePlansSheet = true
        case .useCode: showPlanCodePrompt = true
        }
    }

    private var status: String {
        if store.phase == .demo { return "Demo" }
        return switch store.connection {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .offline: "Offline"
        }
    }

    private func isOwner(_ reason: String) async -> Bool {
        store.phase == .demo ? true : await Owner.isHere(reason: reason)
    }

    private func regionPicker(
        _ title: String, _ choices: [(String, String)], _ choice: WritableKeyPath<RegionChoices, String>
    ) -> some View {
        let current = store.region[keyPath: choice]
        // A computer may offer countries this list does not.
        let known = choices.contains { $0.0 == current } ? choices : choices + [(current, current)]
        return Picker(title, selection: Binding(
            get: { store.region[keyPath: choice] },
            set: { next in store.setRegion { $0[keyPath: choice] = next } }
        )) {
            ForEach(known, id: \.0) { Text($0.1).tag($0.0) }
        }
    }

    private func setAsksForFace(_ on: Bool) {
        // Turning the check off needs the check.
        if on { store.asksForFace = true } else {
            Task { if await isOwner("Stop asking before approvals") { store.asksForFace = false } }
        }
    }

    private func setNoAsking(_ on: Bool) {
        if on { isConfirmingNoAsking = true } else { Task { await store.setWorkingWithoutAsking(false) } }
    }
}

/// Phase A — View, add, and delete encrypted Personal Memories synced across devices.
private struct PersonalMemoriesView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var newText = ""
    @State private var newCategory = "profile"

    private func details(of memory: PersonalMemoryRecord) -> String {
        [
            memory.category.capitalized, memory.projectName, memory.sourceConversationTitle.map { "From “\($0)”" },
            memory.expiresAt.map { "Until \($0.prefix(10))" },
        ].compactMap(\.self).joined(separator: " · ")
    }

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            List {
                Section {
                    Text("Personal memories help Teyrin remember helpful everyday context across your phone and computers. They sync end-to-end encrypted and are never used in Incognito, Local-only, or Google Workspace chats.")
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                }

                Section {
                    Toggle("Remember by itself", isOn: $store.remembersByItself)
                } footer: {
                    Text(store.remembersByItself
                        ? "Saves everyday facts from your own messages, with Undo. Asks first about health, money, beliefs and other sensitive details. Never saves passwords, bank or ID numbers."
                        : "Off. Teyrin only remembers what you add here or ask it to remember.")
                }

                if !store.memoryQuestions.isEmpty {
                    Section("Remember this?") {
                        ForEach(store.memoryQuestions) { question in
                            VStack(alignment: .leading, spacing: 8) {
                                Text(question.text)
                                    .font(.subheadline)
                                    .foregroundStyle(Color.ink)
                                Text(question.reason)
                                    .font(.caption)
                                    .foregroundStyle(Color.muted)
                                HStack(spacing: 10) {
                                    Button("No") { Task { await store.answerMemoryQuestion(question.id, remember: false) } }
                                        .buttonStyle(.bordered)
                                    Button("Remember") { Task { await store.answerMemoryQuestion(question.id, remember: true) } }
                                        .buttonStyle(.borderedProminent)
                                }
                                .font(.caption.weight(.semibold))
                            }
                            .padding(.vertical, 4)
                        }
                    }
                }

                Section("Add memory") {
                    Picker("Category", selection: $newCategory) {
                        ForEach(PersonalMemoryRecord.allowedCategories, id: \.self) { cat in
                            Text(cat.capitalized).tag(cat)
                        }
                    }
                    TextField("e.g. I live near York and have a dog called Max", text: $newText, axis: .vertical)
                        .lineLimit(1...4)
                    Button("Save memory") {
                        let textToSave = newText
                        let catToSave = newCategory
                        newText = ""
                        Task {
                            _ = await store.savePersonalMemory(category: catToSave, text: textToSave)
                        }
                    }
                    .disabled(newText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                Section("Saved memories (\(store.personalMemories.count))") {
                    if store.personalMemories.isEmpty {
                        Text("No personal memories saved yet.")
                            .foregroundStyle(Color.muted)
                    } else {
                        ForEach(store.personalMemories) { mem in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(mem.text)
                                    .font(.subheadline)
                                    .foregroundStyle(Color.ink)
                                Text(details(of: mem))
                                    .font(.caption2)
                                    .foregroundStyle(Color.muted)
                            }
                            .padding(.vertical, 2)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button("Delete", role: .destructive) {
                                    Task { await store.deletePersonalMemory(id: mem.id) }
                                }
                            }
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Personal memories")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
