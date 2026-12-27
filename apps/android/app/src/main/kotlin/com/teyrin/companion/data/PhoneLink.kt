package com.teyrin.companion.data

import android.annotation.SuppressLint
import com.teyrin.companion.BuildConfig
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import javax.net.SocketFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.concurrent.thread
import kotlin.concurrent.withLock
import okhttp3.Call
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/*
 * Reaching the computer through Teyrin's hosted phone link.
 *
 * The phone and the computer each open a connection to the link, which passes
 * bytes between them. Inside runs ordinary TLS that ends on the computer. The
 * phone accepts only the certificate named in the code it scanned, so the link
 * can't read what passes, change it, or pretend to be the computer.
 *
 * The wire format is packages/companion-protocol/src/link.ts.
 */

private const val FRAME_DATA = 1
private const val FRAME_CREDIT = 2
private const val MAX_CHUNK_BYTES = 64 * 1024
private const val WINDOW_BYTES = 1024 * 1024
private const val CREDIT_STEP_BYTES = 256 * 1024
private const val CERTIFICATE_PREFIX = "cert_"
private val LINK_HOST = Regex("^([a-z2-7]{32})\\.(.+)$")

/** Said to the owner as it is, so it is written for them. */
class PhoneLinkException(message: String) : IOException(message)

/** A computer on the link, and the certificate it must show. */
internal data class LinkTarget(
    val host: String,
    val relayUrl: String,
    val certificateSha256: ByteString,
) {
    companion object {
        /**
         * Null when the computer is reached directly. An address on the link
         * without a usable certificate is refused, never tried without one.
         */
        fun of(serverUrl: String, fingerprint: String): LinkTarget? {
            val url = serverUrl.toHttpUrlOrNull()
            val match = url?.host?.let(LINK_HOST::matchEntire)
            val named = fingerprint.startsWith(CERTIFICATE_PREFIX)
            if (match == null && !named) return null
            val sha256 = runCatching {
                Base64.getUrlDecoder().decode(fingerprint.removePrefix(CERTIFICATE_PREFIX))
            }.getOrNull()
            if (url == null || match == null || !named || !url.isHttps || sha256?.size != 32) {
                throw PhoneLinkException("Scan the code on your computer to connect this way.")
            }
            val (linkId, relayHost) = match.destructured
            return LinkTarget(url.host, relayUrl(url, relayHost, linkId), sha256.toByteString())
        }

        private fun relayUrl(url: HttpUrl, relayHost: String, linkId: String): String {
            val scheme = if (BuildConfig.DEBUG && relayHost == "localhost") "ws" else "wss"
            val port = if (url.port == 443) "" else ":${url.port}"
            return "$scheme://$relayHost$port/v1/phone/$linkId"
        }
    }
}

/** Sends each request straight to the computer, or through the link. */
class CompanionTransport(private val direct: OkHttpClient) : Call.Factory, WebSocket.Factory {
    private val linked = ConcurrentHashMap<LinkTarget, OkHttpClient>()

    override fun newCall(request: Request): Call = clientFor(request).newCall(request)

    override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket =
        clientFor(request).newWebSocket(request, listener)

    private fun clientFor(request: Request): OkHttpClient {
        val target = request.tag(LinkTarget::class.java) ?: return direct
        return linked.getOrPut(target) { linkClient(direct, target) }
    }
}

/** Marks a request with how its computer is reached. */
internal fun Request.Builder.via(serverUrl: String, fingerprint: String): Request.Builder =
    tag(LinkTarget::class.java, LinkTarget.of(serverUrl, fingerprint))

private fun linkClient(base: OkHttpClient, target: LinkTarget): OkHttpClient {
    val relay = base.newBuilder()
        .pingInterval(30, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()
    val trust = PinnedCertificate(target.certificateSha256)
    val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
    val loopback = listOf(InetAddress.getByName("127.0.0.1"))
    return base.newBuilder()
        .socketFactory(LinkSocketFactory(relay, target.relayUrl))
        .sslSocketFactory(tls.socketFactory, trust)
        // The certificate is this computer's and no other's. Names add nothing.
        .hostnameVerifier { host, _ -> host == target.host }
        // The name is never looked up. LinkSocket ignores the address.
        .dns(object : Dns {
            override fun lookup(hostname: String) = loopback
        })
        .proxy(Proxy.NO_PROXY)
        .protocols(listOf(Protocol.HTTP_1_1))
        .followRedirects(false)
        .build()
}

/**
 * Accepts one certificate and nothing else, whoever signed it. The TLS
 * handshake proves the other end holds its private key.
 */
@SuppressLint("CustomX509TrustManager")
internal class PinnedCertificate(private val sha256: ByteString) : X509TrustManager {
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        val certificate = chain?.firstOrNull() ?: throw CertificateException("No certificate.")
        val actual = MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
        if (!MessageDigest.isEqual(actual, sha256.toByteArray())) {
            throw CertificateException("This isn't the computer that was paired.")
        }
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?): Unit =
        throw CertificateException("Not a server.")

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

private class LinkSocketFactory(
    private val relay: OkHttpClient,
    private val relayUrl: String,
) : SocketFactory() {
    override fun createSocket(): Socket = LinkSocket(relay, relayUrl)

    override fun createSocket(host: String?, port: Int): Socket = throw unsupported()

    override fun createSocket(host: InetAddress?, port: Int): Socket = throw unsupported()

    override fun createSocket(host: String?, port: Int, local: InetAddress?, localPort: Int): Socket =
        throw unsupported()

    override fun createSocket(host: InetAddress?, port: Int, local: InetAddress?, localPort: Int): Socket =
        throw unsupported()

    private fun unsupported() = SocketException("Only unconnected sockets are made here.")
}

/**
 * A socket that comes out at the computer. Android's TLS needs a real one, so
 * this is a connection within the phone, with [LinkTunnel] at the other end.
 */
private class LinkSocket(relay: OkHttpClient, relayUrl: String) : Socket() {
    private val tunnel = LinkTunnel(relay, relayUrl)

    override fun connect(endpoint: SocketAddress?) = connect(endpoint, 0)

    override fun connect(endpoint: SocketAddress?, timeout: Int) {
        try {
            tunnel.open(timeout)
            val loopback = InetAddress.getByName("127.0.0.1")
            ServerSocket(0, 1, loopback).use { server ->
                super.connect(InetSocketAddress(loopback, server.localPort), timeout)
                server.soTimeout = 5_000
                val inner = server.accept()
                // Another app could try to get in first. It would only reach
                // TLS it can't take part in, but it has no business here.
                if (inner.port != localPort) {
                    inner.close()
                    throw SocketException("Could not open the connection.")
                }
                tunnel.join(inner)
            }
            tcpNoDelay = true
        } catch (error: IOException) {
            close()
            throw error
        }
    }

    override fun close() {
        tunnel.close()
        super.close()
    }
}

/** Carries one connection's bytes over a WebSocket to the link. */
private class LinkTunnel(
    private val relay: OkHttpClient,
    private val relayUrl: String,
) : WebSocketListener() {
    private val opened = CountDownLatch(1)
    private val incoming = LinkedBlockingQueue<ByteString>()
    private val lock = ReentrantLock()
    private val changed = lock.newCondition()

    @Volatile private var failure: IOException? = null
    @Volatile private var isClosed = false
    private var credit = WINDOW_BYTES
    private var unread = 0
    private var socket: WebSocket? = null

    fun open(timeoutMs: Int) {
        val request = Request.Builder().url(relayUrl).build()
        lock.withLock {
            if (isClosed) throw SocketException("Socket closed")
            socket = relay.newWebSocket(request, this)
        }
        val isOpen = if (timeoutMs > 0) {
            opened.await(timeoutMs.toLong(), TimeUnit.MILLISECONDS)
        } else {
            opened.await()
            true
        }
        if (!isOpen) throw SocketTimeoutException("Teyrin's phone connection took too long to answer.")
        failure?.let { throw it }
        if (isClosed) throw SocketException("Socket closed")
    }

    fun join(inner: Socket) {
        inner.tcpNoDelay = true
        thread(name = "Teyrin link out", isDaemon = true) { sendAll(inner) }
        thread(name = "Teyrin link in", isDaemon = true) { receiveAll(inner) }
    }

    fun close() {
        val current = lock.withLock {
            if (isClosed) return
            isClosed = true
            changed.signalAll()
            socket
        }
        opened.countDown()
        incoming.put(ByteString.EMPTY)
        // Refused once the link has already gone, which is fine.
        if (current?.close(1000, null) == false) current.cancel()
    }

    private fun sendAll(inner: Socket) {
        try {
            val input: InputStream = inner.getInputStream()
            // The first byte is the kind of message.
            val buffer = ByteArray(1 + MAX_CHUNK_BYTES)
            buffer[0] = FRAME_DATA.toByte()
            while (true) {
                val allowed = lock.withLock {
                    while (credit == 0 && !isClosed) changed.await()
                    if (isClosed) MAX_CHUNK_BYTES else minOf(credit, MAX_CHUNK_BYTES)
                }
                val read = input.read(buffer, 1, allowed)
                if (read < 0) return
                // Read on after the link has gone. Closing with something
                // unread would throw away what the app has yet to receive.
                if (isClosed) continue
                lock.withLock { credit -= read }
                if (socket?.send(buffer.toByteString(0, 1 + read)) != true) close()
            }
        } catch (_: IOException) {
            // The app has finished with the connection.
        } finally {
            close()
            runCatching { inner.close() }
        }
    }

    private fun receiveAll(inner: Socket) {
        try {
            val output = inner.getOutputStream()
            var written = 0
            while (true) {
                val data = incoming.take()
                if (data.size == 0) break
                data.substring(1).write(output)
                written += data.size - 1
                if (written >= CREDIT_STEP_BYTES) {
                    lock.withLock { unread -= written }
                    val frame = ByteBuffer.allocate(5).put(FRAME_CREDIT.toByte()).putInt(written)
                    socket?.send(frame.array().toByteString())
                    written = 0
                }
            }
        } catch (_: IOException) {
            // The app has finished with the connection.
        } finally {
            close()
            runCatching { inner.shutdownOutput() }
        }
    }

    override fun onOpen(webSocket: WebSocket, response: Response) = opened.countDown()

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        val isAccepted = when {
            bytes.size in 2..(1 + MAX_CHUNK_BYTES) && bytes[0].toInt() == FRAME_DATA ->
                lock.withLock {
                    unread += bytes.size - 1
                    unread <= WINDOW_BYTES
                }.also { if (it && !isClosed) incoming.put(bytes) }
            bytes.size == 5 && bytes[0].toInt() == FRAME_CREDIT -> {
                val more = bytes.substring(1).asByteBuffer().int
                lock.withLock {
                    credit += more
                    changed.signalAll()
                    more > 0 && credit in 1..WINDOW_BYTES
                }
            }
            else -> false
        }
        if (!isAccepted) close()
    }

    override fun onMessage(webSocket: WebSocket, text: String) = close()

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = close()

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        failure = when (response?.code) {
            503 -> PhoneLinkException(
                "Your computer isn't connected. Check that it's awake and Teyrin is open.",
            )
            429 -> PhoneLinkException("The phone connection is busy. Try again in a few minutes.")
            else -> PhoneLinkException("Couldn't reach Teyrin's phone connection. Check your internet and try again.")
        }
        close()
    }
}
