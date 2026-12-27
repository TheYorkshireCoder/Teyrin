package com.teyrin.companion.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class PhoneLinkTest {
    private val linkId = "abcdefghijklmnopqrstuvwxyz234567"
    private val certificate = "cert_" + "A".repeat(43)

    @Test
    fun `an address on the link is reached through it, by certificate`() {
        val target = LinkTarget.of("https://$linkId.link.example", certificate)!!
        assertEquals("wss://link.example/v1/phone/$linkId", target.relayUrl)
        assertEquals("$linkId.link.example", target.host)
        assertEquals("00".repeat(32), target.certificateSha256.hex())
        assertEquals(
            "wss://link.example:8443/v1/phone/$linkId",
            LinkTarget.of("https://$linkId.link.example:8443", certificate)!!.relayUrl,
        )
    }

    @Test
    fun `other computers are reached directly`() {
        assertNull(LinkTarget.of("https://teyrin-host.example.ts.net", "sha256_deadbeef1234"))
        assertNull(LinkTarget.of("https://teyrin-host.example.ts.net", ""))
    }

    @Test
    fun `the link is never used without a certificate to check`() {
        for (
            (url, fingerprint) in listOf(
                "https://$linkId.link.example" to "",
                "https://$linkId.link.example" to "sha256_deadbeef1234",
                "https://$linkId.link.example" to "cert_",
                "https://$linkId.link.example" to "cert_not/base64url",
                "https://$linkId.link.example" to "cert_" + "A".repeat(20),
                "http://$linkId.link.example" to certificate,
                "https://teyrin-host.example.ts.net" to certificate,
            )
        ) {
            assertThrows(PhoneLinkException::class.java) { LinkTarget.of(url, fingerprint) }
        }
    }
}
