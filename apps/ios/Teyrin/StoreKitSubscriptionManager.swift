import Foundation
import StoreKit
import TeyrinCore

/// Direct Apple StoreKit 2 subscription manager (zero RevenueCat / third-party SDK).
/// Owned ONCE for the entire app lifetime in `TeyrinApp` and injected via SwiftUI
/// environment into `SubscriptionSheetView`.
///
/// Security & reliability invariants (Codex #14c & Claude #10):
/// 1. Starts listening to `Transaction.updates` and recovers `Transaction.unfinished`
///    immediately at app launch — NEVER only when the subscription sheet opens.
/// 2. Calls `await tx.finish()` ONLY AFTER `onVerifiedJws` (`AppStore.completeAppleStorePurchase`)
///    returns `true` (confirmed server verification and licence issuance).
@MainActor
@Observable
final class StoreKitSubscriptionManager {
    private(set) var productsById: [String: Product] = [:]
    private(set) var isLoading = false
    private(set) var isPurchasing = false
    private(set) var errorMessage: String?

    private var updatesTask: Task<Void, Never>?
    private var onVerifiedJws: (@MainActor @Sendable (String, String?) async -> StoreKitTransactionOutcome)?
    private var processingTransactionIds: Set<UInt64> = []

    /// Starts the app-lifetime StoreKit 2 listener and immediately sweeps any
    /// unfinished transactions left over from an earlier interrupted purchase
    /// or offline billing outage.
    func startAppLifetimeObserver(
        onVerifiedJws: @escaping @MainActor @Sendable (String, String?) async -> StoreKitTransactionOutcome
    ) {
        self.onVerifiedJws = onVerifiedJws
        Task { await recoverUnfinishedTransactions() }
        guard updatesTask == nil else { return }
        updatesTask = Task { [weak self] in
            for await result in Transaction.updates {
                guard let self else { break }
                await self.handleVerificationResult(result)
            }
        }
    }

    /// Re-attempts verification for every StoreKit 2 unfinished transaction on
    /// relaunch or app foregrounding, finishing each ONLY when billing confirms
    /// activation OR explicitly marks a genuine expired renewal (`finishTransaction: true`).
    func recoverUnfinishedTransactions() async {
        guard onVerifiedJws != nil else { return }
        for await result in Transaction.unfinished {
            await handleVerificationResult(result)
        }
    }

    private func handleVerificationResult(_ result: VerificationResult<Transaction>) async {
        guard let verifyHandler = onVerifiedJws else { return }
        switch result {
        case .verified(let tx):
            guard processingTransactionIds.insert(tx.id).inserted else { return }
            defer { processingTransactionIds.remove(tx.id) }
            let pending = StoreKitPendingTransaction(
                id: String(tx.id),
                productId: tx.productID,
                jwsRepresentation: result.jwsRepresentation,
                isVerifiedByApple: true
            )
            // Finding 10: Both `.activated` and `.finishSilentlyExpired` finish `tx`
            // quietly with ZERO error banner; transient 5xx/offline stays unfinished to retry.
            _ = await StoreKitTransactionProcessor.processWithOutcome(
                pending,
                verifyWithBilling: { jws, productId in
                    await verifyHandler(jws, productId)
                },
                finishTransaction: {
                    await tx.finish()
                }
            )
        case .unverified:
            break
        }
    }

    func loadProducts() async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let loaded = try await Product.products(for: MobileStoreCatalog.allProductIds)
            var map: [String: Product] = [:]
            for product in loaded {
                map[product.id] = product
            }
            productsById = map
        } catch {
            errorMessage = "Could not load App Store plans right now."
        }
    }

    func displayPrice(for spec: MobileStorePlanSpec) -> String {
        if let product = productsById[spec.productId] {
            return "\(product.displayPrice) / month"
        }
        return spec.fallbackPriceLabel
    }

    func purchase(
        productId: String,
        appAccountToken: UUID?,
        onVerifiedJws: @escaping @MainActor @Sendable (String, String) async -> StoreKitTransactionOutcome
    ) async {
        isPurchasing = true
        errorMessage = nil
        defer { isPurchasing = false }
        if productsById[productId] == nil {
            await loadProducts()
        }
        guard let product = productsById[productId] else {
            errorMessage = "This subscription plan is not available in the App Store yet."
            return
        }
        do {
            var options: Set<Product.PurchaseOption> = []
            if let appAccountToken {
                options.insert(.appAccountToken(appAccountToken))
            }
            let result = try await product.purchase(options: options)
            switch result {
            case .success(let verification):
                switch verification {
                case .verified(let tx):
                    guard processingTransactionIds.insert(tx.id).inserted else { return }
                    defer { processingTransactionIds.remove(tx.id) }
                    let pending = StoreKitPendingTransaction(
                        id: String(tx.id),
                        productId: tx.productID,
                        jwsRepresentation: verification.jwsRepresentation,
                        isVerifiedByApple: true
                    )
                    let outcome = await StoreKitTransactionProcessor.processWithOutcome(
                        pending,
                        verifyWithBilling: { jws, pid in
                            await onVerifiedJws(jws, pid)
                        },
                        finishTransaction: {
                            await tx.finish()
                        }
                    )
                    switch outcome {
                    case .activated, .finishSilentlyExpired:
                        break
                    case .retryLater(let msg):
                        errorMessage = msg ?? "Apple approved your purchase, but Teyrin could not verify it yet. We will finish activating automatically when billing is reachable."
                    }
                case .unverified:
                    errorMessage = "Apple could not verify this purchase signature."
                }
            case .pending:
                errorMessage = "Purchase is pending approval. Teyrin will activate automatically once approved."
            case .userCancelled:
                break
            @unknown default:
                break
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func collectCurrentEntitlementJws() async -> [String] {
        try? await AppStore.sync()
        var jwsList: [String] = []
        for await result in Transaction.currentEntitlements {
            if case .verified = result {
                jwsList.append(result.jwsRepresentation)
            }
        }
        return jwsList
    }

    func showManageSubscriptions() async {
        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { return }
        try? await AppStore.showManageSubscriptions(in: scene)
    }
}
