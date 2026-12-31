import SwiftUI
import TeyrinCore

/// Native Apple StoreKit 2 subscription sheet.
/// Uses the single app-lifetime `StoreKitSubscriptionManager` from environment
/// (never creates a sheet-scoped observer). Strictly complies with Apple
/// anti-steering guidelines: displays localised StoreKit 2 prices, includes
/// Restore Purchases & Manage Subscription, and NEVER displays web prices or
/// external checkout links.
struct SubscriptionSheetView: View {
    @Environment(AppStore.self) private var store
    @Environment(StoreKitSubscriptionManager.self) private var manager
    @Environment(\.dismiss) private var dismiss
    @State private var transferCodeInput = ""
    @State private var isConfirmingReclaim = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("Nothing to set up. Subscribing turns all of this on: \(planCovers) You can turn any of it off in Settings.")
                        .font(.subheadline)
                        .foregroundStyle(Color.muted)
                }

                if let error = manager.errorMessage {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Color.danger)
                    }
                }

                if let mismatch = store.storeAccountMismatchMessage {
                    Section("Reinstalled or replaced your phone?") {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(mismatch)
                                .font(.footnote)
                                .foregroundStyle(Color.warning)
                            Text("If you deleted and reinstalled Teyrin or lost your previous phone, you can move your active App Store plan here. This signs out the previous phone and is limited to 3 moves per 30 days.")
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                            Button("Move my plan to this phone") {
                                isConfirmingReclaim = true
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(manager.isPurchasing || store.cloudSyncBusy)
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section("Monthly plans") {
                    ForEach(MobileStoreCatalog.plans) { plan in
                        let isCurrent = store.cloudPlanId == plan.planId
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(plan.title).font(.headline)
                                Spacer()
                                Text(manager.displayPrice(for: plan))
                                    .font(.headline)
                                    .foregroundStyle(Color.accentColor)
                            }
                            Text(plan.summary)
                                .font(.subheadline)
                                .foregroundStyle(Color.muted)
                            ForEach(plan.features, id: \.self) { feature in
                                Text("• \(feature)")
                                    .font(.caption)
                                    .foregroundStyle(Color.muted)
                            }
                            Button {
                                Task {
                                    // Finding 1 & 3: Create Recovery Key (migrating any pre-sync items)
                                    // BEFORE StoreKit purchase so the first accountSecret sent at verify
                                    // matches the Recovery Key.
                                    do {
                                        _ = try await store.ensureRecoveryKeyBeforePurchase()
                                    } catch {
                                        store.notice = error.localizedDescription
                                        return
                                    }
                                    await manager.purchase(
                                        productId: plan.productId,
                                        appAccountToken: store.storeAccountUUID
                                    ) { jws, pid in
                                        await store.completeAppleStorePurchaseWithOutcome(
                                            signedTransactionInfo: jws,
                                            productId: pid,
                                            isBackgroundUpdate: false
                                        )
                                    }
                                    if store.cloudPlanId == plan.planId {
                                        dismiss()
                                    }
                                }
                            } label: {
                                Text(isCurrent ? "Current plan" : "Subscribe · \(manager.displayPrice(for: plan))")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(manager.isPurchasing || store.cloudSyncBusy || isCurrent)
                            .padding(.top, 4)
                        }
                        .padding(.vertical, 6)
                    }
                }

                Section("Restore & device transfer") {
                    TextField("One-time transfer code (optional, from another phone)", text: $transferCodeInput)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()

                    Button("Restore purchases") {
                        let cleanCode = transferCodeInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        Task {
                            let jwsList = await manager.collectCurrentEntitlementJws()
                            await store.restoreAppleStorePurchases(
                                signedTransactions: jwsList,
                                transferCode: cleanCode.isEmpty ? nil : cleanCode
                            )
                            if store.cloudPlanName != nil {
                                transferCodeInput = ""
                                dismiss()
                            }
                        }
                    }
                    .disabled(manager.isPurchasing || store.cloudSyncBusy)

                    if store.cloudPlanName != nil {
                        Button("Get one-time code for another phone") {
                            Task { await store.issueStoreDeviceTransferCode() }
                        }
                        .disabled(manager.isPurchasing || store.cloudSyncBusy)
                    }

                    Button("Manage subscription") {
                        Task { await manager.showManageSubscriptions() }
                    }
                }

                Section {
                    AppleConsumptionConsentControl()
                    Link("Privacy policy", destination: AppInfo.privacy)
                } footer: {
                    Text("Payment is charged to your Apple Account at confirmation of purchase. Subscriptions renew automatically unless cancelled at least 24 hours before the end of the current period in App Store Account Settings.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Teyrin Plans")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task {
                await manager.loadProducts()
            }
            .alert(
                "Transfer subscription to another phone",
                isPresented: Binding(
                    get: { store.issuedStoreTransferCode != nil },
                    set: { if !$0 { store.dismissIssuedStoreTransferCode() } }
                )
            ) {
                if let code = store.issuedStoreTransferCode {
                    Button("Copy code") {
                        UIPasteboard.general.string = code
                        store.dismissIssuedStoreTransferCode()
                    }
                }
                Button("Done", role: .cancel) { store.dismissIssuedStoreTransferCode() }
            } message: {
                Text("On your other phone, open Teyrin Plans → enter this one-time transfer code and tap Restore purchases:\n\n\(store.issuedStoreTransferCode ?? "")\n\nSingle-use code valid for 10 minutes.")
            }
            .confirmationDialog(
                "Move your plan to this phone?",
                isPresented: $isConfirmingReclaim,
                titleVisibility: .visible
            ) {
                Button("Move my plan to this phone", role: .destructive) {
                    Task {
                        let jwsList = await manager.collectCurrentEntitlementJws()
                        let ok = await store.reclaimAppleStorePurchases(signedTransactions: jwsList)
                        if ok {
                            dismiss()
                        }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Moving your plan signs out the previous phone linked to this App Store subscription and activates this iPhone instead. Limited to 3 moves per 30 days.")
            }
        }
    }
}

/// Shared truthful Apple consumption-consent toggle used in both
/// `SubscriptionSheetView` and `SettingsView`. Syncs immediately to
/// `POST /v1/store/apple/consumption-consent` and NEVER claims consent was
/// withdrawn until the billing server confirms.
struct AppleConsumptionConsentControl: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: Binding(
                get: { store.consumptionConsent },
                set: { next in
                    Task { await store.setConsumptionConsent(next) }
                }
            )) {
                Text("Share usage summary with Apple if requesting a refund")
                Text("Optional, off by default. Sends only coarse account tenure and plan allowance usage — never chats, files, or prompts.")
            }
            .disabled(store.consumptionConsentSyncState == .syncing)

            switch store.consumptionConsentSyncState {
            case .syncing:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Syncing preference with Teyrin billing…")
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                }
            case .pendingRetry(let desired, let error):
                VStack(alignment: .leading, spacing: 4) {
                    Text(
                        desired
                            ? "Change pending sync — Teyrin billing has not confirmed enabling refund usage sharing yet."
                            : "Withdrawal pending sync — Teyrin billing has not confirmed turning this off yet. Your previous server setting may still apply until synced."
                    )
                    .font(.caption)
                    .foregroundStyle(Color.warning)
                    if let error, !error.isEmpty {
                        Text(error)
                            .font(.caption2)
                            .foregroundStyle(Color.muted)
                    }
                    Button("Retry sync now") {
                        Task { await store.retryPendingConsumptionConsentSync(silent: false) }
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                }
            case .synced:
                if let confirmed = store.consumptionConsentConfirmedByServer {
                    Text(
                        confirmed
                            ? "Synced with Teyrin billing (sharing enabled)."
                            : "Synced with Teyrin billing (sharing off)."
                    )
                    .font(.caption)
                    .foregroundStyle(Color.muted)
                }
            }
        }
    }
}
