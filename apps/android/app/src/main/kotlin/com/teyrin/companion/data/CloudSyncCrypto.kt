package com.teyrin.companion.data

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject

/**
 * Byte-for-byte compatible end-to-end encryption for Teyrin Cloud Sync
 * (matching `@teyrin/cloud-sync` TypeScript & iOS Swift `CloudSyncCrypto`).
 *
 * - Recovery key: `TEYRIN-SYNC-XXXXXXXX-...-CCCC` (32 random bytes + 4-hex SHA-256 checksum).
 * - Namespace ID: `HMAC-SHA256(master, "teyrin-cloud-sync-v1-namespace").hex.take(40)`.
 * - Ordinary records key: `HKDF-SHA256(master, salt="teyrin-cloud-sync-v1-salt", info="teyrin-cloud-sync-v1-aes256gcm", 32)`.
 * - Opt-in key vault key: `HKDF-SHA256(master, salt="teyrin-cloud-sync-v1-salt", info="teyrin-key-vault-v1-aes256gcm", 32)`.
 * - Cipher: AES-256-GCM, 12-byte IV, 16-byte auth tag, AAD=`v1|<ns>|<kind>|<id>|<rev>`.
 */

@Serializable
data class SyncPlaintextRecordDto(
    val deleted: Boolean? = null,
    val id: String,
    val kind: String,
    val payload: JsonObject,
    val revision: Int,
    val updatedAt: String,
)

@Serializable
data class EncryptedSyncEnvelopeDto(
    val ciphertextBase64: String,
    val id: String,
    val ivBase64: String,
    val kind: String,
    val namespaceId: String,
    val revision: Int,
    val schemaVersion: Int = 1,
    val tagBase64: String,
    val updatedAt: String,
)

class DerivedSyncKeys(
    val encryptionKey: ByteArray,
    val keyVaultEncryptionKey: ByteArray,
    val namespaceId: String,
)

object CloudSyncCrypto {
    private const val RECOVERY_KEY_PREFIX = "TEYRIN-SYNC-"
    private const val RECOVERY_KEY_BYTES = 32
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
    private const val TAG_BYTES = 16
    private const val SALT = "teyrin-cloud-sync-v1-salt"
    private const val INFO_SYNC = "teyrin-cloud-sync-v1-aes256gcm"
    private const val INFO_KEY_VAULT = "teyrin-key-vault-v1-aes256gcm"
    private const val INFO_NAMESPACE = "teyrin-cloud-sync-v1-namespace"

    val ALLOWED_RECORD_KINDS: Set<String> = setOf(
        "automation_definition",
        "conversation_delta",
        "decision",
        "document_meta",
        "favourite_models",
        "memory",
        "project",
        "provider_key_vault",
        "repo_binding",
        "skill",
        "vault_manifest",
    )

    val ALLOWED_VAULT_PROVIDER_IDS: Set<String> = setOf(
        "alibaba",
        "allmodels",
        "anthropic",
        "deepseek",
        "google",
        "minimax",
        "mistral",
        "nvidia",
        "openai",
        "openrouter",
    )

    private val ALLOWED_VAULT_PAYLOAD_KEYS = setOf(
        "apiKey",
        "deleted",
        "deletedAt",
        "providerId",
        "schemaVersion",
        "updatedAt",
    )

    private val FORBIDDEN_PAYLOAD_KEYS = setOf(
        "accessToken",
        "alwaysAllow",
        "always_allow",
        "apiKey",
        "clientSecret",
        "oauthToken",
        "privateKey",
        "refreshToken",
        "secret",
    )

    private val FORBIDDEN_SECRET_PATTERNS = listOf(
        Regex("""\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b"""),
        Regex("""\brk_(?:live|test)_[A-Za-z0-9]{12,}\b"""),
        Regex("""\bwhsec_[A-Za-z0-9]{12,}\b"""),
        Regex("""\bgh[pousr]_[A-Za-z0-9]{20,}\b"""),
        Regex("""\bgithub_pat_[A-Za-z0-9_]{20,}\b"""),
        Regex("""\bglpat-[A-Za-z0-9_-]{16,}\b"""),
        Regex("""\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"""),
        Regex("""\bsk-ant-[A-Za-z0-9_-]{16,}\b"""),
        Regex("""\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}\b"""),
        Regex("""\bsk-[A-Za-z0-9]{20,}\b"""),
        Regex("""\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"""),
        Regex("""\bAIza[0-9A-Za-z_-]{30,}\b"""),
        Regex("""\bGOCSPX-[A-Za-z0-9_-]{12,}\b"""),
        Regex("""\bxox[baprs]-[0-9A-Za-z-]{10,}\b"""),
        Regex("""-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"""),
        Regex("""\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^/\s@:]+:[^/\s@]+@""", RegexOption.IGNORE_CASE),
    )

    private val PROVIDER_KEY_ID_REGEX = Regex("""^provider_key_([a-z0-9_-]{2,32})$""")
    private val HEX_68_REGEX = Regex("""^[0-9A-F]{68}$""")
    private val CONTROL_CHAR_REGEX = Regex("""[\u0000-\u001F\u007F]""")

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    private val secureRandom = SecureRandom()

    fun generateRecoveryKey(): String {
        val bytes = ByteArray(RECOVERY_KEY_BYTES)
        secureRandom.nextBytes(bytes)
        val hex = bytes.toHexUpper()
        val checksum = computeChecksum(hex)
        val groups = hex.chunked(8).joinToString("-")
        return "$RECOVERY_KEY_PREFIX$groups-$checksum"
    }

    fun normalizeRecoveryKey(raw: String): ByteArray {
        val cleaned = raw.trim().uppercase().replace(Regex("""\s+"""), "")
        require(cleaned.startsWith(RECOVERY_KEY_PREFIX)) {
            "Sync Recovery Key must start with TEYRIN-SYNC-."
        }
        val hex = cleaned.removePrefix(RECOVERY_KEY_PREFIX).replace("-", "")
        require(HEX_68_REGEX.matches(hex)) {
            "That recovery key is incomplete or has a typing mistake. Check every character and try again."
        }
        val keyHex = hex.substring(0, 64)
        val providedChecksum = hex.substring(64, 68)
        val expectedChecksum = computeChecksum(keyHex)
        require(providedChecksum == expectedChecksum) {
            "That recovery key has a typing mistake. Double-check every character and try again."
        }
        return keyHex.hexToBytes()
    }

    fun deriveSyncKeys(recoveryKey: String): DerivedSyncKeys {
        val master = normalizeRecoveryKey(recoveryKey)
        val salt = SALT.toByteArray(Charsets.UTF_8)
        val encryptionKey = hkdfSha256(master, salt, INFO_SYNC.toByteArray(Charsets.UTF_8), 32)
        val keyVaultEncryptionKey = hkdfSha256(master, salt, INFO_KEY_VAULT.toByteArray(Charsets.UTF_8), 32)
        val namespaceId = hmacSha256(master, INFO_NAMESPACE.toByteArray(Charsets.UTF_8))
            .toHexLower()
            .substring(0, 40)
        return DerivedSyncKeys(
            encryptionKey = encryptionKey,
            keyVaultEncryptionKey = keyVaultEncryptionKey,
            namespaceId = namespaceId,
        )
    }

    fun assertSyncSafeRecord(record: SyncPlaintextRecordDto) {
        require(record.kind in ALLOWED_RECORD_KINDS) {
            "Unsupported sync record kind: ${record.kind}"
        }
        require(record.id.trim().isNotEmpty() && record.id.length <= 160) {
            "Sync record id must be between 1 and 160 characters."
        }
        require(record.revision >= 1) {
            "Sync record revision must be a positive integer."
        }
        if (record.kind == "provider_key_vault") {
            assertValidProviderKeyVaultRecord(record)
            return
        }
        val privacyMode = (record.payload["privacyMode"] as? JsonPrimitive)?.contentOrNull
        val localOnly = (record.payload["localOnly"] as? JsonPrimitive)?.booleanOrNull == true
        val hasRestrictedMessage = (record.payload["messages"] as? JsonArray)?.any { element ->
            val obj = element as? JsonObject ?: return@any false
            (obj["sensitivity"] as? JsonPrimitive)?.contentOrNull == "restricted"
        } == true
        require(
            !record.id.startsWith("incog_") &&
                !record.id.startsWith("private_") &&
                !record.id.startsWith("vault_") &&
                privacyMode != "incognito" &&
                privacyMode != "vault" &&
                !localOnly &&
                !hasRestrictedMessage,
        ) {
            "Sync refused: incognito, vault, and Local-only conversations never leave the device."
        }
        scanForForbiddenContent(record.payload, 0)
    }

    private fun assertValidProviderKeyVaultRecord(record: SyncPlaintextRecordDto) {
        val match = PROVIDER_KEY_ID_REGEX.matchEntire(record.id)
        val providerId = match?.groupValues?.getOrNull(1)
        require(providerId != null && providerId in ALLOWED_VAULT_PROVIDER_IDS) {
            "Provider key vault refused: unsupported provider record id \"${record.id}\"."
        }
        for (key in record.payload.keys) {
            require(key in ALLOWED_VAULT_PAYLOAD_KEYS) {
                "Provider key vault refused: unexpected field \"$key\"."
            }
        }
        require((record.payload["schemaVersion"] as? JsonPrimitive)?.intOrNull == 1) {
            "Provider key vault requires schemaVersion 1."
        }
        require((record.payload["providerId"] as? JsonPrimitive)?.contentOrNull == providerId) {
            "Provider key vault providerId must match the record id."
        }
        val updatedAt = (record.payload["updatedAt"] as? JsonPrimitive)?.contentOrNull
        require(!updatedAt.isNullOrBlank()) {
            "Provider key vault requires a valid updatedAt timestamp."
        }
        val isDeleted = record.deleted == true ||
            (record.payload["deleted"] as? JsonPrimitive)?.booleanOrNull == true
        if (isDeleted) {
            val apiKey = (record.payload["apiKey"] as? JsonPrimitive)?.contentOrNull
            require(apiKey.isNullOrEmpty()) {
                "Deleted provider key vault records must not include an apiKey."
            }
            return
        }
        val apiKey = (record.payload["apiKey"] as? JsonPrimitive)?.contentOrNull?.trim()
        require(apiKey != null && apiKey.length in 16..2048) {
            "Provider key vault apiKey must be between 16 and 2048 characters."
        }
        require(!CONTROL_CHAR_REGEX.containsMatchIn(apiKey)) {
            "Provider key vault apiKey must not contain control characters."
        }
        require(
            !Regex("""-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----""").containsMatchIn(apiKey) &&
                !Regex("""\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^/\s@:]+:[^/\s@]+@""", RegexOption.IGNORE_CASE).containsMatchIn(apiKey),
        ) {
            "Provider key vault only stores model provider API keys, never private keys or database URIs."
        }
    }

    fun containsForbiddenSecret(text: String): Boolean =
        FORBIDDEN_SECRET_PATTERNS.any { it.containsMatchIn(text) }

    private fun scanForForbiddenContent(element: JsonElement, depth: Int) {
        require(depth <= 16) { "Sync payload exceeds maximum nesting depth." }
        when (element) {
            is JsonPrimitive -> {
                if (element.isString) {
                    val str = element.content
                    for (pattern in FORBIDDEN_SECRET_PATTERNS) {
                        require(!pattern.containsMatchIn(str)) {
                            "Sync refused: payload appears to contain an API key, token, or private key."
                        }
                    }
                }
            }
            is JsonArray -> element.forEach { scanForForbiddenContent(it, depth + 1) }
            is JsonObject -> {
                for ((k, v) in element) {
                    require(k !in FORBIDDEN_PAYLOAD_KEYS) {
                        "Sync refused: field \"$k\" must remain strictly local on each device."
                    }
                    scanForForbiddenContent(v, depth + 1)
                }
            }
        }
    }

    fun encryptSyncRecord(
        keys: DerivedSyncKeys,
        record: SyncPlaintextRecordDto,
    ): EncryptedSyncEnvelopeDto {
        assertSyncSafeRecord(record)
        val iv = ByteArray(IV_BYTES)
        secureRandom.nextBytes(iv)
        val cipherKey = if (record.kind == "provider_key_vault") {
            keys.keyVaultEncryptionKey
        } else {
            keys.encryptionKey
        }
        val aad = buildAad(keys.namespaceId, record.kind, record.id, record.revision)
        val plaintext = json.encodeToString(SyncPlaintextRecordDto.serializer(), record)
            .toByteArray(Charsets.UTF_8)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(cipherKey, "AES"), GCMParameterSpec(TAG_BITS, iv))
        cipher.updateAAD(aad)
        val combined = cipher.doFinal(plaintext)
        val ciphertext = combined.copyOfRange(0, combined.size - TAG_BYTES)
        val tag = combined.copyOfRange(combined.size - TAG_BYTES, combined.size)
        val encoder = Base64.getEncoder()
        return EncryptedSyncEnvelopeDto(
            ciphertextBase64 = encoder.encodeToString(ciphertext),
            id = record.id,
            ivBase64 = encoder.encodeToString(iv),
            kind = record.kind,
            namespaceId = keys.namespaceId,
            revision = record.revision,
            schemaVersion = 1,
            tagBase64 = encoder.encodeToString(tag),
            updatedAt = record.updatedAt,
        )
    }

    fun decryptSyncRecord(
        keys: DerivedSyncKeys,
        envelope: EncryptedSyncEnvelopeDto,
    ): SyncPlaintextRecordDto {
        require(envelope.schemaVersion == 1) { "Unsupported encrypted sync envelope version." }
        require(envelope.namespaceId == keys.namespaceId) {
            "Encrypted sync record belongs to a different vault."
        }
        val decoder = Base64.getDecoder()
        val iv = decoder.decode(envelope.ivBase64)
        val tag = decoder.decode(envelope.tagBase64)
        val ciphertext = decoder.decode(envelope.ciphertextBase64)
        val combined = ByteArray(ciphertext.size + tag.size)
        System.arraycopy(ciphertext, 0, combined, 0, ciphertext.size)
        System.arraycopy(tag, 0, combined, ciphertext.size, tag.size)

        val decipherKey = if (envelope.kind == "provider_key_vault") {
            keys.keyVaultEncryptionKey
        } else {
            keys.encryptionKey
        }
        val aad = buildAad(envelope.namespaceId, envelope.kind, envelope.id, envelope.revision)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(decipherKey, "AES"), GCMParameterSpec(TAG_BITS, iv))
        cipher.updateAAD(aad)
        val plaintext = String(cipher.doFinal(combined), Charsets.UTF_8)
        val record = json.decodeFromString(SyncPlaintextRecordDto.serializer(), plaintext)
        require(
            record.kind == envelope.kind &&
                record.id == envelope.id &&
                record.revision == envelope.revision,
        ) {
            "Encrypted sync record metadata does not match envelope header."
        }
        return record
    }

    fun sha256Hex(value: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .toHexLower()

    fun generateRandomHexSecret(byteCount: Int = 32): String {
        val bytes = ByteArray(byteCount.coerceAtLeast(16))
        secureRandom.nextBytes(bytes)
        return bytes.toHexLower()
    }

    /**
     * Derives the stable personal 64-hex `X-Teyrin-Owner-Id` header value for `services/sync`.
     * Uses `sha256("teyrin-owner-v1:" + recoveryKey)` when a Cloud Sync Recovery Key is present
     * (matching Desktop and iOS across the owner's own devices), or `sha256(personalOwnerSecret)`
     * from the persisted 32-byte KeystoreVault secret otherwise.
     */
    fun deriveOwnerId(recoveryKey: String?, personalOwnerSecret: String): String {
        val cleanKey = recoveryKey?.trim()?.uppercase()?.replace(Regex("""\s+"""), "")
            ?.takeIf { it.isNotEmpty() }
        return if (cleanKey != null) {
            sha256Hex("teyrin-owner-v1:$cleanKey")
        } else {
            sha256Hex(personalOwnerSecret.trim())
        }
    }

    /**
     * Derives the high-entropy store `accountSecret` sent to `services/billing` on Google Play
     * verify/restore (NEVER embedded in store receipts). When an E2EE Recovery Key is set,
     * derives deterministically from the Recovery Key so the owner's second phone matches
     * automatically; otherwise returns the persisted 32-byte KeystoreVault secret.
     */
    fun deriveStoreAccountSecret(recoveryKey: String?, persistedStoreAccountSecret: String): String {
        val cleanKey = recoveryKey?.trim()?.uppercase()?.replace(Regex("""\s+"""), "")
            ?.takeIf { it.isNotEmpty() }
        return if (cleanKey != null) {
            sha256Hex("teyrin-store-account-secret-v1:$cleanKey")
        } else {
            persistedStoreAccountSecret.trim()
        }
    }

    private fun buildAad(namespaceId: String, kind: String, id: String, revision: Int): ByteArray =
        "v1|$namespaceId|$kind|$id|$revision".toByteArray(Charsets.UTF_8)

    private fun computeChecksum(hex64Upper: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("teyrin-sync-key-checksum-v2:$hex64Upper".toByteArray(Charsets.UTF_8))
        return digest.toHexUpper().substring(0, 4)
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    /** RFC 5869 HKDF-SHA256 Extract + Expand (32-byte single-block output). */
    internal fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        require(length in 1..32)
        val prk = hmacSha256(salt, ikm)
        val input = ByteArray(info.size + 1)
        System.arraycopy(info, 0, input, 0, info.size)
        input[info.size] = 0x01
        val okm = hmacSha256(prk, input)
        return okm.copyOf(length)
    }

    private fun ByteArray.toHexLower(): String = joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    private fun ByteArray.toHexUpper(): String = joinToString("") { "%02X".format(it.toInt() and 0xFF) }
    private fun String.hexToBytes(): ByteArray {
        val out = ByteArray(length / 2)
        for (i in out.indices) {
            out[i] = substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }
}
