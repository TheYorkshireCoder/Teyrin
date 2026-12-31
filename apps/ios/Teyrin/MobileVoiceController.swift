import AVFoundation
import Foundation
import NaturalLanguage
import Observation
import Speech
import TeyrinCore

/// Hands-free Voice Conversation controller for iOS.
/// - Always free: Apple `SFSpeechRecognizer` (preferring
///   `requiresOnDeviceRecognition` whenever supported on device) + `AVAudioEngine`
///   + `AVSpeechSynthesizer`, in the language the iPhone is set to.
/// - With a paid plan: the natural voice (`POST /v1/audio/speech`), unless it is switched
///   off or the chat is private. Any failure falls back to `AVSpeechSynthesizer`.
@MainActor
@Observable
final class MobileVoiceController: NSObject {
    private(set) var phase: VoiceConversationPhase = .idle
    private(set) var liveTranscript = ""
    private(set) var lastReplyCaption = ""
    private(set) var audioLevel: Double = 0
    private(set) var isMuted = false
    private(set) var isUsingOnDeviceRecognition = false
    private(set) var isUsingEnhancedCloudVoice = false

    private weak var store: AppStore?
    private let recognizer: SFSpeechRecognizer? = SFSpeechRecognizer(
        locale: Locale(identifier: Locale.preferredLanguages.first ?? "en-GB")
    ) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-GB")) ?? SFSpeechRecognizer()
    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private let synthesizer = AVSpeechSynthesizer()
    private var audioPlayer: AVAudioPlayer?
    private var silenceTask: Task<Void, Never>?
    private var turnTask: Task<Void, Never>?
    private var lastSpeechUpdateAt: Date?
    private var isActiveSession = false

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    /// Opens voice mode in a ready-to-tap idle state without requesting microphone
    /// permissions or starting audio capture until the user explicitly taps the orb
    /// (Smaller Point #1 for external `teyrin://voice` deep links).
    func prepareReadyToTap(with store: AppStore) {
        self.store = store
        isActiveSession = false
        isMuted = false
        liveTranscript = ""
        lastReplyCaption = ""
        audioLevel = 0
        isUsingEnhancedCloudVoice = store.canUseEnhancedCloudVoiceForActiveChat
        phase = .idle
    }

    func start(with store: AppStore) async {
        self.store = store
        isActiveSession = true
        isMuted = false
        liveTranscript = ""
        lastReplyCaption = ""
        isUsingEnhancedCloudVoice = store.canUseEnhancedCloudVoiceForActiveChat

        let permitted = await requestPermissions()
        guard isActiveSession else { return }
        guard permitted else {
            phase = .error("Allow Microphone and Speech Recognition in iOS Settings to use Voice Conversations.")
            return
        }
        beginListening()
    }

    /// Cleanly tears down recognition, audio engine, playback, and deactivates
    /// the iOS `AVAudioSession` so other apps' audio resumes cleanly.
    func stopSession() {
        isActiveSession = false
        silenceTask?.cancel()
        silenceTask = nil
        turnTask?.cancel()
        turnTask = nil
        stopListeningEngine()
        stopSpeakingPlayback()
        audioLevel = 0
        phase = .idle
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Tap-to-interrupt barge-in: immediately halts speech playback (or submits
    /// current transcript if listening) and starts listening right away.
    func handlePrimaryOrbTap() {
        switch phase {
        case .speaking:
            interruptAndListen()
        case .listening:
            let trimmed = liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                submitCurrentTranscript()
            }
        case .muted:
            toggleMute()
        case .error:
            if let store {
                Task { await start(with: store) }
            }
        case .idle:
            if isActiveSession {
                beginListening()
            } else if let store {
                Task { await start(with: store) }
            }
        case .thinking:
            turnTask?.cancel()
            turnTask = nil
            if let store {
                Task { await store.stop() }
            }
            beginListening()
        }
    }

    func interruptAndListen() {
        stopSpeakingPlayback()
        guard isActiveSession else { return }
        isMuted = false
        beginListening()
    }

    func toggleMute() {
        guard isActiveSession else { return }
        if isMuted {
            isMuted = false
            beginListening()
        } else {
            isMuted = true
            silenceTask?.cancel()
            silenceTask = nil
            stopListeningEngine()
            audioLevel = 0
            if phase == .listening {
                phase = .muted
            }
        }
    }

    // MARK: Permissions

    private func requestPermissions() async -> Bool {
        let micGranted = await AVAudioApplication.requestRecordPermission()
        guard micGranted else { return false }
        let speechStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        return speechStatus == .authorized
    }

    // MARK: Listening (SFSpeechRecognizer + AVAudioEngine)

    private func beginListening() {
        guard isActiveSession, !isMuted else {
            phase = .muted
            return
        }
        stopListeningEngine()
        stopSpeakingPlayback()

        guard let recognizer, recognizer.isAvailable else {
            phase = .error("Speech recognition is currently unavailable on this device.")
            return
        }

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetoothHFP]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            if recognizer.supportsOnDeviceRecognition {
                request.requiresOnDeviceRecognition = true
                isUsingOnDeviceRecognition = true
            } else {
                isUsingOnDeviceRecognition = false
            }
            recognitionRequest = request

            let inputNode = audioEngine.inputNode
            inputNode.removeTap(onBus: 0)
            let recordingFormat = inputNode.outputFormat(forBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { [weak self] buffer, _ in
                request.append(buffer)
                let level = Self.computeNormalizedLevel(buffer: buffer)
                Task { @MainActor [weak self] in
                    guard let self, self.phase == .listening else { return }
                    self.audioLevel = level
                }
            }

            audioEngine.prepare()
            try audioEngine.start()

            liveTranscript = ""
            lastSpeechUpdateAt = nil
            phase = .listening

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let isFinal = result?.isFinal ?? false
                let hasError = error != nil
                Task { @MainActor [weak self] in
                    guard let self, self.isActiveSession, self.phase == .listening else { return }
                    if let text, !text.isEmpty {
                        self.liveTranscript = text
                        self.lastSpeechUpdateAt = .now
                        self.armSilenceTimer()
                    }
                    if isFinal {
                        self.submitCurrentTranscript()
                    } else if hasError && self.liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        // Ignore transient silence errors; keep ready or restart cleanly.
                    }
                }
            }
        } catch {
            phase = .error("Could not start microphone listening: \(error.localizedDescription)")
        }
    }

    private func armSilenceTimer() {
        silenceTask?.cancel()
        silenceTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1_650))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard let self, self.isActiveSession, self.phase == .listening else { return }
                if VoiceSpeechFormatter.shouldAutoSubmit(
                    transcript: self.liveTranscript,
                    lastSpeechAt: self.lastSpeechUpdateAt,
                    silenceThresholdSeconds: 1.5
                ) {
                    self.submitCurrentTranscript()
                }
            }
        }
    }

    private func submitCurrentTranscript() {
        silenceTask?.cancel()
        silenceTask = nil
        let utterance = liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !utterance.isEmpty, let store else { return }

        stopListeningEngine()
        audioLevel = 0
        phase = .thinking

        turnTask?.cancel()
        turnTask = Task { [weak self] in
            guard let self else { return }
            let reply = await store.sendVoiceMessage(utterance)
            guard !Task.isCancelled, self.isActiveSession else { return }
            guard let reply, !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                self.beginListening()
                return
            }
            let spoken = VoiceSpeechFormatter.plainTextForSpeech(reply)
            self.lastReplyCaption = spoken
            await self.speakReply(spoken, via: store)
        }
    }

    // MARK: Speaking (Optional Paid Neural Voice -> Seamless AVSpeechSynthesizer Fallback)

    private func speakReply(_ spokenText: String, via store: AppStore) async {
        guard isActiveSession, !spokenText.isEmpty else {
            beginListening()
            return
        }
        phase = .speaking
        isUsingEnhancedCloudVoice = store.canUseEnhancedCloudVoiceForActiveChat

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .spokenAudio,
                options: [.defaultToSpeaker, .allowBluetoothHFP]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            // Continue with default session configuration.
        }

        if store.canUseEnhancedCloudVoiceForActiveChat,
           let audioData = await store.synthesizeCloudSpeech(text: spokenText)
        {
            guard isActiveSession, phase == .speaking else { return }
            do {
                let player = try AVAudioPlayer(data: audioData)
                player.delegate = self
                player.prepareToPlay()
                if player.play() {
                    audioPlayer = player
                    return
                }
            } catch {
                // Fall back seamlessly to Apple on-device AVSpeechSynthesizer below!
            }
        }

        guard isActiveSession, phase == .speaking else { return }
        isUsingEnhancedCloudVoice = false
        speakWithSystemSynthesizer(spokenText)
    }

    private func speakWithSystemSynthesizer(_ text: String) {
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = systemVoice(for: text)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        synthesizer.speak(utterance)
    }

    /// The best installed voice for the language the reply is written in, in the
    /// person's own accent when the iPhone is set to that language.
    private func systemVoice(for text: String) -> AVSpeechSynthesisVoice? {
        let device = Locale.preferredLanguages.first ?? "en-GB"
        let deviceCode = String(device.prefix(while: { $0 != "-" })).lowercased()
        let spoken = NLLanguageRecognizer.dominantLanguage(for: text)?.rawValue ?? deviceCode
        let spokenCode = String(spoken.prefix(while: { $0 != "-" })).lowercased()
        let wanted = spokenCode == deviceCode ? device : (spokenCode == "en" ? "en-GB" : spoken)
        let best = AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.lowercased() == wanted.lowercased() }
            .max { $0.quality.rawValue < $1.quality.rawValue }
        return (best?.quality == .default ? nil : best) ?? AVSpeechSynthesisVoice(language: wanted) ?? best
    }

    private func stopListeningEngine() {
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
    }

    private func stopSpeakingPlayback() {
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        audioPlayer?.stop()
        audioPlayer = nil
    }

    private nonisolated static func computeNormalizedLevel(buffer: AVAudioPCMBuffer) -> Double {
        guard let channelData = buffer.floatChannelData?[0] else { return 0 }
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<frameLength {
            let sample = channelData[i]
            sum += sample * sample
        }
        let rms = sqrt(sum / Float(frameLength))
        let db = 20 * log10(max(rms, 0.0001))
        return max(0, min(1, Double((db + 50) / 50)))
    }
}

extension MobileVoiceController: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, self.isActiveSession, self.phase == .speaking else { return }
            self.beginListening()
        }
    }
}

extension MobileVoiceController: AVAudioPlayerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            guard let self, self.isActiveSession else { return }
            self.audioPlayer = nil
            if self.phase == .speaking {
                self.beginListening()
            }
        }
    }
}
