import Foundation

// MARK: - Zero-Content Push Notification Models

public enum PushNotificationKind: String, Codable, Equatable, Sendable {
    case briefingReady = "briefing_ready"
    case approvalNeeded = "approval_needed"
    case taskFinished = "task_finished"
    case chatReply = "chat_reply"
}

/// Strictly zero-content push routing instruction extracted from APNs payloads.
/// Never reads or trusts arbitrary alert text or sensitive content from push payloads.
public struct PushNotificationRoute: Equatable, Sendable {
    public let kind: PushNotificationKind
    public let targetId: String?

    public init(kind: PushNotificationKind, targetId: String? = nil) {
        self.kind = kind
        self.targetId = targetId
    }
}

public enum PushPayloadParser {
    /// Parses ONLY allowlisted `{ kind, targetId? }` from a push `userInfo` dictionary.
    public static func parse(userInfo: [AnyHashable: Any]) -> PushNotificationRoute? {
        let source: [AnyHashable: Any]
        if let nested = userInfo["data"] as? [AnyHashable: Any], nested["kind"] != nil {
            source = nested
        } else {
            source = userInfo
        }
        guard let rawKind = source["kind"] as? String,
              let kind = PushNotificationKind(rawValue: rawKind.trimmingCharacters(in: .whitespacesAndNewlines))
        else { return nil }
        let rawTarget = (source["targetId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let target = (rawTarget?.isEmpty == false) ? rawTarget : nil
        return PushNotificationRoute(kind: kind, targetId: target)
    }

    public static func hexToken(from deviceTokenData: Data) -> String {
        deviceTokenData.map { String(format: "%02x", $0) }.joined()
    }
}

public enum ApnsEnvironmentDetector {
    public static var current: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }
}

public struct PushDeviceRegistration: Codable, Equatable, Sendable {
    public let deviceId: String
    public let platform: String
    public let apnsEnvironment: String?
    public let enabled: Bool
    public let quietHoursStart: Int?
    public let quietHoursEnd: Int?
    public let timezone: String
    public let updatedAt: String?

    public init(
        deviceId: String,
        platform: String = "ios",
        apnsEnvironment: String? = nil,
        enabled: Bool = true,
        quietHoursStart: Int? = nil,
        quietHoursEnd: Int? = nil,
        timezone: String = TimeZone.current.identifier,
        updatedAt: String? = nil
    ) {
        self.deviceId = deviceId
        self.platform = platform
        self.apnsEnvironment = apnsEnvironment
        self.enabled = enabled
        self.quietHoursStart = quietHoursStart
        self.quietHoursEnd = quietHoursEnd
        self.timezone = timezone
        self.updatedAt = updatedAt
    }
}

// MARK: - 24/7 Cloud Briefings Models

public enum CloudBriefingScheduleKind: String, Codable, CaseIterable, Identifiable, Sendable {
    case daily
    case weekdays
    case weekly

    public var id: String { rawValue }
    public var label: String {
        switch self {
        case .daily: "Every day"
        case .weekdays: "Weekdays (Mon–Fri)"
        case .weekly: "Weekly"
        }
    }
}

public struct CloudBriefing: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let scheduleKind: String
    public let hourUtc: Int
    public let minuteUtc: Int
    public let localHour: Int?
    public let localMinute: Int?
    public let dayOfWeek: Int?
    public let timezone: String?
    public let enabled: Bool
    public let pausedReason: String?
    public let includeWeather: Bool
    public let weatherLocation: String?
    public let includeConnectorIds: [String]
    public let promptTemplate: String?
    public let lastRunAt: String?
    public let nextRunAt: String?
    public let createdAt: String?
    public let updatedAt: String?

    public init(
        id: String,
        title: String,
        scheduleKind: String = "daily",
        hourUtc: Int = 7,
        minuteUtc: Int = 30,
        localHour: Int? = nil,
        localMinute: Int? = nil,
        dayOfWeek: Int? = nil,
        timezone: String? = TimeZone.current.identifier,
        enabled: Bool = true,
        pausedReason: String? = nil,
        includeWeather: Bool = true,
        weatherLocation: String? = nil,
        includeConnectorIds: [String] = [],
        promptTemplate: String? = nil,
        lastRunAt: String? = nil,
        nextRunAt: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.title = title
        self.scheduleKind = scheduleKind
        self.hourUtc = hourUtc
        self.minuteUtc = minuteUtc
        self.localHour = localHour
        self.localMinute = localMinute
        self.dayOfWeek = dayOfWeek
        self.timezone = timezone
        self.enabled = enabled
        self.pausedReason = pausedReason
        self.includeWeather = includeWeather
        self.weatherLocation = weatherLocation
        self.includeConnectorIds = includeConnectorIds
        self.promptTemplate = promptTemplate
        self.lastRunAt = lastRunAt
        self.nextRunAt = nextRunAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, scheduleKind, hourUtc, minuteUtc, localHour, localMinute, dayOfWeek, timezone, enabled, pausedReason
        case includeWeather, weatherLocation, includeConnectorIds, promptTemplate
        case lastRunAt, nextRunAt, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        scheduleKind = try c.decodeIfPresent(String.self, forKey: .scheduleKind) ?? "daily"
        hourUtc = try c.decodeIfPresent(Int.self, forKey: .hourUtc) ?? 7
        minuteUtc = try c.decodeIfPresent(Int.self, forKey: .minuteUtc) ?? 0
        localHour = try c.decodeIfPresent(Int.self, forKey: .localHour)
        localMinute = try c.decodeIfPresent(Int.self, forKey: .localMinute)
        dayOfWeek = try c.decodeIfPresent(Int.self, forKey: .dayOfWeek)
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        pausedReason = try c.decodeIfPresent(String.self, forKey: .pausedReason)
        includeWeather = try c.decodeIfPresent(Bool.self, forKey: .includeWeather) ?? false
        weatherLocation = try c.decodeIfPresent(String.self, forKey: .weatherLocation)
        includeConnectorIds = try c.decodeIfPresent([String].self, forKey: .includeConnectorIds) ?? []
        promptTemplate = try c.decodeIfPresent(String.self, forKey: .promptTemplate)
        lastRunAt = try c.decodeIfPresent(String.self, forKey: .lastRunAt)
        nextRunAt = try c.decodeIfPresent(String.self, forKey: .nextRunAt)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    /// DST-safe local hour and minute: prefers stored `localHour`/`localMinute` directly,
    /// falling back to converting legacy `hourUtc`/`minuteUtc` using the briefing's timezone.
    public var effectiveLocalHourMinute: (hour: Int, minute: Int) {
        if let lh = localHour, let lm = localMinute {
            return (max(0, min(23, lh)), max(0, min(59, lm)))
        }
        let tz = timezone.flatMap(TimeZone.init(identifier:)) ?? .current
        return BriefingScheduleFormatter.utcToLocalHourMinute(hourUtc: hourUtc, minuteUtc: minuteUtc, timeZone: tz)
    }

    public var scheduleSummary: String {
        BriefingScheduleFormatter.describe(
            scheduleKind: scheduleKind,
            hourUtc: hourUtc,
            minuteUtc: minuteUtc,
            localHour: localHour,
            localMinute: localMinute,
            dayOfWeek: dayOfWeek,
            timezoneIdentifier: timezone
        )
    }

    /// Plain-English notice shown when a briefing was automatically paused by the
    /// cloud scheduler (e.g. `pausedReason == "subscription_inactive"`).
    public var pausedNoticeText: String? {
        guard !enabled else { return nil }
        let clean = pausedReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !clean.isEmpty else { return nil }
        switch clean.lowercased() {
        case "subscription_inactive":
            return "Paused — subscription inactive; resumes automatically once renewed"
        case "subscription_canceled", "subscription_cancelled":
            return "Paused — subscription cancelled; resumes automatically once renewed"
        case "subscription_refunded":
            return "Paused — subscription refunded; resumes automatically once renewed"
        default:
            let readable = clean.replacingOccurrences(of: "_", with: " ")
            return "Paused — \(readable)"
        }
    }
}

public struct CloudBriefingUpsertRequest: Equatable, Sendable {
    public var title: String
    public var scheduleKind: CloudBriefingScheduleKind
    public var hourUtc: Int
    public var minuteUtc: Int
    public var localHour: Int?
    public var localMinute: Int?
    public var dayOfWeek: Int?
    public var timezone: String?
    public var enabled: Bool
    public var includeWeather: Bool
    public var weatherLocation: String?
    public var includeConnectorIds: [String]
    public var promptTemplate: String?

    public init(
        title: String,
        scheduleKind: CloudBriefingScheduleKind = .daily,
        hourUtc: Int = 7,
        minuteUtc: Int = 30,
        localHour: Int? = nil,
        localMinute: Int? = nil,
        dayOfWeek: Int? = nil,
        timezone: String? = TimeZone.current.identifier,
        enabled: Bool = true,
        includeWeather: Bool = true,
        weatherLocation: String? = nil,
        includeConnectorIds: [String] = [],
        promptTemplate: String? = nil
    ) {
        self.title = title
        self.scheduleKind = scheduleKind
        self.hourUtc = max(0, min(23, hourUtc))
        self.minuteUtc = max(0, min(59, minuteUtc))
        self.localHour = localHour.map { max(0, min(23, $0)) }
        self.localMinute = localMinute.map { max(0, min(59, $0)) }
        self.dayOfWeek = dayOfWeek.map { max(0, min(6, $0)) }
        self.timezone = timezone
        self.enabled = enabled
        self.includeWeather = includeWeather
        self.weatherLocation = weatherLocation
        self.includeConnectorIds = includeConnectorIds
        self.promptTemplate = promptTemplate
    }

    public func toJsonDictionary() -> [String: Any] {
        let resolvedTz: String = {
            let trimmed = timezone?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? TimeZone.current.identifier : trimmed
        }()
        let resolvedLocal: (hour: Int, minute: Int) = {
            if let lh = localHour, let lm = localMinute {
                return (max(0, min(23, lh)), max(0, min(59, lm)))
            }
            let tz = TimeZone(identifier: resolvedTz) ?? .current
            return BriefingScheduleFormatter.utcToLocalHourMinute(hourUtc: hourUtc, minuteUtc: minuteUtc, timeZone: tz)
        }()
        var dict: [String: Any] = [
            "title": String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(120)),
            "scheduleKind": scheduleKind.rawValue,
            "hourUtc": max(0, min(23, hourUtc)),
            "minuteUtc": max(0, min(59, minuteUtc)),
            "localHour": resolvedLocal.hour,
            "localMinute": resolvedLocal.minute,
            "timezone": resolvedTz,
            "enabled": enabled,
            "includeWeather": includeWeather,
            "includeConnectorIds": includeConnectorIds,
        ]
        if let dayOfWeek, scheduleKind == .weekly {
            dict["dayOfWeek"] = max(0, min(6, dayOfWeek))
        }
        if let loc = weatherLocation?.trimmingCharacters(in: .whitespacesAndNewlines), !loc.isEmpty {
            dict["weatherLocation"] = String(loc.prefix(120))
        }
        if let tmpl = promptTemplate?.trimmingCharacters(in: .whitespacesAndNewlines), !tmpl.isEmpty {
            dict["promptTemplate"] = String(tmpl.prefix(1_000))
        }
        return dict
    }
}

public struct CloudBriefingRun: Codable, Equatable, Identifiable, Sendable {
    public let runId: String
    public let briefingId: String
    public let title: String
    public let status: String
    public let contentMarkdown: String
    public let createdAt: String
    public let expiresAt: String

    public var id: String { runId }

    public init(
        runId: String,
        briefingId: String,
        title: String,
        status: String,
        contentMarkdown: String,
        createdAt: String,
        expiresAt: String
    ) {
        self.runId = runId
        self.briefingId = briefingId
        self.title = title
        self.status = status
        self.contentMarkdown = contentMarkdown
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public var createdDate: Date { Date(iso8601: createdAt) ?? .distantPast }
    public var isPartial: Bool { status.lowercased() == "partial" }
    public var isFailed: Bool { status.lowercased() == "failed" }

    public var statusBadgeLabel: String? {
        switch status.lowercased() {
        case "partial":
            return "Partial · some sources unavailable"
        case "failed":
            return "Failed"
        case "skipped":
            return "Skipped"
        default:
            return nil
        }
    }
}

public struct PushDispatchSummary: Codable, Equatable, Sendable {
    public let sent: Int
    public let skippedQuietHours: Int
    public let failed: Int

    public init(sent: Int = 0, skippedQuietHours: Int = 0, failed: Int = 0) {
        self.sent = sent
        self.skippedQuietHours = skippedQuietHours
        self.failed = failed
    }
}

public struct CloudBriefingRunNowResult: Equatable, Sendable {
    public let ok: Bool
    public let run: CloudBriefingRun
    public let push: PushDispatchSummary?

    public init(ok: Bool, run: CloudBriefingRun, push: PushDispatchSummary? = nil) {
        self.ok = ok
        self.run = run
        self.push = push
    }
}

public enum BriefingScheduleFormatter {
    private static let dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

    public static func describe(
        scheduleKind: String,
        hourUtc: Int,
        minuteUtc: Int,
        localHour: Int? = nil,
        localMinute: Int? = nil,
        dayOfWeek: Int?,
        timezoneIdentifier: String? = nil,
        timeZone: TimeZone = .current
    ) -> String {
        let resolvedTz = timezoneIdentifier.flatMap(TimeZone.init(identifier:)) ?? timeZone
        let local: (hour: Int, minute: Int)
        if let lh = localHour, let lm = localMinute {
            local = (max(0, min(23, lh)), max(0, min(59, lm)))
        } else {
            local = utcToLocalHourMinute(hourUtc: hourUtc, minuteUtc: minuteUtc, timeZone: resolvedTz)
        }
        let timeStr = String(format: "%02d:%02d", local.hour, local.minute)
        let tzSuffix: String
        if let tzId = timezoneIdentifier, !tzId.isEmpty, let abbr = TimeZone(identifier: tzId)?.abbreviation() {
            tzSuffix = " \(abbr)"
        } else {
            tzSuffix = ""
        }
        switch scheduleKind {
        case "weekdays":
            return "Weekdays · \(timeStr)\(tzSuffix)"
        case "weekly":
            let dayIdx = max(0, min(6, dayOfWeek ?? 1))
            return "Weekly (\(dayNames[dayIdx])) · \(timeStr)\(tzSuffix)"
        default:
            return "Daily · \(timeStr)\(tzSuffix)"
        }
    }

    public static func localToUtcHourMinute(hour: Int, minute: Int, timeZone: TimeZone = .current) -> (hourUtc: Int, minuteUtc: Int) {
        let offsetMinutes = timeZone.secondsFromGMT() / 60
        let total = ((hour * 60 + minute - offsetMinutes) % 1440 + 1440) % 1440
        return (total / 60, total % 60)
    }

    public static func utcToLocalHourMinute(hourUtc: Int, minuteUtc: Int, timeZone: TimeZone = .current) -> (hour: Int, minute: Int) {
        let offsetMinutes = timeZone.secondsFromGMT() / 60
        let total = ((hourUtc * 60 + minuteUtc + offsetMinutes) % 1440 + 1440) % 1440
        return (total / 60, total % 60)
    }
}

// MARK: - Gateway Protocol & URLSession Client

public protocol CloudPushAndBriefingsGateway: Sendable {
    func registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        apnsEnvironment: String,
        enabled: Bool,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String
    ) async throws -> PushDeviceRegistration

    func registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        apnsEnvironment: String,
        enabled: Bool,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String,
        ownerId: String?
    ) async throws -> PushDeviceRegistration

    func unregisterPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String
    ) async throws -> Bool

    func unregisterPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        ownerId: String?
    ) async throws -> Bool

    func listCloudBriefings(
        syncUrl: String,
        licenceToken: String
    ) async throws -> [CloudBriefing]

    func listCloudBriefings(
        syncUrl: String,
        licenceToken: String,
        ownerId: String?
    ) async throws -> [CloudBriefing]

    func saveCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String,
        request: CloudBriefingUpsertRequest
    ) async throws -> CloudBriefing

    func saveCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String,
        request: CloudBriefingUpsertRequest,
        ownerId: String?
    ) async throws -> CloudBriefing

    func deleteCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String
    ) async throws -> Bool

    func deleteCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String,
        ownerId: String?
    ) async throws -> Bool

    func listCloudBriefingRuns(
        syncUrl: String,
        licenceToken: String,
        limit: Int
    ) async throws -> [CloudBriefingRun]

    func listCloudBriefingRuns(
        syncUrl: String,
        licenceToken: String,
        limit: Int,
        ownerId: String?
    ) async throws -> [CloudBriefingRun]

    func runCloudBriefingNow(
        syncUrl: String,
        licenceToken: String,
        id: String
    ) async throws -> CloudBriefingRunNowResult

    func runCloudBriefingNow(
        syncUrl: String,
        licenceToken: String,
        id: String,
        ownerId: String?
    ) async throws -> CloudBriefingRunNowResult
}

public extension CloudPushAndBriefingsGateway {
    func registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        apnsEnvironment: String,
        enabled: Bool,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String
    ) async throws -> PushDeviceRegistration {
        PushDeviceRegistration(
            deviceId: deviceId,
            platform: "ios",
            apnsEnvironment: apnsEnvironment,
            enabled: enabled,
            quietHoursStart: quietHoursStart,
            quietHoursEnd: quietHoursEnd,
            timezone: timezone
        )
    }

    func registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        apnsEnvironment: String,
        enabled: Bool,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String,
        ownerId: String?
    ) async throws -> PushDeviceRegistration {
        try await registerPushDevice(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            deviceId: deviceId,
            pushToken: pushToken,
            apnsEnvironment: apnsEnvironment,
            enabled: enabled,
            quietHoursStart: quietHoursStart,
            quietHoursEnd: quietHoursEnd,
            timezone: timezone
        )
    }

    func unregisterPushDevice(syncUrl: String, licenceToken: String, deviceId: String) async throws -> Bool { true }
    func unregisterPushDevice(syncUrl: String, licenceToken: String, deviceId: String, ownerId: String?) async throws -> Bool {
        try await unregisterPushDevice(syncUrl: syncUrl, licenceToken: licenceToken, deviceId: deviceId)
    }
    func listCloudBriefings(syncUrl: String, licenceToken: String) async throws -> [CloudBriefing] { [] }
    func listCloudBriefings(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudBriefing] {
        try await listCloudBriefings(syncUrl: syncUrl, licenceToken: licenceToken)
    }
    func saveCloudBriefing(syncUrl: String, licenceToken: String, id: String, request: CloudBriefingUpsertRequest) async throws -> CloudBriefing {
        throw PlainError("Cloud briefings unavailable.")
    }
    func saveCloudBriefing(syncUrl: String, licenceToken: String, id: String, request: CloudBriefingUpsertRequest, ownerId: String?) async throws -> CloudBriefing {
        try await saveCloudBriefing(syncUrl: syncUrl, licenceToken: licenceToken, id: id, request: request)
    }
    func deleteCloudBriefing(syncUrl: String, licenceToken: String, id: String) async throws -> Bool { false }
    func deleteCloudBriefing(syncUrl: String, licenceToken: String, id: String, ownerId: String?) async throws -> Bool {
        try await deleteCloudBriefing(syncUrl: syncUrl, licenceToken: licenceToken, id: id)
    }
    func listCloudBriefingRuns(syncUrl: String, licenceToken: String, limit: Int = 20) async throws -> [CloudBriefingRun] { [] }
    func listCloudBriefingRuns(syncUrl: String, licenceToken: String, limit: Int = 20, ownerId: String?) async throws -> [CloudBriefingRun] {
        try await listCloudBriefingRuns(syncUrl: syncUrl, licenceToken: licenceToken, limit: limit)
    }
    func runCloudBriefingNow(syncUrl: String, licenceToken: String, id: String) async throws -> CloudBriefingRunNowResult {
        throw PlainError("Cloud briefings unavailable.")
    }
    func runCloudBriefingNow(syncUrl: String, licenceToken: String, id: String, ownerId: String?) async throws -> CloudBriefingRunNowResult {
        try await runCloudBriefingNow(syncUrl: syncUrl, licenceToken: licenceToken, id: id)
    }
}

/// Wire client matching `services/sync` Push Registry & 24/7 Cloud Briefings contracts byte-for-byte.
public final class URLSessionCloudPushAndBriefingsClient: CloudPushAndBriefingsGateway, Sendable {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        apnsEnvironment: String,
        enabled: Bool,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String
    ) async throws -> PushDeviceRegistration {
        try await registerPushDevice(
            syncUrl: syncUrl,
            licenceToken: licenceToken,
            deviceId: deviceId,
            pushToken: pushToken,
            apnsEnvironment: apnsEnvironment,
            enabled: enabled,
            quietHoursStart: quietHoursStart,
            quietHoursEnd: quietHoursEnd,
            timezone: timezone,
            ownerId: nil
        )
    }

    public func registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        apnsEnvironment: String,
        enabled: Bool,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String,
        ownerId: String?
    ) async throws -> PushDeviceRegistration {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let encodedId = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId
        var req = try makeReq("\(base)/v1/push/devices/\(encodedId)", method: "PUT", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "platform": "ios",
            "pushToken": pushToken,
            "apnsEnvironment": apnsEnvironment == "sandbox" ? "sandbox" : "production",
            "enabled": enabled,
            "timezone": timezone,
        ]
        if let start = quietHoursStart, let end = quietHoursEnd {
            body["quietHoursStart"] = max(0, min(23, start))
            body["quietHoursEnd"] = max(0, min(23, end))
        } else {
            body["quietHoursStart"] = NSNull()
            body["quietHoursEnd"] = NSNull()
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not register push device.")
        let decoded = try JSONDecoder().decode(DeviceWrap.self, from: data)
        return decoded.device
    }

    public func unregisterPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String
    ) async throws -> Bool {
        try await unregisterPushDevice(syncUrl: syncUrl, licenceToken: licenceToken, deviceId: deviceId, ownerId: nil)
    }

    public func unregisterPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        ownerId: String?
    ) async throws -> Bool {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let encodedId = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId
        let req = try makeReq("\(base)/v1/push/devices/\(encodedId)", method: "DELETE", token: licenceToken, ownerId: ownerId)
        let (_, res) = try await session.data(for: req)
        guard let http = res as? HTTPURLResponse else { return false }
        return (200..<300).contains(http.statusCode)
    }

    public func listCloudBriefings(
        syncUrl: String,
        licenceToken: String
    ) async throws -> [CloudBriefing] {
        try await listCloudBriefings(syncUrl: syncUrl, licenceToken: licenceToken, ownerId: nil)
    }

    public func listCloudBriefings(
        syncUrl: String,
        licenceToken: String,
        ownerId: String?
    ) async throws -> [CloudBriefing] {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let req = try makeReq("\(base)/v1/cloud-briefings", method: "GET", token: licenceToken, ownerId: ownerId)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not load cloud briefings.")
        return try JSONDecoder().decode(BriefingsWrap.self, from: data).briefings
    }

    public func saveCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String,
        request: CloudBriefingUpsertRequest
    ) async throws -> CloudBriefing {
        try await saveCloudBriefing(syncUrl: syncUrl, licenceToken: licenceToken, id: id, request: request, ownerId: nil)
    }

    public func saveCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String,
        request: CloudBriefingUpsertRequest,
        ownerId: String?
    ) async throws -> CloudBriefing {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let encodedId = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var req = try makeReq("\(base)/v1/cloud-briefings/\(encodedId)", method: "PUT", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: request.toJsonDictionary())
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not save cloud briefing.")
        return try JSONDecoder().decode(BriefingWrap.self, from: data).briefing
    }

    public func deleteCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String
    ) async throws -> Bool {
        try await deleteCloudBriefing(syncUrl: syncUrl, licenceToken: licenceToken, id: id, ownerId: nil)
    }

    public func deleteCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        id: String,
        ownerId: String?
    ) async throws -> Bool {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let encodedId = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let req = try makeReq("\(base)/v1/cloud-briefings/\(encodedId)", method: "DELETE", token: licenceToken, ownerId: ownerId)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not delete cloud briefing.")
        let decoded = try? JSONDecoder().decode(DeleteWrap.self, from: data)
        return decoded?.deleted ?? true
    }

    public func listCloudBriefingRuns(
        syncUrl: String,
        licenceToken: String,
        limit: Int = 20
    ) async throws -> [CloudBriefingRun] {
        try await listCloudBriefingRuns(syncUrl: syncUrl, licenceToken: licenceToken, limit: limit, ownerId: nil)
    }

    public func listCloudBriefingRuns(
        syncUrl: String,
        licenceToken: String,
        limit: Int = 20,
        ownerId: String?
    ) async throws -> [CloudBriefingRun] {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let clamped = max(1, min(50, limit))
        let req = try makeReq("\(base)/v1/cloud-briefings/runs?limit=\(clamped)", method: "GET", token: licenceToken, ownerId: ownerId)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not load cloud briefing history.")
        return try JSONDecoder().decode(RunsWrap.self, from: data).runs
    }

    public func runCloudBriefingNow(
        syncUrl: String,
        licenceToken: String,
        id: String
    ) async throws -> CloudBriefingRunNowResult {
        try await runCloudBriefingNow(syncUrl: syncUrl, licenceToken: licenceToken, id: id, ownerId: nil)
    }

    public func runCloudBriefingNow(
        syncUrl: String,
        licenceToken: String,
        id: String,
        ownerId: String?
    ) async throws -> CloudBriefingRunNowResult {
        let base = syncUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let encodedId = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var req = try makeReq("\(base)/v1/cloud-briefings/\(encodedId)/run-now", method: "POST", token: licenceToken, ownerId: ownerId)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        let (data, res) = try await session.data(for: req)
        try checkStatus(res, data, fallback: "Could not run cloud briefing right now.")
        let decoded = try JSONDecoder().decode(RunNowWrap.self, from: data)
        return CloudBriefingRunNowResult(ok: decoded.ok, run: decoded.run, push: decoded.push)
    }

    private func makeReq(_ raw: String, method: String, token: String, ownerId: String? = nil) throws -> URLRequest {
        guard let url = URL(string: raw), url.scheme == "https" else {
            throw PlainError("Invalid HTTPS address.")
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
        if let cleanOwner = ownerId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanOwner.isEmpty {
            req.setValue(cleanOwner, forHTTPHeaderField: "X-Teyrin-Owner-Id")
        }
        return req
    }

    private func checkStatus(_ response: URLResponse, _ data: Data, fallback: String) throws {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
            let msg = (obj?["message"] as? String) ?? (obj?["error"] as? String) ?? fallback
            throw PlainError(msg)
        }
    }

    private struct DeviceWrap: Decodable { let ok: Bool?; let device: PushDeviceRegistration }
    private struct BriefingsWrap: Decodable { let briefings: [CloudBriefing] }
    private struct BriefingWrap: Decodable { let ok: Bool?; let briefing: CloudBriefing }
    private struct DeleteWrap: Decodable { let ok: Bool?; let deleted: Bool? }
    private struct RunsWrap: Decodable { let runs: [CloudBriefingRun] }
    private struct RunNowWrap: Decodable { let ok: Bool; let run: CloudBriefingRun; let push: PushDispatchSummary? }
}
