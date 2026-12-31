import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";

import "../styles/private-voice.css";

import { Dialog, Icon } from "../components";
import { isMacPlatform } from "../utils/platform-shortcuts";
import {
  MicrophoneRecorder,
  SpeechPlayer,
  type RecordedAudioClip,
} from "../services/voice-audio";
import { errorMessage, type InputSensitivity } from "../types/app";
import { OS_NAME, THIS_COMPUTER } from "../utils/platform-copy";

export type VoiceSttEngine =
  | "auto"
  | "gemini"
  | "local-linux"
  | "local-macos"
  | "local-windows"
  | "openai";
export type VoiceTtsEngine = "auto" | "openai" | "system";
export type VoicePhase =
  "idle" | "listening" | "speaking" | "thinking" | "transcribing";

export interface VoiceConfigState {
  readonly autoSpeakReplies: boolean;
  readonly handsFreeContinuous: boolean;
  readonly silenceTimeoutMs: number;
  readonly speechRate: number;
  readonly sttEngine: VoiceSttEngine;
  readonly ttsEngine: VoiceTtsEngine;
  readonly ttsVoice: string;
}

export interface VoiceStatusPayload {
  readonly config?: Partial<VoiceConfigState>;
  readonly geminiConfigured?: boolean;
  readonly localWindowsAvailable?: boolean;
  readonly naturalVoiceIncluded?: boolean;
  readonly openaiConfigured?: boolean;
  readonly windowsVoices?: readonly string[];
}

export interface VoiceTranscribePayload {
  readonly engine?: string;
  readonly localOnly?: boolean;
  readonly text: string;
}

export interface VoiceSynthesizePayload {
  readonly audioBase64?: string;
  readonly engine: "openai" | "system" | "teyrin";
  readonly mimeType?: string;
  readonly preferredVoice?: string;
  readonly speechRate?: number;
  readonly spokenText: string;
}

interface DesktopVoiceBridge {
  readonly getStatus?: () => Promise<VoiceStatusPayload>;
  readonly synthesizeSpeech?: (input: {
    readonly conversationId?: string;
    readonly localOnly?: boolean;
    readonly sensitivity?: InputSensitivity;
    readonly text: string;
  }) => Promise<VoiceSynthesizePayload>;
  readonly transcribeAudio?: (input: {
    readonly audioBase64: string;
    readonly localOnly?: boolean;
    readonly mimeType?: string;
    readonly preferredEngine?: VoiceSttEngine;
    readonly sensitivity?: InputSensitivity;
  }) => Promise<VoiceTranscribePayload>;
  readonly updateConfig?: (
    patch: Partial<VoiceConfigState>,
  ) => Promise<VoiceStatusPayload | VoiceConfigState>;
}

export interface VoiceModeOverlayProps {
  /** Absent in private chats, which only this computer's voice may read. */
  readonly conversationId?: string | undefined;
  readonly isStreaming: boolean;
  readonly latestAssistantText: string;
  readonly localOnly: boolean;
  readonly onClose: () => void;
  readonly onSendTranscript: (text: string) => void;
  readonly onStopAssistant: () => void;
  readonly open: boolean;
  readonly sensitivity?: InputSensitivity;
}

const DEFAULT_VOICE_CONFIG: VoiceConfigState = {
  autoSpeakReplies: true,
  handsFreeContinuous: false,
  silenceTimeoutMs: 1600,
  speechRate: 1.05,
  sttEngine: "auto",
  ttsEngine: "auto",
  ttsVoice: "",
};

const OPENAI_VOICES = [
  "alloy",
  "nova",
  "shimmer",
  "onyx",
  "echo",
  "fable",
] as const;

const HOLD_THRESHOLD_MS = 280;

function getVoiceBridge(): DesktopVoiceBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const host = window as unknown as {
    readonly teyrin?: { readonly voice?: DesktopVoiceBridge };
  };
  return host.teyrin?.voice;
}

function stripBasicMarkdown(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/gu, "Code block omitted.")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1")
    .replace(/\[\d+\]/gu, "")
    .replace(/[#*_~>-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function MicGlyph() {
  return (
    <svg
      aria-hidden="true"
      className="app-icon"
      fill="none"
      viewBox="0 0 24 24"
    >
      <rect
        height="11"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.7"
        width="6"
        x="9"
        y="3"
      />
      <path
        d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3.5M9 21.5h6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.7"
      />
    </svg>
  );
}

function VolumeGlyph() {
  return (
    <svg
      aria-hidden="true"
      className="app-icon"
      fill="none"
      viewBox="0 0 24 24"
    >
      <path
        d="M11 5 6 9H3v6h3l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.7"
      />
    </svg>
  );
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export function VoiceModeOverlay({
  conversationId,
  isStreaming,
  latestAssistantText,
  localOnly,
  onClose,
  onSendTranscript,
  onStopAssistant,
  open,
  sensitivity = "auto",
}: VoiceModeOverlayProps) {
  const [config, setConfig] = useState<VoiceConfigState>(DEFAULT_VOICE_CONFIG);
  const [capabilities, setCapabilities] = useState<{
    readonly geminiConfigured: boolean;
    readonly localWindowsAvailable: boolean;
    readonly naturalVoiceIncluded: boolean;
    readonly openaiConfigured: boolean;
    readonly windowsVoices: readonly string[];
  }>({
    geminiConfigured: false,
    localWindowsAvailable: true,
    naturalVoiceIncluded: false,
    openaiConfigured: false,
    windowsVoices: [],
  });
  const [browserVoices, setBrowserVoices] = useState<readonly string[]>([]);
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [audioLevel, setAudioLevel] = useState(0);
  const [lastTranscript, setLastTranscript] = useState("");
  const [spokenReply, setSpokenReply] = useState("");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const recorderRef = useRef<MicrophoneRecorder | null>(null);
  const playerRef = useRef<SpeechPlayer | null>(null);
  const openRef = useRef(open);
  const phaseRef = useRef<VoicePhase>(phase);
  const configRef = useRef<VoiceConfigState>(config);
  const localOnlyRef = useRef(localOnly);
  const conversationIdRef = useRef(conversationId);
  const sensitivityRef = useRef<InputSensitivity>(sensitivity);
  const awaitingReplyRef = useRef(false);
  const wasStreamingRef = useRef(isStreaming);
  const lastSpokenSourceRef = useRef(latestAssistantText);
  const holdStartedAtRef = useRef<number | null>(null);
  const spaceHoldingRef = useRef(false);

  openRef.current = open;
  phaseRef.current = phase;
  configRef.current = config;
  localOnlyRef.current = localOnly;
  conversationIdRef.current = conversationId;
  sensitivityRef.current = sensitivity;

  const ensurePlayer = useCallback(() => {
    if (!playerRef.current) {
      playerRef.current = new SpeechPlayer();
    }
    return playerRef.current;
  }, []);

  const refreshBrowserVoices = useCallback(() => {
    const player = ensurePlayer();
    const names = player
      .listSystemVoices()
      .map((voice) => voice.name)
      .filter((name) => name.trim().length > 0);
    setBrowserVoices(Array.from(new Set(names)));
  }, [ensurePlayer]);

  const stopAllAudio = useCallback(() => {
    recorderRef.current?.cancel();
    playerRef.current?.stop();
    setAudioLevel(0);
  }, []);

  const handleClose = useCallback(() => {
    awaitingReplyRef.current = false;
    stopAllAudio();
    setPhase("idle");
    onClose();
  }, [onClose, stopAllAudio]);

  const updateVoiceConfig = useCallback(
    async (patch: Partial<VoiceConfigState>) => {
      setConfig((prev) => ({ ...prev, ...patch }));
      const bridge = getVoiceBridge();
      if (!bridge?.updateConfig) return;
      try {
        const updated = await bridge.updateConfig(patch);
        const nextConfig =
          updated && typeof updated === "object" && "config" in updated
            ? updated.config
            : updated;
        if (nextConfig && typeof nextConfig === "object") {
          setConfig((prev) => ({
            ...prev,
            ...(nextConfig as Partial<VoiceConfigState>),
          }));
        }
      } catch (error) {
        setErrorBanner(errorMessage(error, "Could not save voice settings."));
      }
    },
    [],
  );

  const transcribeAndSend = useCallback(
    async (clip: RecordedAudioClip) => {
      if (!openRef.current) return;
      if (!clip.audioBase64 || clip.durationMs < 250) {
        setPhase("idle");
        return;
      }

      setPhase("transcribing");
      setErrorBanner(null);

      const bridge = getVoiceBridge();
      if (!bridge?.transcribeAudio) {
        setPhase("idle");
        setErrorBanner(
          "Voice transcription is not connected in this window yet.",
        );
        return;
      }

      try {
        const result = await bridge.transcribeAudio({
          audioBase64: clip.audioBase64,
          localOnly: localOnlyRef.current,
          mimeType: clip.mimeType,
          preferredEngine: configRef.current.sttEngine,
          sensitivity: sensitivityRef.current,
        });

        if (!openRef.current) return;

        const transcript = result.text.trim();
        if (!transcript) {
          setErrorBanner("No speech detected. Try speaking a little closer.");
          setPhase("idle");
          return;
        }

        setLastTranscript(transcript);
        awaitingReplyRef.current = true;
        setPhase("thinking");
        onSendTranscript(transcript);
      } catch (error) {
        if (!openRef.current) return;
        setPhase("idle");
        setErrorBanner(
          errorMessage(error, "Could not transcribe your voice message."),
        );
      }
    },
    [onSendTranscript],
  );

  const startListening = useCallback(
    async (useSilenceAutoStop: boolean) => {
      if (!openRef.current) return;
      if (recorderRef.current?.isRecording()) return;

      playerRef.current?.stop();
      setErrorBanner(null);

      if (!recorderRef.current) {
        recorderRef.current = new MicrophoneRecorder();
      }

      recorderRef.current.updateOptions({
        onAutoStop: (clip) => {
          void transcribeAndSend(clip);
        },
        onError: (err) => {
          setErrorBanner(errorMessage(err, "Microphone capture failed."));
          setPhase("idle");
          setAudioLevel(0);
        },
        onLevel: (level) => {
          setAudioLevel(level);
        },
        silenceTimeoutMs: useSilenceAutoStop
          ? configRef.current.silenceTimeoutMs
          : 0,
      });

      try {
        await recorderRef.current.start();
        if (!openRef.current) {
          recorderRef.current.cancel();
          return;
        }
        setPhase("listening");
      } catch (error) {
        setPhase("idle");
        setErrorBanner(
          errorMessage(error, "Could not start microphone recording."),
        );
      }
    },
    [transcribeAndSend],
  );

  const stopListeningAndTranscribe = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder?.isRecording()) return;
    const clip = await recorder.stop();
    if (!clip) {
      setPhase("idle");
      return;
    }
    await transcribeAndSend(clip);
  }, [transcribeAndSend]);

  const speakAssistantReply = useCallback(
    async (replyText: string) => {
      if (!openRef.current) return;
      const trimmed = replyText.trim();
      if (!trimmed) {
        setPhase("idle");
        return;
      }

      const player = ensurePlayer();
      setPhase("speaking");
      setErrorBanner(null);

      try {
        const bridge = getVoiceBridge();
        if (bridge?.synthesizeSpeech) {
          const synth = await bridge.synthesizeSpeech({
            ...(conversationIdRef.current
              ? { conversationId: conversationIdRef.current }
              : {}),
            localOnly: localOnlyRef.current,
            sensitivity: sensitivityRef.current,
            text: trimmed,
          });
          if (!openRef.current) return;

          setSpokenReply(synth.spokenText || stripBasicMarkdown(trimmed));
          if (synth.engine !== "system" && synth.audioBase64) {
            await player.playAudioBase64(
              synth.audioBase64,
              synth.mimeType ?? "audio/mpeg",
              {
                playbackRate:
                  synth.engine === "teyrin" ? (synth.speechRate ?? 1) : 1,
              },
            );
          } else {
            await player.speakSystem(
              synth.spokenText || stripBasicMarkdown(trimmed),
              {
                preferredVoice:
                  synth.preferredVoice || configRef.current.ttsVoice,
                speechRate: synth.speechRate ?? configRef.current.speechRate,
              },
            );
          }
        } else {
          const plain = stripBasicMarkdown(trimmed);
          setSpokenReply(plain);
          await player.speakSystem(plain, {
            preferredVoice: configRef.current.ttsVoice,
            speechRate: configRef.current.speechRate,
          });
        }
      } catch (error) {
        if (!openRef.current) return;
        setErrorBanner(errorMessage(error, "Could not play spoken reply."));
      }

      if (!openRef.current) return;

      if (phaseRef.current === "speaking") {
        setPhase("idle");
        if (configRef.current.handsFreeContinuous) {
          void startListening(true);
        }
      }
    },
    [ensurePlayer, startListening],
  );

  const handleInterrupt = useCallback(() => {
    awaitingReplyRef.current = false;
    playerRef.current?.stop();
    if (isStreaming) {
      onStopAssistant();
    }
    if (recorderRef.current?.isRecording()) {
      recorderRef.current.cancel();
    }
    setAudioLevel(0);
    setPhase("idle");
  }, [isStreaming, onStopAssistant]);

  // Load status and system voices when overlay opens
  useEffect(() => {
    if (!open) {
      awaitingReplyRef.current = false;
      stopAllAudio();
      setPhase("idle");
      return;
    }

    lastSpokenSourceRef.current = latestAssistantText;
    refreshBrowserVoices();

    const synth =
      typeof window !== "undefined" && "speechSynthesis" in window
        ? window.speechSynthesis
        : null;
    const handleVoicesChanged = () => refreshBrowserVoices();
    synth?.addEventListener?.("voiceschanged", handleVoicesChanged);

    let cancelled = false;
    const bridge = getVoiceBridge();
    if (bridge?.getStatus) {
      void bridge
        .getStatus()
        .then((status) => {
          if (cancelled || !status) return;
          setCapabilities({
            geminiConfigured: Boolean(status.geminiConfigured),
            localWindowsAvailable: status.localWindowsAvailable !== false,
            naturalVoiceIncluded: status.naturalVoiceIncluded === true,
            openaiConfigured: Boolean(status.openaiConfigured),
            windowsVoices: status.windowsVoices ?? [],
          });
          if (status.config) {
            setConfig((prev) => ({ ...prev, ...status.config }));
          }
        })
        .catch(() => {
          // Non-fatal: defaults keep system voice usable.
        });
    }

    return () => {
      cancelled = true;
      synth?.removeEventListener?.("voiceschanged", handleVoicesChanged);
    };
  }, [open, refreshBrowserVoices, stopAllAudio]);

  // Dispose hardware resources on unmount
  useEffect(() => {
    return () => {
      recorderRef.current?.dispose();
      playerRef.current?.dispose();
    };
  }, []);

  // Track streaming assistant reply lifecycle and trigger TTS
  useEffect(() => {
    if (!open) {
      wasStreamingRef.current = isStreaming;
      return;
    }

    if (isStreaming) {
      if (phase !== "listening" && phase !== "transcribing") {
        setPhase("thinking");
      }
      wasStreamingRef.current = true;
      return;
    }

    const finishedStream = wasStreamingRef.current && !isStreaming;
    wasStreamingRef.current = false;

    const replyChanged =
      latestAssistantText.trim().length > 0 &&
      latestAssistantText !== lastSpokenSourceRef.current;

    if (awaitingReplyRef.current && (finishedStream || replyChanged)) {
      awaitingReplyRef.current = false;
      lastSpokenSourceRef.current = latestAssistantText;
      if (latestAssistantText.trim()) {
        setSpokenReply(stripBasicMarkdown(latestAssistantText));
        if (configRef.current.autoSpeakReplies) {
          void speakAssistantReply(latestAssistantText);
        } else {
          setPhase("idle");
        }
      } else {
        setPhase("idle");
      }
    } else if (phase === "thinking") {
      setPhase("idle");
    }
  }, [isStreaming, latestAssistantText, open, phase, speakAssistantReply]);

  // Spacebar push-to-talk (hold or tap)
  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.code !== "Space" || event.repeat) return;
      if (isEditableElement(event.target)) return;
      if (
        event.target instanceof HTMLButtonElement &&
        !event.target.classList.contains("voice-overlay__ptt")
      ) {
        return;
      }
      event.preventDefault();
      if (phaseRef.current === "speaking") {
        handleInterrupt();
      }
      if (phaseRef.current === "listening") {
        void stopListeningAndTranscribe();
        return;
      }
      if (phaseRef.current === "idle" || phaseRef.current === "speaking") {
        spaceHoldingRef.current = true;
        holdStartedAtRef.current = Date.now();
        void startListening(configRef.current.handsFreeContinuous);
      }
    }

    function handleKeyUp(event: KeyboardEvent) {
      if (event.code !== "Space" || !spaceHoldingRef.current) return;
      spaceHoldingRef.current = false;
      event.preventDefault();
      const heldMs = holdStartedAtRef.current
        ? Date.now() - holdStartedAtRef.current
        : 0;
      holdStartedAtRef.current = null;
      if (heldMs >= HOLD_THRESHOLD_MS && phaseRef.current === "listening") {
        void stopListeningAndTranscribe();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [handleInterrupt, open, startListening, stopListeningAndTranscribe]);

  const forceLocalVoice = localOnly || sensitivity === "restricted";

  const usesNaturalVoice =
    config.ttsEngine === "auto" &&
    capabilities.naturalVoiceIncluded &&
    Boolean(conversationId) &&
    !forceLocalVoice;

  const isOnDeviceVoice = useMemo(() => {
    if (forceLocalVoice) return true;
    const sttUsesCloud =
      config.sttEngine === "openai" ||
      config.sttEngine === "gemini" ||
      (config.sttEngine === "auto" &&
        (capabilities.openaiConfigured || capabilities.geminiConfigured));
    const ttsUsesCloud =
      (config.ttsEngine === "openai" && capabilities.openaiConfigured) ||
      usesNaturalVoice;
    return !sttUsesCloud && !ttsUsesCloud;
  }, [
    capabilities.geminiConfigured,
    capabilities.openaiConfigured,
    config.sttEngine,
    config.ttsEngine,
    forceLocalVoice,
    usesNaturalVoice,
  ]);

  const availableSystemVoices = useMemo(() => {
    const merged = [...capabilities.windowsVoices, ...browserVoices];
    return Array.from(new Set(merged)).sort((a, b) => a.localeCompare(b));
  }, [browserVoices, capabilities.windowsVoices]);

  if (!open) return null;

  const statusText =
    phase === "listening"
      ? config.handsFreeContinuous
        ? "Listening… pause when finished"
        : "Listening… release or tap Stop to send"
      : phase === "transcribing"
        ? "Transcribing your voice…"
        : phase === "thinking"
          ? "Teyrin is thinking…"
          : phase === "speaking"
            ? "Speaking reply…"
            : "Ready — hold Space or tap Speak";

  const orbStyle = {
    "--voice-level": audioLevel.toFixed(3),
  } as CSSProperties;

  const canInterrupt = phase === "speaking" || isStreaming;

  function handlePttPointerDown() {
    if (phase === "transcribing") return;
    if (phase === "listening") {
      holdStartedAtRef.current = null;
      void stopListeningAndTranscribe();
      return;
    }
    if (phase === "speaking") {
      handleInterrupt();
    }
    holdStartedAtRef.current = Date.now();
    void startListening(config.handsFreeContinuous);
  }

  function handlePttPointerUp() {
    if (holdStartedAtRef.current === null) return;
    const heldMs = Date.now() - holdStartedAtRef.current;
    holdStartedAtRef.current = null;
    if (heldMs >= HOLD_THRESHOLD_MS && phaseRef.current === "listening") {
      void stopListeningAndTranscribe();
    }
  }

  return (
    <Dialog
      ariaLabel="Voice Mode"
      className="voice-overlay"
      onClose={handleClose}
    >
      <header className="voice-overlay__header">
        <div className="voice-overlay__title-group">
          <h2 className="voice-overlay__title">Voice Mode</h2>
          <span
            className={
              isOnDeviceVoice ? "pill pill--success" : "pill pill--accent"
            }
            title={
              isOnDeviceVoice
                ? `Audio stays strictly on ${THIS_COMPUTER} using ${OS_NAME} speech engines`
                : "Uses your Teyrin plan or a connected speech service, never in private chats"
            }
          >
            <Icon name={isOnDeviceVoice ? "shield" : "spark"} />
            <span>
              {isOnDeviceVoice
                ? "On-device voice"
                : usesNaturalVoice
                  ? "Natural voice"
                  : "Cloud voice"}
            </span>
          </span>
        </div>

        <div className="voice-overlay__header-actions">
          <button
            aria-expanded={settingsOpen}
            aria-label="Voice settings"
            className={
              settingsOpen
                ? "secondary-button voice-overlay__settings-btn voice-overlay__settings-btn--active"
                : "secondary-button voice-overlay__settings-btn"
            }
            onClick={() => setSettingsOpen((prev) => !prev)}
            type="button"
          >
            <Icon name="settings" />
            <span>Settings</span>
          </button>
          <button
            aria-label="Close Voice Mode"
            className="icon-button"
            onClick={handleClose}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
      </header>

      <div className="voice-overlay__stage">
        <div className="voice-orb" data-phase={phase} style={orbStyle}>
          <div
            aria-hidden="true"
            className="voice-orb__halo voice-orb__halo--outer"
          />
          <div
            aria-hidden="true"
            className="voice-orb__halo voice-orb__halo--inner"
          />
          <div className="voice-orb__core">
            {phase === "speaking" ? (
              <VolumeGlyph />
            ) : phase === "thinking" ? (
              <Icon name="spark" />
            ) : (
              <MicGlyph />
            )}
          </div>
        </div>

        <p aria-live="polite" className="voice-overlay__status" role="status">
          {statusText}
        </p>

        {errorBanner && (
          <div className="voice-overlay__error" role="alert">
            <Icon name="warning" />
            <span>{errorBanner}</span>
          </div>
        )}

        <div className="voice-overlay__captions">
          {lastTranscript && (
            <div className="voice-caption voice-caption--user">
              <span className="voice-caption__label">You</span>
              <p className="voice-caption__text">{lastTranscript}</p>
            </div>
          )}
          {(spokenReply || latestAssistantText) && (
            <div className="voice-caption voice-caption--assistant">
              <span className="voice-caption__label">Teyrin</span>
              <p className="voice-caption__text">
                {spokenReply || stripBasicMarkdown(latestAssistantText)}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="voice-overlay__controls">
        <button
          aria-pressed={config.handsFreeContinuous}
          className={
            config.handsFreeContinuous
              ? "secondary-button voice-overlay__toggle voice-overlay__toggle--active"
              : "secondary-button voice-overlay__toggle"
          }
          onClick={() =>
            void updateVoiceConfig({
              handsFreeContinuous: !config.handsFreeContinuous,
            })
          }
          title="Automatically listen again after Teyrin finishes speaking"
          type="button"
        >
          <Icon name="refresh" />
          <span>
            {config.handsFreeContinuous ? "Hands-Free: On" : "Hands-Free"}
          </span>
        </button>

        <button
          className={
            phase === "listening"
              ? "primary-button voice-overlay__ptt voice-overlay__ptt--live"
              : "primary-button voice-overlay__ptt"
          }
          data-autofocus
          disabled={phase === "transcribing"}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              if (phase === "listening") {
                void stopListeningAndTranscribe();
              } else {
                void startListening(config.handsFreeContinuous);
              }
            }
          }}
          onPointerDown={handlePttPointerDown}
          onPointerUp={handlePttPointerUp}
          type="button"
        >
          <MicGlyph />
          <span>
            {phase === "listening"
              ? "Stop & Send"
              : phase === "transcribing"
                ? "Transcribing…"
                : "Push to Talk"}
          </span>
        </button>

        <button
          className="secondary-button danger-button voice-overlay__interrupt"
          disabled={!canInterrupt}
          onClick={handleInterrupt}
          type="button"
        >
          <Icon name="stop" />
          <span>Stop Speaking</span>
        </button>
      </div>

      {settingsOpen && (
        <section aria-label="Voice Settings" className="voice-settings">
          {forceLocalVoice && (
            <p className="voice-settings__notice">
              <Icon name="shield" />
              <span>
                Local-only privacy mode is active — speech stays strictly on
                {THIS_COMPUTER}.
              </span>
            </p>
          )}

          <div className="voice-settings__grid">
            <label className="voice-settings__field">
              <span>Speech-to-text engine</span>
              <select
                disabled={forceLocalVoice}
                onChange={(event) =>
                  void updateVoiceConfig({
                    sttEngine: event.target.value as VoiceSttEngine,
                  })
                }
                value={
                  forceLocalVoice
                    ? isMacPlatform()
                      ? "local-macos"
                      : OS_NAME === "Linux"
                        ? "local-linux"
                        : "local-windows"
                    : config.sttEngine
                }
              >
                <option value="auto">Auto (best available)</option>
                {isMacPlatform() ? (
                  <option value="local-macos">Local macOS (On-device)</option>
                ) : OS_NAME === "Linux" ? (
                  <option value="local-linux">
                    On this computer (whisper.cpp)
                  </option>
                ) : (
                  <option value="local-windows">
                    Local Windows (On-device)
                  </option>
                )}
                <option value="openai">
                  OpenAI Whisper
                  {capabilities.openaiConfigured ? "" : " (needs key)"}
                </option>
                <option value="gemini">
                  Google Gemini
                  {capabilities.geminiConfigured ? "" : " (needs key)"}
                </option>
              </select>
            </label>

            <label className="voice-settings__field">
              <span>Text-to-speech engine</span>
              <select
                disabled={forceLocalVoice}
                onChange={(event) =>
                  void updateVoiceConfig({
                    ttsEngine: event.target.value as VoiceTtsEngine,
                  })
                }
                value={forceLocalVoice ? "system" : config.ttsEngine}
              >
                <option value="auto">
                  {capabilities.naturalVoiceIncluded
                    ? "Natural voice (in your plan)"
                    : "Automatic"}
                </option>
                <option value="system">This computer ({OS_NAME})</option>
                <option value="openai">
                  OpenAI Speech
                  {capabilities.openaiConfigured ? "" : " (needs key)"}
                </option>
              </select>
            </label>

            {!usesNaturalVoice && (
              <label className="voice-settings__field">
                <span>Voice</span>
                {config.ttsEngine === "openai" && !forceLocalVoice ? (
                  <select
                    onChange={(event) =>
                      void updateVoiceConfig({ ttsVoice: event.target.value })
                    }
                    value={config.ttsVoice || "nova"}
                  >
                    {OPENAI_VOICES.map((voiceName) => (
                      <option key={voiceName} value={voiceName}>
                        {voiceName.charAt(0).toUpperCase() + voiceName.slice(1)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <select
                    onChange={(event) =>
                      void updateVoiceConfig({ ttsVoice: event.target.value })
                    }
                    value={config.ttsVoice}
                  >
                    <option value="">Default {OS_NAME} voice</option>
                    {availableSystemVoices.map((voiceName) => (
                      <option key={voiceName} value={voiceName}>
                        {voiceName}
                      </option>
                    ))}
                  </select>
                )}
              </label>
            )}

            <label className="voice-settings__field">
              <span>Speech speed ({config.speechRate.toFixed(2)}x)</span>
              <input
                max={1.75}
                min={0.75}
                onChange={(event) =>
                  void updateVoiceConfig({
                    speechRate: Number(event.target.value),
                  })
                }
                step={0.05}
                type="range"
                value={config.speechRate}
              />
            </label>

            <label className="voice-settings__field">
              <span>
                Hands-Free pause ({(config.silenceTimeoutMs / 1000).toFixed(1)}
                s)
              </span>
              <input
                max={4000}
                min={800}
                onChange={(event) =>
                  void updateVoiceConfig({
                    silenceTimeoutMs: Number(event.target.value),
                  })
                }
                step={200}
                type="range"
                value={config.silenceTimeoutMs}
              />
            </label>

            <label className="voice-settings__checkbox">
              <input
                checked={config.autoSpeakReplies}
                onChange={(event) =>
                  void updateVoiceConfig({
                    autoSpeakReplies: event.target.checked,
                  })
                }
                type="checkbox"
              />
              <span>Speak Teyrin replies automatically</span>
            </label>
          </div>
        </section>
      )}
    </Dialog>
  );
}
