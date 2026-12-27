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

public protocol CloudSyncNetworkAPI: Sendable {
    func pull(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Int64
    ) async throws -> SyncPullResult

    func push(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        records: [SyncPlaintextRecord]
    ) async throws -> SyncPushResult
}

/// Direct End-to-End Encrypted Cloud Sync client for iOS (`X-Teyrin-Platform: ios`).
public final class URLSessionCloudSyncClient: CloudSyncNetworkAPI, Sendable {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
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
