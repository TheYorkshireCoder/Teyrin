import AuthenticationServices
import SwiftUI
import TeyrinCore

/// Opens Teyrin's sign-in page, where a passkey signs in to a plan or is added.
struct PasskeyButton: View {
    enum Purpose { case add, signIn }

    @Environment(AppStore.self) private var store
    @Environment(\.webAuthenticationSession) private var browser
    let purpose: Purpose
    /// What it is for, where it is a row in Settings.
    var detail: String?

    var body: some View {
        Button {
            Task {
                switch purpose {
                case .add: await store.addPasskey(open: open)
                case .signIn: await store.signInWithPasskey(open: open)
                }
            }
        } label: {
            if store.passkeyBusy {
                ProgressView()
            } else if let detail {
                SettingsRow(title, detail)
            } else {
                Label(title, systemImage: "person.badge.key")
            }
        }
        .disabled(store.passkeyBusy)
    }

    private var title: String {
        switch purpose {
        case .add: store.passkeys.isEmpty ? "Add a passkey" : "Add another passkey"
        case .signIn: "Sign in with a passkey"
        }
    }

    private func open(_ page: URL) async throws -> URL {
        do {
            return try await browser.authenticate(using: page, callbackURLScheme: "teyrin")
        } catch ASWebAuthenticationSessionError.canceledLogin {
            throw CancellationError()
        }
    }
}

/// In Settings: signing in, or the passkeys on this plan.
struct PasskeyRows: View {
    @Environment(AppStore.self) private var store
    @State private var removing: PasskeySummary?

    var body: some View {
        if store.cloudPlanName == nil {
            PasskeyButton(purpose: .signIn, detail: "Brings your plan and your chats to this phone")
        } else if store.cloudSyncEnabled {
            PasskeyButton(purpose: .add, detail: "Sign in on your other devices, with no code to copy").task { await store.refreshPasskeys() }
            ForEach(store.passkeys) { passkey in
                Button { removing = passkey } label: {
                    SettingsRow("Passkey from \(passkey.device)", detail(passkey))
                }
            }
            .confirmationDialog(
                "Remove this passkey?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                titleVisibility: .visible,
                presenting: removing
            ) { passkey in
                Button("Remove", role: .destructive) {
                    removing = nil
                    Task { await store.removePasskey(passkey.id) }
                }
                Button("Cancel", role: .cancel) { removing = nil }
            } message: { _ in
                Text("It will no longer sign you in to Teyrin. Devices that are already signed in stay signed in. You can also delete it from your passwords app.")
            }
        }
    }

    private func detail(_ passkey: PasskeySummary) -> String {
        let added = passkey.added.formatted(date: .abbreviated, time: .omitted)
        let used = passkey.lastUsed.map { "Last used \($0.formatted(date: .abbreviated, time: .omitted))" }
        return "Added \(added) · \(used ?? "Not used yet")"
    }
}
