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
    val syncEnabled: Boolean = false,
    val syncCursor: Long = 0L,
    val lastSyncedAt: String? = null,
    val syncProviderKeys: Boolean = false,
    val providerApiKeys: Map<String, StoredProviderKeyV1> = emptyMap(),
    val knownSyncedProviderDigests: Map<String, String> = emptyMap(),
    val suppressedSyncedProviderDigests: Map<String, String> = emptyMap(),
    val knownRecordRevisions: Map<String, Int> = emptyMap(),
    val pushedDigests: Map<String, String> = emptyMap(),
    val pendingSyncRecords: List<SyncPlaintextRecordDto> = emptyList(),
    val pendingSyncByVault: Map<String, List<ScopedPendingSyncRecordV1>> = emptyMap(),
    val preferCloudChat: Boolean = false,
) {
    fun hasAnyDirectAi(): Boolean =
        !licenceToken.isNullOrBlank() ||
            (freePassEnabled && !freePassToken.isNullOrBlank()) ||
            providerApiKeys.isNotEmpty()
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
            }.getOrNull()?.let { return it }
        }
        val initial = CloudAccountVaultV1()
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
