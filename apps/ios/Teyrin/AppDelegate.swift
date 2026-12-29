import Foundation
import TeyrinCore
import UIKit
import UserNotifications

/// Bridges APNs registration callbacks and zero-content push tap payloads from
/// `UIApplicationDelegate` / `UNUserNotificationCenterDelegate` into `AppStore`.
@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    private weak var store: AppStore?
    private var bufferedDeviceTokenHex: String?
    private var bufferedPushRoute: PushNotificationRoute?

    func attach(store: AppStore) {
        self.store = store
        if let token = bufferedDeviceTokenHex {
            bufferedDeviceTokenHex = nil
            Task { await store.updateApnsDeviceToken(token) }
        }
        if let route = bufferedPushRoute {
            bufferedPushRoute = nil
            store.handlePushTap(route)
        }
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let hex = PushPayloadParser.hexToken(from: deviceToken)
        guard !hex.isEmpty else { return }
        if let store {
            Task { await store.updateApnsDeviceToken(hex) }
        } else {
            bufferedDeviceTokenHex = hex
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: any Error
    ) {
        // Simulator and non-push environments fail gracefully without noisy alerts.
    }

    // MARK: UNUserNotificationCenterDelegate (Zero-Content Routing)

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        // Security invariant: parse strictly allowlisted `{ kind, targetId? }` only.
        guard let route = PushPayloadParser.parse(userInfo: userInfo) else { return }
        await MainActor.run {
            if let store = self.store {
                store.handlePushTap(route)
            } else {
                self.bufferedPushRoute = route
            }
        }
    }
}
