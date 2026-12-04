// Script fixtures (Conformance.md §6): runs a command script against real agents on one host with a manual clock and records the
// canonical trace.
import {
  AgentHost, CharacterAgent, CharacterSource, DisposedError, EncodedAudio, InvalidArgumentError, ManualClock, ScriptedRandom, WaveAudio,
  ALL_REQUEST_KINDS, type AgentEvent, type AgentOptions, type AgentRequest, type EncodedAudioOutput, type RequestKind, type SpeechAudio,
  type SpeechProvider, type SpeechSynthesisRequest, type SpeechVoice, type StopKinds,
} from '../../src/index.js';
import { ConformanceError, milli, serialize, sha256, type Value } from './canonical.js';
import { base64, flag, flagOrNull, inputBytes, int, list, listOrEmpty, map, pcmHash, text, textOrNull, errorCode, type FileReader } from './runner.js';

type Obj = { [key: string]: Value };

interface Slot {
  readonly id: string;
  agent: CharacterAgent;
  speech: ScriptedSpeechProvider | null;
  readonly requests: Map<number, AgentRequest>;
  readonly images: Obj;
  shown: string | null;
  unloaded: boolean;
}

/** Waits for pending promise callbacks (a deferred synthesis that just completed). */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * How the steps that move the clock are executed. `as-written` follows the fixture; the other modes re-express every clock movement
 * (`advance`, `run`, `runUntilIdle`, `runDue`) from its start S to its end E as host advances at: the host's due times (`due`), steps of
 * 10 or 70 ms (`step10`, `step70`), or every millisecond (`oracle`, the reference of Runtime.md §4.7), each ending exactly at E.
 */
export type Granularity = 'as-written' | 'due' | 'step10' | 'step70' | 'oracle';

export class ScriptSession {
  private readonly clock = new ManualClock();
  private readonly slots: Slot[] = [];
  private readonly later: { at: number; input: Obj }[] = [];
  private readonly encodedBehavior = new Map<EncodedAudio, { behavior: string; decodedMs: number }>();
  private readonly events: Value[] = [];
  private readonly frames: Value[] = [];
  private readonly audio: Value[] = [];
  private readonly calls: Value[] = [];
  private readonly images: Obj = {};

  constructor(private readonly input: Obj, private readonly readFile: FileReader, private readonly granularity: Granularity = 'as-written') {}

  get nowMs(): number {
    return this.clock.nowMs;
  }

  async run(): Promise<Value> {
    const host = new AgentHost(this.clock);
    try {
      let previous = 0, first = true;
      for (const a of list(this.input, 'agents') as Obj[]) {
        const at = int(a, 'at', 0);
        if (!Number.isInteger(at) || at < previous || (first && at !== 0)) throw new ConformanceError('fixture', 'Agent creation times start at 0 and do not decrease.');
        if (at === 0) this.slots.push(this.load(host, a));
        else this.later.push({ at, input: a });
        previous = at;
        first = false;
      }
      const steps = list(this.input, 'steps') as Obj[];
      for (let i = 0; i < steps.length; i++) {
        this.step(host, i, steps[i]!);
        if (steps[i]!['op'] === 'speechReady') await settle();
      }
      if (this.later.length > 0) throw new ConformanceError('fixture', "The script never reaches an agent's creation time.");
      for (const slot of this.slots) if (Object.keys(slot.images).length > 0) this.images[slot.id] = slot.images;
      const final: Obj = {};
      for (const slot of this.slots) final[slot.id] = this.final(slot);
      return {
        events: this.events, frames: this.frames, images: this.images, audio: this.audio, calls: this.calls,
        requests: this.slots.flatMap((s) => [...s.requests.values()].sort((a, b) => a.id - b.id).map((r) => this.request(s, r))),
        final, end: milli(this.clock.nowMs),
      };
    } finally {
      host.dispose();
    }
  }

  private load(host: AgentHost, a: Obj): Slot {
    const id = text(a, 'id');
    if (this.slots.some((s) => s.id === id)) throw new ConformanceError('fixture', 'Duplicate agent id.');
    const bytes = inputBytes(a, this.readFile);
    const samples = a['samples'];
    const random = Array.isArray(samples)
      ? new ScriptedRandom(samples as number[], () => new ConformanceError('random-exhausted', 'The script drew more random samples than the fixture supplies.'))
      : undefined;
    const idleValue = a['idle'];
    const idle = idleValue === true ? { enabled: true }
      : idleValue !== null && typeof idleValue === 'object' && !Array.isArray(idleValue)
        ? { enabled: true, firstDelayMs: int(idleValue, 'firstDelayMs', 4000), intervalMs: int(idleValue, 'intervalMs', 4000), playsBeforeNextLevel: int(idleValue, 'plays', 10) }
        : { enabled: false };
    const speech = flag(a, 'speechProvider') ? new ScriptedSpeechProvider() : null;
    const options: AgentOptions = {
      seed: int(a, 'seed', 0), ...(random ? { random } : {}), name: id,
      visibility: flag(a, 'visible', true) ? 'visible' : 'hidden',
      position: { x: int(a, 'x', 0), y: int(a, 'y', 0) },
      idle, soundEffects: flag(a, 'soundEffects', true),
      audio: () => new RecordingOutput(this, id, 'effects'),
      speechAudio: () => new RecordingOutput(this, id, 'speech'),
      speech, voiceId: textOrNull(a, 'voice'), speechEnabled: flagOrNull(a, 'speechEnabled'),
      movement: { speed: int(a, 'speed', 400) },
    };
    const agent = host.create(CharacterSource.fromBytes(bytes, id), options);
    const balloon = flagOrNull(a, 'balloon');
    if (balloon !== null) agent.balloonEnabled = balloon;
    return { id, agent, speech, requests: new Map(), images: {}, shown: null, unloaded: false };
  }

  private slotOf(step: Obj): Slot {
    const id = textOrNull(step, 'agent') ?? this.slots[0]!.id;
    const slot = this.slots.find((s) => s.id === id);
    if (!slot) throw new ConformanceError('fixture', 'Unknown agent: ' + id);
    return slot;
  }

  private requestOf(step: Obj, key: string, fallback: Slot): AgentRequest {
    let slot = fallback, id: number;
    const reference = map(step, key);
    if (reference) {
      const named = this.slots.find((s) => s.id === text(reference, 'agent'));
      if (!named) throw new ConformanceError('fixture', 'Unknown agent in a request reference.');
      slot = named;
      id = int(reference, 'request');
    } else id = int(step, key);
    const request = slot.requests.get(id);
    if (!request) throw new ConformanceError('fixture', `Request #${id} of agent ${slot.id} was not submitted by this script.`);
    return request;
  }

  /** Moves the clock to `target`; an agent whose creation time is passed is created at exactly that time on the way (no host advance). */
  private moveClock(host: AgentHost, target: number): void {
    while (this.later.length > 0 && this.later[0]!.at <= target) {
      const next = this.later.shift()!;
      this.clock.set(Math.max(this.clock.nowMs, next.at));
      this.slots.push(this.load(host, next.input));
    }
    this.clock.set(target);
  }

  private get busy(): boolean {
    return this.slots.some((s) => !s.unloaded && (s.agent.activeRequest !== null || s.agent.queuedRequests.length > 0));
  }

  /** A host advance at `target` (moving the clock there first). */
  private advanceTo(host: AgentHost, target: number): void {
    this.moveClock(host, target);
    this.tick(host);
  }

  /**
   * Moves the clock from its time to `end` in another granularity, with at least one host advance. `step10`/`step70`: fixed host ticks,
   * the last one exactly at `end`. `due`: the `runDue` algorithm. `oracle`: the same algorithm with every due time later than the
   * processed time T replaced by T + 1 ms, so the clock moves one millisecond at a time without relying on R2; work due at T is processed
   * at T (Conformance.md §13.6, Runtime.md §4.7).
   */
  private regranulate(host: AgentHost, end: number): void {
    if (this.granularity === 'due' || this.granularity === 'oracle') {
      if (this.runDue(host, end, this.granularity === 'oracle').length === 0) this.advanceTo(host, this.clock.nowMs);
      return;
    }
    const size = this.granularity === 'step10' ? 10 : 70;
    if (this.clock.nowMs >= end) this.advanceTo(host, this.clock.nowMs);
    while (this.clock.nowMs < end) this.advanceTo(host, Math.min(this.clock.nowMs + size, end));
  }

  /**
   * The `runDue` algorithm (Conformance.md §6.1): advances the host only at the times `nextDueTime()` names until `end`, then at the end.
   * Returns the times advanced at. With `oracle`, a due time later than the processed time counts as one millisecond later.
   */
  private runDue(host: AgentHost, end: number, oracle = false): number[] {
    const times: number[] = [];
    const candidate = (now: number): number | null => {
      const due = host.nextDueTime();
      return oracle && (due === null || due > now) ? now + 1 : due;
    };
    let again = false;
    for (;;) {
      const now = this.clock.nowMs, due = candidate(now);
      if (due !== null && due < now) throw new ConformanceError('runtime', 'NextDueTime is before the processed time.');
      const target = Math.min(due ?? Infinity, end);
      if (target <= now) {
        if (due !== now) break;
        if (again) throw new ConformanceError('runtime', 'NextDueTime names the processed time again after advancing to it.');
        again = true;
      } else again = false;
      this.advanceTo(host, target);
      times.push(target);
      if (target >= end && candidate(target) !== target) break;
    }
    return times;
  }

  private step(host: AgentHost, index: number, step: Obj): void {
    const op = text(step, 'op');
    const asWritten = this.granularity === 'as-written';
    switch (op) {
      case 'advance': {
        const end = this.clock.nowMs + int(step, 'ms');
        if (asWritten) this.advanceTo(host, end);
        else this.regranulate(host, end);
        return;
      }
      case 'run': {
        let remaining = int(step, 'ms');
        const size = int(step, 'step', 10);
        if (size < 1) throw new ConformanceError('fixture', 'A run step is at least 1 ms.');
        if (!asWritten) {
          if (remaining > 0) this.regranulate(host, this.clock.nowMs + remaining);
          return;
        }
        while (remaining > 0) {
          const d = Math.min(size, remaining);
          remaining -= d;
          this.advanceTo(host, this.clock.nowMs + d);
        }
        return;
      }
      case 'runUntilIdle': {
        const size = int(step, 'step', 10), end = this.clock.nowMs + int(step, 'maxMs', 30_000);
        this.tick(host);
        if (!asWritten) {
          // Ends when no agent is busy, at the as-written time: the first multiple of `size` from the start at which that holds.
          const start = this.clock.nowMs;
          while (this.clock.nowMs < end && this.busy) {
            const next = Math.min(start + (Math.floor((this.clock.nowMs - start) / size) + 1) * size, end);
            this.regranulate(host, next);
          }
          return;
        }
        while (this.clock.nowMs < end && this.busy) this.advanceTo(host, this.clock.nowMs + size);
        return;
      }
      case 'nextDue': {
        let due: number | null;
        if ('agent' in step) {
          const slot = this.slotOf(step);
          due = slot.unloaded ? null : slot.agent.nextDueTime();
        } else due = host.nextDueTime();
        this.calls.push({ step: index, op, result: due === null ? null : milli(due) });
        return;
      }
      case 'runDue': {
        const ms = int(step, 'ms');
        if (!Number.isInteger(ms) || ms < 0) throw new ConformanceError('fixture', 'A runDue step is at least 0 ms.');
        const end = this.clock.nowMs + ms;
        if (asWritten) this.calls.push({ step: index, op, result: this.runDue(host, end).map(milli) });
        else {
          this.regranulate(host, end);
          this.calls.push({ step: index, op, result: null });
        }
        return;
      }
    }
    const slot = this.slotOf(step), agent = slot.agent;
    try {
      switch (op) {
        case 'play': this.track(slot, agent.play(text(step, 'animation'), { interrupt: flag(step, 'interrupt') })); break;
        case 'playState': this.track(slot, agent.playState(text(step, 'state'), { interrupt: flag(step, 'interrupt') })); break;
        case 'show': this.track(slot, agent.show({ fast: flag(step, 'fast') })); break;
        case 'hide': this.track(slot, agent.hide({ fast: flag(step, 'fast') })); break;
        case 'moveTo': {
          const speed = step['speed'];
          this.track(slot, agent.moveTo(int(step, 'x'), int(step, 'y'), typeof speed === 'number' ? { speed } : {}));
          break;
        }
        case 'gestureAt': this.track(slot, agent.gestureAt(int(step, 'x'), int(step, 'y'))); break;
        case 'think': this.track(slot, agent.think(text(step, 'text'), { interrupt: flag(step, 'interrupt') })); break;
        case 'speak': this.speak(slot, step); break;
        case 'speechReady':
          if (!slot.speech) throw new ConformanceError('fixture', 'The agent has no speech provider.');
          slot.speech.completeDeferred();
          break;
        case 'wait': this.track(slot, agent.wait(this.requestOf(step, 'target', slot))); break;
        case 'timedWait': this.track(slot, agent.wait(int(step, 'ms'), { interrupt: flag(step, 'interrupt') })); break;
        case 'cancel': this.calls.push({ step: index, op, result: this.requestOf(step, 'request', slot).cancel() }); break;
        case 'stopAll': this.calls.push({ step: index, op, result: agent.stopAll(kinds(step)) }); break;
        case 'reset': agent.reset(); break;
        case 'pause': agent.pause(); break;
        case 'resume': agent.resume(); break;
        case 'setPosition': agent.setPosition(int(step, 'x'), int(step, 'y')); break;
        case 'dismissBalloon': agent.dismissBalloon(); break;
        case 'set': {
          const idle = flagOrNull(step, 'idle'), effects = flagOrNull(step, 'soundEffects'), balloon = flagOrNull(step, 'balloon');
          if (idle !== null) agent.idleEnabled = idle;
          if (effects !== null) agent.soundEffects = effects;
          if (balloon !== null) agent.balloonEnabled = balloon;
          if ('speechEnabled' in step) agent.speechEnabled = flagOrNull(step, 'speechEnabled');
          break;
        }
        case 'unload':
          host.unload(agent);
          slot.unloaded = true;
          break;
        default: throw new ConformanceError('fixture', 'Unknown script operation: ' + op);
      }
    } catch (e) {
      // Misuse throws (Runtime.md §4.2); a script may contain such a call on purpose: it is recorded, not hidden.
      if (e instanceof InvalidArgumentError || e instanceof RangeError) this.calls.push({ step: index, op, throws: 'invalid-argument' });
      else if (e instanceof DisposedError) this.calls.push({ step: index, op, throws: 'disposed' });
      else throw e;
    }
  }

  private track(slot: Slot, request: AgentRequest): void {
    slot.requests.set(request.id, request);
  }

  private speak(slot: Slot, step: Obj): void {
    const textValue = text(step, 'text');
    const balloon = flagOrNull(step, 'balloon');
    const options = { ...(balloon !== null ? { balloon } : {}), interrupt: flag(step, 'interrupt') };
    const spec = map(step, 'speech');
    const encoded = map(step, 'encoded');
    if (encoded) {
      // Encoded audio with a declared duration (Runtime.md §16.5); `sink` scripts what the platform output does with it.
      const audio = new EncodedAudio(base64(text(encoded, 'data')), text(encoded, 'type'), int(encoded, 'durationMs'));
      const behavior = textOrNull(encoded, 'sink') ?? 'plays';
      if (!['plays', 'unsupported', 'decoder-error', 'playback-error'].includes(behavior)) throw new ConformanceError('fixture', 'Unknown encoded sink behavior: ' + behavior);
      this.encodedBehavior.set(audio, { behavior, decodedMs: int(encoded, 'decodedMs', audio.durationMs) });
      this.track(slot, slot.agent.speak(textValue, audio, options));
      return;
    }
    if (flag(step, 'recorded')) {
      if (!spec) throw new ConformanceError('fixture', "Recorded speech needs a 'speech' object.");
      const s = buildSpeech(spec, null);
      this.track(slot, slot.agent.speak({
        text: textValue, audio: s.audio, durationMs: s.durationMs, ...('words' in spec ? { words: s.words } : {}), ...('visemes' in spec ? { mouth: s.visemes } : {}),
      }, options));
      return;
    }
    if (slot.speech) slot.speech.next = spec;
    try {
      this.track(slot, slot.agent.speak(textValue, options));
    } finally {
      if (slot.speech) slot.speech.next = null;
    }
  }

  private tick(host: AgentHost): void {
    for (const e of host.advance()) {
      const slot = this.slots.find((s) => s.agent.id === e.agentId);
      if (slot) this.events.push(describeEvent(e, slot.id));
    }
    for (const slot of this.slots) {
      if (slot.unloaded) continue;
      const frame = slot.agent.currentFrame;
      let key: string | null = null;
      if (frame.hasImage) {
        key = `${frame.animation}/${frame.frame}` + (frame.mouth !== null ? `/${frame.mouth}` : '');
        if (!(key in slot.images)) slot.images[key] = compose(slot.agent);
      }
      const sample: Obj = {
        agent: slot.id, animation: frame.animation, frame: frame.frame, mouth: frame.mouth, blank: frame.blank, visible: frame.visible,
        x: milli(frame.position.x), y: milli(frame.position.y), image: key,
      };
      const textValue = serialize(sample);
      if (slot.shown === textValue) continue;
      slot.shown = textValue;
      sample['t'] = milli(this.clock.nowMs);
      this.frames.push(sample);
    }
  }

  /** @internal What the scripted platform output does with an encoded audio a `speak` step sent. */
  behaviorOf(audio: EncodedAudio): { behavior: string; decodedMs: number } {
    return this.encodedBehavior.get(audio) ?? { behavior: 'plays', decodedMs: audio.durationMs };
  }

  /** @internal */
  recordEncoded(agent: string, audio: EncodedAudio, offsetMs: number): void {
    this.audio.push({
      t: milli(this.clock.nowMs), agent, channel: 'speech', op: 'play', encoded: sha256(audio.data), type: audio.mediaType, duration: milli(audio.durationMs),
      offset: milli(offsetMs),
    });
  }

  /** @internal */
  recordAudio(agent: string, channel: string, op: string, clip: WaveAudio | null, offsetMs: number): void {
    this.audio.push(clip === null
      ? { t: milli(this.clock.nowMs), agent, channel, op }
      : { t: milli(this.clock.nowMs), agent, channel, op, pcm16: pcmHash(clip), duration: milli(clip.durationMs), offset: milli(offsetMs) });
  }

  private request(slot: Slot, r: AgentRequest): Obj {
    return {
      agent: slot.id, id: r.id, kind: r.kind, status: r.status, reason: r.reason, code: r.failureCode.length > 0 ? r.failureCode : null,
      started: r.startedAtMs !== null ? milli(r.startedAtMs) : null, ended: r.endedAtMs !== null ? milli(r.endedAtMs) : null,
    };
  }

  private final(slot: Slot): Obj {
    if (slot.unloaded) return { unloaded: true };
    const a = slot.agent, f = a.currentFrame;
    return {
      visibility: a.visibility, x: milli(a.position.x), y: milli(a.position.y), idleLevel: a.idleLevel, animation: f.animation, frame: f.frame,
      blank: f.blank, active: a.activeRequest?.id ?? null, queued: a.queuedRequests.length, paused: a.isPaused, balloon: a.balloon.visible,
    };
  }
}

function kinds(step: Obj): StopKinds | undefined {
  const value = step['kinds'];
  if (!Array.isArray(value)) return textOrNull(step, 'kinds') === 'all' ? 'all' : undefined;
  return value.map((name) => {
    if (typeof name !== 'string' || !(ALL_REQUEST_KINDS as readonly string[]).includes(name)) throw new ConformanceError('fixture', 'Unknown request kind: ' + String(name));
    return name as RequestKind;
  });
}

function compose(agent: CharacterAgent): string {
  try {
    const bitmap = agent.composeFrame();
    return bitmap ? sha256(bitmap.pixels) : 'none';
  } catch (e) {
    const code = errorCode(e);
    if (code === null) throw e;
    return 'error:' + code;
  }
}

function point(p: { x: number; y: number }): Value {
  return [milli(p.x), milli(p.y)];
}

/** The canonical form of a typed event (Conformance.md §6.3). */
export function describeEvent(e: AgentEvent, agent: string): Value {
  let o: Obj;
  switch (e.type) {
    case 'request-queued': o = { type: e.type, request: e.requestId, kind: e.kind }; break;
    case 'request-started': o = { type: e.type, request: e.requestId, kind: e.kind, animation: e.animation }; break;
    case 'request-completed': o = { type: e.type, request: e.requestId, kind: e.kind }; break;
    case 'request-cancelled': o = { type: e.type, request: e.requestId, kind: e.kind, reason: e.reason }; break;
    case 'request-failed': o = { type: e.type, request: e.requestId, kind: e.kind, code: e.code }; break;
    case 'animation-started': o = { type: e.type, request: e.requestId, animation: e.animation, frame: e.frame, cause: e.cause }; break;
    case 'frame': o = { type: e.type, request: e.requestId, animation: e.animation, frame: e.frame, return: e.isReturn, resting: e.resting }; break;
    case 'sound-cue': o = { type: e.type, request: e.requestId, animation: e.animation, frame: e.frame, sound: e.sound }; break;
    case 'state-requested': o = { type: e.type, request: e.requestId, state: e.state }; break;
    case 'paused': case 'resumed': o = { type: e.type }; break;
    case 'visibility': o = { type: e.type, value: e.visibility }; break;
    case 'idle-level': o = { type: e.type, level: e.level }; break;
    case 'move-started': o = { type: e.type, request: e.requestId, from: point(e.from), to: point(e.to), duration: milli(e.durationMs) }; break;
    case 'move-ended': o = { type: e.type, request: e.requestId, position: point(e.position), completed: e.completed }; break;
    case 'position': o = { type: e.type, position: point(e.position) }; break;
    case 'scale': o = { type: e.type, scale: milli(e.scale) }; break;
    case 'speech-started': o = { type: e.type, request: e.requestId, text: e.text, voice: e.voice, lipSync: e.lipSync, duration: milli(e.durationMs) }; break;
    case 'speech-word': o = { type: e.type, request: e.requestId, word: e.word, start: e.textStart, length: e.textLength }; break;
    case 'speech-ended': o = { type: e.type, request: e.requestId, completed: e.completed }; break;
    case 'mouth': o = { type: e.type, request: e.requestId, shape: e.shape }; break;
    case 'balloon': {
      const b = e.balloon;
      o = b.visible
        ? { type: e.type, request: b.requestId, visible: true, kind: b.kind, revealed: b.revealedLength, complete: b.complete, lines: b.lines.length, visibleLines: [...b.visibleLines], anchor: point(b.anchor) }
        : { type: e.type, visible: false };
      break;
    }
    case 'runtime-error': o = { type: e.type, source: e.source }; break;
  }
  o['t'] = milli(e.timeMs);
  o['agent'] = agent;
  return o;
}

/**
 * An output that plays nothing and records what the runtime sends: every clip started and every stop that cuts a sounding clip. Encoded
 * audio is recorded as sent; the scripted behavior then sounds for its decoded length or reports a problem synchronously.
 */
class RecordingOutput implements EncodedAudioOutput {
  private soundingUntil = -1;
  constructor(private readonly session: ScriptSession, private readonly agent: string, private readonly channel: string) {}
  playEncoded(audio: EncodedAudio, offsetMs: number, problem: (message: string) => void): void {
    this.session.recordEncoded(this.agent, audio, offsetMs);
    const { behavior, decodedMs } = this.session.behaviorOf(audio);
    this.soundingUntil = -1;
    switch (behavior) {
      case 'plays': this.soundingUntil = this.session.nowMs + decodedMs - offsetMs; break;
      case 'unsupported': problem('the output cannot play ' + audio.mediaType); break;
      case 'decoder-error': problem('the decoder rejected the audio'); break;
      default: problem('the output failed'); break;
    }
  }
  play(clip: WaveAudio, offsetMs: number): void {
    this.session.recordAudio(this.agent, this.channel, 'play', clip, offsetMs);
    this.soundingUntil = this.session.nowMs + clip.durationMs - offsetMs;
  }
  stop(): void {
    if (this.soundingUntil > this.session.nowMs) this.session.recordAudio(this.agent, this.channel, 'stop', null, 0);
    this.soundingUntil = -1;
  }
  dispose(): void {}
}

const ENGLISH: SpeechVoice = { id: 'conformance-en-US-female', name: 'Conformance English', language: 'en-US', gender: 'female', provider: 'Conformance' };
const CZECH: SpeechVoice = { id: 'conformance-cs-CZ-male', name: 'Conformance Czech', language: 'cs-CZ', gender: 'male', provider: 'Conformance' };

/** The scripted speech provider (Conformance.md §6.4): returns exactly the speech a step describes. */
class ScriptedSpeechProvider implements SpeechProvider {
  readonly name = 'Conformance';
  next: Obj | null = null;
  private readonly deferred: { resolve: (value: SpeechAudio) => void; result: SpeechAudio }[] = [];
  getVoices(): readonly SpeechVoice[] {
    return [ENGLISH, CZECH];
  }
  synthesize(request: SpeechSynthesisRequest): SpeechAudio | PromiseLike<SpeechAudio> {
    const spec = this.next;
    if (!spec) throw new ConformanceError('fixture', "A Speak step of an agent with a speech provider needs a 'speech' object.");
    if (flag(spec, 'fail')) throw new Error('scripted failure');
    const result = buildSpeech(spec, request.voice);
    if (!flag(spec, 'deferred')) return result;
    return new Promise<SpeechAudio>((resolve) => this.deferred.push({ resolve, result }));
  }
  completeDeferred(): void {
    const next = this.deferred.shift();
    if (!next) throw new ConformanceError('fixture', 'No deferred synthesis is pending.');
    next.resolve(next.result);
  }
}

function buildSpeech(spec: Obj, voice: SpeechVoice | null): SpeechAudio {
  const duration = int(spec, 'durationMs');
  const n = (v: Value | undefined) => v as number;
  const words = listOrEmpty(spec, 'words').map((w) => { const a = w as Value[]; return { offsetMs: n(a[0]), textStart: n(a[1]), textLength: n(a[2]) }; });
  const visemes = listOrEmpty(spec, 'visemes').map((c) => { const a = c as Value[]; return { timeMs: n(a[0]), shape: typeof a[1] === 'number' ? a[1] : null }; });
  const phonemes = listOrEmpty(spec, 'phonemes').map((p) => { const a = p as Value[]; return { offsetMs: n(a[0]), durationMs: n(a[1]), ipa: a[2] as string }; });
  return { audio: flag(spec, 'audio') ? silence(duration) : null, durationMs: duration, words, visemes, phonemes, voice };
}

/** Silent 8 kHz, 8-bit, mono PCM (8 samples of 0x80 per millisecond). */
function silence(durationMs: number): WaveAudio {
  const samples = durationMs * 8;
  const b = new Uint8Array(44 + samples);
  const view = new DataView(b.buffer);
  const ascii = (at: number, s: string) => { for (let i = 0; i < 4; i++) b[at + i] = s.charCodeAt(i); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + samples, true); ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true); view.setUint16(34, 8, true); ascii(36, 'data'); view.setUint32(40, samples, true);
  b.fill(0x80, 44);
  return WaveAudio.read(b);
}

