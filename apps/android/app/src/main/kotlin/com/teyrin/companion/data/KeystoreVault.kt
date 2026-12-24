package com.teyrin.companion.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

interface CompanionCredentialStore {
    fun loadCredentials(): CompanionCredentials?
    fun saveCredentials(credentials: CompanionCredentials)
    fun clearCredentials()
    fun loadPreferences(): CompanionPreferences
    fun savePreferences(preferences: CompanionPreferences)
}

/**
 * Stores paired device credentials encrypted under a hardware-backed Android
 * Keystore AES-256-GCM key, never in plain SharedPreferences or cloud backups.
 */
class KeystoreVault(context: Context) : CompanionCredentialStore {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    override fun loadCredentials(): CompanionCredentials? {
        val blob = prefs.getString(KEY_CREDS_ENC, null) ?: return null
        return try {
            val plaintext = decrypt(blob)
            json.decodeFromString<CompanionCredentials>(plaintext)
        } catch (_: Exception) {
            null
        }
    }

    override fun saveCredentials(credentials: CompanionCredentials) {
        val encoded = json.encodeToString(credentials)
        val encrypted = encrypt(encoded)
        prefs.edit().putString(KEY_CREDS_ENC, encrypted).apply()
    }

    override fun clearCredentials() {
        prefs.edit().remove(KEY_CREDS_ENC).apply()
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
        private const val KEY_PREFS_JSON = "prefs_json"
    }
}
