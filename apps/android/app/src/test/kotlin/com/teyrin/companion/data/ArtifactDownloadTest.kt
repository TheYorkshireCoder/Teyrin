package com.teyrin.companion.data

import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ArtifactDownloadTest {
    @get:Rule val folder = TemporaryFolder()
    private val creds = CompanionCredentials("https://example.com", "token", "device", "host", "")
    private val bytes = "artifact contents".toByteArray()
    private val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun api(checksum: String?): OkHttpCompanionApi {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val builder = Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(200).message("OK").body(bytes.toResponseBody())
            if (checksum != null) builder.header("X-Teyrin-Content-SHA256", checksum)
            builder.build()
        }.build()
        return OkHttpCompanionApi(client)
    }

    @Test fun `verified artifact is saved`() = runTest {
        val destination = File(folder.root, "file.pdf")
        api(digest).downloadArtifact(creds, "artifact", "version", destination)
        assertArrayEquals(bytes, destination.readBytes())
    }

    @Test fun `a saved document keeps the letters of its title`() {
        assertEquals("Garden_Room_Build_Guide_8_10_ft", phoneFileName("Garden Room Build Guide — 8 × 10 ft"))
        assertEquals("建築ガイド", phoneFileName("建築ガイド"))
        assertEquals("teyrin_file", phoneFileName("../ 🏡 /.."))
    }

    @Test fun `mismatched or missing checksum removes partial file`() = runTest {
        for (checksum in listOf("0".repeat(64), null)) {
            val destination = File(folder.root, "failed.pdf")
            try {
                api(checksum).downloadArtifact(creds, "artifact", "version", destination)
                throw AssertionError("Expected checksum failure")
            } catch (_: java.io.IOException) {
                assertFalse(destination.exists())
            }
        }
    }

    @Test fun `stream is rejected when it exceeds its limit`() {
        assertThrows(java.io.IOException::class.java) {
            copyVerifiedArtifact(bytes.inputStream(), java.io.ByteArrayOutputStream(), digest, 2)
        }
    }
}
