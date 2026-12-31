package com.teyrin.companion.data

import java.io.IOException
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * This phone's half of the passkey encryption, the same as
 * `packages/cloud-sync/src/passkey.ts` and checked against the same example.
 */
object PasskeyCrypto {
    private const val HANDOFF = "teyrin-passkey-handoff-v1\n"
    private const val CHATS = "teyrin-passkey-chats-v1"
    private const val OWNER = "teyrin-passkey-owner-v1"
    private const val NONCE_BYTES = 12
    private const val TAG_BYTES = 16
    private const val POINT_BYTES = 65
    private val NO_SALT = ByteArray(32)
    private val random = SecureRandom()

    private val curve: ECParameterSpec by lazy {
        AlgorithmParameters.getInstance("EC").run {
            init(ECGenParameterSpec("secp256r1"))
            getParameterSpec(ECParameterSpec::class.java)
        }
    }

    class Request(val privateKey: PrivateKey, val publicKey: String, val verifier: String) {
        val verifierHash: String = CloudSyncCrypto.sha256Hex(verifier)
    }

    fun newRequest(): Request {
        val pair = KeyPairGenerator.getInstance("EC")
            .apply { initialize(ECGenParameterSpec("secp256r1"), random) }
            .generateKeyPair()
        val point = (pair.public as ECPublicKey).w
        return Request(
            privateKey = pair.private,
            publicKey = encode(byteArrayOf(4) + point.affineX.to32Bytes() + point.affineY.to32Bytes()),
            verifier = encode(ByteArray(32).also(random::nextBytes)),
        )
    }

    /** The passkey's secret, as the sign-in page sealed it for this app. */
    fun openSecret(sealed: String, signInId: String, privateKey: PrivateKey): ByteArray {
        val whole = decode(sealed)
        require(whole.size > POINT_BYTES && whole[0].toInt() == 4) { "The sealed secret is not valid." }
        val point = ECPoint(
            BigInteger(1, whole.copyOfRange(1, 33)),
            BigInteger(1, whole.copyOfRange(33, POINT_BYTES)),
        )
        val shared = KeyAgreement.getInstance("ECDH").run {
            init(privateKey)
            doPhase(KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(point, curve)), true)
            generateSecret()
        }
        val secret = open(
            derive(shared, HANDOFF + signInId),
            whole.copyOfRange(POINT_BYTES, whole.size),
        )
        require(secret.size == 32) { "The passkey's secret is not valid." }
        return secret
    }

    fun lockRecoveryKey(
        recoveryKey: String,
        secret: ByteArray,
        credentialId: String,
        nonce: ByteArray = ByteArray(NONCE_BYTES).also(random::nextBytes),
    ): String {
        val cipher = cipher(Cipher.ENCRYPT_MODE, derive(secret, CHATS), nonce, credentialId)
        return encode(nonce + cipher.doFinal(recoveryKey.toByteArray(Charsets.UTF_8)))
    }

    fun unlockRecoveryKey(locked: String, secret: ByteArray, credentialId: String): String {
        val key = open(derive(secret, CHATS), decode(locked), credentialId).toString(Charsets.UTF_8)
        CloudSyncCrypto.normalizeRecoveryKey(key)
        return key
    }

    /** Shows the server that this phone holds the key, without helping to open anything. */
    fun ownerProof(recoveryKey: String): String =
        encode(derive(CloudSyncCrypto.normalizeRecoveryKey(recoveryKey), OWNER))

    private fun derive(secret: ByteArray, purpose: String): ByteArray =
        CloudSyncCrypto.hkdfSha256(secret, NO_SALT, purpose.toByteArray(Charsets.UTF_8), 32)

    private fun open(key: ByteArray, sealed: ByteArray, boundTo: String? = null): ByteArray {
        require(sealed.size >= NONCE_BYTES + TAG_BYTES) { "The sealed key is too short." }
        return cipher(Cipher.DECRYPT_MODE, key, sealed.copyOf(NONCE_BYTES), boundTo)
            .doFinal(sealed, NONCE_BYTES, sealed.size - NONCE_BYTES)
    }

    private fun cipher(mode: Int, key: ByteArray, nonce: ByteArray, boundTo: String?): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, nonce))
            boundTo?.let { updateAAD(it.toByteArray(Charsets.UTF_8)) }
        }

    private fun BigInteger.to32Bytes(): ByteArray {
        val raw = toByteArray()
        // A leading zero for the sign, or none where the number is short.
        return if (raw.size >= 32) raw.copyOfRange(raw.size - 32, raw.size) else ByteArray(32 - raw.size) + raw
    }

    private fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    private fun decode(value: String): ByteArray = Base64.getUrlDecoder().decode(value)
}

data class PasskeySummary(
    val id: String,
    val addedAt: Long,
    val lastUsedAt: Long?,
    val madeOn: String,
)

/** One call to the plan service about passkeys: the action, then what to send. */
fun interface PasskeyApi {
    suspend fun ask(billingUrl: String, action: String, body: JsonObject): JsonObject
}

class OkHttpPasskeyApi(private val http: OkHttpClient) : PasskeyApi {
    override suspend fun ask(billingUrl: String, action: String, body: JsonObject): JsonObject =
        withContext(Dispatchers.IO) {
            val request = Request.Builder()
                .url("${billingUrl.trimEnd('/')}/v1/passkeys/$action")
                .post(body.toString().toRequestBody("application/json".toMediaType()))
                .build()
            val call = http.newCall(request)
            val answered = try {
                call.execute()
            } catch (err: IOException) {
                throw IOException("Teyrin couldn't be reached. Check your connection and try again.", err)
            }
            answered.use { response ->
                val said = runCatching {
                    Json.parseToJsonElement(response.body?.string().orEmpty()).jsonObject
                }.getOrNull()
                if (!response.isSuccessful || said == null) {
                    val error = said?.get("error") as? JsonObject
                    val told = { name: String -> (error?.get(name) as? JsonPrimitive)?.contentOrNull }
                    // A service from before passkeys knows none of these addresses.
                    if (told("code") == "not_found") {
                        throw IOException("Signing in with a passkey isn't ready yet. Try again later, or use a code from your other device.")
                    }
                    throw IOException(told("message")?.take(220) ?: "Teyrin could not sign in just now. Try again.")
                }
                said
            }
        }
}

/**
 * Signs this phone in to a plan with a passkey, or adds one. The browser does
 * the passkey part on Teyrin's own page and comes back with a single-use code.
 */
class PasskeySignIn(private val api: PasskeyApi) {
    /** What the finished sign-in gives: a plan to join, or null when a passkey was added. */
    data class Result(val plan: PlanCode?)

    private class Waiting(
        val id: String,
        val request: PasskeyCrypto.Request,
        /** Set when adding a passkey to the plan this phone is on. */
        val adding: Adding?,
    )

    private class Adding(val licence: String, val recoveryKey: String)

    @Volatile
    private var waiting: Waiting? = null

    /** The page to open. */
    suspend fun startSignIn(billingUrl: String): String = start(billingUrl, null)

    suspend fun startAdding(billingUrl: String, licence: String, recoveryKey: String): String =
        start(billingUrl, Adding(licence, recoveryKey))

    private suspend fun start(billingUrl: String, adding: Adding?): String {
        val request = PasskeyCrypto.newRequest()
        val answer = api.ask(
            billingUrl,
            "start",
            buildJsonObject {
                put("verifierHash", request.verifierHash)
                adding?.let { putOwner(it.licence, it.recoveryKey) }
            },
        )
        val id = answer.text("id")?.takeIf { SIGN_IN_ID.matches(it) } ?: throw notUsable()
        waiting = Waiting(id, request, adding)
        // After the #, so it is never sent to the website.
        return "$PAGE#id=$id&key=${request.publicKey}&to=app"
    }

    /** Null when nothing here asked for it, such as an old link opened again. */
    suspend fun finish(billingUrl: String, code: String, state: String): Result? {
        val current = waiting?.takeIf { it.id == state } ?: return null
        waiting = null
        val answer = api.ask(
            billingUrl,
            "collect",
            buildJsonObject {
                put("code", code)
                put("id", current.id)
                put("verifier", current.request.verifier)
            },
        )
        val credentialId = answer.text("credentialId") ?: throw notUsable()
        val secret = answer.text("sealedSecret")?.let {
            PasskeyCrypto.openSecret(it, current.id, current.request.privateKey)
        }
        if (current.adding != null) {
            val (licence, recoveryKey) = current.adding.licence to current.adding.recoveryKey
            if (secret == null) throw IOException("This passkey can't unlock your chats.")
            api.ask(
                billingUrl,
                "save",
                buildJsonObject {
                    putOwner(licence, recoveryKey)
                    put("credentialId", credentialId)
                    put("madeOn", "android")
                    put("sealedKey", PasskeyCrypto.lockRecoveryKey(recoveryKey, secret, credentialId))
                },
            )
            return Result(plan = null)
        }
        val activationCode = answer.text("activationCode") ?: throw notUsable()
        val sealedKey = answer.text("sealedKey")
        // The same passkey can give another secret in some password apps.
        val recoveryKey = if (secret == null || sealedKey == null) {
            null
        } else {
            runCatching { PasskeyCrypto.unlockRecoveryKey(sealedKey, secret, credentialId) }.getOrNull()
        }
        return Result(PlanCode(activationCode, recoveryKey))
    }

    suspend fun list(billingUrl: String, licence: String, recoveryKey: String): List<PasskeySummary> {
        val answer = api.ask(billingUrl, "list", buildJsonObject { putOwner(licence, recoveryKey) })
        val passkeys = answer["passkeys"] as? JsonArray ?: throw notUsable()
        return passkeys.mapNotNull { entry ->
            val passkey = entry as? JsonObject ?: return@mapNotNull null
            PasskeySummary(
                id = passkey.text("credentialId") ?: return@mapNotNull null,
                addedAt = passkey.time("addedAt") ?: return@mapNotNull null,
                lastUsedAt = passkey.time("lastUsedAt"),
                madeOn = passkey.text("madeOn").orEmpty(),
            )
        }
    }

    /** One passkey, or every one when the chats they open are deleted. */
    suspend fun remove(billingUrl: String, licence: String, recoveryKey: String, id: String? = null) {
        api.ask(
            billingUrl,
            "remove",
            buildJsonObject {
                putOwner(licence, recoveryKey)
                id?.let { put("credentialId", it) }
            },
        )
    }

    private fun kotlinx.serialization.json.JsonObjectBuilder.putOwner(licence: String, recoveryKey: String) {
        put("licence", licence)
        put("ownerProof", PasskeyCrypto.ownerProof(recoveryKey))
    }

    private fun JsonObject.text(name: String): String? = (this[name] as? JsonPrimitive)?.contentOrNull
    private fun JsonObject.time(name: String): Long? = (this[name] as? JsonPrimitive)?.longOrNull
    private fun notUsable() = IOException("The sign-in gave an answer Teyrin can't use. Try again.")

    companion object {
        const val PAGE = "https://teyrin.app/sign-in/"
        private val SIGN_IN_ID = Regex("[A-Za-z0-9_-]{43}")

        /** The code and sign-in in the link the page comes back with. */
        fun readReturn(link: String?): Pair<String, String>? {
            val query = link?.takeIf { it.startsWith("teyrin://passkey?") }?.substringAfter('?') ?: return null
            val given = query.split('&').associate { it.substringBefore('=') to it.substringAfter('=', "") }
            val code = given["code"].orEmpty()
            val state = given["state"].orEmpty()
            return if (SIGN_IN_ID.matches(code) && SIGN_IN_ID.matches(state)) code to state else null
        }
    }
}
