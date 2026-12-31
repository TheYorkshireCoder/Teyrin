package com.teyrin.companion.data

import java.io.File
import java.io.IOException
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PasskeySignInTest {
    private val example: JsonObject = sequenceOf(
        File("../../packages/contracts/fixtures/passkey-sign-in.json"),
        File("../../../packages/contracts/fixtures/passkey-sign-in.json"),
    ).first { it.exists() }.readText().let { Json.parseToJsonElement(it).jsonObject }

    private fun given(name: String) = example.getValue(name).jsonPrimitive.content
    private fun bytes(value: String): ByteArray = Base64.getUrlDecoder().decode(value)
    private fun text(value: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(value)

    private val curve = AlgorithmParameters.getInstance("EC").run {
        init(ECGenParameterSpec("secp256r1"))
        getParameterSpec(ECParameterSpec::class.java)
    }
    private val signInId = "a".repeat(43)
    private val code = "b".repeat(43)

    @Test
    fun `matches the example every Teyrin app is checked against`() {
        val appKey = KeyFactory.getInstance("EC")
            .generatePrivate(ECPrivateKeySpec(BigInteger(1, bytes(given("appPrivateKey"))), curve))
        val secret = PasskeyCrypto.openSecret(given("sealedSecret"), given("signInId"), appKey)
        assertArrayEquals(bytes(given("secret")), secret)
        assertEquals(
            given("lockedKey"),
            PasskeyCrypto.lockRecoveryKey(given("recoveryKey"), secret, given("credentialId"), bytes(given("nonce"))),
        )
        assertEquals(
            given("recoveryKey"),
            PasskeyCrypto.unlockRecoveryKey(given("lockedKey"), secret, given("credentialId")),
        )
        assertEquals(given("ownerProof"), PasskeyCrypto.ownerProof(given("recoveryKey")))
        assertTrue(
            runCatching { PasskeyCrypto.unlockRecoveryKey(given("lockedKey"), secret, "another") }.isFailure,
        )
        assertTrue(runCatching { PasskeyCrypto.openSecret(given("sealedSecret"), "another", appKey) }.isFailure)
    }

    /** What the web page does with a passkey's secret. */
    private fun seal(secret: ByteArray, page: String): String {
        val appKey = bytes(page.substringAfter("&key=").substringBefore('&'))
        val pair = KeyPairGenerator.getInstance("EC")
            .apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val shared = KeyAgreement.getInstance("ECDH").run {
            init(pair.private)
            val point = ECPoint(BigInteger(1, appKey.copyOfRange(1, 33)), BigInteger(1, appKey.copyOfRange(33, 65)))
            doPhase(KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(point, curve)), true)
            generateSecret()
        }
        val key = CloudSyncCrypto.hkdfSha256(
            shared,
            ByteArray(32),
            "teyrin-passkey-handoff-v1\n$signInId".toByteArray(),
            32,
        )
        val nonce = ByteArray(12) { 7 }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            .apply { init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce)) }
        val mine = (pair.public as ECPublicKey).w
        val raw = { n: BigInteger -> n.toByteArray().let { ByteArray(32) + it }.takeLast(32).toByteArray() }
        return text(byteArrayOf(4) + raw(mine.affineX) + raw(mine.affineY) + nonce + cipher.doFinal(secret))
    }

    private inner class Service(private val collected: () -> JsonObject) : PasskeyApi {
        val asked = mutableListOf<Pair<String, JsonObject>>()
        override suspend fun ask(billingUrl: String, action: String, body: JsonObject): JsonObject {
            asked += action to body
            return when (action) {
                "start" -> buildJsonObject { put("id", signInId) }
                "collect" -> collected()
                else -> buildJsonObject { put("saved", true) }
            }
        }
    }

    @Test
    fun `adding a passkey tells the server only the locked key`() = runTest {
        val secret = bytes(given("secret"))
        var page = ""
        val service = Service {
            buildJsonObject {
                put("credentialId", "the-passkey")
                put("sealedSecret", seal(secret, page))
            }
        }
        val signIn = PasskeySignIn(service)
        page = signIn.startAdding("https://billing.example", "the-licence", given("recoveryKey"))
        assertTrue(page.startsWith("https://teyrin.app/sign-in/#id=$signInId&key="))
        assertTrue(page.endsWith("&to=app"))
        assertNull(signIn.finish("https://billing.example", code, state = "c".repeat(43)))
        assertEquals(PasskeySignIn.Result(null), signIn.finish("https://billing.example", code, signInId))
        assertEquals(listOf("start", "collect", "save"), service.asked.map { it.first })
        val (start, collect, save) = service.asked.map { it.second }
        val verifier = collect.getValue("verifier").jsonPrimitive.content
        assertEquals(CloudSyncCrypto.sha256Hex(verifier), start.getValue("verifierHash").jsonPrimitive.content)
        assertEquals("android", save.getValue("madeOn").jsonPrimitive.content)
        assertEquals(
            given("recoveryKey"),
            PasskeyCrypto.unlockRecoveryKey(save.getValue("sealedKey").jsonPrimitive.content, secret, "the-passkey"),
        )
        val told = service.asked.toString() + page
        assertFalse(told.contains(given("recoveryKey")))
        assertFalse(told.contains(given("secret")))
        assertFalse(page.contains(verifier))
        // It is used up.
        assertNull(signIn.finish("https://billing.example", code, signInId))
    }

    @Test
    fun `signing in brings the plan and the key to the chats`() = runTest {
        val secret = bytes(given("secret"))
        var page = ""
        var sealed: ByteArray? = secret
        val signIn = PasskeySignIn(
            Service {
                buildJsonObject {
                    put("activationCode", "ABCDE-FGHJK-MNPQR-STUVW")
                    put("credentialId", given("credentialId"))
                    put("sealedKey", given("lockedKey"))
                    sealed?.let { put("sealedSecret", seal(it, page)) }
                }
            },
        )
        page = signIn.startSignIn("https://billing.example")
        assertEquals(
            PlanCode("ABCDE-FGHJK-MNPQR-STUVW", given("recoveryKey")),
            signIn.finish("https://billing.example", code, signInId)?.plan,
        )
        // No secret, or another one: the plan still arrives, without the chats.
        for (other in listOf(null, ByteArray(32))) {
            sealed = other
            page = signIn.startSignIn("https://billing.example")
            assertEquals(
                PlanCode("ABCDE-FGHJK-MNPQR-STUVW", null),
                signIn.finish("https://billing.example", code, signInId)?.plan,
            )
        }
    }

    @Test
    fun `a passkey that can't unlock chats is not saved`() = runTest {
        val service = Service { buildJsonObject { put("credentialId", "the-passkey") } }
        val signIn = PasskeySignIn(service)
        signIn.startAdding("https://billing.example", "the-licence", given("recoveryKey"))
        val problem = runCatching { signIn.finish("https://billing.example", code, signInId) }.exceptionOrNull()
        assertTrue(problem is IOException)
        assertFalse(service.asked.any { it.first == "save" })
    }

    @Test
    fun `only the page's own link is read as a sign-in coming back`() {
        assertEquals(code to signInId, PasskeySignIn.readReturn("teyrin://passkey?code=$code&state=$signInId"))
        for (link in listOf(
            null,
            "teyrin://chats",
            "teyrin://passkey",
            "teyrin://passkey?code=$code",
            "teyrin://passkey?code=short&state=$signInId",
            "https://teyrin.app/passkey?code=$code&state=$signInId",
        )) {
            assertNull(link, PasskeySignIn.readReturn(link))
        }
    }
}
