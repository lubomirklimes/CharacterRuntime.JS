import { CharacterRuntimeError } from '../acs/errors.js';
import type { WaveAudio } from '../acs/wave.js';
import type { CharacterSource } from './source.js';
import type { EncodedAudio } from './speech.js';
import type { TraceRecord } from './scheduler.js';

/**
 * A platform audio output (one voice): plays a clip from an offset and stops it (Runtime.md §9). Outputs are platform services; the
 * runtime decides what is sent when.
 */
export interface AudioOutput {
  play(clip: WaveAudio, offsetMs: number): void;
  stop(): void;
  dispose(): void;
}

/**
 * A speech output that can also play {@link EncodedAudio} (Runtime.md §16.5). An output without `playEncoded` cannot play encoded audio:
 * such a speech is then silent with one `speech-audio` runtime error, and its logical timing is unchanged.
 *
 * Call order: the runtime calls `stop()` and then `playEncoded(audio, offsetMs, problem)` when the speech starts (and again on resume,
 * at the offset of the logical time); it calls `stop()` at the logical end of the speech (decoded audio that is longer is cut there) and
 * on cancel, interrupt, stop, reset, pause and disposal. It never calls `playEncoded` for a declared duration of 0 or for an offset at or
 * after the declared duration.
 *
 * `playEncoded` stops what the voice plays and starts the audio `offsetMs` milliseconds into it, decoding as the platform does. It should
 * not throw for platform conditions (a thrown error is treated as a reported problem). A problem — no decoder for the media type,
 * malformed data, a decoder error, no device, a playback failure — is reported by calling `problem(message)`, either synchronously
 * during the call or later from any task (for example when an asynchronous decode rejects); the voice stays silent from then on. A
 * synchronous report belongs to the logical time of the call; a later one is queued as a `speech-audio` runtime error at the time the
 * agent has processed when it arrives and is delivered by the next advance (`nextDueTime()` reports that time until then). Reports
 * after the speech ended, was cancelled or interrupted, or after the agent was disposed are ignored; the agent raises at most one
 * `speech-audio` error per speech. A report never changes logical timing.
 */
export interface EncodedAudioOutput extends AudioOutput {
  playEncoded(audio: EncodedAudio, offsetMs: number, problem: (message: string) => void): void;
}

/** Whether an output implements {@link EncodedAudioOutput}. */
export function isEncodedAudioOutput(output: AudioOutput): output is EncodedAudioOutput {
  return typeof (output as Partial<EncodedAudioOutput>).playEncoded === 'function';
}

/** Sound budgets of one agent. */
export interface AudioLimits {
  /** Sound clips kept, including sounds that could not be decoded (default 256). */
  readonly maxSounds?: number;
  /** Decoded sound bytes kept (default 64 MiB). */
  readonly maxSoundBytes?: number;
}

/** @internal An output that plays nothing (agents without audio still time their effects). */
export const NULL_OUTPUT: AudioOutput = { play() {}, stop() {}, dispose() {} };

/** @internal One effect voice: the latest eligible cue of an advance, at most 250 ms late (Runtime.md §9). */
class EffectPlayer {
  private owner = 0;
  private enabledValue = false;
  private silentReturn = false;
  status = 'Muted';
  constructor(private readonly output: AudioOutput, private readonly soundOf: (animation: number, frame: number) => number,
    private readonly clipOf: (index: number) => WaveAudio | null) {}
  get enabled(): boolean {
    return this.enabledValue;
  }
  set enabled(value: boolean) {
    if (this.enabledValue === value) return;
    this.enabledValue = value;
    if (!value) {
      this.stop();
      this.status = 'Muted';
    } else this.status = 'Ready for sound effects.';
  }
  stop(): void {
    try {
      this.output.stop();
    } catch (e) {
      this.status = 'Audio stop failed: ' + (e as Error).message;
    }
    this.owner = 0;
  }
  process(records: readonly TraceRecord[], now: number): void {
    let latest: TraceRecord | null = null, clip: WaveAudio | null = null;
    for (const e of records) {
      if (e.kind === 'paused' || (e.kind === 'cancelled' && (e.requestId === this.owner || latest?.requestId === e.requestId))) {
        this.stop();
        latest = null;
        clip = null;
      }
      if (e.kind === 'transition') this.silentReturn = e.detail === 'interrupt-exit';
      if (e.kind !== 'frame' || this.silentReturn) continue;
      const index = this.soundOf(e.animation, e.frame);
      if (index < 0) continue;
      const sound = this.clipOf(index);
      if (!sound) {
        this.status = `Unsupported sound ${index}; skipped.`;
        continue;
      }
      latest = e;
      clip = sound;
    }
    if (!this.enabledValue || !latest || !clip) return;
    const late = Math.max(0, now - latest.timeMs);
    if (late > 250 || late >= clip.durationMs) {
      this.status = 'Skipped late sound cue.';
      return;
    }
    try {
      this.output.stop();
      this.output.play(clip, late);
      this.owner = latest.requestId;
      this.status = `Effect of request #${this.owner}.`;
    } catch (e) {
      this.status = 'Audio unavailable: ' + (e as Error).message;
      this.owner = 0;
    }
  }
  dispose(): void {
    this.stop();
    try {
      this.output.dispose();
    } catch {
      // Disposal problems of a platform output are not runtime errors.
    }
  }
}

/** @internal Sound effects of one agent: a bounded clip cache, nominal effect durations and one effect voice. */
export class AgentAudio {
  private readonly clips = new Map<number, WaveAudio | null>();
  private bytes = 0;
  private enabledValue: boolean;
  private player: EffectPlayer | null = null;
  private readonly maxSounds: number;
  private readonly maxSoundBytes: number;
  constructor(private readonly source: CharacterSource, private readonly createOutput: () => AudioOutput, enabled: boolean, limits: AudioLimits = {}) {
    this.enabledValue = enabled;
    this.maxSounds = limits.maxSounds ?? 256;
    this.maxSoundBytes = limits.maxSoundBytes ?? 64 * 1024 * 1024;
  }
  get enabled(): boolean {
    return this.enabledValue;
  }
  set enabled(value: boolean) {
    this.enabledValue = value;
    if (this.player) this.player.enabled = value;
  }
  get status(): string {
    return this.player?.status ?? 'Muted';
  }
  /** Bytes of the prepared clips. */
  get cachedBytes(): number {
    return this.bytes;
  }
  private ensurePlayer(): EffectPlayer {
    this.player ??= new EffectPlayer(this.createOutput(), (a, f) => this.source.character.animations[a]?.frames[f]?.sound ?? -1, (i) => this.clips.get(i) ?? null);
    this.player.enabled = this.enabledValue;
    return this.player;
  }
  process(records: readonly TraceRecord[], now: number): void {
    if (this.enabledValue) this.ensurePlayer();
    this.player?.process(records, now);
  }
  /** Nominal duration of the effect a frame starts (0 when effects are off or the clip cannot be decoded). */
  effectDuration(animation: number, frame: number): number {
    const index = this.source.character.animations[animation]?.frames[frame]?.sound ?? -1;
    return this.enabledValue && index >= 0 ? this.clips.get(index)?.durationMs ?? 0 : 0;
  }
  /** Decodes the not yet prepared sounds of `animation` within the budgets (undecodable sounds are recorded as such). */
  prepare(animation: number): void {
    const needed = new Set<number>();
    for (const f of this.source.character.animations[animation]?.frames ?? []) if (f.sound >= 0) needed.add(f.sound);
    for (const index of needed) {
      if (this.clips.has(index)) continue;
      if (this.clips.size >= this.maxSounds) break;
      let clip: WaveAudio | null = null;
      try {
        clip = this.source.document.readSound(index);
        if (clip.byteLength + this.bytes > this.maxSoundBytes) clip = null;
      } catch (e) {
        if (!(e instanceof CharacterRuntimeError)) throw e;
      }
      this.clips.set(index, clip);
      this.bytes += clip?.byteLength ?? 0;
    }
  }
  /** Stops the effect voice. */
  stop(): void {
    this.player?.stop();
  }
  dispose(): void {
    this.player?.dispose();
    this.player = null;
    this.clips.clear();
    this.bytes = 0;
  }
}
