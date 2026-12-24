export interface RecordedAudioClip {
  readonly audioBase64: string;
  readonly durationMs: number;
  readonly hasSpeech: boolean;
  readonly mimeType: "audio/wav";
  readonly sampleRate: number;
}

export interface MicrophoneRecorderOptions {
  readonly maxDurationMs?: number;
  readonly minSpeechMs?: number;
  readonly onAutoStop?: (clip: RecordedAudioClip) => void;
  readonly onError?: (error: Error) => void;
  readonly onLevel?: (level: number) => void;
  readonly silenceThreshold?: number;
  readonly silenceTimeoutMs?: number;
  readonly targetSampleRate?: number;
}

export interface SystemSpeechOptions {
  readonly preferredVoice?: string;
  readonly speechRate?: number;
}

export interface AudioPlaybackOptions {
  readonly playbackRate?: number;
}

const DEFAULT_TARGET_SAMPLE_RATE = 16_000;
const DEFAULT_SILENCE_THRESHOLD = 0.018;
const DEFAULT_MIN_SPEECH_MS = 350;
const DEFAULT_MAX_DURATION_MS = 90_000;
const SCRIPT_BUFFER_SIZE = 4096;

interface AudioContextConstructorHost {
  readonly AudioContext?: typeof AudioContext;
  readonly webkitAudioContext?: typeof AudioContext;
}

/**
 * Downsamples mono Float32 PCM samples using box-filter averaging to avoid
 * aliasing before 16 kHz WAV encoding.
 */
export function downsampleBuffer(
  samples: Float32Array,
  inputSampleRate: number,
  outputSampleRate: number = DEFAULT_TARGET_SAMPLE_RATE,
): Float32Array {
  if (
    samples.length === 0 ||
    outputSampleRate <= 0 ||
    inputSampleRate <= 0 ||
    inputSampleRate <= outputSampleRate
  ) {
    return samples;
  }

  const ratio = inputSampleRate / outputSampleRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const result = new Float32Array(outputLength);

  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outputLength) {
    const nextOffsetBuffer = Math.min(
      samples.length,
      Math.round((offsetResult + 1) * ratio),
    );
    let sum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i += 1) {
      sum += samples[i] ?? 0;
      count += 1;
    }
    result[offsetResult] = count > 0 ? sum / count : 0;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }

  return result;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function writeAsciiString(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    view.setUint8(offset + i, value.charCodeAt(i));
  }
}

/**
 * Encodes mono Float32 PCM samples (`-1..1`) into a standard 16-bit PCM
 * RIFF/WAVE base64 payload (default 16 kHz mono).
 */
export function encodePcmToWavBase64(
  samples: Float32Array,
  sampleRate: number = DEFAULT_TARGET_SAMPLE_RATE,
): string {
  const safeRate = Math.max(8_000, Math.round(sampleRate));
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = safeRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAsciiString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAsciiString(view, 8, "WAVE");

  writeAsciiString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  writeAsciiString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i] ?? 0;
    const clamped = Math.max(-1, Math.min(1, raw));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(offset, Math.round(int16), true);
    offset += 2;
  }

  return uint8ArrayToBase64(new Uint8Array(buffer));
}

function concatFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSquares += v * v;
  }
  return Math.sqrt(sumSquares / samples.length);
}

/**
 * Pure browser Web Audio microphone capture with real-time RMS level metering,
 * optional Hands-Free silence detection, 16 kHz mono WAV encoding, and
 * guaranteed MediaStream track cleanup on stop/cancel/dispose.
 */
export class MicrophoneRecorder {
  #audioContext: AudioContext | null = null;
  #chunks: Float32Array[] = [];
  #gainNode: GainNode | null = null;
  #hasSpeech = false;
  #inputSampleRate = DEFAULT_TARGET_SAMPLE_RATE;
  #options: MicrophoneRecorderOptions;
  #processorNode: ScriptProcessorNode | null = null;
  #recording = false;
  #silenceStartedAt: number | null = null;
  #sourceNode: MediaStreamAudioSourceNode | null = null;
  #speechAccumulatedMs = 0;
  #startedAt = 0;
  #stream: MediaStream | null = null;
  #stopping = false;

  constructor(options: MicrophoneRecorderOptions = {}) {
    this.#options = options;
  }

  public isRecording(): boolean {
    return this.#recording;
  }

  public updateOptions(options: Partial<MicrophoneRecorderOptions>): void {
    this.#options = { ...this.#options, ...options };
  }

  public async start(): Promise<void> {
    if (this.#recording) return;

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new Error(
        "Microphone capture is not available in this environment.",
      );
    }

    const host = window as unknown as AudioContextConstructorHost;
    const AudioCtx = host.AudioContext ?? host.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio is not supported in this browser context.");
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          autoGainControl: true,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
        video: false,
      });
    } catch (error) {
      const msg =
        error instanceof Error && error.message
          ? error.message
          : "Microphone access was denied.";
      throw new Error(`Could not access microphone: ${msg}`, { cause: error });
    }

    try {
      const audioContext = new AudioCtx();
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }

      const sourceNode = audioContext.createMediaStreamSource(stream);
      const processorNode = audioContext.createScriptProcessor(
        SCRIPT_BUFFER_SIZE,
        1,
        1,
      );
      const gainNode = audioContext.createGain();
      gainNode.gain.value = 0;

      this.#stream = stream;
      this.#audioContext = audioContext;
      this.#sourceNode = sourceNode;
      this.#processorNode = processorNode;
      this.#gainNode = gainNode;
      this.#inputSampleRate = audioContext.sampleRate || 48_000;
      this.#chunks = [];
      this.#hasSpeech = false;
      this.#speechAccumulatedMs = 0;
      this.#silenceStartedAt = null;
      this.#startedAt = Date.now();
      this.#stopping = false;
      this.#recording = true;

      processorNode.onaudioprocess = (event: AudioProcessingEvent) => {
        if (!this.#recording || this.#stopping) return;
        const channel = event.inputBuffer.getChannelData(0);
        const copy = new Float32Array(channel.length);
        copy.set(channel);
        this.#chunks.push(copy);

        const rms = computeRms(copy);
        const normalizedLevel = Math.min(1, rms * 5.5);
        this.#options.onLevel?.(normalizedLevel);

        const now = Date.now();
        const elapsedMs = now - this.#startedAt;
        const maxDurationMs =
          this.#options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
        if (maxDurationMs > 0 && elapsedMs >= maxDurationMs) {
          void this.#triggerAutoStop();
          return;
        }

        const silenceTimeoutMs = this.#options.silenceTimeoutMs ?? 0;
        if (silenceTimeoutMs > 0) {
          const threshold =
            this.#options.silenceThreshold ?? DEFAULT_SILENCE_THRESHOLD;
          const minSpeechMs =
            this.#options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS;
          const chunkDurationMs = (copy.length / this.#inputSampleRate) * 1000;

          if (rms >= threshold) {
            this.#speechAccumulatedMs += chunkDurationMs;
            if (this.#speechAccumulatedMs >= minSpeechMs) {
              this.#hasSpeech = true;
            }
            this.#silenceStartedAt = null;
          } else if (this.#hasSpeech) {
            if (this.#silenceStartedAt === null) {
              this.#silenceStartedAt = now;
            } else if (now - this.#silenceStartedAt >= silenceTimeoutMs) {
              void this.#triggerAutoStop();
            }
          }
        } else {
          const threshold =
            this.#options.silenceThreshold ?? DEFAULT_SILENCE_THRESHOLD;
          if (rms >= threshold) {
            this.#hasSpeech = true;
          }
        }
      };

      sourceNode.connect(processorNode);
      processorNode.connect(gainNode);
      gainNode.connect(audioContext.destination);
    } catch (error) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      this.#cleanupResources();
      throw error instanceof Error
        ? error
        : new Error("Could not initialize microphone audio recorder.");
    }
  }

  public async stop(): Promise<RecordedAudioClip | null> {
    if (!this.#recording || this.#stopping) return null;
    this.#stopping = true;
    this.#recording = false;

    const targetRate =
      this.#options.targetSampleRate ?? DEFAULT_TARGET_SAMPLE_RATE;
    const durationMs = Math.max(0, Date.now() - this.#startedAt);
    const hasSpeech = this.#hasSpeech;
    const capturedChunks = this.#chunks;
    const inputRate = this.#inputSampleRate;

    this.#chunks = [];
    this.#options.onLevel?.(0);
    await this.#cleanupResourcesAsync();
    this.#stopping = false;

    if (capturedChunks.length === 0) return null;

    const merged = concatFloat32Chunks(capturedChunks);
    const downsampled = downsampleBuffer(merged, inputRate, targetRate);
    const audioBase64 = encodePcmToWavBase64(downsampled, targetRate);

    return {
      audioBase64,
      durationMs,
      hasSpeech,
      mimeType: "audio/wav",
      sampleRate: targetRate,
    };
  }

  public cancel(): void {
    this.#recording = false;
    this.#stopping = false;
    this.#chunks = [];
    this.#hasSpeech = false;
    this.#silenceStartedAt = null;
    this.#options.onLevel?.(0);
    this.#cleanupResources();
  }

  public dispose(): void {
    this.cancel();
  }

  async #triggerAutoStop(): Promise<void> {
    try {
      const clip = await this.stop();
      if (clip) {
        this.#options.onAutoStop?.(clip);
      }
    } catch (error) {
      this.#options.onError?.(
        error instanceof Error
          ? error
          : new Error("Voice recording stopped with an error."),
      );
    }
  }

  #cleanupResources(): void {
    if (this.#processorNode) {
      this.#processorNode.onaudioprocess = null;
      try {
        this.#processorNode.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      this.#processorNode = null;
    }
    if (this.#sourceNode) {
      try {
        this.#sourceNode.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      this.#sourceNode = null;
    }
    if (this.#gainNode) {
      try {
        this.#gainNode.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      this.#gainNode = null;
    }
    if (this.#stream) {
      for (const track of this.#stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors.
        }
      }
      this.#stream = null;
    }
    if (this.#audioContext) {
      const ctx = this.#audioContext;
      this.#audioContext = null;
      void ctx.close().catch(() => undefined);
    }
  }

  async #cleanupResourcesAsync(): Promise<void> {
    const ctx = this.#audioContext;
    this.#audioContext = null;
    this.#cleanupResources();
    if (ctx && ctx.state !== "closed") {
      try {
        await ctx.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function selectBestSystemVoice(
  voices: readonly SpeechSynthesisVoice[],
  preferredVoice?: string,
): SpeechSynthesisVoice | null {
  if (voices.length === 0) return null;
  const trimmed = preferredVoice?.trim().toLowerCase();

  if (trimmed) {
    const exact = voices.find((v) => v.name.toLowerCase() === trimmed);
    if (exact) return exact;
    const partial = voices.find((v) => v.name.toLowerCase().includes(trimmed));
    if (partial) return partial;
  }

  const naturalEnglish = voices.find(
    (v) =>
      v.lang.toLowerCase().startsWith("en") &&
      /natural|aria|jenny|guy|sonia|libby|zira|david/i.test(v.name),
  );
  if (naturalEnglish) return naturalEnglish;

  const defaultVoice = voices.find((v) => v.default);
  if (defaultVoice) return defaultVoice;

  const anyEnglish = voices.find((v) => v.lang.toLowerCase().startsWith("en"));
  return anyEnglish ?? voices[0] ?? null;
}

/**
 * Unified playback controller for desktop voice replies. Supports base64 MP3
 * audio from OpenAI TTS as well as instant zero-setup Windows SpeechSynthesis,
 * with immediate stop() interruption.
 */
export class SpeechPlayer {
  #activeAudio: HTMLAudioElement | null = null;
  #activeObjectUrl: string | null = null;
  #activeResolve: (() => void) | null = null;
  #speaking = false;

  public isSpeaking(): boolean {
    return this.#speaking;
  }

  public listSystemVoices(): readonly SpeechSynthesisVoice[] {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return [];
    }
    try {
      return window.speechSynthesis.getVoices();
    } catch {
      return [];
    }
  }

  public async playAudioBase64(
    audioBase64: string,
    mimeType = "audio/mpeg",
    options: AudioPlaybackOptions = {},
  ): Promise<void> {
    this.stop();
    if (!audioBase64.trim()) return;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let objectUrl: string | null = null;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.#speaking = false;
        this.#activeResolve = null;
        if (this.#activeAudio) {
          this.#activeAudio.onended = null;
          this.#activeAudio.onerror = null;
          this.#activeAudio = null;
        }
        if (objectUrl) {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // Ignore URL cleanup errors.
          }
          if (this.#activeObjectUrl === objectUrl) {
            this.#activeObjectUrl = null;
          }
          objectUrl = null;
        }
        if (err) reject(err);
        else resolve();
      };

      try {
        const bytes = base64ToUint8Array(audioBase64);
        const copyBuffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copyBuffer).set(bytes);
        const blob = new Blob([copyBuffer], { type: mimeType });
        objectUrl = URL.createObjectURL(blob);
        this.#activeObjectUrl = objectUrl;

        const audio = new Audio(objectUrl);
        if (
          typeof options.playbackRate === "number" &&
          Number.isFinite(options.playbackRate)
        ) {
          audio.playbackRate = Math.max(
            0.5,
            Math.min(2.0, options.playbackRate),
          );
        }

        this.#activeAudio = audio;
        this.#speaking = true;
        this.#activeResolve = () => finish();

        audio.onended = () => finish();
        audio.onerror = () =>
          finish(new Error("Audio playback could not finish."));

        void audio.play().catch((error: unknown) => {
          finish(
            error instanceof Error
              ? error
              : new Error("Could not start audio playback."),
          );
        });
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error("Could not decode spoken audio."),
        );
      }
    });
  }

  public async speakSystem(
    text: string,
    options: SystemSpeechOptions = {},
  ): Promise<void> {
    this.stop();
    const cleaned = text.trim();
    if (!cleaned) return;

    if (
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      typeof SpeechSynthesisUtterance === "undefined"
    ) {
      throw new Error(
        "System speech synthesis is not available in this window.",
      );
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.#speaking = false;
        this.#activeResolve = null;
        if (err) reject(err);
        else resolve();
      };

      try {
        const synth = window.speechSynthesis;
        synth.cancel();

        const utterance = new SpeechSynthesisUtterance(cleaned);
        const rate =
          typeof options.speechRate === "number" &&
          Number.isFinite(options.speechRate)
            ? Math.max(0.5, Math.min(2.0, options.speechRate))
            : 1.05;
        utterance.rate = rate;

        const voice = selectBestSystemVoice(
          this.listSystemVoices(),
          options.preferredVoice,
        );
        if (voice) {
          utterance.voice = voice;
        }

        this.#speaking = true;
        this.#activeResolve = () => finish();

        utterance.onend = () => finish();
        utterance.onerror = (event) => {
          if (
            event.error === "canceled" ||
            event.error === "interrupted" ||
            !this.#speaking
          ) {
            finish();
            return;
          }
          finish(new Error(`System speech error: ${event.error}`));
        };

        synth.speak(utterance);
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error("Could not start system speech playback."),
        );
      }
    });
  }

  public stop(): void {
    this.#speaking = false;

    if (this.#activeAudio) {
      try {
        this.#activeAudio.pause();
        this.#activeAudio.currentTime = 0;
        this.#activeAudio.onended = null;
        this.#activeAudio.onerror = null;
      } catch {
        // Ignore audio stop errors.
      }
      this.#activeAudio = null;
    }

    if (this.#activeObjectUrl) {
      try {
        URL.revokeObjectURL(this.#activeObjectUrl);
      } catch {
        // Ignore URL cleanup errors.
      }
      this.#activeObjectUrl = null;
    }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synthesis cancel errors.
      }
    }

    const resolvePending = this.#activeResolve;
    this.#activeResolve = null;
    resolvePending?.();
  }

  public dispose(): void {
    this.stop();
  }
}
