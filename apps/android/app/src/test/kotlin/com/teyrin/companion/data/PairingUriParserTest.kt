package com.teyrin.companion.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PairingUriParserTest {

    @Test
    fun `parses valid teyrin-pair URI`() {
        val code = "pair_" + "a".repeat(20)
        val uri = "teyrin-pair://v1?v=1&url=https%3A%2F%2Fteyrin-host.example.ts.net&code=$code&host=teyrin-host&fp=sha256_deadbeef1234&exp=2026-11-27T12%3A00%3A00.000Z"
        val parsed = PairingUriParser.parse(uri, nowMs = java.time.Instant.parse("2026-11-27T11:00:00.000Z").toEpochMilli())
        assertEquals("https://teyrin-host.example.ts.net", parsed.serverUrl)
        assertEquals(code, parsed.pairingCode)
        assertEquals("teyrin-host", parsed.hostName)
        assertEquals("sha256_deadbeef1234", parsed.fingerprint)
    }

    @Test
    fun `reads a link that a message wrapped or put words around`() {
        val code = "pair_" + "a".repeat(20)
        val uri = "teyrin-pair://v1?v=1&url=https%3A%2F%2Fteyrin-host.example.ts.net&code=$code&host=Studio+Mac&fp=sha256_deadbeef1234&exp=2026-11-27T12%3A00%3A00.000Z"
        val now = java.time.Instant.parse("2026-11-27T11:55:00.000Z").toEpochMilli()
        for (pasted in listOf(
            "Pair my phone: $uri Sent from my Mac",
            "$uri.\n\nThanks",
            uri.chunked(60).joinToString("\n"),
            "\"$uri\"",
        )) {
            val parsed = PairingUriParser.parse(pasted, nowMs = now)
            assertEquals(code, parsed.pairingCode)
            assertEquals("Studio Mac", parsed.hostName)
        }
    }

    @Test
    fun `rejects expired QR URI and non-https remote URL`() {
        val code = "pair_" + "b".repeat(20)
        val expired = "teyrin-pair://v1?v=1&url=https%3A%2F%2Fteyrin-host.ts.net&code=$code&host=teyrin-host&fp=sha256_12345678&exp=2026-11-27T10%3A00%3A00.000Z"
        assertThrows(IllegalArgumentException::class.java) {
            PairingUriParser.parse(expired, nowMs = java.time.Instant.parse("2026-11-27T10:05:00.000Z").toEpochMilli())
        }

        assertThrows(IllegalArgumentException::class.java) {
            PairingUriParser.normalizeServerUrl("http://remote-pc.example.com", allowDebugLoopbackHttp = true)
        }
        assertThrows(IllegalArgumentException::class.java) {
            PairingUriParser.parse("https://example.com/not-teyrin")
        }
    }
}
