import SwiftUI
import TeyrinCore

@main
struct TeyrinApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var store = AppStore(appVersion: AppInfo.version)
    @State private var storeKitManager = StoreKitSubscriptionManager()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("theme") private var theme = Theme.system

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .environment(storeKitManager)
                .tint(.accentColor)
                .preferredColorScheme(theme.colorScheme)
                .onOpenURL { url in
                    store.handleDeepLink(url)
                }
                .task {
                    appDelegate.attach(store: store)
                    TeyrinIntentBridge.shared.attach(store: store)
                    store.locationProvider = { await IOSLocationService.shared.readApproximateLocation() }
                    store.onCloudReplyReady = { convId in
                        await IOSNotificationService.shared.notifyCloudReplyReady(conversationId: convId)
                    }
                    store.onApprovalsUpdated = { approvals in
                        await IOSNotificationService.shared.notifyApprovalsPending(count: approvals.count)
                    }
                    if store.notificationsEnabled {
                        UIApplication.shared.registerForRemoteNotifications()
                    }
                    // Codex #14c & Claude #10: Own ONE StoreKit 2 listener for the entire app
                    // lifetime, started immediately at launch (never only when the plans sheet
                    // opens), recovering unfinished transactions and finishing ONLY AFTER
                    // confirmed server verification.
                    storeKitManager.startAppLifetimeObserver { jws, productId in
                        await store.completeAppleStorePurchaseWithOutcome(
                            signedTransactionInfo: jws,
                            productId: productId,
                            isBackgroundUpdate: true
                        )
                    }
                }
                // The app switcher keeps a picture of the last screen.
                .overlay { if scenePhase == .background { Cover() } }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            switch phase {
            case .active:
                store.activate()
                Task { await storeKitManager.recoverUnfinishedTransactions() }
            case .background: leave()
            default: break
            }
        }
        .onChange(of: store.needsStoreAccountSecretSync) { _, needsSync in
            guard needsSync else { return }
            Task {
                let jwsList = await storeKitManager.collectCurrentEntitlementJws()
                if let first = jwsList.first {
                    _ = await store.completeAppleStorePurchaseWithOutcome(
                        signedTransactionInfo: first,
                        isBackgroundUpdate: true
                    )
                }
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
            if task != .invalid, UIApplication.shared.applicationState == .background { await store.finishRemembering() }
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
        Group {
            if store.phase == .unpaired { PairingView() } else { HomeView() }
        }
        .showsNotices(from: store, when: !store.isShowingSettings)
    }
}

extension View {
    /// Messages for the person. While Settings is open it shows them itself: the screen
    /// behind can't, and trying closes Settings and loses the message.
    func showsNotices(from store: AppStore, when isInFront: Bool) -> some View {
        alert("Teyrin", isPresented: Binding(
            get: { isInFront && store.notice != nil },
            set: { if !$0, isInFront { store.notice = nil } }
        )) {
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
