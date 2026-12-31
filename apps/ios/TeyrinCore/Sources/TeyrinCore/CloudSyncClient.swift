import Foundation

public struct SyncPullResult: Equatable, Sendable {
    public let nextCursor: Int64
    public let records: [SyncPlaintextRecord]

    public init(nextCursor: Int64, records: [SyncPlaintextRecord]) {
        self.nextCursor = nextCursor
        self.records = records
    }
}

public struct SyncPushResult: Equatable, Sendable {
    public let accepted: Int
    public let cursor: Int64
    public let skippedIds: [String]

    public init(accepted: Int, cursor: Int64, skippedIds: [String]) {
        self.accepted = accepted
        self.cursor = cursor
        self.skippedIds = skippedIds
    }
}

public struct CloudOwnerMigrationResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let connectors: Int
    public let approvals: Int
    public let briefings: Int
    public let briefingRuns: Int
    public let pushDevices: Int

    public init(
        ok: Bool = true,
        connectors: Int = 0,
        approvals: Int = 0,
        briefings: Int = 0,
        briefingRuns: Int = 0,
        pushDevices: Int = 0
    ) {
        self.ok = ok
        self.connectors = connectors
        self.approvals = approvals
        self.briefings = briefings
        self.briefingRuns = briefingRuns
        self.pushDevices = pushDevices
    }
}

public enum CloudSyncError: LocalizedError, Equatable, Sendable {
    case unsupportedOperation(String)
    case migrationEndpointUnavailable

    public var errorDescription: String? {
        switch self {
        case .unsupportedOperation(let operation):
            return "Cloud Sync operation '\(operation)' is not implemented by this sync client."
        case .migrationEndpointUnavailable:
            return "Cloud Sync on your server needs an update before cloud connections can be moved."
        }
    }
}

public protocol CloudSyncNetworkAPI: Sendable {
    func pull(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Int64
    ) async throws -> SyncPullResult

    /// Whether another device has sent anything since, at almost no cost.
    func hasNews(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Int64
    ) async throws -> Bool

    func push(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        records: [SyncPlaintextRecord]
    ) async throws -> SyncPushResult

    func migrateCloudOwner(
        baseUrl: String,
        licenceToken: String,
        currentOwnerId: String,
        targetOwnerId: String
    ) async throws -> CloudOwnerMigrationResult

    func deleteSyncedCloudData(
        baseUrl: String,
        licenceToken: String,
        ownerId: String,
        namespaceId: String?
    ) async throws -> Bool
}

public extension CloudSyncNetworkAPI {
    func hasNews(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Int64
    ) async throws -> Bool { true }

    func migrateCloudOwner(
        baseUrl: String,
        licenceToken: String,
        currentOwnerId: String,
        targetOwnerId: String
    ) async throws -> CloudOwnerMigrationResult {
        throw CloudSyncError.unsupportedOperation("migrateCloudOwner")
    }

    func deleteSyncedCloudData(
        baseUrl: String,
        licenceToken: String,
        ownerId: String,
        namespaceId: String?
    ) async throws -> Bool {
        throw CloudSyncError.unsupportedOperation("deleteSyncedCloudData")
    }
}

/// Direct End-to-End Encrypted Cloud Sync client for iOS (`X-Teyrin-Platform: ios`).
public final class URLSessionCloudSyncClient: CloudSyncNetworkAPI, Sendable {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func hasNews(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Int64
    ) async throws -> Bool {
        let cleanBase = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let encodedNs = keys.namespaceId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? keys.namespaceId
        guard let url = URL(string: "\(cleanBase)/v1/sync/pull?namespaceId=\(encodedNs)&cursor=\(sinceCursor)&limit=1&peek=1") else {
            throw PlainError("Invalid Cloud Sync URL.")
        }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(licenceToken)", forHTTPHeaderField: "Authorization")
        req.setValue(String(deviceName.prefix(80)), forHTTPHeaderField: "X-Teyrin-Device-Name")
        req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw PlainError("Cloud sync check failed.")
        }
        let answer = try JSONDecoder().decode(PullBody.self, from: data)
        // A service that does not know the question answers with the records.
        return answer.news ?? !answer.envelopes.isEmpty
    }

    public func pull(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Int64
    ) async throws -> SyncPullResult {
        let cleanBase = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var rawRecords: [SyncPlaintextRecord] = []
        var cursor = sinceCursor
        for _ in 0..<200 {
            let encodedNs = keys.namespaceId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? keys.namespaceId
            guard let url = URL(string: "\(cleanBase)/v1/sync/pull?namespaceId=\(encodedNs)&cursor=\(cursor)&limit=200") else {
                throw PlainError("Invalid Cloud Sync URL.")
            }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.setValue("Bearer \(licenceToken)", forHTTPHeaderField: "Authorization")
            req.setValue(String(deviceName.prefix(80)), forHTTPHeaderField: "X-Teyrin-Device-Name")
            req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                throw PlainError("Cloud sync pull failed (\(code)).")
            }
            let parsed = try JSONDecoder().decode(PullBody.self, from: data)
            for env in parsed.envelopes {
                if let decrypted = try? CloudSyncCrypto.decryptSyncRecord(keys: keys, envelope: env) {
                    rawRecords.append(decrypted)
                }
            }
            if parsed.envelopes.isEmpty || parsed.nextCursor <= cursor {
                cursor = max(cursor, parsed.nextCursor)
                break
            }
            cursor = parsed.nextCursor
            if parsed.envelopes.count < 200 { break }
        }
        return SyncPullResult(nextCursor: cursor, records: Self.reassembleChunkedRecords(rawRecords))
    }

    public func push(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        records: [SyncPlaintextRecord]
    ) async throws -> SyncPushResult {
        var envelopes: [EncryptedSyncEnvelope] = []
        var skippedIds: [String] = []
        let encoder = JSONEncoder()
        for record in records {
            do {
                let env = try CloudSyncCrypto.encryptSyncRecord(keys: keys, record: record)
                if try encoder.encode(env).count > 250_000 {
                    skippedIds.append(record.id)
                } else {
                    envelopes.append(env)
                }
            } catch {
                skippedIds.append(record.id)
            }
        }
        if envelopes.isEmpty {
            return SyncPushResult(accepted: 0, cursor: 0, skippedIds: skippedIds)
        }
        let cleanBase = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(cleanBase)/v1/sync/push") else {
            throw PlainError("Invalid Cloud Sync URL.")
        }
        var totalAccepted = 0
        var latestCursor: Int64 = 0
        var offset = 0
        while offset < envelopes.count {
            let end = min(offset + 30, envelopes.count)
            let batch = Array(envelopes[offset..<end])
            offset = end
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer \(licenceToken)", forHTTPHeaderField: "Authorization")
            req.setValue(String(deviceName.prefix(80)), forHTTPHeaderField: "X-Teyrin-Device-Name")
            req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
            req.httpBody = try encoder.encode(PushBody(envelopes: batch, namespaceId: keys.namespaceId))
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                throw PlainError("Cloud sync push failed (\(code)).")
            }
            let parsed = try JSONDecoder().decode(PushAnswer.self, from: data)
            totalAccepted += parsed.accepted
            if parsed.cursor > latestCursor { latestCursor = parsed.cursor }
        }
        return SyncPushResult(accepted: totalAccepted, cursor: latestCursor, skippedIds: skippedIds)
    }

    /// Atomically migrates pre-sync cloud connectors, approvals, briefings,
    /// briefing runs, and push devices from `currentOwnerId` to `targetOwnerId`
    /// (`POST /v1/cloud-owner/migrate`) before switching the active owner scope.
    public func migrateCloudOwner(
        baseUrl: String,
        licenceToken: String,
        currentOwnerId: String,
        targetOwnerId: String
    ) async throws -> CloudOwnerMigrationResult {
        let cleanBase = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(cleanBase)/v1/cloud-owner/migrate"), url.scheme == "https" else {
            throw PlainError("Invalid Cloud Sync URL.")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(licenceToken)", forHTTPHeaderField: "Authorization")
        req.setValue(currentOwnerId, forHTTPHeaderField: "X-Teyrin-Owner-Id")
        req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "targetOwnerId": targetOwnerId,
        ])
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
            let rawErr = (obj?["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if code == 404 || (code == 501 && rawErr == "cloud_owner_migration_unavailable") {
                throw CloudSyncError.migrationEndpointUnavailable
            }
            let msg = (obj?["message"] as? String) ?? (obj?["error"] as? String) ?? "Could not migrate cloud owner (\(code))."
            throw PlainError(msg)
        }
        let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let migrated = obj["migrated"] as? [String: Any]
        return CloudOwnerMigrationResult(
            ok: (obj["ok"] as? Bool) ?? true,
            connectors: (migrated?["connectors"] as? NSNumber)?.intValue ?? 0,
            approvals: (migrated?["approvals"] as? NSNumber)?.intValue ?? 0,
            briefings: (migrated?["briefings"] as? NSNumber)?.intValue ?? 0,
            briefingRuns: (migrated?["briefingRuns"] as? NSNumber)?.intValue ?? 0,
            pushDevices: (migrated?["pushDevices"] as? NSNumber)?.intValue ?? 0
        )
    }

    /// Deletes ONLY the calling member's synced cloud data (`DELETE /v1/sync/data?namespaceId=<ns>`
    /// with `X-Teyrin-Owner-Id`) so Team members never wipe teammates' synced chats, connectors,
    /// briefings, or backups.
    public func deleteSyncedCloudData(
        baseUrl: String,
        licenceToken: String,
        ownerId: String,
        namespaceId: String?
    ) async throws -> Bool {
        let cleanBase = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let urlString: String
        if let ns = namespaceId?.trimmingCharacters(in: .whitespacesAndNewlines), !ns.isEmpty {
            let encoded = ns.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ns
            urlString = "\(cleanBase)/v1/sync/data?namespaceId=\(encoded)"
        } else {
            urlString = "\(cleanBase)/v1/sync/data"
        }
        guard let url = URL(string: urlString), url.scheme == "https" else {
            throw PlainError("Invalid Cloud Sync URL.")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.setValue("Bearer \(licenceToken)", forHTTPHeaderField: "Authorization")
        req.setValue(ownerId, forHTTPHeaderField: "X-Teyrin-Owner-Id")
        req.setValue("ios", forHTTPHeaderField: "X-Teyrin-Platform")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])
            let msg = (obj?["message"] as? String) ?? (obj?["error"] as? String) ?? "Could not delete synced cloud data (\(code))."
            throw PlainError(msg)
        }
        return true
    }

    static func reassembleChunkedRecords(_ records: [SyncPlaintextRecord]) -> [SyncPlaintextRecord] {
        var groups: [String: [Int: SyncPlaintextRecord]] = [:]
        var expectedCounts: [String: Int] = [:]
        var plain: [SyncPlaintextRecord] = []
        for rec in records {
            if let partOf = rec.payload["_partOf"]?.string,
               let partIndex = rec.payload["_partIndex"]?.int,
               let partCount = rec.payload["_partCount"]?.int,
               partCount > 1
            {
                let partRev = rec.payload["_partRevision"]?.int ?? rec.revision
                let key = "\(partOf)\0\(partRev)\0\(partCount)"
                groups[key, default: [:]][partIndex] = rec
                expectedCounts[key] = partCount
            } else {
                plain.append(rec)
            }
        }
        for (key, parts) in groups {
            guard let count = expectedCounts[key], parts.count == count, let first = parts[0] else { continue }
            var mergedMsgs: [JSONValue] = []
            for idx in 0..<count {
                guard let msgs = parts[idx]?.payload["messages"]?.array else { continue }
                for item in msgs {
                    guard case .object(var dict) = item else { continue }
                    if dict["_continuedFromPrev"]?.bool == true,
                       case .object(var prev) = mergedMsgs.last
                    {
                        let combined = (prev["content"]?.string ?? "") + (dict["content"]?.string ?? "")
                        prev["content"] = .string(combined)
                        mergedMsgs[mergedMsgs.count - 1] = .object(prev)
                    } else {
                        dict.removeValue(forKey: "_continuedFromPrev")
                        mergedMsgs.append(.object(dict))
                    }
                }
            }
            var payload = first.payload
            payload.removeValue(forKey: "_partOf")
            payload.removeValue(forKey: "_partIndex")
            payload.removeValue(forKey: "_partCount")
            payload.removeValue(forKey: "_partRevision")
            payload["messages"] = .array(mergedMsgs)
            let originalId = first.payload["_partOf"]?.string ?? first.id
            plain.append(SyncPlaintextRecord(
                deleted: first.deleted,
                id: originalId,
                kind: first.kind,
                payload: payload,
                revision: first.revision,
                updatedAt: first.updatedAt
            ))
        }
        return plain
    }

    private struct PullBody: Decodable {
        let envelopes: [EncryptedSyncEnvelope]
        let nextCursor: Int64
        /// Only in answer to a quick look.
        let news: Bool?
    }

    private struct PushBody: Encodable {
        let envelopes: [EncryptedSyncEnvelope]
        let namespaceId: String
    }

    private struct PushAnswer: Decodable {
        let accepted: Int
        let cursor: Int64
    }
}
