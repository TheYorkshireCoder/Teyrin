package com.teyrin.companion.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

@Serializable
private data class PairedComputerVaultV1(
    val activeDeviceId: String? = null,
    val computers: List<CompanionCredentials> = emptyList(),
)

@Serializable
data class StoredProviderKeyV1(
    val apiKey: String,
    val updatedAt: String,
    val source: String = "local",
    val lastSyncedDigest: String? = null,
)

@Serializable
data class ScopedPendingSyncRecordV1(
    val originAccountId: String,
    val originVaultNamespaceId: String,
    val record: SyncPlaintextRecordDto,
)

@Serializable
data class ConversationSecurityStateV1(
    val hasUntrustedExternalContent: Boolean = false,
    val hasPrivateConnectorData: Boolean = false,
    val allowedFetchUrls: Set<String> = emptySet(),
)

@Serializable
data class PersonalMemoryEntryV1(
    val id: String,
    val slot: String,
    val category: String = "profile",
    val text: String,
    val updatedAt: String,
    val deleted: Boolean = false,
    val status: String = STATUS_ACTIVE,
    val sourceConversationId: String? = null,
    val sourceConversationTitle: String? = null,
    val sourceDate: String? = null,
    val scope: String = "user_private",
    val projectId: String? = null,
    val projectName: String? = null,
    val pinned: Boolean = false,
    val expiresAt: String? = null,
    val deletedAt: String? = null,
    val restoredFromUndo: Boolean = false,
    val supersedesIds: List<String> = emptyList(),
    val sourceMessageHash: String? = null,
    val localOnly: Boolean = false,
    val classification: String? = null,
) {
    val isActive: Boolean get() = !deleted && status == STATUS_ACTIVE
    val isPendingConfirmation: Boolean get() = !deleted && status == STATUS_PENDING_CONFIRMATION
    val isSyncAllowed: Boolean
        get() = !isPendingConfirmation &&
            !localOnly &&
            classification?.lowercase() != "restricted" &&
            (sourceConversationId == null || (!sourceConversationId.startsWith("incog_") && !sourceConversationId.startsWith("vault_")))

    companion object {
        const val STATUS_ACTIVE = "active"
        const val STATUS_PENDING_CONFIRMATION = "pending_confirmation"
    }
}

@Serializable
data class StandaloneProjectV1(
    val projectId: String,
    val name: String,
    val instructions: String = "",
    val conversationIds: List<String> = emptyList(),
    val updatedAt: String,
    val deleted: Boolean = false,
    /** The project this one sits inside, as arranged on a computer. */
    val parentProjectId: String? = null,
)

@Serializable
data class CloudAccountVaultV1(
    val deviceId: String = UUID.randomUUID().toString(),
    val billingUrl: String = OkHttpDirectAiClient.DEFAULT_BILLING_URL,
    val syncServiceUrl: String = OkHttpDirectAiClient.DEFAULT_SYNC_URL,
    val licenceToken: String? = null,
    val planId: String? = null,
    val planName: String? = null,
    val paidThroughMs: Long? = null,
    val freePassToken: String? = null,
    val freePassEnabled: Boolean = false,
    val recoveryKey: String? = null,
    val recoveryKeySharedWithOtherDevices: Boolean = false,
    val syncEnabled: Boolean = false,
    val syncCursor: Long = 0L,
    val lastSyncedAt: String? = null,
    val syncProviderKeys: Boolean = false,
    /** Subscribed with the plan's features described, which starts them all once. */
    val planAgreed: Boolean = false,
    /** Cleared from this phone by its owner, which lasts until they link it again. */
    val staysOutOfComputerPlan: Boolean = false,
    val providerApiKeys: Map<String, StoredProviderKeyV1> = emptyMap(),
    val knownSyncedProviderDigests: Map<String, String> = emptyMap(),
    val suppressedSyncedProviderDigests: Map<String, String> = emptyMap(),
    val knownRecordRevisions: Map<String, Int> = emptyMap(),
    val pushedDigests: Map<String, String> = emptyMap(),
    val pendingSyncRecords: List<SyncPlaintextRecordDto> = emptyList(),
    val pendingSyncByVault: Map<String, List<ScopedPendingSyncRecordV1>> = emptyMap(),
    val preferCloudChat: Boolean = false,
    val cloudWebSearchEnabled: Boolean = true,
    val storeSubscriptionOrigin: String? = null,
    val storeProductId: String? = null,
    val lastGooglePurchaseToken: String? = null,
    val consumptionConsent: Boolean = false,
    val googleWorkspaceIsolatedConversationIds: Set<String> = emptySet(),
    val conversationSecurityStates: Map<String, ConversationSecurityStateV1> = emptyMap(),
    val personalMemories: List<PersonalMemoryEntryV1> = emptyList(),
    val suppressedMemoryMessageHashes: Set<String> = emptySet(),
    val suppressedMemoryFactKeys: Set<String> = emptySet(),
    val supersededMemorySnapshots: Map<String, PersonalMemoryEntryV1> = emptyMap(),
    val directMemorySyncCursor: String? = null,
    val standaloneProjects: List<StandaloneProjectV1> = emptyList(),
    val pushDeviceToken: String? = null,
    val personalOwnerSecret: String = CloudSyncCrypto.generateRandomHexSecret(32),
    val storeAccountToken: String = UUID.randomUUID().toString().lowercase(),
    val storeAccountSecret: String = CloudSyncCrypto.generateRandomHexSecret(32),
) {
    fun hasAnyDirectAi(): Boolean =
        !licenceToken.isNullOrBlank() ||
            (freePassEnabled && !freePassToken.isNullOrBlank()) ||
            providerApiKeys.isNotEmpty()

    /**
     * Subscribing starts everything the plan covers, once, and a later no is kept.
     * People who already had a plan were told these were off, so theirs stay as set.
     */
    fun isNewToPlan(): Boolean = !planAgreed && licenceToken.isNullOrBlank()

    fun ensureSecuritySecrets(): CloudAccountVaultV1 {
        val ownerSecret = personalOwnerSecret.trim().ifEmpty { CloudSyncCrypto.generateRandomHexSecret(32) }
        val accountToken = storeAccountToken.trim().lowercase().ifEmpty { UUID.randomUUID().toString().lowercase() }
        val accountSecret = storeAccountSecret.trim().ifEmpty { CloudSyncCrypto.generateRandomHexSecret(32) }
        return if (
            ownerSecret == personalOwnerSecret &&
            accountToken == storeAccountToken &&
            accountSecret == storeAccountSecret
        ) {
            this
        } else {
            copy(
                personalOwnerSecret = ownerSecret,
                storeAccountToken = accountToken,
                storeAccountSecret = accountSecret,
            )
        }
    }

    fun resolvedOwnerId(): String =
        CloudSyncCrypto.deriveOwnerId(
            recoveryKey = recoveryKey,
            personalOwnerSecret = personalOwnerSecret.ifBlank { deviceId },
        )

    fun resolvedStoreAccountSecret(): String =
        CloudSyncCrypto.deriveStoreAccountSecret(
            recoveryKey = recoveryKey,
            persistedStoreAccountSecret = storeAccountSecret,
        )

    /**
     * Ensures a Recovery Key exists BEFORE Google Play purchase verification or device reclaim so
     * the very first `accountSecret` sent to billing ALREADY matches the Recovery Key (preventing
     * second-phone restore `403 account_mismatch`). Returns the updated vault and the newly
     * generated Recovery Key (or null if one already existed).
     */
    fun ensureRecoveryKeyForStorePurchase(): Pair<CloudAccountVaultV1, String?> {
        val ensured = ensureSecuritySecrets()
        return if (ensured.recoveryKey.isNullOrBlank()) {
            val generated = CloudSyncCrypto.generateRecoveryKey()
            ensured.copy(
                recoveryKey = generated,
                recoveryKeySharedWithOtherDevices = false,
            ) to generated
        } else {
            ensured to null
        }
    }
}

interface CompanionCredentialStore {
    fun loadCredentials(): CompanionCredentials?
    fun saveCredentials(credentials: CompanionCredentials)
    fun clearCredentials()
    fun loadPairedComputers(): List<CompanionCredentials> = listOfNotNull(loadCredentials())
    fun savePairedComputer(credentials: CompanionCredentials) = saveCredentials(credentials)
    fun setActiveComputer(deviceId: String): CompanionCredentials? =
        loadPairedComputers().firstOrNull { it.deviceId == deviceId }?.also { saveCredentials(it) }
    fun removePairedComputer(deviceId: String): CompanionCredentials? {
        if (loadCredentials()?.deviceId == deviceId) clearCredentials()
        return loadCredentials()
    }
    fun loadCloudAccount(): CloudAccountVaultV1 = CloudAccountVaultV1()
    fun saveCloudAccount(account: CloudAccountVaultV1) {}
    fun clearCloudAccount() {}
    fun loadPreferences(): CompanionPreferences
    fun savePreferences(preferences: CompanionPreferences)
}

/**
 * Stores paired computer credentials encrypted under a hardware-backed Android
 * Keystore AES-256-GCM key, never in plain SharedPreferences or cloud backups.
 * Supports multiple paired computers (Phase S1) with seamless migration from
 * legacy single-computer storage.
 */
class KeystoreVault(context: Context) : CompanionCredentialStore {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private fun loadVault(): PairedComputerVaultV1 {
        val multiBlob = prefs.getString(KEY_MULTI_CREDS_ENC, null)
        if (multiBlob != null) {
            runCatching {
                json.decodeFromString<PairedComputerVaultV1>(decrypt(multiBlob))
            }.getOrNull()?.let { return it }
        }
        val legacyBlob = prefs.getString(KEY_CREDS_ENC, null) ?: return PairedComputerVaultV1()
        val legacy = runCatching {
            json.decodeFromString<CompanionCredentials>(decrypt(legacyBlob))
        }.getOrNull() ?: return PairedComputerVaultV1()
        val migrated = PairedComputerVaultV1(
            activeDeviceId = legacy.deviceId,
            computers = listOf(legacy),
        )
        saveVault(migrated)
        return migrated
    }

    private fun saveVault(vault: PairedComputerVaultV1) {
        if (vault.computers.isEmpty()) {
            prefs.edit()
                .remove(KEY_MULTI_CREDS_ENC)
                .remove(KEY_CREDS_ENC)
                .apply()
            return
        }
        val active = vault.computers.firstOrNull { it.deviceId == vault.activeDeviceId }
            ?: vault.computers.first()
        val normalized = PairedComputerVaultV1(
            activeDeviceId = active.deviceId,
            computers = vault.computers,
        )
        val encodedMulti = encrypt(json.encodeToString(normalized))
        val encodedActive = encrypt(json.encodeToString(active))
        prefs.edit()
            .putString(KEY_MULTI_CREDS_ENC, encodedMulti)
            .putString(KEY_CREDS_ENC, encodedActive)
            .apply()
    }

    override fun loadCredentials(): CompanionCredentials? {
        val vault = loadVault()
        if (vault.computers.isEmpty()) return null
        return vault.computers.firstOrNull { it.deviceId == vault.activeDeviceId }
            ?: vault.computers.first()
    }

    override fun loadPairedComputers(): List<CompanionCredentials> = loadVault().computers

    override fun saveCredentials(credentials: CompanionCredentials) {
        savePairedComputer(credentials)
    }

    override fun savePairedComputer(credentials: CompanionCredentials) {
        val vault = loadVault()
        val remaining = vault.computers.filterNot {
            it.deviceId == credentials.deviceId ||
                (it.serverUrl == credentials.serverUrl &&
                    it.fingerprint.isNotBlank() &&
                    it.fingerprint == credentials.fingerprint)
        }
        saveVault(
            PairedComputerVaultV1(
                activeDeviceId = credentials.deviceId,
                computers = remaining + credentials,
            ),
        )
    }

    override fun setActiveComputer(deviceId: String): CompanionCredentials? {
        val vault = loadVault()
        val target = vault.computers.firstOrNull { it.deviceId == deviceId } ?: return null
        saveVault(vault.copy(activeDeviceId = target.deviceId))
        return target
    }

    override fun removePairedComputer(deviceId: String): CompanionCredentials? {
        val vault = loadVault()
        val remaining = vault.computers.filterNot { it.deviceId == deviceId }
        val nextActive = when {
            remaining.isEmpty() -> null
            vault.activeDeviceId != deviceId &&
                remaining.any { it.deviceId == vault.activeDeviceId } -> vault.activeDeviceId
            else -> remaining.first().deviceId
        }
        saveVault(PairedComputerVaultV1(activeDeviceId = nextActive, computers = remaining))
        return remaining.firstOrNull { it.deviceId == nextActive }
    }

    override fun clearCredentials() {
        prefs.edit()
            .remove(KEY_MULTI_CREDS_ENC)
            .remove(KEY_CREDS_ENC)
            .apply()
    }

    override fun loadCloudAccount(): CloudAccountVaultV1 {
        val blob = prefs.getString(KEY_CLOUD_ACCOUNT_ENC, null)
        if (blob != null) {
            runCatching {
                json.decodeFromString<CloudAccountVaultV1>(decrypt(blob))
            }.getOrNull()?.let { loaded ->
                val ensured = loaded.ensureSecuritySecrets()
                if (ensured != loaded) {
                    saveCloudAccount(ensured)
                }
                return ensured
            }
        }
        val initial = CloudAccountVaultV1().ensureSecuritySecrets()
        saveCloudAccount(initial)
        return initial
    }

    override fun saveCloudAccount(account: CloudAccountVaultV1) {
        val encoded = encrypt(json.encodeToString(account))
        prefs.edit().putString(KEY_CLOUD_ACCOUNT_ENC, encoded).apply()
    }

    override fun clearCloudAccount() {
        prefs.edit().remove(KEY_CLOUD_ACCOUNT_ENC).apply()
    }

    override fun loadPreferences(): CompanionPreferences {
        val raw = prefs.getString(KEY_PREFS_JSON, null) ?: return CompanionPreferences()
        return try {
            json.decodeFromString<CompanionPreferences>(raw)
        } catch (_: Exception) {
            CompanionPreferences()
        }
    }

    override fun savePreferences(preferences: CompanionPreferences) {
        prefs.edit().putString(KEY_PREFS_JSON, json.encodeToString(preferences)).apply()
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    private fun encrypt(plaintext: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(1 + iv.size + ciphertext.size)
        combined[0] = iv.size.toByte()
        System.arraycopy(iv, 0, combined, 1, iv.size)
        System.arraycopy(ciphertext, 0, combined, 1 + iv.size, ciphertext.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String): String {
        val combined = Base64.decode(encoded, Base64.NO_WRAP)
        val ivLen = combined[0].toInt() and 0xFF
        val iv = combined.copyOfRange(1, 1 + ivLen)
        val ciphertext = combined.copyOfRange(1 + ivLen, combined.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "teyrin_companion_master_key_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val PREFS_NAME = "teyrin_companion_vault"
        private const val KEY_CREDS_ENC = "creds_gcm"
        private const val KEY_MULTI_CREDS_ENC = "creds_multi_v1_gcm"
        private const val KEY_CLOUD_ACCOUNT_ENC = "cloud_account_v1_gcm"
        private const val KEY_PREFS_JSON = "prefs_json"
    }
}
