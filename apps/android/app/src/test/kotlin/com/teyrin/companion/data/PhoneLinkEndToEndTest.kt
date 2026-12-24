package com.teyrin.companion.data

import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test

/**
 * This app's own networking against the real link and the real desktop server.
 * Skipped unless `corepack pnpm test:phone-link` has started them.
 */
class PhoneLinkEndToEndTest {
    private val control = System.getenv("TEYRIN_PHONE_LINK_TEST")
    private val transport = CompanionTransport(OkHttpCompanionApi.defaultOkHttpClient())
    private val api = OkHttpCompanionApi(transport)

    @Before
    fun needsComputer() = assumeTrue(control != null)

    private fun computer(action: String): String = URL("$control/$action").readText()

    private suspend fun pair(): CompanionCredentials {
        val scanned = PairingUriParser.parse(computer("code"))
        val paired = api.pair(
            scanned.serverUrl,
            scanned.fingerprint,
            PairRequestDto(pairingCode = scanned.pairingCode, deviceName = "Pixel", appVersion = "1.4.2"),
        )
        return CompanionCredentials(
            serverUrl = scanned.serverUrl,
            accessToken = paired.accessToken,
            deviceId = paired.deviceId,
            hostName = paired.hostName,
            fingerprint = scanned.fingerprint,
        )
    }

    private suspend fun download(creds: CompanionCredentials): String {
        val file = File.createTempFile("teyrin", ".bin")
        try {
            api.downloadArtifact(creds, "a", "v1", file)
            return MessageDigest.getInstance("SHA-256").digest(file.readBytes())
                .joinToString("") { "%02x".format(it) }
        } finally {
            file.delete()
        }
    }

    @Test
    fun `pairs, downloads, uploads and recovers`() = runBlocking {
        val creds = pair()
        assertEquals("Test computer", creds.hostName)
        val expected = computer("file")

        val data = Base64.getEncoder().encodeToString(ByteArray(5 * 1024 * 1024) { it.toByte() })
        val downloads = List(6) { async(Dispatchers.IO) { download(creds) } }
        val upload = async(Dispatchers.IO) {
            api.uploadAttachment(creds, AttachmentUploadRequestDto("photo.png", "image/png", data))
        }
        assertEquals("file_1", upload.await().fileId)
        assertTrue(downloads.awaitAll().all { it == expected })
        assertTrue(computer("uploads").toInt() > data.length)

        // The computer sleeps and wakes. Connections kept for later are dead.
        repeat(3) {
            assertEquals("true", computer("drop"))
            assertEquals(expected, download(creds))
        }

        computer("stop")
        val offline = runCatching { download(creds) }.exceptionOrNull()
        assertTrue("$offline", offline is PhoneLinkException && "awake" in offline.message!!)
        assertEquals("true", computer("start"))
        assertEquals(expected, download(creds))
    }

    @Test
    fun `follows the live stream until the computer removes this phone`() = runBlocking {
        val creds = pair()
        val states = LinkedBlockingQueue<ConnectionState>()
        val events = LinkedBlockingQueue<WsEnvelopeDto>()
        val scope = CoroutineScope(Dispatchers.IO)
        val socket = OkHttpCompanionSocket(scope, transport)
        try {
            socket.connect(creds, { 0L }, states::add, events::add)
            assertEquals(ConnectionState.CONNECTING, states.poll(5, TimeUnit.SECONDS))
            assertEquals(ConnectionState.CONNECTED, states.poll(5, TimeUnit.SECONDS))
            assertEquals("connected", events.poll(5, TimeUnit.SECONDS)?.type)

            // It comes back by itself after the link drops.
            computer("drop")
            var state = states.poll(5, TimeUnit.SECONDS)
            while (state != null && state != ConnectionState.CONNECTED) {
                state = states.poll(5, TimeUnit.SECONDS)
            }
            assertEquals(ConnectionState.CONNECTED, state)

            computer("remove")
            assertEquals(ConnectionState.REVOKED, states.poll(5, TimeUnit.SECONDS))
        } finally {
            socket.disconnect()
            scope.cancel()
        }
        assertThrows(CompanionUnauthorizedException::class.java) { runBlocking { download(creds) } }
        Unit
    }

    @Test
    fun `says nothing to a computer with another certificate`() {
        val creds = runBlocking { pair() }
        val impostor = creds.copy(fingerprint = "cert_" + "A".repeat(43))
        assertThrows(SSLException::class.java) { runBlocking { download(impostor) } }
        // Connections made for the right certificate aren't lent to the wrong one.
        runBlocking { download(creds) }
        assertThrows(SSLException::class.java) { runBlocking { download(impostor) } }
    }
}
