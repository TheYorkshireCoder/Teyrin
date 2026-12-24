import SwiftUI
import TeyrinCore

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @AppStorage("theme") private var theme = Theme.system
    @State private var isUnpairing = false
    @State private var isConfirmingNoAsking = false

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            Form {
                Section("Your computer") {
                    LabeledContent(store.hostName, value: status)
                    if store.phase == .demo { Text("Sample data only. Pair your computer for real chats.") }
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
                    if store.capabilities.bypassPermissionsV1 {
                        Toggle(isOn: Binding(get: { store.isWorkingWithoutAsking }, set: setNoAsking)) {
                            Text("Work without asking")
                            Text("Teyrin runs commands, edits files and uses Git without checking first. "
                                + "Purchases and deleting personal data still ask.")
                        }
                    }
                } header: { Text("Safety") }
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
                    } else {
                        Button("Unpair this phone", role: .destructive) { isUnpairing = true }
                    }
                } footer: { Text("Teyrin \(AppInfo.version)") }
            }
            .scrollContentBackground(.hidden)
            .background(Color.canvas)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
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
