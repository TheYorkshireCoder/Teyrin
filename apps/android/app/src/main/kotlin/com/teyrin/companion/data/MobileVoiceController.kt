package com.teyrin.companion.data

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class VoiceSessionState {
    IDLE,
    LISTENING,
    THINKING,
    SPEAKING,
    ERROR,
}

data class VoiceUiState(
    val active: Boolean = false,
    val sessionState: VoiceSessionState = VoiceSessionState.IDLE,
    val partialTranscript: String = "",
    val finalTranscript: String = "",
    val lastAssistantSnippet: String = "",
    val isMuted: Boolean = false,
    val usingCloudVoice: Boolean = false,
    val amplitudeLevel: Float = 0f,
    val errorMessage: String? = null,
)

interface VoiceSpeechRecognizerAdapter {
    fun startListening(
        onPartial: (String) -> Unit,
        onFinal: (String) -> Unit,
        onRms: (Float) -> Unit,
        onError: (String, Boolean) -> Unit,
    )

    fun stopListening()
    fun cancel()
    fun destroy()
}

interface VoiceTtsAdapter {
    fun speak(
        text: String,
        onStart: () -> Unit,
        onDone: () -> Unit,
        onError: (String) -> Unit,
    )

    fun stop()
    fun shutdown()
}

interface VoiceAudioPlayerAdapter {
    fun playBytes(
        audioBytes: ByteArray,
        mimeExtension: String,
        onStart: () -> Unit,
        onComplete: () -> Unit,
        onError: (String) -> Unit,
    )

    fun stop()
    fun release()
}

fun interface CloudSpeechSynthesizer {
    suspend fun synthesize(text: String, voice: String, format: String): ByteArray
}

/**
 * Hands-free voice conversation controller with zero-COGS Android built-in
 * SpeechRecognizer (preferring on-device recognition when available) + TextToSpeech
 * (in the language the phone is set to), plus the paid plan's natural voice
 * (`POST /v1/audio/speech`) with automatic fallback to on-device TextToSpeech.
 *
 * Implements [DefaultLifecycleObserver] so leaving the screen or backgrounding
 * tears down microphone capture, TTS, MediaPlayer, and temp audio cleanly.
 */
class MobileVoiceController(
    private val scope: CoroutineScope,
    private val recognizer: VoiceSpeechRecognizerAdapter,
    private val tts: VoiceTtsAdapter,
    private val audioPlayer: VoiceAudioPlayerAdapter,
    private val onUserUtterance: (String) -> Unit,
    private val cloudSpeechEligibleProvider: () -> Boolean = { false },
    private val cloudSpeechSynthesizer: CloudSpeechSynthesizer? = null,
    private val cloudVoiceId: String = DEFAULT_CLOUD_VOICE,
    private val languageTag: String = Locale.getDefault().toLanguageTag(),
) : DefaultLifecycleObserver {

    private val _state = MutableStateFlow(VoiceUiState())
    val state: StateFlow<VoiceUiState> = _state.asStateFlow()

    private val destroyed = AtomicBoolean(false)
    private var cloudSynthesisJob: Job? = null

    fun startSession() {
        if (destroyed.get()) return
        stopAllPlayback()
        _state.value = VoiceUiState(
            active = true,
            sessionState = VoiceSessionState.IDLE,
            isMuted = false,
            usingCloudVoice = cloudSpeechEligibleProvider(),
        )
        beginListeningInternal()
    }

    fun endSession() {
        cloudSynthesisJob?.cancel()
        cloudSynthesisJob = null
        runCatching { recognizer.cancel() }
        stopAllPlayback()
        _state.update {
            VoiceUiState(
                active = false,
                sessionState = VoiceSessionState.IDLE,
            )
        }
    }

    fun toggleMute() {
        val current = _state.value
        if (!current.active) return
        val nextMuted = !current.isMuted
        if (nextMuted) {
            if (current.sessionState == VoiceSessionState.LISTENING) {
                runCatching { recognizer.cancel() }
            }
            _state.update {
                it.copy(
                    isMuted = true,
                    sessionState = if (it.sessionState == VoiceSessionState.LISTENING) VoiceSessionState.IDLE else it.sessionState,
                    partialTranscript = "",
                    amplitudeLevel = 0f,
                )
            }
        } else {
            _state.update { it.copy(isMuted = false, errorMessage = null) }
            if (current.sessionState == VoiceSessionState.IDLE || current.sessionState == VoiceSessionState.ERROR) {
                beginListeningInternal()
            }
        }
    }

    /**
     * Barge-in: immediately stops any on-device TTS or neural cloud audio playback
     * and resumes microphone listening cleanly.
     */
    fun interruptAndListen() {
        val current = _state.value
        if (!current.active || destroyed.get()) return
        cloudSynthesisJob?.cancel()
        cloudSynthesisJob = null
        stopAllPlayback()
        if (current.isMuted) {
            _state.update {
                it.copy(
                    sessionState = VoiceSessionState.IDLE,
                    amplitudeLevel = 0f,
                )
            }
            return
        }
        beginListeningInternal()
    }

    fun resumeListening() {
        val current = _state.value
        if (!current.active || current.isMuted || destroyed.get()) return
        if (current.sessionState == VoiceSessionState.IDLE || current.sessionState == VoiceSessionState.ERROR) {
            beginListeningInternal()
        }
    }

    /**
     * Speaks an assistant reply once the chat turn finishes: in the plan's natural
     * voice when it may, and otherwise, or on any failure, in the phone's own.
     */
    fun speakAssistantReply(rawReply: String) {
        val current = _state.value
        if (!current.active || destroyed.get()) return
        val spokenText = cleanMarkdownForSpeech(rawReply)
        if (spokenText.isBlank()) {
            if (!current.isMuted) beginListeningInternal()
            else _state.update { it.copy(sessionState = VoiceSessionState.IDLE) }
            return
        }

        val snippet = spokenText.take(240)
        val canUseCloud = cloudSpeechEligibleProvider() && cloudSpeechSynthesizer != null &&
            readsAsEnglish(spokenText, languageTag)
        cloudSynthesisJob?.cancel()
        stopAllPlayback()

        _state.update {
            it.copy(
                sessionState = VoiceSessionState.SPEAKING,
                lastAssistantSnippet = snippet,
                usingCloudVoice = canUseCloud,
                errorMessage = null,
            )
        }

        if (canUseCloud) {
            val synthesizer = cloudSpeechSynthesizer
            cloudSynthesisJob = scope.launch {
                val bytesResult = runCatching {
                    synthesizer.synthesize(spokenText.take(MAX_CLOUD_TTS_CHARS), cloudVoiceId, "mp3")
                }
                if (!_state.value.active || destroyed.get()) return@launch
                bytesResult.fold(
                    onSuccess = { audioBytes ->
                        if (audioBytes.isEmpty()) {
                            speakWithOnDeviceTts(spokenText)
                        } else {
                            audioPlayer.playBytes(
                                audioBytes = audioBytes,
                                mimeExtension = "mp3",
                                onStart = {
                                    _state.update {
                                        if (!it.active) it
                                        else it.copy(sessionState = VoiceSessionState.SPEAKING, usingCloudVoice = true)
                                    }
                                },
                                onComplete = { onPlaybackCompleted() },
                                onError = {
                                    // Seamless fallback to on-device TTS if MediaPlayer fails
                                    speakWithOnDeviceTts(spokenText)
                                },
                            )
                        }
                    },
                    onFailure = {
                        // Seamless fallback to on-device TTS on 403, 402, timeout, or offline error
                        speakWithOnDeviceTts(spokenText)
                    },
                )
            }
        } else {
            speakWithOnDeviceTts(spokenText)
        }
    }

    private fun speakWithOnDeviceTts(spokenText: String) {
        if (!_state.value.active || destroyed.get()) return
        _state.update {
            it.copy(
                sessionState = VoiceSessionState.SPEAKING,
                usingCloudVoice = false,
            )
        }
        tts.speak(
            text = spokenText,
            onStart = {
                _state.update {
                    if (!it.active) it
                    else it.copy(sessionState = VoiceSessionState.SPEAKING, usingCloudVoice = false)
                }
            },
            onDone = { onPlaybackCompleted() },
            onError = { errMsg ->
                _state.update {
                    if (!it.active) it
                    else it.copy(
                        sessionState = VoiceSessionState.IDLE,
                        errorMessage = errMsg,
                    )
                }
            },
        )
    }

    private fun onPlaybackCompleted() {
        val current = _state.value
        if (!current.active || destroyed.get()) return
        if (current.isMuted) {
            _state.update { it.copy(sessionState = VoiceSessionState.IDLE, amplitudeLevel = 0f) }
        } else {
            beginListeningInternal()
        }
    }

    private fun beginListeningInternal() {
        if (!_state.value.active || _state.value.isMuted || destroyed.get()) return
        _state.update {
            it.copy(
                sessionState = VoiceSessionState.LISTENING,
                partialTranscript = "",
                errorMessage = null,
            )
        }
        recognizer.startListening(
            onPartial = { partial ->
                _state.update {
                    if (!it.active || it.sessionState != VoiceSessionState.LISTENING) it
                    else it.copy(partialTranscript = partial)
                }
            },
            onFinal = { finalText ->
                val clean = finalText.trim()
                if (!_state.value.active || destroyed.get()) return@startListening
                if (clean.isEmpty()) {
                    _state.update {
                        it.copy(
                            sessionState = VoiceSessionState.IDLE,
                            partialTranscript = "",
                            amplitudeLevel = 0f,
                        )
                    }
                    return@startListening
                }
                _state.update {
                    it.copy(
                        sessionState = VoiceSessionState.THINKING,
                        partialTranscript = "",
                        finalTranscript = clean,
                        amplitudeLevel = 0f,
                        errorMessage = null,
                    )
                }
                onUserUtterance(clean)
            },
            onRms = { rms ->
                val norm = ((rms + 2f) / 12f).coerceIn(0f, 1f)
                _state.update {
                    if (!it.active || it.sessionState != VoiceSessionState.LISTENING) it
                    else it.copy(amplitudeLevel = norm)
                }
            },
            onError = { message, isRecoverableNoMatch ->
                if (!_state.value.active || destroyed.get()) return@startListening
                if (isRecoverableNoMatch) {
                    _state.update {
                        it.copy(
                            sessionState = VoiceSessionState.IDLE,
                            partialTranscript = "",
                            amplitudeLevel = 0f,
                            errorMessage = null,
                        )
                    }
                } else {
                    _state.update {
                        it.copy(
                            sessionState = VoiceSessionState.ERROR,
                            partialTranscript = "",
                            amplitudeLevel = 0f,
                            errorMessage = message,
                        )
                    }
                }
            },
        )
    }

    private fun stopAllPlayback() {
        runCatching { tts.stop() }
        runCatching { audioPlayer.stop() }
    }

    override fun onStop(owner: LifecycleOwner) {
        if (_state.value.active) {
            endSession()
        }
    }

    override fun onDestroy(owner: LifecycleOwner) {
        teardown()
    }

    fun teardown() {
        if (!destroyed.compareAndSet(false, true)) return
        endSession()
        runCatching { recognizer.destroy() }
        runCatching { tts.shutdown() }
        runCatching { audioPlayer.release() }
    }

    companion object {
        const val DEFAULT_CLOUD_VOICE = "bf_emma"
        const val MAX_CLOUD_TTS_CHARS = 3_900

        /**
         * Whether the natural voice (`POST /v1/audio/speech`) may be used: not switched off,
         * a paid plan with an AI allowance, and not a private chat.
         */
        fun isCloudVoiceEligible(
            naturalVoiceEnabled: Boolean,
            planId: String?,
            licenceToken: String?,
            isPrivate: Boolean,
        ): Boolean =
            naturalVoiceEnabled &&
                !isPrivate &&
                OkHttpDirectAiClient.isPaidMediaPlan(planId, licenceToken)

        /** Common words that other languages rarely share. */
        private val ENGLISH_WORDS =
            (
                "the and of you that it for with this are your have can was from what will would " +
                    "there not but which about when they how"
            ).split(" ").toSet()

        /** The natural voices speak English only; other languages use the phone's voice. */
        fun readsAsEnglish(text: String, languageTag: String): Boolean {
            val deviceIsEnglish = languageTag.lowercase(Locale.ROOT).startsWith("en")
            val letters = text.filter { it.isLetter() }
            if (letters.isEmpty()) return deviceIsEnglish
            if (letters.count { it.code < 0x250 } < letters.length * 0.9) return false
            val words = Regex("\\p{L}+").findAll(text.lowercase(Locale.ROOT)).map { it.value }.toList()
            if (words.size < 8) return deviceIsEnglish
            return words.count { it in ENGLISH_WORDS } >= words.size * 0.08
        }

        /** An American voice for a phone set to American English, else a British one. */
        fun naturalVoiceFor(languageTag: String): String =
            if (languageTag.equals("en-US", ignoreCase = true)) "af_heart" else DEFAULT_CLOUD_VOICE

        /**
         * Strips Markdown syntax, rich-card code fences, links, and citation markers
         * so spoken replies sound crisp and natural.
         */
        fun cleanMarkdownForSpeech(raw: String): String {
            if (raw.isBlank()) return ""
            return raw
                .replace(Regex("```teyrin-[a-z-]+\\n[\\s\\S]*?```"), "")
                .replace(Regex("```[a-zA-Z0-9_-]*\\n[\\s\\S]*?```"), " (code snippet omitted) ")
                .replace(Regex("\\[\\[cite:[^\\]]+\\]\\]"), "")
                .replace(Regex("\\[([^\\]]+)\\]\\([^)]+\\)"), "$1")
                .replace(Regex("(?m)^#{1,6}\\s+"), "")
                .replace(Regex("(?m)^\\s*[-*+]\\s+"), "")
                .replace(Regex("(?m)^\\s*>\\s?"), "")
                .replace(Regex("[*_~`]+"), "")
                .replace(Regex("\\s+"), " ")
                .trim()
        }

        fun createAndroid(
            context: Context,
            scope: CoroutineScope,
            onUserUtterance: (String) -> Unit,
            cloudSpeechEligibleProvider: () -> Boolean,
            cloudSpeechSynthesizer: CloudSpeechSynthesizer?,
        ): MobileVoiceController = MobileVoiceController(
            scope = scope,
            recognizer = AndroidSpeechRecognizerAdapter(context.applicationContext),
            tts = AndroidTextToSpeechAdapter(context.applicationContext),
            audioPlayer = AndroidMediaPlayerAdapter(context.applicationContext.cacheDir),
            onUserUtterance = onUserUtterance,
            cloudSpeechEligibleProvider = cloudSpeechEligibleProvider,
            cloudSpeechSynthesizer = cloudSpeechSynthesizer,
            cloudVoiceId = naturalVoiceFor(Locale.getDefault().toLanguageTag()),
        )
    }
}

private class AndroidSpeechRecognizerAdapter(
    private val appContext: Context,
) : VoiceSpeechRecognizerAdapter {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var recognizer: SpeechRecognizer? = null
    private var useOnDevice = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        SpeechRecognizer.isOnDeviceRecognitionAvailable(appContext)

    override fun startListening(
        onPartial: (String) -> Unit,
        onFinal: (String) -> Unit,
        onRms: (Float) -> Unit,
        onError: (String, Boolean) -> Unit,
    ) {
        mainHandler.post {
            runCatching {
                ensureRecognizer()
                val rec = recognizer ?: run {
                    onError("Speech recognition is not available on this device.", false)
                    return@post
                }
                rec.setRecognitionListener(
                    object : RecognitionListener {
                        override fun onReadyForSpeech(params: Bundle?) {}
                        override fun onBeginningOfSpeech() {}
                        override fun onRmsChanged(rmsdB: Float) { onRms(rmsdB) }
                        override fun onBufferReceived(buffer: ByteArray?) {}
                        override fun onEndOfSpeech() {}
                        override fun onEvent(eventType: Int, params: Bundle?) {}

                        override fun onPartialResults(partialResults: Bundle?) {
                            val partial = partialResults
                                ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                                ?.firstOrNull()
                                ?.trim()
                                .orEmpty()
                            if (partial.isNotEmpty()) onPartial(partial)
                        }

                        override fun onResults(results: Bundle?) {
                            val text = results
                                ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                                ?.firstOrNull()
                                ?.trim()
                                .orEmpty()
                            onFinal(text)
                        }

                        override fun onError(error: Int) {
                            // If on-device recognizer lacks language pack, gracefully fall back to standard recognizer once.
                            if (useOnDevice &&
                                (error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED ||
                                    error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)
                            ) {
                                useOnDevice = false
                                runCatching { recognizer?.destroy() }
                                recognizer = null
                                startListening(onPartial, onFinal, onRms, onError)
                                return
                            }
                            val recoverable = error == SpeechRecognizer.ERROR_NO_MATCH ||
                                error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                            val message = when (error) {
                                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission is required for Voice mode."
                                SpeechRecognizer.ERROR_AUDIO -> "Could not access the microphone."
                                SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
                                    "Speech recognition needs a connection on this device."
                                SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Speech recognizer is busy — tap to try again."
                                else -> "Couldn't hear that clearly — tap to speak again."
                            }
                            onError(message, recoverable)
                        }
                    },
                )
                val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
                    if (useOnDevice) {
                        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
                    }
                }
                rec.startListening(intent)
            }.onFailure { err ->
                onError(err.message ?: "Could not start speech recognition.", false)
            }
        }
    }

    private fun ensureRecognizer() {
        if (recognizer != null) return
        recognizer = if (useOnDevice && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { SpeechRecognizer.createOnDeviceSpeechRecognizer(appContext) }
                .getOrElse {
                    useOnDevice = false
                    SpeechRecognizer.createSpeechRecognizer(appContext)
                }
        } else if (SpeechRecognizer.isRecognitionAvailable(appContext)) {
            SpeechRecognizer.createSpeechRecognizer(appContext)
        } else {
            null
        }
    }

    override fun stopListening() {
        mainHandler.post { runCatching { recognizer?.stopListening() } }
    }

    override fun cancel() {
        mainHandler.post { runCatching { recognizer?.cancel() } }
    }

    override fun destroy() {
        mainHandler.post {
            runCatching { recognizer?.cancel() }
            runCatching { recognizer?.destroy() }
            recognizer = null
        }
    }
}

private class AndroidTextToSpeechAdapter(
    appContext: Context,
) : VoiceTtsAdapter {
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile
    private var ready = false
    private var pendingSpeak: (() -> Unit)? = null
    private var tts: TextToSpeech? = null

    init {
        tts = TextToSpeech(appContext) { status ->
            if (status == TextToSpeech.SUCCESS) {
                val engine = tts
                if (engine != null) {
                    ready = true
                    val next = pendingSpeak
                    pendingSpeak = null
                    next?.invoke()
                }
            }
        }
    }

    /** The phone's own language, or British English for an English reply on another phone. */
    private fun spokenLocale(text: String): Locale {
        val device = Locale.getDefault()
        return if (device.language != "en" && MobileVoiceController.readsAsEnglish(text, device.toLanguageTag())) {
            Locale.UK
        } else {
            device
        }
    }

    override fun speak(
        text: String,
        onStart: () -> Unit,
        onDone: () -> Unit,
        onError: (String) -> Unit,
    ) {
        val action = {
            val engine = tts
            if (engine == null) {
                onError("Text-to-speech is unavailable on this device.")
            } else {
                val utteranceId = "teyrin_tts_${UUID.randomUUID()}"
                engine.setOnUtteranceProgressListener(
                    object : UtteranceProgressListener() {
                        override fun onStart(id: String?) {
                            if (id == utteranceId) mainHandler.post { onStart() }
                        }

                        override fun onDone(id: String?) {
                            if (id == utteranceId) mainHandler.post { onDone() }
                        }

                        @Deprecated("Deprecated in Java")
                        override fun onError(id: String?) {
                            if (id == utteranceId) mainHandler.post { onError("Voice playback interrupted.") }
                        }

                        override fun onError(id: String?, errorCode: Int) {
                            if (id == utteranceId) mainHandler.post { onError("Voice playback failed ($errorCode).") }
                        }
                    },
                )
                engine.language = spokenLocale(text)
                val maxLen = TextToSpeech.getMaxSpeechInputLength().coerceAtLeast(3_500)
                val result = engine.speak(text.take(maxLen), TextToSpeech.QUEUE_FLUSH, null, utteranceId)
                if (result != TextToSpeech.SUCCESS) {
                    mainHandler.post { onError("Could not start voice playback.") }
                }
            }
        }
        if (ready) {
            action()
        } else {
            pendingSpeak = action
        }
    }

    override fun stop() {
        pendingSpeak = null
        runCatching { tts?.stop() }
    }

    override fun shutdown() {
        pendingSpeak = null
        runCatching { tts?.stop() }
        runCatching { tts?.shutdown() }
        tts = null
    }
}

private class AndroidMediaPlayerAdapter(
    private val cacheDir: File,
) : VoiceAudioPlayerAdapter {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var mediaPlayer: MediaPlayer? = null
    private var activeTempFile: File? = null

    override fun playBytes(
        audioBytes: ByteArray,
        mimeExtension: String,
        onStart: () -> Unit,
        onComplete: () -> Unit,
        onError: (String) -> Unit,
    ) {
        stop()
        runCatching {
            val dir = File(cacheDir, "voice_tts").apply { mkdirs() }
            val ext = if (mimeExtension.equals("wav", ignoreCase = true)) "wav" else "mp3"
            val temp = File(dir, "tts_${UUID.randomUUID()}.$ext")
            temp.writeBytes(audioBytes)
            activeTempFile = temp

            val player = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANT)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                setDataSource(temp.absolutePath)
                setOnCompletionListener {
                    cleanupCurrent()
                    mainHandler.post { onComplete() }
                }
                setOnErrorListener { _, what, extra ->
                    cleanupCurrent()
                    mainHandler.post { onError("Audio playback error ($what/$extra).") }
                    true
                }
                prepare()
                start()
            }
            mediaPlayer = player
            mainHandler.post { onStart() }
        }.onFailure { err ->
            cleanupCurrent()
            mainHandler.post { onError(err.message ?: "Could not play cloud voice audio.") }
        }
    }

    override fun stop() {
        cleanupCurrent()
    }

    override fun release() {
        cleanupCurrent()
        runCatching { File(cacheDir, "voice_tts").deleteRecursively() }
    }

    private fun cleanupCurrent() {
        runCatching {
            mediaPlayer?.let { p ->
                if (p.isPlaying) p.stop()
                p.reset()
                p.release()
            }
        }
        mediaPlayer = null
        activeTempFile?.let { runCatching { it.delete() } }
        activeTempFile = null
    }
}
