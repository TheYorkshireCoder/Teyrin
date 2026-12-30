package com.teyrin.companion.data

import android.app.Activity
import android.content.Context
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.coroutines.resume

data class MobileStorePlanUi(
    val productId: String,
    val planId: String,
    val title: String,
    val fallbackPriceLabel: String,
    val localizedPriceLabel: String? = null,
    val summary: String,
    val features: List<String>,
    val computersIncluded: Int = 3,
) {
    val displayPrice: String get() = localizedPriceLabel ?: fallbackPriceLabel
}

data class PlayPurchaseGrant(
    val purchaseToken: String,
    val productId: String,
)

data class SubscriptionReplacementPlan(
    val oldPurchaseToken: String,
    val previousProductId: String,
    val replacementMode: Int,
    val isUpgrade: Boolean,
)

sealed interface PlayPurchaseOutcome {
    data class Purchased(val grant: PlayPurchaseGrant) : PlayPurchaseOutcome
    data object Cancelled : PlayPurchaseOutcome
    data object Pending : PlayPurchaseOutcome
    data class Error(val message: String) : PlayPurchaseOutcome
}

interface PlayBillingGateway {
    suspend fun loadCatalog(): List<MobileStorePlanUi>
    suspend fun queryActiveSubscriptions(): Result<List<PlayPurchaseGrant>>
    suspend fun launchSubscriptionPurchase(
        activity: Activity,
        productId: String,
        existingPurchaseToken: String? = null,
        obfuscatedAccountId: String? = null,
    ): PlayPurchaseOutcome
    fun endConnection() {}
}

object MobileStoreCatalog {
    const val SKU_CLOUD_SYNC = "com.teyrin.sub.cloud_sync.monthly"
    const val SKU_PLUS = "com.teyrin.sub.plus.monthly"
    const val SKU_PRO = "com.teyrin.sub.pro.monthly"
    const val PLAY_SUBSCRIPTIONS_URL =
        "https://play.google.com/store/account/subscriptions?package=com.teyrin.companion"

    val defaultPlans: List<MobileStorePlanUi> = listOf(
        MobileStorePlanUi(
            productId = SKU_CLOUD_SYNC,
            planId = "cloud_sync",
            title = "Cloud Sync",
            fallbackPriceLabel = "£7.99 / month",
            summary = "Encrypted sync across phones and computers, backups & your own API keys.",
            features = listOf(
                "End-to-end encrypted sync across 3 computers & 2 phones",
                "30-day automatic encrypted backups",
                "Bring your own API keys + Cloud Web Search",
                "Unlocks Mac, Windows & Linux via activation code",
            ),
            computersIncluded = 3,
        ),
        MobileStorePlanUi(
            productId = SKU_PLUS,
            planId = "professional",
            title = "Plus",
            fallbackPriceLabel = "£13.99 / month",
            summary = "Included fast & frontier models, Cloud Sync, Web Search & Cloud Connectors.",
            features = listOf(
                "Included zero-retention Teyrin models with no API keys needed",
                "Cloud Web Search with verified citations & rich cards",
                "Opt-in Cloud Connectors with one-tap approvals",
                "Syncs seamlessly across 3 computers & 2 phones",
            ),
            computersIncluded = 3,
        ),
        MobileStorePlanUi(
            productId = SKU_PRO,
            planId = "pro",
            title = "Pro",
            fallbackPriceLabel = "£34.99 / month",
            summary = "Higher included model allowance, 1-year backup history & up to 5 computers.",
            features = listOf(
                "3× Plus model allowance with Priority pacing",
                "365-day encrypted backup history",
                "All Cloud Web Search & Cloud Connector capabilities",
                "Syncs seamlessly across 5 computers & 2 phones",
            ),
            computersIncluded = 5,
        ),
    )

    fun planTierRank(productIdOrPlanId: String?): Int = when (productIdOrPlanId?.trim()) {
        SKU_CLOUD_SYNC, "cloud_sync" -> 1
        SKU_PLUS, "professional", "plus" -> 2
        SKU_PRO, "pro" -> 3
        else -> 0
    }

    /**
     * Resolves Google Play subscription replacement parameters whenever the owner
     * already holds a different active subscription so upgrades and downgrades
     * replace the existing subscription (linkedPurchaseToken) and NEVER create
     * a duplicate subscription.
     */
    fun resolveSubscriptionReplacement(
        activeGrants: List<PlayPurchaseGrant>,
        targetProductId: String,
    ): SubscriptionReplacementPlan? {
        val target = targetProductId.trim()
        if (target.isEmpty()) return null
        val existing = activeGrants.firstOrNull { grant ->
            grant.purchaseToken.isNotBlank() && grant.productId != target
        } ?: return null
        val isUpgrade = planTierRank(target) > planTierRank(existing.productId)
        val replacementMode = if (isUpgrade) {
            BillingFlowParams.SubscriptionUpdateParams.ReplacementMode.CHARGE_PRORATED_PRICE
        } else {
            BillingFlowParams.SubscriptionUpdateParams.ReplacementMode.WITHOUT_PRORATION
        }
        return SubscriptionReplacementPlan(
            oldPurchaseToken = existing.purchaseToken,
            previousProductId = existing.productId,
            replacementMode = replacementMode,
            isUpgrade = isUpgrade,
        )
    }

    fun buildSubscriptionUpdateParams(
        activeGrants: List<PlayPurchaseGrant>,
        targetProductId: String,
    ): BillingFlowParams.SubscriptionUpdateParams? {
        val plan = resolveSubscriptionReplacement(activeGrants, targetProductId) ?: return null
        return BillingFlowParams.SubscriptionUpdateParams.newBuilder()
            .setOldPurchaseToken(plan.oldPurchaseToken)
            .setSubscriptionReplacementMode(plan.replacementMode)
            .build()
    }

    /**
     * Normalises an opaque client UUID (`storeAccountToken`) for Google Play's
     * `setObfuscatedAccountId` (max 64 characters, never a secret or PII).
     */
    fun normalizeObfuscatedAccountId(rawToken: String?): String? =
        rawToken?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }?.take(64)

    fun applyObfuscatedAccountId(
        builder: BillingFlowParams.Builder,
        obfuscatedAccountId: String?,
    ): BillingFlowParams.Builder {
        normalizeObfuscatedAccountId(obfuscatedAccountId)?.let { token ->
            builder.setObfuscatedAccountId(token)
        }
        return builder
    }
}

/**
 * Direct Google Play Billing Library 8.x client (zero third-party billing SDK).
 * All purchase tokens are verified server-side by `billing.teyrin.app/v1/store/google/verify`
 * before any licence or model allowance is unlocked.
 */
class GooglePlayBillingClient(
    context: Context,
) : PlayBillingGateway, PurchasesUpdatedListener {
    private val appContext = context.applicationContext
    private val connectMutex = Mutex()
    private val productCache = mutableMapOf<String, ProductDetails>()

    @Volatile
    private var pendingPurchaseCont: CancellableContinuation<PlayPurchaseOutcome>? = null

    private val billingClient: BillingClient = BillingClient.newBuilder(appContext)
        .setListener(this)
        .enablePendingPurchases(
            PendingPurchasesParams.newBuilder()
                .enableOneTimeProducts()
                .enablePrepaidPlans()
                .build(),
        )
        .enableAutoServiceReconnection()
        .build()

    private suspend fun ensureConnected(): Result<Unit> = connectMutex.withLock {
        if (billingClient.isReady) return Result.success(Unit)
        suspendCancellableCoroutine { cont ->
            billingClient.startConnection(
                object : BillingClientStateListener {
                    override fun onBillingSetupFinished(result: BillingResult) {
                        if (!cont.isActive) return
                        if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                            cont.resume(Result.success(Unit))
                        } else {
                            cont.resume(
                                Result.failure(
                                    IllegalStateException(
                                        result.debugMessage.ifBlank { "Google Play Billing is unavailable (${result.responseCode})." },
                                    ),
                                ),
                            )
                        }
                    }

                    override fun onBillingServiceDisconnected() {
                        if (cont.isActive) {
                            cont.resume(Result.failure(IllegalStateException("Google Play Billing disconnected.")))
                        }
                    }
                },
            )
        }
    }

    override suspend fun loadCatalog(): List<MobileStorePlanUi> {
        val connected = ensureConnected()
        if (connected.isFailure) return MobileStoreCatalog.defaultPlans

        val products = MobileStoreCatalog.defaultPlans.map { plan ->
            QueryProductDetailsParams.Product.newBuilder()
                .setProductId(plan.productId)
                .setProductType(BillingClient.ProductType.SUBS)
                .build()
        }
        val params = QueryProductDetailsParams.newBuilder().setProductList(products).build()
        val fetched = suspendCancellableCoroutine<List<ProductDetails>> { cont ->
            billingClient.queryProductDetailsAsync(params) { result, queryProductDetailsResult ->
                if (!cont.isActive) return@queryProductDetailsAsync
                if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                    cont.resume(queryProductDetailsResult.productDetailsList)
                } else {
                    cont.resume(emptyList())
                }
            }
        }
        fetched.forEach { details -> productCache[details.productId] = details }
        return MobileStoreCatalog.defaultPlans.map { spec ->
            val details = productCache[spec.productId]
            val formattedPrice = details?.subscriptionOfferDetails
                ?.firstOrNull()
                ?.pricingPhases
                ?.pricingPhaseList
                ?.lastOrNull()
                ?.formattedPrice
                ?.let { "$it / month" }
            spec.copy(localizedPriceLabel = formattedPrice)
        }
    }

    override suspend fun queryActiveSubscriptions(): Result<List<PlayPurchaseGrant>> {
        val connected = ensureConnected()
        if (connected.isFailure) return Result.failure(connected.exceptionOrNull()!!)
        val params = QueryPurchasesParams.newBuilder()
            .setProductType(BillingClient.ProductType.SUBS)
            .build()
        return suspendCancellableCoroutine { cont ->
            billingClient.queryPurchasesAsync(params) { result, purchases ->
                if (!cont.isActive) return@queryPurchasesAsync
                if (result.responseCode != BillingClient.BillingResponseCode.OK) {
                    cont.resume(
                        Result.failure(
                            IllegalStateException(
                                result.debugMessage.ifBlank { "Could not read Google Play subscriptions." },
                            ),
                        ),
                    )
                    return@queryPurchasesAsync
                }
                val grants = purchases
                    .filter { it.purchaseState == Purchase.PurchaseState.PURCHASED }
                    .mapNotNull { purchase ->
                        val pid = purchase.products.firstOrNull() ?: return@mapNotNull null
                        PlayPurchaseGrant(purchaseToken = purchase.purchaseToken, productId = pid)
                    }
                cont.resume(Result.success(grants))
            }
        }
    }

    override suspend fun launchSubscriptionPurchase(
        activity: Activity,
        productId: String,
        existingPurchaseToken: String?,
        obfuscatedAccountId: String?,
    ): PlayPurchaseOutcome {
        val connected = ensureConnected()
        if (connected.isFailure) {
            return PlayPurchaseOutcome.Error(
                connected.exceptionOrNull()?.message ?: "Google Play Billing is unavailable on this device.",
            )
        }
        if (productCache[productId] == null) {
            loadCatalog()
        }
        val details = productCache[productId]
            ?: return PlayPurchaseOutcome.Error(
                "This subscription plan is not live in Google Play yet. Check back once store products are published.",
            )
        val offerToken = details.subscriptionOfferDetails?.firstOrNull()?.offerToken
            ?: return PlayPurchaseOutcome.Error("No active offer found for this subscription.")

        // Always inspect existing active Google Play subscriptions before launching checkout so
        // plan upgrades/downgrades pass oldPurchaseToken via SubscriptionUpdateParams and NEVER
        // create a duplicate subscription.
        val activeGrants = queryActiveSubscriptions().getOrDefault(emptyList()).toMutableList()
        val alreadyOnTarget = activeGrants.firstOrNull { it.productId == productId && it.purchaseToken.isNotBlank() }
        if (alreadyOnTarget != null) {
            return PlayPurchaseOutcome.Purchased(alreadyOnTarget)
        }
        if (!existingPurchaseToken.isNullOrBlank() && activeGrants.none { it.purchaseToken == existingPurchaseToken }) {
            activeGrants.add(
                PlayPurchaseGrant(
                    purchaseToken = existingPurchaseToken.trim(),
                    productId = "",
                ),
            )
        }

        val flowParamsBuilder = BillingFlowParams.newBuilder()
            .setProductDetailsParamsList(
                listOf(
                    BillingFlowParams.ProductDetailsParams.newBuilder()
                        .setProductDetails(details)
                        .setOfferToken(offerToken)
                        .build(),
                ),
            )
        MobileStoreCatalog.applyObfuscatedAccountId(flowParamsBuilder, obfuscatedAccountId)
        MobileStoreCatalog.buildSubscriptionUpdateParams(activeGrants, productId)?.let { updateParams ->
            flowParamsBuilder.setSubscriptionUpdateParams(updateParams)
        }
        val flowParams = flowParamsBuilder.build()

        return suspendCancellableCoroutine { cont ->
            pendingPurchaseCont = cont
            cont.invokeOnCancellation { pendingPurchaseCont = null }
            val launchResult = billingClient.launchBillingFlow(activity, flowParams)
            if (launchResult.responseCode != BillingClient.BillingResponseCode.OK) {
                pendingPurchaseCont = null
                if (cont.isActive) {
                    cont.resume(
                        PlayPurchaseOutcome.Error(
                            launchResult.debugMessage.ifBlank { "Could not open Google Play checkout." },
                        ),
                    )
                }
            }
        }
    }

    override fun onPurchasesUpdated(result: BillingResult, purchases: MutableList<Purchase>?) {
        val cont = pendingPurchaseCont ?: return
        pendingPurchaseCont = null
        if (!cont.isActive) return
        when (result.responseCode) {
            BillingClient.BillingResponseCode.OK -> {
                val purchased = purchases.orEmpty().firstOrNull {
                    it.purchaseState == Purchase.PurchaseState.PURCHASED
                }
                val pending = purchases.orEmpty().firstOrNull {
                    it.purchaseState == Purchase.PurchaseState.PENDING
                }
                when {
                    purchased != null -> {
                        val pid = purchased.products.firstOrNull().orEmpty()
                        cont.resume(
                            PlayPurchaseOutcome.Purchased(
                                PlayPurchaseGrant(
                                    purchaseToken = purchased.purchaseToken,
                                    productId = pid,
                                ),
                            ),
                        )
                    }
                    pending != null -> cont.resume(PlayPurchaseOutcome.Pending)
                    else -> cont.resume(PlayPurchaseOutcome.Error("Purchase completed without a token."))
                }
            }
            BillingClient.BillingResponseCode.USER_CANCELED -> cont.resume(PlayPurchaseOutcome.Cancelled)
            else -> cont.resume(
                PlayPurchaseOutcome.Error(
                    result.debugMessage.ifBlank { "Google Play purchase did not complete (${result.responseCode})." },
                ),
            )
        }
    }

    override fun endConnection() {
        runCatching { billingClient.endConnection() }
    }
}
