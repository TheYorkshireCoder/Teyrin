package com.teyrin.companion.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

interface CompanionSocket {
    fun connect(
        credentials: CompanionCredentials,
        lastSeqProvider: () -> Long,
        onStateChanged: (ConnectionState) -> Unit,
        onEvent: (WsEnvelopeDto) -> Unit,
    )
    fun disconnect()
}

class OkHttpCompanionSocket(
    private val scope: CoroutineScope,
    private val http: WebSocket.Factory,
) : CompanionSocket {

    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
    }

    private var activeSocket: WebSocket? = null
    private var reconnectJob: Job? = null
    private var pingJob: Job? = null
    private var generation = 0
    private var backoffMs = 1_000L

    @Synchronized
    override fun connect(
        credentials: CompanionCredentials,
        lastSeqProvider: () -> Long,
        onStateChanged: (ConnectionState) -> Unit,
        onEvent: (WsEnvelopeDto) -> Unit,
    ) {
        generation += 1
        val myGen = generation
        closeSocketOnly()
        openSocket(myGen, credentials, lastSeqProvider, onStateChanged, onEvent)
    }

    @Synchronized
    override fun disconnect() {
        generation += 1
        closeSocketOnly()
    }

    private fun closeSocketOnly() {
        reconnectJob?.cancel()
        reconnectJob = null
        pingJob?.cancel()
        pingJob = null
        activeSocket?.close(1000, "Client closing")
        activeSocket = null
    }

    private fun openSocket(
        myGen: Int,
        credentials: CompanionCredentials,
        lastSeqProvider: () -> Long,
        onStateChanged: (ConnectionState) -> Unit,
        onEvent: (WsEnvelopeDto) -> Unit,
    ) {
        if (myGen != generation) return
        val wsBase = credentials.serverUrl
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://")
        val seq = lastSeqProvider().coerceAtLeast(0L)
        val url = "$wsBase/api/v1/ws?lastEventId=$seq"
        val request = Request.Builder()
            .url(url)
            .via(credentials.serverUrl, credentials.fingerprint)
            .header("Authorization", "Bearer ${credentials.accessToken}")
            .build()

        onStateChanged(if (backoffMs > 1_000L) ConnectionState.RECONNECTING else ConnectionState.CONNECTING)

        activeSocket = http.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (myGen != generation) {
                        webSocket.close(1000, "Stale")
                        return
                    }
                    backoffMs = 1_000L
                    onStateChanged(ConnectionState.CONNECTED)
                    pingJob?.cancel()
                    pingJob = scope.launch {
                        while (isActive && myGen == generation) {
                            delay(25_000L)
                            webSocket.send("""{"type":"ping"}""")
                        }
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (myGen != generation) return
                    val envelope = runCatching { json.decodeFromString<WsEnvelopeDto>(text) }.getOrNull() ?: return
                    onEvent(envelope)
                }

                private var isOver = false

                // The computer said goodbye. OkHttp waits for an answer and
                // says nothing more until it gets one, so act on it here.
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    if (isOver) return
                    isOver = true
                    pingJob?.cancel()
                    if (myGen != generation) return
                    if (code == 4001) {
                        onStateChanged(ConnectionState.REVOKED)
                        return
                    }
                    scheduleReconnect(myGen, credentials, lastSeqProvider, onStateChanged, onEvent)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (isOver) return
                    isOver = true
                    pingJob?.cancel()
                    if (myGen != generation) return
                    if (response?.code == 401) {
                        onStateChanged(ConnectionState.REVOKED)
                        return
                    }
                    onStateChanged(ConnectionState.OFFLINE)
                    scheduleReconnect(myGen, credentials, lastSeqProvider, onStateChanged, onEvent)
                }
            },
        )
    }

    private fun scheduleReconnect(
        myGen: Int,
        credentials: CompanionCredentials,
        lastSeqProvider: () -> Long,
        onStateChanged: (ConnectionState) -> Unit,
        onEvent: (WsEnvelopeDto) -> Unit,
    ) {
        reconnectJob?.cancel()
        val waitMs = backoffMs
        backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
        reconnectJob = scope.launch {
            delay(waitMs)
            if (isActive && myGen == generation) {
                openSocket(myGen, credentials, lastSeqProvider, onStateChanged, onEvent)
            }
        }
    }
}
