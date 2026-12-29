import SwiftUI
import TeyrinCore

/// Full-screen hands-free Voice Conversation mode with live listening/thinking/speaking
/// animation, tap-to-interrupt barge-in, mute toggle, live transcript caption, and
/// clean audio teardown on dismiss or backgrounding.
struct VoiceConversationView: View {
    let autoStartListening: Bool
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var controller = MobileVoiceController()
    @State private var pulse = false

    init(autoStartListening: Bool = true) {
        self.autoStartListening = autoStartListening
    }

    var body: some View {
        ZStack {
            Color.canvas.ignoresSafeArea()

            VStack(spacing: 24) {
                topBar

                Spacer(minLength: 12)

                orbButton

                VStack(spacing: 8) {
                    Text(controller.phase.statusLabel)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Color.ink)
                        .multilineTextAlignment(.center)

                    Text(helperHint)
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal, 24)

                captionCard

                Spacer(minLength: 12)

                bottomControls
            }
            .padding(20)
        }
        .task {
            if !reduceMotion {
                withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: true)) {
                    pulse = true
                }
            }
            if autoStartListening {
                await controller.start(with: store)
            } else {
                controller.prepareReadyToTap(with: store)
            }
        }
        .onDisappear {
            controller.stopSession()
        }
        .onChange(of: scenePhase) { _, next in
            if next == .background {
                controller.stopSession()
                dismiss()
            }
        }
    }

    private var topBar: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("Voice Conversation")
                    .font(.headline)
                    .foregroundStyle(Color.ink)
                Text(voiceEngineLabel)
                    .font(.caption)
                    .foregroundStyle(Color.muted)
            }
            Spacer()
            if store.chat.isIncognito {
                Label("Incognito", systemImage: "eye.slash")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Color.muted)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Color.sunken, in: Capsule())
            }
        }
    }

    private var voiceEngineLabel: String {
        if store.chat.isIncognito {
            return "Incognito · On-device Apple voice only"
        }
        let speechPart = controller.isUsingOnDeviceRecognition ? "On-device transcription" : "Apple speech"
        let ttsPart = controller.isUsingEnhancedCloudVoice ? "Enhanced cloud voice" : "British English voice"
        return "\(speechPart) · \(ttsPart)"
    }

    private var orbButton: some View {
        Button {
            controller.handlePrimaryOrbTap()
        } label: {
            ZStack {
                if !reduceMotion {
                    Circle()
                        .fill(orbColor.opacity(0.14))
                        .frame(width: outerRingSize, height: outerRingSize)
                        .animation(.easeOut(duration: 0.16), value: controller.audioLevel)

                    Circle()
                        .strokeBorder(orbColor.opacity(0.32), lineWidth: 2)
                        .frame(width: middleRingSize, height: middleRingSize)
                }

                Circle()
                    .fill(orbColor)
                    .frame(width: 112, height: 112)
                    .shadow(color: orbColor.opacity(0.28), radius: 16, y: 8)

                Image(systemName: orbSymbol)
                    .font(.system(size: 38, weight: .semibold))
                    .foregroundStyle(Color.onAccent)
                    .symbolEffect(.pulse, isActive: !reduceMotion && controller.phase == .thinking)
            }
            .frame(width: 220, height: 220)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(orbAccessibilityLabel)
    }

    private var outerRingSize: CGFloat {
        switch controller.phase {
        case .listening:
            return 146 + CGFloat(controller.audioLevel) * 62
        case .speaking:
            return pulse ? 196 : 162
        case .thinking:
            return pulse ? 174 : 150
        default:
            return 142
        }
    }

    private var middleRingSize: CGFloat {
        switch controller.phase {
        case .listening:
            return 128 + CGFloat(controller.audioLevel) * 38
        case .speaking:
            return pulse ? 162 : 140
        case .thinking:
            return pulse ? 150 : 134
        default:
            return 128
        }
    }

    private var orbColor: Color {
        switch controller.phase {
        case .listening: Color.accentColor
        case .thinking: Color.warning
        case .speaking: Color.accentColor
        case .muted: Color.muted
        case .error: Color.danger
        case .idle: Color.accentColor
        }
    }

    private var orbSymbol: String {
        switch controller.phase {
        case .listening: "waveform"
        case .thinking: "sparkles"
        case .speaking: "speaker.wave.3.fill"
        case .muted: "mic.slash.fill"
        case .error: "exclamationmark.triangle.fill"
        case .idle: "mic.fill"
        }
    }

    private var orbAccessibilityLabel: String {
        switch controller.phase {
        case .speaking: "Interrupt Teyrin and start speaking"
        case .listening: "Send what you said now"
        case .muted: "Unmute microphone"
        case .thinking: "Cancel reply and speak again"
        case .error: "Try starting voice conversation again"
        case .idle: "Start listening"
        }
    }

    private var helperHint: String {
        switch controller.phase {
        case .listening:
            return "Speak naturally. Pause briefly to send, or tap the orb."
        case .speaking:
            return "Tap the orb at any time to interrupt."
        case .thinking:
            return "Working on your reply… tap to cancel."
        case .muted:
            return "Tap unmute when you're ready to speak."
        case .error:
            return "Tap the orb to try again."
        case .idle:
            return autoStartListening
                ? "Preparing microphone…"
                : "Tap the microphone button when you're ready to speak."
        }
    }

    private var captionCard: some View {
        let displayText: String = {
            if !controller.liveTranscript.isEmpty && (controller.phase == .listening || controller.phase == .thinking) {
                return controller.liveTranscript
            }
            if !controller.lastReplyCaption.isEmpty {
                return controller.lastReplyCaption
            }
            return "Live captions will appear here as you speak."
        }()

        return ScrollView {
            Text(displayText)
                .font(.body)
                .foregroundStyle(
                    controller.liveTranscript.isEmpty && controller.lastReplyCaption.isEmpty
                        ? Color.muted
                        : Color.ink
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
        }
        .frame(maxWidth: 560, minHeight: 96, maxHeight: 170)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(Color.line)
        }
    }

    private var bottomControls: some View {
        HStack(spacing: 28) {
            Button {
                controller.toggleMute()
            } label: {
                VStack(spacing: 6) {
                    Image(systemName: controller.isMuted ? "mic.slash.fill" : "mic.fill")
                        .font(.title3)
                        .frame(width: 58, height: 58)
                        .background(controller.isMuted ? Color.warning.opacity(0.2) : Color.surface, in: Circle())
                        .overlay { Circle().strokeBorder(Color.line) }
                    Text(controller.isMuted ? "Unmute" : "Mute")
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                }
            }
            .buttonStyle(.plain)

            if controller.phase == .speaking {
                Button {
                    controller.interruptAndListen()
                } label: {
                    VStack(spacing: 6) {
                        Image(systemName: "hand.raised.fill")
                            .font(.title3)
                            .frame(width: 58, height: 58)
                            .background(Color.surface, in: Circle())
                            .overlay { Circle().strokeBorder(Color.line) }
                        Text("Interrupt")
                            .font(.caption)
                            .foregroundStyle(Color.muted)
                    }
                }
                .buttonStyle(.plain)
            }

            Button {
                controller.stopSession()
                dismiss()
            } label: {
                VStack(spacing: 6) {
                    Image(systemName: "xmark")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 58, height: 58)
                        .background(Color.danger, in: Circle())
                    Text("End")
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                }
            }
            .buttonStyle(.plain)
        }
        .padding(.bottom, 8)
    }
}
