import SwiftUI
import TeyrinCore

@main
struct TeyrinApp: App {
    @State private var store = AppStore(appVersion: AppInfo.version)
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("theme") private var theme = Theme.system

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .tint(.accentColor)
                .preferredColorScheme(theme.colorScheme)
                .task {
                    store.locationProvider = { await IOSLocationService.shared.readApproximateLocation() }
                    store.onCloudReplyReady = { convId in
                        await IOSNotificationService.shared.notifyCloudReplyReady(conversationId: convId)
                    }
                    store.onApprovalsUpdated = { approvals in
                        await IOSNotificationService.shared.notifyApprovalsPending(count: approvals.count)
                    }
                }
                // The app switcher keeps a picture of the last screen.
                .overlay { if scenePhase == .background { Cover() } }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            switch phase {
            case .active: store.activate()
            case .background: leave()
            default: break
            }
        }
    }

    /// Lets a message on its way finish sending, then closes the connection.
    private func leave() {
        var task = UIBackgroundTaskIdentifier.invalid
        func end() {
            UIApplication.shared.endBackgroundTask(task)
            task = .invalid
        }
        task = UIApplication.shared.beginBackgroundTask {
            store.suspend()
            end()
        }
        Task {
            while store.chat.isSending, task != .invalid { try? await Task.sleep(for: .milliseconds(200)) }
            if UIApplication.shared.applicationState == .background { store.suspend() }
            if task != .invalid { end() }
        }
    }
}

enum AppInfo {
    static let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
    static let privacy = URL(string: "https://teyrin.app/privacy")!
}

struct RootView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        @Bindable var store = store
        Group {
            if store.phase == .unpaired { PairingView() } else { HomeView() }
        }
        .alert("Teyrin", isPresented: Binding(get: { store.notice != nil }, set: { if !$0 { store.notice = nil } })) {
            Button("OK") {}
        } message: {
            Text(store.notice ?? "")
        }
    }
}

private struct Cover: View {
    var body: some View {
        ZStack {
            Color.canvas.ignoresSafeArea()
            Image(.mark).resizable().frame(width: 96, height: 96)
        }
        .accessibilityHidden(true)
    }
}
