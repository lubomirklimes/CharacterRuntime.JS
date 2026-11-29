import { CharacterRuntimeError } from '../acs/errors.js';
import type { WaveAudio } from '../acs/wave.js';
import type { CharacterSource } from './source.js';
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
