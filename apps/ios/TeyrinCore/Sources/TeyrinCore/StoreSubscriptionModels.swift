import Foundation

/// Canonical App Store monthly auto-renewing subscription catalog (Phase S2.5).
/// Apple anti-steering compliance: NEVER display web pricing or external payment
/// links inside the iOS app. Always display StoreKit 2 localised prices when loaded.
public struct MobileStorePlanSpec: Equatable, Identifiable, Sendable {
    public let productId: String
    public let planId: String
    public let title: String
    public let fallbackPriceLabel: String
    public let summary: String
    public let features: [String]

    public var id: String { productId }

    public init(
        productId: String,
        planId: String,
        title: String,
        fallbackPriceLabel: String,
        summary: String,
        features: [String]
    ) {
        self.productId = productId
        self.planId = planId
        self.title = title
        self.fallbackPriceLabel = fallbackPriceLabel
        self.summary = summary
        self.features = features
    }
}

public enum MobileStoreCatalog {
    public static let skuCloudSync = "com.teyrin.sub.cloud_sync.monthly"
    public static let skuPlus = "com.teyrin.sub.plus.monthly"
    public static let skuPro = "com.teyrin.sub.pro.monthly"

    public static let allProductIds: [String] = [skuCloudSync, skuPlus, skuPro]

    public static let plans: [MobileStorePlanSpec] = [
        MobileStorePlanSpec(
            productId: skuCloudSync,
            planId: "cloud_sync",
            title: "Cloud Sync",
            fallbackPriceLabel: "£7.99 / month",
            summary: "End-to-end encrypted sync, backups, and your own AI API keys.",
            features: [
                "Encrypted sync across 3 computers & 2 mobile devices",
                "30-day automatic encrypted backup snapshots",
                "Use your own AI keys + Cloud Web Search",
                "Unlocks Mac, Windows & Linux via activation code",
            ]
        ),
        MobileStorePlanSpec(
            productId: skuPlus,
            planId: "professional",
            title: "Plus",
            fallbackPriceLabel: "£13.99 / month",
            summary: "Included zero-retention models, Cloud Sync, Web Search & Cloud Connectors.",
            features: [
                "Included fast & frontier models — no API keys needed",
                "Cloud Web Search with clickable citations & rich cards",
                "Opt-in Cloud Connectors with one-tap approvals",
                "Syncs seamlessly across 2 computers & 2 mobile devices",
            ]
        ),
        MobileStorePlanSpec(
            productId: skuPro,
            planId: "pro",
            title: "Pro",
            fallbackPriceLabel: "£34.99 / month",
            summary: "Higher included model allowance, 1-year backups & up to 4 computers.",
            features: [
                "3× Plus included model allowance",
                "365-day encrypted backup history",
                "All Cloud Web Search & Cloud Connector capabilities",
                "Syncs seamlessly across 4 computers & 2 mobile devices",
            ]
        ),
    ]
}

/// Truthful synchronisation state for Apple App Store refund-usage consent
/// (`POST /v1/store/apple/consumption-consent`). We NEVER claim consent was
/// withdrawn until the billing server confirms the update.
public enum ConsumptionConsentSyncState: Equatable, Sendable {
    case synced
    case syncing
    case pendingRetry(desired: Bool, error: String?)

    public var isPending: Bool {
        if case .pendingRetry = self { return true }
        return false
    }
}

/// Structured error returned by `/v1/store/apple/verify` and `/v1/store/restore`,
/// preserving `genuineExpired` and `finishTransaction` flags on HTTP 410 responses
/// so genuine expired renewals finish quietly without noisy error banners (Finding 10).
public struct StoreVerifyErrorResponse: Error, Equatable, Sendable, LocalizedError {
    public let statusCode: Int
    public let errorCode: String?
    public let message: String
    public let genuineExpired: Bool
    public let finishTransaction: Bool
    public let currentSubscriptionActive: Bool

    public init(
        statusCode: Int,
        errorCode: String? = nil,
        message: String,
        genuineExpired: Bool = false,
        finishTransaction: Bool = false,
        currentSubscriptionActive: Bool = false
    ) {
        self.statusCode = statusCode
        self.errorCode = errorCode
        self.message = message
        self.genuineExpired = genuineExpired
        self.finishTransaction = finishTransaction
        self.currentSubscriptionActive = currentSubscriptionActive
    }

    public var errorDescription: String? { message }

    /// True ONLY when billing explicitly confirmed a genuine expired/historical
    /// Apple transaction (`HTTP 410` with `finishTransaction == true` or `genuineExpired == true`).
    /// Invalid signatures (`400`) and transient outages (`5xx`) NEVER return `true`.
    public var shouldFinishSilently: Bool {
        statusCode == 410 && (finishTransaction || genuineExpired)
    }

    /// True when billing rejected verify/restore because the subscription is bound
    /// to another phone's secret/recovery key (`HTTP 403 account_mismatch`).
    public var isAccountMismatch: Bool {
        statusCode == 403 && errorCode?.lowercased() == "account_mismatch"
    }

    /// True when the rolling 3-moves-per-30-days reinstall reclaim cap was reached.
    public var isReclaimLimitReached: Bool {
        statusCode == 429 && errorCode?.lowercased() == "reclaim_limit_reached"
    }
}

public struct IssuedStoreTransferCode: Equatable, Sendable {
    public let transferCode: String
    public let expiresAt: Int64

    public init(transferCode: String, expiresAt: Int64) {
        self.transferCode = transferCode
        self.expiresAt = expiresAt
    }
}

/// Outcome of submitting a StoreKit 2 transaction to Teyrin's billing server.
public enum StoreKitTransactionOutcome: Equatable, Sendable {
    /// Transaction verified and active licence issued — call `tx.finish()`.
    case activated
    /// Billing confirmed this is a genuine expired/historical renewal (`finishTransaction: true`)
    /// — call `tx.finish()` silently with ZERO error banner or alert.
    case finishSilentlyExpired
    /// Verification could not complete yet (e.g. billing unreachable / 5xx / invalid receipt)
    /// — keep transaction unfinished so it can retry later.
    case retryLater(message: String?)
}

/// Platform-neutral representation of a StoreKit 2 transaction so the core
/// verify-before-finish invariant and unfinished-transaction recovery can be
/// unit-tested directly on macOS and iOS.
public struct StoreKitPendingTransaction: Equatable, Sendable {
    public let id: String
    public let productId: String
    public let jwsRepresentation: String
    public let isVerifiedByApple: Bool

    public init(id: String, productId: String, jwsRepresentation: String, isVerifiedByApple: Bool = true) {
        self.id = id
        self.productId = productId
        self.jwsRepresentation = jwsRepresentation
        self.isVerifiedByApple = isVerifiedByApple
    }
}

public struct StoreKitRecoverySummary: Equatable, Sendable {
    public let activatedIds: [String]
    public let silentlyFinishedIds: [String]
    public let remainingIds: [String]
    public let errorMessages: [String]

    public var finishedIds: [String] { activatedIds + silentlyFinishedIds }

    public init(
        activatedIds: [String],
        silentlyFinishedIds: [String],
        remainingIds: [String],
        errorMessages: [String]
    ) {
        self.activatedIds = activatedIds
        self.silentlyFinishedIds = silentlyFinishedIds
        self.remainingIds = remainingIds
        self.errorMessages = errorMessages
    }
}

/// Enforces Codex #14c / Claude #10 / Finding 10: `tx.finish()` is called ONLY
/// AFTER Teyrin's billing server confirms licence issuance OR explicitly flags a
/// genuine expired renewal (`finishTransaction: true`, finished silently with
/// zero error alert). Transient 5xx/offline failures stay unfinished to retry.
public enum StoreKitTransactionProcessor {
    @discardableResult
    public static func processWithOutcome(
        _ transaction: StoreKitPendingTransaction,
        verifyWithBilling: @Sendable (String, String) async -> StoreKitTransactionOutcome,
        finishTransaction: @Sendable () async -> Void
    ) async -> StoreKitTransactionOutcome {
        guard transaction.isVerifiedByApple,
              !transaction.jwsRepresentation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return .retryLater(message: nil)
        }
        let outcome = await verifyWithBilling(transaction.jwsRepresentation, transaction.productId)
        switch outcome {
        case .activated, .finishSilentlyExpired:
            await finishTransaction()
        case .retryLater:
            break
        }
        return outcome
    }

    public static func recoverUnfinishedWithOutcomes(
        _ unfinished: [StoreKitPendingTransaction],
        verifyWithBilling: @Sendable (String, String) async -> StoreKitTransactionOutcome,
        finishTransaction: @Sendable (String) async -> Void
    ) async -> StoreKitRecoverySummary {
        var activated: [String] = []
        var silentlyFinished: [String] = []
        var remaining: [String] = []
        var errors: [String] = []
        for tx in unfinished {
            let outcome = await processWithOutcome(
                tx,
                verifyWithBilling: verifyWithBilling,
                finishTransaction: { await finishTransaction(tx.id) }
            )
            switch outcome {
            case .activated:
                activated.append(tx.id)
            case .finishSilentlyExpired:
                silentlyFinished.append(tx.id)
            case .retryLater(let message):
                remaining.append(tx.id)
                if let message, !message.isEmpty {
                    errors.append(message)
                }
            }
        }
        return StoreKitRecoverySummary(
            activatedIds: activated,
            silentlyFinishedIds: silentlyFinished,
            remainingIds: remaining,
            errorMessages: errors
        )
    }

    @discardableResult
    public static func process(
        _ transaction: StoreKitPendingTransaction,
        verifyWithBilling: @Sendable (String, String) async -> Bool,
        finishTransaction: @Sendable () async -> Void
    ) async -> Bool {
        let outcome = await processWithOutcome(
            transaction,
            verifyWithBilling: { jws, pid in
                await verifyWithBilling(jws, pid) ? .activated : .retryLater(message: nil)
            },
            finishTransaction: finishTransaction
        )
        return outcome == .activated || outcome == .finishSilentlyExpired
    }

    public static func recoverUnfinished(
        _ unfinished: [StoreKitPendingTransaction],
        verifyWithBilling: @Sendable (String, String) async -> Bool,
        finishTransaction: @Sendable (String) async -> Void
    ) async -> (finishedIds: [String], remainingIds: [String]) {
        let summary = await recoverUnfinishedWithOutcomes(
            unfinished,
            verifyWithBilling: { jws, pid in
                await verifyWithBilling(jws, pid) ? .activated : .retryLater(message: nil)
            },
            finishTransaction: finishTransaction
        )
        return (summary.finishedIds, summary.remainingIds)
    }
}
