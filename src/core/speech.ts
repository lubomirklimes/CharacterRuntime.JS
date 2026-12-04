import { InvalidArgumentError } from '../acs/errors.js';
import type { TtsMetadata } from '../acs/model.js';
import { pcm16Wave, WaveAudio } from '../acs/wave.js';
import { approximateCues, type SpeechPhoneme, type VisemeCue } from './lipsync.js';
import { textLength, textWords, type SpeechWordMark } from './text.js';

export type SpeechVoiceGender = 'unknown' | 'female' | 'male' | 'neutral';

/** A voice a speech provider can use. `id` is the provider's own identifier; it is never written into a character. */
export interface SpeechVoice {
  readonly id: string;
  readonly name: string;
  /** BCP 47 language tag, for example en-US (empty when unknown). */
  readonly language: string;
  readonly gender: SpeechVoiceGender;
  readonly provider: string;
}

/** One synthesis request. */
export interface SpeechSynthesisRequest {
  readonly text: string;
  readonly voice: SpeechVoice | null;
  /** Speaking rate relative to the voice's normal rate (100 = normal). */
  readonly ratePercent: number;
}

/** Synthesized or recorded speech: optional audio, its duration and whatever timing is known. Offsets are milliseconds from its start. */
export interface SpeechAudio {
  readonly audio: WaveAudio | null;
  readonly durationMs: number;
  readonly words: readonly SpeechWordMark[];
  /** Mouth cues already mapped to ACS shapes. */
  readonly visemes: readonly VisemeCue[];
  readonly phonemes: readonly SpeechPhoneme[];
  readonly voice: SpeechVoice | null;
  /** How the speech was produced (diagnostic). */
  readonly note?: string;
}

/**
 * The portable speech-provider contract (Runtime.md §16.1). `synthesize` may return its result synchronously or as a promise; a thrown
 * error or a rejected promise is a provider failure: the speech is then paced without audio and a `speech` runtime error is reported.
 * The runtime aborts `signal` when the request is cancelled.
 */
export interface SpeechProvider {
  readonly name: string;
  getVoices(): readonly SpeechVoice[];
  synthesize(request: SpeechSynthesisRequest, signal: AbortSignal): SpeechAudio | PromiseLike<SpeechAudio>;
}

/** Recorded speech: text for the balloon, optional audio, duration and cues relative to the start of the audio. */
export interface SpeechContent {
  readonly text: string;
  readonly audio?: WaveAudio | null;
  readonly durationMs?: number;
  readonly words?: readonly SpeechWordMark[];
  readonly mouth?: readonly VisemeCue[];
}

/**
 * Encoded audio the portable runtime does not decode: recorded speech from encoded audio with a declared duration (Runtime.md §16.5). The
 * runtime times the speech by {@link durationMs} only and hands the bytes to the speech output ({@link EncodedAudioOutput}); decoding is
 * a platform service and its result never changes logical behavior. Immutable: the bytes are copied.
 *
 * Media types: `audio/mpeg` (MPEG-1/2 Layer III). WAVE audio is decoded portably instead: speak it as recorded {@link SpeechContent}.
 */
export class EncodedAudio {
  /** The media type of MPEG Layer III audio. */
  static readonly mpeg = 'audio/mpeg';
  /** The longest declared duration (the speech duration limit, Runtime.md §19). */
  static readonly maxDurationMs = 600_000;
  /** The media type in its canonical lowercase form. */
  readonly mediaType: string;
  /** The declared logical duration in milliseconds: the speech's duration on every platform, whatever the decoded length. */
  readonly durationMs: number;
  private readonly bytes: Uint8Array;

  /**
   * @param data The encoded bytes, as stored (copied).
   * @param mediaType `audio/mpeg` (compared without regard to ASCII case); another type is misuse.
   * @param durationMs The declared duration, an integer 0 … 600,000 ms; another value is misuse.
   * @throws InvalidArgumentError for misuse (nothing is created).
   */
  constructor(data: Uint8Array | ArrayBuffer, mediaType: string, durationMs: number) {
    if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) throw new InvalidArgumentError('Encoded audio data must be a Uint8Array or an ArrayBuffer.');
    if (typeof mediaType !== 'string' || mediaType.toLowerCase() !== EncodedAudio.mpeg)
      throw new InvalidArgumentError(`Encoded speech audio must be ${EncodedAudio.mpeg} (WAVE audio is decoded portably: speak it as recorded SpeechContent).`);
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > EncodedAudio.maxDurationMs)
      throw new InvalidArgumentError(`The declared duration is an integer of 0 to ${EncodedAudio.maxDurationMs} ms.`);
    this.bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0));
    this.mediaType = EncodedAudio.mpeg;
    this.durationMs = durationMs;
  }
  /** The encoded bytes (a shared read-only view: do not modify it; use {@link toArrayBuffer} for APIs that detach or transfer buffers). */
  get data(): Uint8Array {
    return this.bytes;
  }
  get length(): number {
    return this.bytes.length;
  }
  /** A fresh copy of the bytes (for example for `decodeAudioData`, which detaches the buffer it is given). */
  toArrayBuffer(): ArrayBuffer {
    return this.bytes.slice().buffer;
  }
}

/** Which voice a session uses and why. A historical SAPI 4 voice is never claimed to be reproduced. */
export interface SpeechVoiceDecision {
  readonly voice: SpeechVoice | null;
  readonly reason: string;
}

const CULTURES: Record<number, string> = {
  0x0409: 'en-US', 0x0809: 'en-GB', 0x0405: 'cs-CZ', 0x0407: 'de-DE', 0x040c: 'fr-FR', 0x0410: 'it-IT', 0x0c0a: 'es-ES', 0x040a: 'es-ES',
  0x0411: 'ja-JP', 0x0412: 'ko-KR', 0x0404: 'zh-TW', 0x0804: 'zh-CN', 0x0416: 'pt-BR', 0x0816: 'pt-PT', 0x0413: 'nl-NL', 0x0419: 'ru-RU',
  0x0415: 'pl-PL', 0x041b: 'sk-SK', 0x0406: 'da-DK', 0x041d: 'sv-SE', 0x0414: 'nb-NO', 0x040b: 'fi-FI', 0x040e: 'hu-HU', 0x0408: 'el-GR',
  0x041f: 'tr-TR', 0x040d: 'he-IL', 0x0401: 'ar-SA',
};

/** The language tag of a Windows LANGID from a fixed table (identical on every platform); empty when unknown. */
export function languageOfLangId(langId: number): string {
  return CULTURES[langId] ?? '';
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Chooses a voice (Runtime.md §16.2): an explicit installed voice; otherwise the first voice with the character's language and gender,
 * then its language, then its base language, then the provider's first voice.
 */
export function selectVoice(voices: readonly SpeechVoice[], legacy: TtsMetadata | null, explicitVoiceId: string | null): SpeechVoiceDecision {
  const legacyText = legacy === null ? 'The character has no TTS metadata' : `The character's TTS metadata names engine ${legacy.engine} mode ${legacy.mode}`;
  if (voices.length === 0) return { voice: null, reason: legacyText + '; no voice is available, so speech has no audio.' };
  if (explicitVoiceId !== null) {
    const chosen = voices.find((v) => same(v.id, explicitVoiceId));
    if (chosen) return { voice: chosen, reason: `Host-selected voice '${chosen.name}'. ${legacyText}; it is not reproduced.` };
    return { voice: voices[0]!, reason: `Host-selected voice '${explicitVoiceId}' is not available; using '${voices[0]!.name}'.` };
  }
  const language = legacy?.voice ? languageOfLangId(legacy.voice.language) : null;
  const gender: SpeechVoiceGender = legacy?.voice?.gender === 1 ? 'female' : legacy?.voice?.gender === 2 ? 'male' : 'unknown';
  const sameLanguage = (v: SpeechVoice) => language !== null && same(v.language, language);
  const sameBase = (v: SpeechVoice) => language !== null && same(v.language.split('-')[0]!, language.split('-')[0]!);
  const pick = voices.find((v) => sameLanguage(v) && gender !== 'unknown' && v.gender === gender) ?? voices.find(sameLanguage) ?? voices.find(sameBase);
  if (pick) return { voice: pick, reason: `${legacyText}, which CharacterRuntime does not provide; using '${pick.name}' chosen by language.` };
  return { voice: voices[0]!, reason: `${legacyText}; no voice matches its language, using '${voices[0]!.name}'.` };
}

/** Options of {@link FakeSpeechProvider}. */
export interface FakeSpeechOptions {
  readonly voices?: readonly SpeechVoice[];
  /** Milliseconds per text element (default 60). */
  readonly characterMs?: number;
  /** Report mouth cues as a viseme-capable engine would (default true). */
  readonly reportVisemes?: boolean;
  /** Produce silent 8 kHz PCM audio of the speech duration. */
  readonly produceAudio?: boolean;
  /** Synthesis completes when this promise settles (simulates a slow provider). */
  readonly latency?: PromiseLike<unknown>;
  /** Synthesis fails with this message. */
  readonly failure?: string;
}

/** A deterministic speech provider for tests and headless hosts: fixed timing per text element, word marks and spelling mouth cues. */
export class FakeSpeechProvider implements SpeechProvider {
  static readonly english: SpeechVoice = { id: 'fake-en-US-female', name: 'Fake English', language: 'en-US', gender: 'female', provider: 'Fake' };
  static readonly czech: SpeechVoice = { id: 'fake-cs-CZ-male', name: 'Fake Czech', language: 'cs-CZ', gender: 'male', provider: 'Fake' };
  readonly name = 'Fake';
  readonly requests: SpeechSynthesisRequest[] = [];
  constructor(private readonly options: FakeSpeechOptions = {}) {}
  getVoices(): readonly SpeechVoice[] {
    return this.options.voices ?? [FakeSpeechProvider.english, FakeSpeechProvider.czech];
  }
  synthesize(request: SpeechSynthesisRequest): SpeechAudio | PromiseLike<SpeechAudio> {
    this.requests.push(request);
    const { latency, failure } = this.options;
    if (latency) return Promise.resolve(latency).then(() => this.result(request));
    if (failure) throw new Error(failure);
    return this.result(request);
  }
  private result(request: SpeechSynthesisRequest): SpeechAudio {
    if (this.options.failure) throw new Error(this.options.failure);
    const characterMs = this.options.characterMs ?? 60;
    const scale = 100 / Math.min(1000, Math.max(10, request.ratePercent));
    const words = textWords(request.text).map((w) => ({ offsetMs: w.start * characterMs * scale, textStart: w.start, textLength: w.length }));
    const duration = Math.max(characterMs * scale, textLength(request.text) * characterMs * scale);
    const visemes = this.options.reportVisemes ?? true ? approximateCues(request.text, words, duration) : [];
    const audio = this.options.produceAudio ? silentPcm(duration) : null;
    return { audio, durationMs: audio?.durationMs ?? duration, words, visemes, phonemes: [], voice: request.voice };
  }
}

/** Silent 8 kHz, 8-bit, mono PCM of the given duration (8 samples of 0x80 per millisecond). */
export function silentPcm(durationMs: number): WaveAudio {
  const samples = Math.ceil(Math.min(durationMs, 60_000) * 8);
  const bytes = new Uint8Array(44 + samples);
  const header = pcm16Wave(new Int16Array(0), 1, 8000);
  bytes.set(header.subarray(0, 44));
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 36 + samples, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  view.setUint32(40, samples, true);
  bytes.fill(0x80, 44);
  return WaveAudio.read(bytes);
}
