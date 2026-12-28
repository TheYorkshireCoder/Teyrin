import SwiftUI
import TeyrinCore

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @AppStorage("theme") private var theme = Theme.system
    @State private var isUnpairing = false
    @State private var isConfirmingNoAsking = false
    @State private var isConfirmingKeySync = false
    @State private var showPlanCodePrompt = false
    @State private var planCode = ""
    @State private var showRecoveryPrompt = false
    @State private var recoveryKey = ""
    @State private var showApiKeySheet = false
    @State private var selectedKeyProvider = "openai"
    @State private var apiKeyInput = ""
    @State private var pendingRemoveKeyProvider: String?

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            Form {
                Section("Your computer") {
                    LabeledContent(store.hostName.isEmpty ? "Not paired" : store.hostName, value: status)
                    if store.phase == .demo { Text("Sample data only. Pair your computer for real chats.") }
                }
                if store.phase != .demo {
                    Section("Cloud Chat, Sync & AI Keys") {
                        if store.phase == .paired && store.connection == .connected {
                            Button("Import plan & Cloud Sync from computer") {
                                Task { await store.importCloudFromPairedComputer() }
                            }
                            .disabled(store.cloudSyncBusy)
                        }
                        Button(store.cloudPlanName.map { "Teyrin \($0) active — enter new code" } ?? "Activate Teyrin plan") {
                            showPlanCodePrompt = true
                        }
                        if store.cloudPlanName == nil && !store.freeStarterEnabled {
                            Button("Enable Teyrin Free Starter") {
                                Task { await store.startFreeStarter() }
                            }
                        }
                        if store.phase == .paired && !store.directModels.isEmpty {
                            Toggle("Prefer Cloud Chat", isOn: Binding(
                                get: { store.preferCloudChat },
                                set: { store.setPreferCloudChat($0) }
                            ))
                        }
                        if store.cloudSyncEnabled {
                            Button(store.cloudSyncBusy ? "Syncing…" : "Sync Cloud Vault now") {
                                Task { await store.syncCloudVaultNow(silent: false) }
                            }
                            .disabled(store.cloudSyncBusy)
                            Toggle("Sync AI model API keys (optional)", isOn: Binding(
                                get: { store.cloudSyncProviderKeys },
                                set: { next in
                                    if next { isConfirmingKeySync = true }
                                    else { Task { await store.setCloudSyncProviderKeys(false) } }
                                }
                            ))
                        } else {
                            Button("Connect Cloud Sync vault") { showRecoveryPrompt = true }
                        }
                        Button("Manage own AI model API keys (\(store.configuredDirectProviders.count))") {
                            showApiKeySheet = true
                        }
                        if store.cloudPlanName != nil || store.freeStarterEnabled || store.cloudSyncEnabled || !store.configuredDirectProviders.isEmpty {
                            Button("Clear cloud chat & keys on this iPhone", role: .destructive) {
                                store.signOutCloudAccount()
                            }
                        }
                    }
                }
                if store.phase == .paired || store.phase == .demo {
                    Section("Daily brief") {
                        if let briefing = store.chiefOfStaffBriefing {
                            VStack(alignment: .leading, spacing: 4) {
                                if let headline = briefing.headline, !headline.isEmpty {
                                    Text(headline).font(.headline)
                                }
                                Text(briefing.summary).font(.subheadline).foregroundStyle(Color.muted)
                                if !briefing.coverage.isEmpty {
                                    let label = briefing.coverage.map { item in
                                        "\(item.source.capitalized): \(item.status.replacingOccurrences(of: "_", with: " "))"
                                    }.joined(separator: " · ")
                                    Text("Checked — \(label)")
                                        .font(.caption)
                                        .foregroundStyle(Color.muted)
                                }
                            }
                            ForEach(briefing.proposals.filter { !briefing.dismissedProposalIds.contains($0.id) }) { proposal in
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(proposal.objective).font(.subheadline)
                                    if proposal.status == "completed", let draft = proposal.resultSummary, !draft.isEmpty {
                                        Text("Draft ready — \(draft)").font(.caption).foregroundStyle(Color.muted)
                                    }
                                    if let reason = proposal.blockedReason, !reason.isEmpty {
                                        Text(reason).font(.caption).foregroundStyle(Color.danger)
                                    }
                                    if proposal.status != "completed" {
                                        HStack {
                                            Button("Approve") {
                                                Task { await store.approveChiefOfStaffProposal(proposal) }
                                            }
                                            .buttonStyle(.bordered)
                                            .disabled(store.isBriefBusy)
                                            Button("Dismiss") {
                                                Task { await store.dismissChiefOfStaffProposal(proposal.id) }
                                            }
                                            .foregroundStyle(Color.muted)
                                            .disabled(store.isBriefBusy)
                                        }
                                    }
                                }
                            }
                        } else {
                            Text("A calm snapshot of today, what is waiting, and what moved.")
                                .font(.subheadline)
                                .foregroundStyle(Color.muted)
                        }
                        Button(store.isBriefBusy ? "Preparing…" : "Brief me") {
                            Task { await store.runChiefOfStaffBrief() }
                        }
                        .disabled(store.isBriefBusy || (store.phase == .paired && store.connection != .connected))
                    }
                    .task { await store.loadDailyBriefAndRuns() }
                }
                if !store.codingRuns.isEmpty {
                    Section("Coding runs") {
                        ForEach(store.codingRuns) { run in
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(run.title).font(.subheadline).lineLimit(2)
                                    Text(run.worktreeMissing ? "Folder removed — safe to discard" : run.status.replacingOccurrences(of: "_", with: " "))
                                        .font(.caption)
                                        .foregroundStyle(Color.muted)
                                }
                                Spacer()
                                if !run.isActivelyRunning {
                                    Button("Discard", role: .destructive) {
                                        Task { await store.dismissCodingRun(run.goalRunId) }
                                    }
                                    .font(.caption)
                                }
                            }
                        }
                    }
                }
                if !store.automations.isEmpty {
                    Section("Automations") {
                        ForEach(store.automations) { automation in
                            Toggle(isOn: Binding(
                                get: { automation.enabled },
                                set: { enabled in Task { await store.setAutomation(automation, enabled: enabled) } }
                            )) {
                                Text(automation.name)
                                Text(automation.when)
                            }
                        }
                    }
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
                        Text("Approvals, Cloud Chat replies and finished jobs.")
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
                                Text("Sharing approx. \(place) while the app is open (fixes older than 30 min ignored; never used in Incognito or Local-only chats).")
                            } else {
                                Text("On · waiting for a fresh approximate location fix (under 30 min old). Never used in Incognito or Local-only chats.")
                            }
                        } else {
                            Text("Optional, off by default. Uses approximate city-level location while the app is open (never in Incognito or Local-only chats).")
                        }
                    }
                    if store.capabilities.bypassPermissionsV1 {
                        Toggle(isOn: Binding(get: { store.isWorkingWithoutAsking }, set: setNoAsking)) {
                            Text("Work without asking")
                            Text("Teyrin runs commands, edits files and uses Git without checking first. "
                                + "Purchases and deleting personal data still ask.")
                        }
                    }
                } header: { Text("Safety, alerts & privacy") }
                Section("Appearance") {
                    Picker("Theme", selection: $theme) { ForEach(Theme.allCases) { Text($0.label).tag($0) } }
                }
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
            .background(Color.canvas)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .alert("Activate Teyrin plan", isPresented: $showPlanCodePrompt) {
                TextField("Activation code", text: $planCode)
                Button("Cancel", role: .cancel) {}
                Button("Activate") {
                    let clean = planCode
                    planCode = ""
                    Task { await store.activateCloudPlan(clean) }
                }
            } message: {
                Text("Enter a one-time activation code from Teyrin Desktop (Settings → Plans & Usage → Add device).")
            }
            .alert("Connect Cloud Sync vault", isPresented: $showRecoveryPrompt) {
                TextField("TEYRIN-SYNC-...", text: $recoveryKey)
                Button("Cancel", role: .cancel) {}
                Button("Connect") {
                    let clean = recoveryKey
                    recoveryKey = ""
                    Task { await store.connectCloudSyncVault(clean) }
                }
            } message: {
                Text("Enter your Sync Recovery Key to decrypt and sync chats and projects directly on this iPhone.")
            }
            .confirmationDialog("Sync AI model API keys?", isPresented: $isConfirmingKeySync, titleVisibility: .visible) {
                Button("Turn on key sync") { Task { await store.setCloudSyncProviderKeys(true) } }
            } message: {
                Text("Approved AI model keys are encrypted on-device with a separate key derived from your Sync Recovery Key and stored in iOS Keychain. Teyrin servers never see your keys and backups never include them. If you lose a device, revoke it and rotate synced keys at your provider.")
            }
            .alert(
                "Import AI model API keys?",
                isPresented: Binding(
                    get: { store.pendingKeySyncConsentFromImport },
                    set: { if !$0 { Task { await store.resolveImportedKeySyncConsent(accept: false) } } }
                )
            ) {
                Button("Import model keys") {
                    Task { await store.resolveImportedKeySyncConsent(accept: true) }
                }
                Button("Keep chats only", role: .cancel) {
                    Task { await store.resolveImportedKeySyncConsent(accept: false) }
                }
            } message: {
                Text("Your chats and projects are synced on this iPhone. Your computer also has Encrypted API Key Sync turned on. Do you want to import your synced model API keys into iOS Keychain too, or keep chats only?")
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
        }
        .preferredColorScheme(theme.colorScheme)
    }

    private var status: String {
        if store.phase == .demo { return "Demo" }
        if store.phase == .standalone { return "Cloud Chat" }
        return switch store.connection {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .offline: "Offline"
        }
    }

    private func isOwner(_ reason: String) async -> Bool {
        store.phase == .demo ? true : await Owner.isHere(reason: reason)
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
