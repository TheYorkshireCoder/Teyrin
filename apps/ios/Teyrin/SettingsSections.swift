import SwiftUI
import TeyrinCore

/// What a row in Settings opens. The screen itself shows it.
enum SettingsPanel {
    case apiKeys, automations, connections, deleteCloudData, keySync, memories, movePlan, plans, useCode
}

/// The plan, and the few choices that change what it does.
struct PlanAndSyncSection: View {
    @Environment(AppStore.self) private var store
    @Environment(StoreKitSubscriptionManager.self) private var storeKitManager
    let open: (SettingsPanel) -> Void

    var body: some View {
        Section("Plan and sync") {
            if store.canLinkToComputerPlan && store.connection == .connected {
                Button { Task { await store.importCloudFromPairedComputer() } } label: {
                    SettingsRow("Turn on the plan from \(store.hostName)", "Brings your plan and your chats to this phone")
                }
                .disabled(store.cloudSyncBusy)
            }
            Button { open(.plans) } label: { SettingsRow(planTitle, planDetail) }
            if let mismatch = store.storeAccountMismatchMessage { movePlan(mismatch) }
            PasskeyRows()
            if store.cloudPlanName == nil && !store.freeStarterEnabled {
                Button { Task { await store.startFreeStarter() } } label: {
                    SettingsRow("Turn on Free Starter", "A free model to chat with every day. No card needed")
                }
            }
            if store.cloudPlanName != nil || store.cloudSyncEnabled || store.hasConfiguredRecoveryKey { syncToggle }
            Button { open(.connections) } label: {
                SettingsRow("Connections", "Apps Teyrin can use when your computer is off")
            }
            Button { open(.automations) } label: {
                SettingsRow("Daily brief and automations", "Regular updates and jobs, and what they found")
            }
        }
    }

    private var planTitle: String {
        store.cloudPlanName.map { "Teyrin \($0)" } ?? (store.freeStarterEnabled ? "Teyrin Free Starter" : "Choose a plan")
    }

    private var planDetail: String {
        if store.cloudPlanName != nil { return "Active. Manage your plan" }
        return store.freeStarterEnabled ? "Upgrade for more AI and Cloud Sync" : "Cloud Sync, Plus or Pro"
    }

    private var syncToggle: some View {
        Toggle(isOn: Binding(
            get: { store.cloudSyncEnabled },
            set: { next in Task { await store.setCloudSyncEnabled(next) } }
        )) {
            Text("Keep my devices in step")
            Text(store.cloudSyncEnabled
                ? "Chats, projects and memories, locked so only your devices can read them."
                : "Off. Chats, projects and memories stay on this phone.")
        }
        .disabled(store.cloudSyncBusy)
    }

    private func movePlan(_ mismatch: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(mismatch).font(.caption).foregroundStyle(Color.warning)
            Text("Reinstalled or replaced your phone? Moving your plan signs out the previous phone (up to 3 moves per 30 days).")
                .font(.caption2)
                .foregroundStyle(Color.muted)
            Button("Move my plan to this phone") { open(.movePlan) }
                .buttonStyle(.borderedProminent)
                .disabled(storeKitManager.isPurchasing || store.cloudSyncBusy)
        }
        .padding(.vertical, 4)
    }
}

/// How chats behave on this phone, and what Teyrin remembers.
struct ChatAndMemorySection: View {
    @Environment(AppStore.self) private var store
    let open: (SettingsPanel) -> Void

    var body: some View {
        @Bindable var store = store
        Section("Chat and memory") {
            Toggle(isOn: $store.remembersByItself) {
                Text("Automatic memory")
                Text(store.remembersByItself
                    ? "Saves everyday facts with Undo. Asks first about sensitive details."
                    : "Off. Only remembers what you add or ask it to.")
            }
            Button { open(.memories) } label: { SettingsRow("Personal memories", memoriesDetail) }
            Toggle(isOn: Binding(
                get: { store.cloudWebSearchEnabled },
                set: { store.setCloudWebSearchEnabled($0) }
            )) {
                Text("Web search")
                Text("Finds up-to-date answers when your computer is off.")
            }
            Toggle(isOn: Binding(
                get: { store.enhancedCloudVoiceEnabled && store.hasPaidAiMediaPlan },
                set: { store.setEnhancedCloudVoiceEnabled($0) }
            )) {
                Text("Natural voice")
                Text(store.hasPaidAiMediaPlan
                    ? "Used in voice conversations, never in Incognito chats."
                    : "Included with Plus and Pro. This iPhone's own voice is always free.")
            }
            .disabled(!store.hasPaidAiMediaPlan)
            if store.phase == .paired && !store.directModels.isEmpty {
                Toggle(isOn: Binding(
                    get: { store.preferCloudChat },
                    set: { store.setPreferCloudChat($0) }
                )) {
                    Text("Prefer Cloud Chat")
                    Text("Chat without your computer, even when it is on.")
                }
            }
        }
    }

    private var memoriesDetail: String {
        if !store.memoryQuestions.isEmpty { return "\(store.memoryQuestions.count) waiting for your answer" }
        return store.personalMemories.isEmpty ? "What Teyrin remembers about you" : "\(store.personalMemories.count) saved"
    }
}

/// Things most people never need, kept folded.
struct ManualSetupSection: View {
    @Environment(AppStore.self) private var store
    @State private var isOpen = false
    let open: (SettingsPanel) -> Void

    var body: some View {
        Section {
            DisclosureGroup(isExpanded: $isOpen) {
                Button("Use a code or recovery key") { open(.useCode) }
                if store.cloudPlanName != nil { planCodes }
                if store.cloudSyncEnabled {
                    Button(store.cloudSyncBusy ? "Syncing…" : "Sync now") {
                        Task { await store.syncCloudVaultNow(silent: false) }
                    }
                    .disabled(store.cloudSyncBusy)
                }
                if store.hasConfiguredRecoveryKey {
                    Button { store.showRecoveryKey() } label: {
                        SettingsRow("Show my recovery key", "Only needed if you lose every device")
                    }
                }
                keys
                if store.storeSubscriptionOrigin == "apple" || store.consumptionConsentSyncState.isPending {
                    AppleConsumptionConsentControl()
                }
                clearing
            } label: {
                SettingsRow("Manual setup and advanced", "Codes, recovery key, your own API keys, reset")
            }
        }
    }

    @ViewBuilder private var planCodes: some View {
        Button { Task { await store.issueDesktopActivationCode() } } label: {
            SettingsRow("Add a computer", "One code brings your plan and chats to it")
        }
        .disabled(store.cloudSyncBusy)
        Button { Task { await store.issueStoreDeviceTransferCode() } } label: {
            SettingsRow("Transfer subscription to another phone", "Makes a code that works once, for 10 minutes")
        }
        .disabled(store.cloudSyncBusy)
    }

    @ViewBuilder private var keys: some View {
        Button { open(.apiKeys) } label: {
            SettingsRow(
                "My own AI model API keys",
                store.configuredDirectProviders.isEmpty
                    ? "For people with an account at an AI company"
                    : "\(store.configuredDirectProviders.count) saved"
            )
        }
        if store.cloudSyncEnabled {
            Toggle(isOn: Binding(
                get: { store.cloudSyncProviderKeys },
                set: { next in
                    if next { open(.keySync) } else { Task { await store.setCloudSyncProviderKeys(false) } }
                }
            )) {
                Text("Use my AI model keys on all my devices")
                Text("Locked on this phone first, so Teyrin can never read them.")
            }
        }
    }

    @ViewBuilder private var clearing: some View {
        if store.cloudPlanName != nil {
            Button("Delete my synced cloud data", role: .destructive) { open(.deleteCloudData) }
                .disabled(store.cloudSyncBusy)
        }
        if store.cloudPlanName != nil || store.freeStarterEnabled || store.cloudSyncEnabled
            || !store.configuredDirectProviders.isEmpty
        {
            Button("Clear cloud chat & keys on this iPhone", role: .destructive) { store.signOutCloudAccount() }
        }
    }
}

/// A row's name, with a quieter line saying what it is for.
struct SettingsRow: View {
    private let title: String
    private let detail: String

    init(_ title: String, _ detail: String) {
        self.title = title
        self.detail = detail
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(detail).font(.subheadline).foregroundStyle(Color.muted)
        }
    }
}
