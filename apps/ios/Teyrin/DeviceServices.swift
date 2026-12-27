import CoreLocation
import Foundation
import TeyrinCore
import UIKit
import UserNotifications

/// Zero-content local & push notification manager for iOS.
/// Requests permission explicitly when Notifications are turned on and registers
/// with APNs so closed-app zero-content wakeups work as soon as an APNs key is
/// configured on the sync service.
@MainActor
final class IOSNotificationService {
    static let shared = IOSNotificationService()

    func requestAuthorization() async -> Bool {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        if granted {
            UIApplication.shared.registerForRemoteNotifications()
        }
        return granted
    }

    func notifyApprovalsPending(count: Int) async {
        guard count > 0 else { return }
        let content = UNMutableNotificationContent()
        content.title = "Teyrin needs your permission"
        content.body = count == 1
            ? "Open Teyrin to review and decide."
            : "\(count) actions are waiting for your review."
        content.sound = .default
        let req = UNNotificationRequest(identifier: "teyrin.approvals.pending", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(req)
    }

    func notifyCloudReplyReady(conversationId: String) async {
        let content = UNMutableNotificationContent()
        content.title = "Reply ready in Teyrin"
        content.body = "Open Teyrin to read your message."
        content.sound = .default
        let req = UNNotificationRequest(identifier: "teyrin.cloud.\(conversationId)", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(req)
    }
}

/// Privacy-first "When In Use" approximate location provider for iOS.
/// Never requests Always/background location; rounds coordinates to ~1 km and
/// resolves city/region locally.
@MainActor
final class IOSLocationService: NSObject, CLLocationManagerDelegate {
    static let shared = IOSLocationService()
    private let manager = CLLocationManager()
    private var authContinuation: CheckedContinuation<Bool, Never>?
    private var locationContinuation: CheckedContinuation<CLLocation?, Never>?

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyKilometer
    }

    func requestWhenInUseAuthorization() async -> Bool {
        switch manager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways:
            return true
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                self.authContinuation = continuation
                self.manager.requestWhenInUseAuthorization()
            }
        @unknown default:
            return false
        }
    }

    func readApproximateLocation() async -> ApproximateLocation? {
        guard manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways else {
            return nil
        }
        var chosen: CLLocation?
        if let cached = manager.location, ApproximateLocation.isFresh(timestamp: cached.timestamp) {
            chosen = cached
        } else {
            chosen = await requestFreshLocation(timeoutSeconds: 4)
        }
        guard let loc = chosen, ApproximateLocation.isFresh(timestamp: loc.timestamp) else {
            return nil
        }
        let lat = ApproximateLocation.roundToApproxKm(loc.coordinate.latitude)
        let lon = ApproximateLocation.roundToApproxKm(loc.coordinate.longitude)
        let approxLoc = CLLocation(latitude: lat, longitude: lon)
        let label = await reverseGeocode(approxLoc)
        return ApproximateLocation(placeLabel: label, roundedLat: lat, roundedLon: lon)
    }

    private func requestFreshLocation(timeoutSeconds: UInt64) async -> CLLocation? {
        await withCheckedContinuation { continuation in
            if let existing = self.locationContinuation {
                existing.resume(returning: nil)
            }
            self.locationContinuation = continuation
            self.manager.requestLocation()
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(timeoutSeconds))
                guard let pending = self.locationContinuation else { return }
                self.locationContinuation = nil
                pending.resume(returning: nil)
            }
        }
    }

    private func reverseGeocode(_ location: CLLocation) async -> String? {
        let geocoder = CLGeocoder()
        guard let placemark = try? await geocoder.reverseGeocodeLocation(location).first else { return nil }
        let parts = [placemark.locality, placemark.administrativeArea, placemark.country]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var unique: [String] = []
        for part in parts where !unique.contains(part) { unique.append(part) }
        return unique.isEmpty ? nil : unique.joined(separator: ", ")
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            guard let continuation = self.authContinuation, status != .notDetermined else { return }
            self.authContinuation = nil
            continuation.resume(returning: status == .authorizedWhenInUse || status == .authorizedAlways)
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        let latest = locations.last
        Task { @MainActor in
            guard let continuation = self.locationContinuation else { return }
            self.locationContinuation = nil
            continuation.resume(returning: latest)
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {
        Task { @MainActor in
            guard let continuation = self.locationContinuation else { return }
            self.locationContinuation = nil
            continuation.resume(returning: nil)
        }
    }
}
