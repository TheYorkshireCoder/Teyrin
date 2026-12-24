package com.teyrin.companion.data

import java.io.IOException
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReplyReportTest {
    private val sent = mutableListOf<Request>()

    private fun reporter(answer: () -> Int) = ReplyReporter(
        OkHttpClient.Builder().addInterceptor { chain ->
            sent += chain.request()
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(answer()).message("").body("{}".toResponseBody()).build()
        }.build(),
    )

    private fun body() = Json.decodeFromString<ReplyReportDto>(
        Buffer().also { sent.last().body!!.writeTo(it) }.readUtf8(),
    )

    @Test fun `the reply is sent only when the owner includes it`() = runTest {
        val reporter = reporter { 200 }
        assertTrue(reporter.send(ReportReason.WRONG, " not true ", null).isSuccess)
        assertEquals("wrong", body().reason)
        assertEquals("not true", body().note)
        assertEquals("", body().reply)
        reporter.send(ReportReason.HARMFUL, "", "x".repeat(7_000))
        assertEquals(6_000, body().reply.length)
        // Nothing that says whose phone or computer it was.
        assertNull(sent.last().header("Authorization"))
    }

    @Test fun `a report that didn't arrive says so`() = runTest {
        val busy = reporter { 429 }.send(ReportReason.OTHER, "", null).exceptionOrNull()
        assertTrue(busy!!.message!!.contains("in a minute"))
        val down = reporter { 503 }.send(ReportReason.OTHER, "", null).exceptionOrNull()
        val offline = reporter { throw IOException("no route") }.send(ReportReason.OTHER, "", null).exceptionOrNull()
        assertEquals(down!!.message, offline!!.message)
    }
}
