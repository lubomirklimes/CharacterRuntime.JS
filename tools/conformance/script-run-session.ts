// One run of a `script-run` fixture (Conformance.md §13.5) in one variant of §13.6: the agents of §6.1 on one agent host with a manual
// clock, the public `ScriptHost` over them, the fixture's bindings (host characters, loadable characters, scripted host objects,
// resources), then the steps. Records the result of §6.2 (events, requests, frames, images, audio, calls, final, end) and the script
// events and executions of §13.5. Everything the scripts do is done by the script host; the session only drives it and writes down what
// it observes.
import {
  AgentHost, CharacterAgent, CharacterRuntimeError, CharacterSource, DisposedError, EncodedAudio, InvalidArgumentError, ManualClock,
  ScriptedRandom, WaveAudio, type AgentEvent, type AgentOptions, type AgentRequest, type EncodedAudioOutput, type SpeechAudio,
  type SpeechProvider, type SpeechVoice,
} from '../../src/index.js';
import {
  ScriptBindings, ScriptHost, ScriptHostCall, ScriptHostMisuseError, ScriptHostObject, ScriptResource, ScriptResourceError, CharacterScript,
  type ScriptCreateResult, type ScriptEvent, type ScriptHostExecution, type ScriptHostInstance, type ScriptInstanceOptions, type ScriptValue,
} from '../../src/script/index.js';
import { checkContent } from '../../src/pack/content-checks.js';
import { ConformanceError, milli, serialize, sha256, type Value } from './canonical.js';
import { errorCode, pcmHash } from './runner.js';
import { describeEvent } from './script.js';
import { recordInspection } from './script-inspection.js';
import {
  base64, entryArguments, int, interfaceDescription, isObj, limits as limitsOf, advanceBudget, list, listOrEmpty, source, text, textOrNull,
  type Obj,
} from './script-kinds.js';
import { fromTyped, toTyped } from './typed-values.js';

/** Creates the instance of a `scriptCreate` step on the session's script host (see the `ScriptRunSession` constructor). */
export type ScriptInstanceFactory = (host: ScriptHost, bindings: ScriptBindings, options: ScriptInstanceOptions) => ScriptCreateResult;

/** The variants of the four-granularity rule (Conformance.md §13.6). */
export type ScriptRunVariant = 'as-written' | 'step10' | 'step70' | 'oracle';

/** Decodes a named input of the suite manifest (hash-checked). */
export type NamedInput = (name: string) => Uint8Array;

interface Slot {
  readonly id: string;
  agent: CharacterAgent;
  readonly requests: Map<number, AgentRequest>;
  readonly images: Obj;
  shown: string | null;
  unloaded: boolean;
}

const RESOURCE_TYPES = ['image/png', 'image/jpeg', 'audio/wav', 'audio/mpeg', 'text/plain', 'text/markdown', 'application/json'];

function flag(o: Obj, key: string, fallback = false): boolean {
  const v = o[key];
  return typeof v === 'boolean' ? v : fallback;
}

function flagOrNull(o: Obj, key: string): boolean | null {
  const v = o[key];
  return typeof v === 'boolean' ? v : null;
}

/** Character bytes of an agent or a loadable entry: `character` names a manifest input (hash-checked), `mutations` are not used here. */
function characterBytes(o: Obj, named: NamedInput): Uint8Array {
  const name = text(o, 'character');
  const bytes = named(name);
  const expected = textOrNull(o, 'characterSha256');
  if (expected !== null && sha256(bytes) !== expected) throw new ConformanceError('input-hash', `Input '${name}' does not have the SHA-256 the fixture names.`);
  if (o['mutations'] !== undefined && o['mutations'] !== null) throw new ConformanceError('fixture', 'Script-run characters have no mutations.');
  return bytes;
}

export class ScriptRunSession {
  private readonly clock = new ManualClock();
  private readonly slots: Slot[] = [];
  private readonly events: Value[] = [];
  private readonly frames: Value[] = [];
  private readonly audio: Value[] = [];
  private readonly calls: Value[] = [];
  private readonly script: Value[] = [];
  private readonly inspections: Value[] = [];
  private readonly images: Obj = {};
  private readonly instances = new Map<string, ScriptHostInstance>();
  private readonly executions = new Map<number, ScriptHostExecution>();
  private readonly hostObjects: { name: string; object: ScriptHostObject }[] = [];
  private readonly hostCalls = new Map<number, ScriptHostCall>();
  private readonly loadNumbers = new Map<string, number>();
  private readonly multi: boolean;
  private agentHost!: AgentHost;
  private scriptHost!: ScriptHost;
  private loadingName: string | null = null;
  private runnerError: unknown = null;

  /**
   * @param createInstance creates the instance of a `scriptCreate` step instead of parsing `source`: the pack bridge's `createInstance` for
   *   `pack-script-resources` (CF §14.5). Undefined for `script-run`.
   */
  constructor(private readonly input: Obj, private readonly named: NamedInput, private readonly variant: ScriptRunVariant,
    private readonly createInstance?: ScriptInstanceFactory) {
    this.multi = listOrEmpty(input, 'steps').some((s) => isObj(s) && 'instance' in s);
  }

  get nowMs(): number {
    return this.clock.nowMs;
  }

  /** A runner error raised inside a callback (it cannot be thrown through the runtime or the script host). */
  private record(error: unknown): void {
    this.runnerError ??= error;
  }

  private guard<T>(body: () => T, fallback: T): T {
    try {
      return body();
    } catch (e) {
      this.record(e);
      return fallback;
    }
  }

  run(): Value {
    const host = new AgentHost(this.clock);
    this.agentHost = host;
    let scriptHost: ScriptHost | null = null;
    try {
      for (const a of listOrEmpty(this.input, 'agents')) {
        if (!isObj(a)) throw new ConformanceError('fixture', 'An agent is an object.');
        this.slots.push(this.load(a));
      }
      scriptHost = new ScriptHost(host, this.clock);
      this.scriptHost = scriptHost;
      scriptHost.oracleMode = this.variant === 'oracle';
      scriptHost.afterRuntimeAdvance = (events) => this.guard(() => this.tick(events), undefined);
      scriptHost.afterRuntimeEvents = (events) => this.guard(() => this.recordEvents(events), undefined);
      scriptHost.afterSettleRound = () => this.guard(() => this.tick([]), undefined);
      scriptHost.characterOptions = (id) => this.characterOptions(id);
      scriptHost.onCharacterLoaded = (e) => {
        this.slots.push({ id: this.loadingName ?? e.id, agent: e.agent, requests: new Map(), images: {}, shown: null, unloaded: false });
        this.loadingName = null;
      };
      scriptHost.onCharacterUnloaded = (e) => {
        const slot = this.slotOfAgent(e.agent);
        if (slot) slot.unloaded = true;
      };
      this.buildHostObjects();
      const steps = list(this.input, 'steps');
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (!isObj(step)) throw new ConformanceError('fixture', 'A step is an object.');
        this.step(i, step);
        if (this.runnerError !== null) throw this.runnerError;
      }
      for (const slot of this.slots) if (Object.keys(slot.images).length > 0) this.images[slot.id] = slot.images;
      const final: Obj = {};
      for (const slot of this.slots) final[slot.id] = this.final(slot);
      const result: Obj = {
        events: this.events, frames: this.frames, images: this.images, audio: this.audio, calls: this.calls,
        requests: this.slots.flatMap((s) => [...s.requests.values()].sort((a, b) => a.id - b.id).map((r) => this.request(s, r))),
        final, end: milli(this.clock.nowMs), script: this.script,
        executions: [...this.executions.entries()].sort((a, b) => a[0] - b[0]).map(([, x]) => this.execution(x)),
      };
      // CF §13.5 "Inspection": the member exists only in fixtures with a debugInspect step
      if (steps.some((s) => isObj(s) && s['op'] === 'debugInspect')) result['inspections'] = this.inspections;
      return result;
    } finally {
      try {
        if (scriptHost && !scriptHost.isDisposed) scriptHost.dispose();
      } finally {
        host.dispose();
      }
    }
  }

  // ---------------------------------------------------------------- agents (CF §6.1)
  private load(a: Obj): Slot {
    const id = text(a, 'id');
    if (id.includes('#') || this.slots.some((s) => s.id === id)) throw new ConformanceError('fixture', "Agent ids are unique and contain no '#'.");
    const bytes = characterBytes(a, this.named);
    const samples = a['samples'];
    const random = Array.isArray(samples)
      ? new ScriptedRandom(samples as number[], () => new ConformanceError('random-exhausted', 'The script drew more random samples than the fixture supplies.'))
      : undefined;
    const idleValue = a['idle'];
    const idle = idleValue === true ? { enabled: true }
      : isObj(idleValue)
        ? { enabled: true, firstDelayMs: int(idleValue, 'firstDelayMs', 4000), intervalMs: int(idleValue, 'intervalMs', 4000), playsBeforeNextLevel: int(idleValue, 'plays', 10) }
        : { enabled: false };
    const options: Omit<AgentOptions, 'clock'> = {
      ...this.options(id), seed: int(a, 'seed', 0), ...(random ? { random } : {}), idle,
      visibility: flag(a, 'visible', true) ? 'visible' : 'hidden', position: { x: int(a, 'x', 0), y: int(a, 'y', 0) },
      soundEffects: flag(a, 'soundEffects', true), speech: flag(a, 'speechProvider') ? new RunSpeechProvider(this) : null,
      voiceId: textOrNull(a, 'voice'), speechEnabled: flagOrNull(a, 'speechEnabled'), movement: { speed: int(a, 'speed', 400) },
    };
    const agent = this.agentHost.create(CharacterSource.fromBytes(bytes, id), options);
    const balloon = flagOrNull(a, 'balloon');
    if (balloon !== null) agent.balloonEnabled = balloon;
    return { id, agent, requests: new Map(), images: {}, shown: null, unloaded: false };
  }

  /** The defaults of §6.1 with recording outputs. */
  private options(id: string): Omit<AgentOptions, 'clock'> {
    return {
      name: id, idle: { enabled: false },
      audio: () => new RecordingOutput(this, id, 'effects'), speechAudio: () => new RecordingOutput(this, id, 'speech'),
    };
  }

  /** A character the script loads: §6.1 defaults (the script host makes it start hidden), named by its id or `id#n`. */
  private characterOptions(id: string): Omit<AgentOptions, 'clock'> {
    const n = (this.loadNumbers.get(id) ?? 0) + 1;
    this.loadNumbers.set(id, n);
    this.loadingName = n === 1 ? id : `${id}#${n}`;
    return this.options(this.loadingName);
  }

  private slotOfAgent(agent: CharacterAgent): Slot | undefined {
    return this.slots.find((s) => s.agent === agent);
  }

  private agentName(agent: CharacterAgent | undefined): string {
    const slot = agent ? this.slotOfAgent(agent) : undefined;
    if (!slot) throw new ConformanceError('runner', 'An agent without a slot.');
    return slot.id;
  }

  private slotOf(id: string): Slot {
    const slot = this.slots.find((s) => s.id === id);
    if (!slot) throw new ConformanceError('fixture', 'Unknown agent: ' + id);
    return slot;
  }

  private defaultSlot(step: Obj): Slot {
    const id = textOrNull(step, 'agent') ?? this.slots[0]?.id;
    if (id === undefined) throw new ConformanceError('fixture', 'The fixture has no agent.');
    return this.slotOf(id);
  }

  // ---------------------------------------------------------------- bindings (CF §13.5)
  private get bindings(): Obj {
    const b = this.input['bindings'];
    return isObj(b) ? b : {};
  }

  private buildHostObjects(): void {
    for (const spec of listOrEmpty(this.bindings, 'hostObjects')) {
      if (!isObj(spec)) throw new ConformanceError('fixture', 'A host object is an object.');
      const name = text(spec, 'name');
      const description = interfaceDescription(spec['interface']);
      const target = new ScriptHostObject(description);
      const behavior = isObj(spec['behavior']) ? spec['behavior'] : {};
      const properties = isObj(spec['properties']) ? spec['properties'] : {};
      for (const member of description.members) {
        if (member.kind === 'property') {
          if (!(member.name in properties)) throw new ConformanceError('fixture', `Property ${member.name} has no initial value.`);
          let value: ScriptValue = fromTyped(properties[member.name]);
          target.property(member.name, () => value, member.isWritable ? (v) => (value = v) : undefined);
          continue;
        }
        const b = behavior[member.name];
        if (!isObj(b)) {
          if (member.isOptional) continue;
          throw new ConformanceError('fixture', `Required member ${member.name} has no behavior.`);
        }
        const result = b['result'] === undefined || b['result'] === null ? null : fromTyped(b['result']);
        target.method(member.name, (call) => {
          this.hostCalls.set(call.number, call);
          if (flag(b, 'defer')) return;
          const error = b['error'];
          if (isObj(error)) {
            call.fail(typeof error['number'] === 'number' ? error['number'] : undefined);
            return;
          }
          call.complete(result);
        });
      }
      this.hostObjects.push({ name, object: target });
    }
  }

  private createBindings(): ScriptBindings {
    const bindings = new ScriptBindings({
      resolver: { characters: (id) => this.resolveCharacter(id), resources: (id) => this.resolveResource(id) },
    });
    const characters = this.bindings['characters'];
    if (isObj(characters)) {
      for (const name of Object.keys(characters).sort()) {
        const agent = characters[name];
        if (typeof agent !== 'string') throw new ConformanceError('fixture', 'A character binding names an agent id.');
        bindings.bindCharacter(name, this.slotOf(agent).agent);
      }
    }
    for (const { name, object } of this.hostObjects) bindings.bindHostObject(name, object);
    return bindings;
  }

  private resolveCharacter(id: string): CharacterSource | null {
    const loadable = this.bindings['loadable'];
    const entry = isObj(loadable) ? loadable[id] : undefined;
    if (!isObj(entry)) return null;
    let bytes: Uint8Array;
    try {
      bytes = characterBytes(entry, this.named);
    } catch (e) {
      this.record(e);
      return null;
    }
    try {
      return CharacterSource.fromBytes(bytes, id);
    } catch (e) {
      if (e instanceof CharacterRuntimeError) return null;
      this.record(e);
      return null;
    }
  }

  private resolveResource(id: string): ScriptResource | null {
    for (const r of listOrEmpty(this.input, 'resources')) {
      if (!isObj(r) || r['id'] !== id) continue;
      try {
        const type = text(r, 'type');
        const bytes = 'base64' in r ? base64(text(r, 'base64')) : this.named(text(r, 'input'));
        const sha = textOrNull(r, 'inputSha256');
        if (sha !== null && sha256(bytes) !== sha) throw new ConformanceError('input-hash', `Resource '${id}' does not have the SHA-256 the fixture names.`);
        if (!RESOURCE_TYPES.includes(type)) throw new ConformanceError('fixture', 'Not a media type of CharacterPack.md §8: ' + type);
        const duration = r['durationMs'];
        return new ScriptResource({
          id, mediaType: type, language: textOrNull(r, 'language'), durationMs: typeof duration === 'number' ? duration : null,
          // The provider applies the content check of CP §8 at first use (CF §13.5).
          read: () => {
            const problem = checkContent(type, bytes);
            if (problem !== null) throw new ScriptResourceError(problem);
            return bytes;
          },
        });
      } catch (e) {
        this.record(e);
        return null;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- steps
  private instanceOf(step: Obj): ScriptHostInstance {
    const key = textOrNull(step, 'instance') ?? '';
    if (this.multi && key.length === 0) throw new ConformanceError('fixture', 'Fixtures with several instances name the instance of every script step.');
    const instance = this.instances.get(key);
    if (!instance) throw new ConformanceError('fixture', 'Unknown instance: ' + key);
    return instance;
  }

  private step(index: number, step: Obj): void {
    const op = text(step, 'op');
    try {
      switch (op) {
        case 'scriptCreate': this.create(index, step); return;
        case 'scriptRun': this.runEntry(index, step); return;
        case 'scriptCancel': {
          const id = int(step, 'execution');
          const execution = this.executions.get(id);
          if (!execution) throw new ConformanceError('fixture', `Execution ${id} does not exist.`);
          this.calls.push({ step: index, op, result: execution.cancel() });
          return;
        }
        case 'scriptDispose': this.instanceOf(step).dispose(); return;
        case 'reportClick': this.instanceOf(step).reportClick(this.defaultSlot(step).agent); return;
        case 'reportDoubleClick': this.instanceOf(step).reportDoubleClick(this.defaultSlot(step).agent); return;
        case 'hostEvent': {
          const name = text(step, 'object');
          const target = this.hostObjects.find((h) => h.name === name);
          if (!target) throw new ConformanceError('fixture', 'Unknown host object.');
          target.object.raiseEvent(text(step, 'event'), listOrEmpty(step, 'arguments').map(fromTyped));
          return;
        }
        case 'hostCallComplete': {
          const number = int(step, 'call');
          const call = this.hostCalls.get(number);
          if (!call) throw new ConformanceError('fixture', `Host call ${number} was not made.`);
          const error = step['error'];
          if (isObj(error)) call.fail(typeof error['number'] === 'number' ? error['number'] : undefined);
          else call.complete(step['result'] === undefined || step['result'] === null ? null : fromTyped(step['result']));
          return;
        }
        case 'advance': this.advance(int(step, 'target')); return;
        case 'debugBreakpoints': this.instanceOf(step).setBreakpoints(list(step, 'statements').map((s) => s as number)); return;
        case 'debugResume': this.instanceOf(step).resume(); return;
        case 'debugSuspend': this.instanceOf(step).suspend(); return;
        case 'debugCancelSuspend': this.calls.push({ step: index, op, result: this.instanceOf(step).cancelSuspend() }); return;
        case 'debugInspect':
          this.inspections.push(recordInspection(index, this.instanceOf(step), step, (agent) => this.agentName(agent)));
          return;
        case 'debugStep': {
          const instance = this.instanceOf(step);
          switch (text(step, 'mode')) {
            case 'into': instance.stepInto(); break;
            case 'over': instance.stepOver(); break;
            case 'out': instance.stepOut(); break;
            default: throw new ConformanceError('fixture', 'debugStep mode is into, over or out.');
          }
          return;
        }
        case 'advanceRuntime': case 'run': case 'runUntilIdle': case 'runDue':
          throw new ConformanceError('fixture', 'Only the script steps move the clock in script-run (CF §13.5).');
      }
      this.runtimeStep(index, op, step);
    } catch (e) {
      // Misuse throws (CS §10.1, RT §4.2); a fixture may contain such a call on purpose: it is recorded, not hidden.
      if (e instanceof ScriptHostMisuseError && e.kind !== 'invalid-operation') this.calls.push({ step: index, op, throws: e.kind });
      else if (e instanceof InvalidArgumentError || e instanceof RangeError) this.calls.push({ step: index, op, throws: 'invalid-argument' });
      else if (e instanceof DisposedError) this.calls.push({ step: index, op, throws: 'disposed' });
      else throw e;
    }
  }

  private create(index: number, step: Obj): void {
    const key = textOrNull(step, 'instance') ?? '';
    if (this.instances.has(key)) throw new ConformanceError('fixture', 'The instance exists already.');
    const limits = limitsOf(step);
    // statementsPerAdvance sets the script host's per-advance budget (CF §13.1), not an instance limit
    const members = step['limits'];
    if (isObj(members) && 'statementsPerAdvance' in members) this.scriptHost.setAdvanceBudget(advanceBudget(step));
    const options: ScriptInstanceOptions = { seed: int(step, 'seed', 0), limits };
    let result: ScriptCreateResult;
    if (this.createInstance) result = this.createInstance(this.scriptHost, this.createBindings(), options);
    else {
      const parsed = CharacterScript.parse(source(this.input), limits ?? undefined);
      if (!parsed.tree || !parsed.success) {
        const codes = [...new Set(parsed.diagnostics.filter((d) => d.isError).map((d) => d.code))].sort();
        this.calls.push({ step: index, op: 'scriptCreate', refused: codes });
        return;
      }
      result = this.scriptHost.createInstance(parsed.tree, this.createBindings(), options);
    }
    const instance = result.instance;
    if (!instance) {
      this.calls.push({ step: index, op: 'scriptCreate', refused: [...result.refusals] });
      return;
    }
    this.instances.set(key, instance);
    instance.onScriptEvent = (e) => this.recordScript(key, e);
  }

  private runEntry(index: number, step: Obj): void {
    const instance = this.instanceOf(step);
    const entry = textOrNull(step, 'entry') ?? 'Main';
    const args = entryArguments(step['arguments']);
    const result = instance.run(entry, args.positional ?? null, args.named ?? null);
    if (result.execution) this.executions.set(result.execution.id, result.execution);
    else this.calls.push({ step: index, op: 'scriptRun', refused: [...result.refusals] });
  }

  /** An `advance` step in this run's variant (§13.6). */
  private advance(target: number): void {
    const size = this.variant === 'step10' ? 10 : this.variant === 'step70' ? 70 : 0;
    const start = this.scriptHost.processedTime;
    if (size === 0 || target < start) {
      this.advanceUntilReached(target);
      return;
    }
    for (let k = 1; ; k++) {
      const next = Math.min(start + k * size, target);
      this.advanceUntilReached(next);
      if (next >= target) return;
    }
  }

  /** One `advance` of CF §13.5: repeated until `reachedTarget` (CS §9.3 *Partial advance*), or once while the debugger suspends an instance. */
  private advanceUntilReached(target: number): void {
    while (!this.scriptHost.advance(target).reachedTarget && !this.scriptHost.isSuspended) {
      if (this.runnerError !== null) throw this.runnerError;
    }
  }

  private runtimeStep(index: number, op: string, step: Obj): void {
    const slot = this.defaultSlot(step), agent = slot.agent;
    const track = (r: AgentRequest) => slot.requests.set(r.id, r);
    switch (op) {
      case 'play': track(agent.play(text(step, 'animation'), { interrupt: flag(step, 'interrupt') })); break;
      case 'playState': track(agent.playState(text(step, 'state'), { interrupt: flag(step, 'interrupt') })); break;
      case 'show': track(agent.show({ fast: flag(step, 'fast') })); break;
      case 'hide': track(agent.hide({ fast: flag(step, 'fast') })); break;
      case 'moveTo': {
        const speed = step['speed'];
        track(agent.moveTo(int(step, 'x'), int(step, 'y'), typeof speed === 'number' ? { speed } : {}));
        break;
      }
      case 'gestureAt': track(agent.gestureAt(int(step, 'x'), int(step, 'y'))); break;
      case 'think': track(agent.think(text(step, 'text'), { interrupt: flag(step, 'interrupt') })); break;
      case 'speak': {
        const balloon = flagOrNull(step, 'balloon');
        track(agent.speak(text(step, 'text'), { ...(balloon !== null ? { balloon } : {}), interrupt: flag(step, 'interrupt') }));
        break;
      }
      case 'timedWait': track(agent.wait(int(step, 'ms'), { interrupt: flag(step, 'interrupt') })); break;
      case 'cancel': {
        const id = int(step, 'request');
        const request = slot.requests.get(id);
        if (!request) throw new ConformanceError('fixture', `Request #${id} of ${slot.id} does not exist.`);
        this.calls.push({ step: index, op, result: request.cancel() });
        break;
      }
      case 'stopAll': this.calls.push({ step: index, op, result: agent.stopAll(textOrNull(step, 'kinds') === 'all' ? 'all' : undefined) }); break;
      case 'pause': agent.pause(); break;
      case 'resume': agent.resume(); break;
      case 'reset': agent.reset(); break;
      case 'setPosition': agent.setPosition(int(step, 'x'), int(step, 'y')); break;
      case 'dismissBalloon': agent.dismissBalloon(); break;
      case 'set': {
        const idle = flagOrNull(step, 'idle'), effects = flagOrNull(step, 'soundEffects'), balloon = flagOrNull(step, 'balloon');
        if (idle !== null) agent.idleEnabled = idle;
        if (effects !== null) agent.soundEffects = effects;
        if (balloon !== null) agent.balloonEnabled = balloon;
        break;
      }
      case 'unload':
        this.agentHost.unload(agent);
        slot.unloaded = true;
        break;
      default: throw new ConformanceError('fixture', 'Unknown script-run operation: ' + op);
    }
  }

  // ---------------------------------------------------------------- observation
  /** After every `AgentHost.advance` of the script host: the runtime events and a frame sample per agent (§6.2). */
  private tick(batch: readonly AgentEvent[]): void {
    this.recordEvents(batch);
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

  /** The runtime events of one delivery (a step, or a delivery at T between steps) in delivery order. */
  private recordEvents(batch: readonly AgentEvent[]): void {
    for (const e of batch) {
      const slot = this.slots.find((s) => s.agent.id === e.agentId);
      if (slot) this.events.push(describeEvent(e, slot.id));
    }
  }

  /** The canonical script event of CS §16.4 / CF §13.5. */
  private recordScript(instance: string, e: ScriptEvent): void {
    if (e.type === 'script-statement') return;
    const x = e.execution;
    if (x && !this.executions.has(x.id)) this.executions.set(x.id, x);
    if (e.type === 'script-submitted' && e.agent && e.request) this.slotOfAgent(e.agent)?.requests.set(e.request.id, e.request);
    const o: Obj = { t: milli(e.timeMs), type: e.type };
    const values = (v: readonly ScriptValue[] | undefined): Value => (v ?? []).map(toTyped);
    const optional = <T extends Value>(v: T | null | undefined): Value => (v === undefined ? null : v);
    const execution = (): Value => (x ? x.id : null);
    const sourceOf = (): Value => (e.source?.agent ? this.agentName(e.source.agent) : optional(e.source?.binding));
    const stack = (): Value => (e.callStack ?? []).map((f) => ({ procedure: f.procedure, statement: f.statement }));
    switch (e.type) {
      case 'script-started': o['execution'] = execution(); o['entry'] = optional(e.entry); o['arguments'] = values(e.arguments); break;
      case 'script-submitted':
        o['execution'] = execution(); o['statement'] = optional(e.statement); o['agent'] = this.agentName(e.agent); o['request'] = e.request!.id;
        break;
      case 'script-request-ended':
        o['execution'] = execution(); o['agent'] = this.agentName(e.agent); o['request'] = e.request!.id; o['status'] = optional(e.status);
        o['code'] = optional(e.code);
        break;
      case 'script-host-call':
        o['execution'] = execution(); o['statement'] = optional(e.statement); o['call'] = optional(e.call); o['object'] = optional(e.object);
        o['member'] = optional(e.member); o['arguments'] = values(e.arguments);
        break;
      case 'script-host-result':
        o['call'] = optional(e.call);
        if (e.errorNumber !== null && e.errorNumber !== undefined) o['error'] = { number: e.errorNumber };
        else o['result'] = e.result ? toTyped(e.result) : null;
        break;
      case 'script-raised': o['execution'] = execution(); o['event'] = optional(e.event); o['arguments'] = values(e.arguments); break;
      case 'script-event-queued': case 'script-event-dropped':
        o['event'] = optional(e.event); o['source'] = sourceOf(); o['arguments'] = values(e.arguments);
        break;
      case 'script-event-taken':
        o['event'] = optional(e.event); o['source'] = sourceOf(); o['arguments'] = values(e.arguments); o['execution'] = execution();
        o['by'] = optional(e.by);
        if (e.by === 'wait-for') o['statement'] = optional(e.statement);
        break;
      case 'script-event-removed':
        o['event'] = optional(e.event); o['source'] = sourceOf(); o['arguments'] = values(e.arguments); o['by'] = optional(e.by);
        break;
      case 'script-error':
        o['execution'] = execution(); o['branch'] = [...(e.branch ?? [])]; o['statement'] = optional(e.statement);
        o['number'] = optional(e.error?.number); o['source'] = optional(e.error?.source); o['handled'] = optional(e.handled); o['callStack'] = stack();
        break;
      case 'script-paused':
        o['execution'] = execution(); o['branch'] = [...(e.branch ?? [])]; o['statement'] = optional(e.statement); o['reason'] = optional(e.reason);
        o['callStack'] = stack();
        break;
      case 'script-ended':
        o['execution'] = execution(); o['status'] = optional(e.status);
        o['error'] = e.error ? { number: e.error.number, statement: e.error.statement } : null;
        break;
      default: throw new ConformanceError('runner', 'Unknown script event ' + String((e as ScriptEvent).type));
    }
    if (this.multi) o['instance'] = instance;
    this.script.push(o);
  }

  private execution(x: ScriptHostExecution): Value {
    const e = x.error;
    const o: Obj = { execution: x.id, entry: x.entry, status: x.state, error: e ? { number: e.number, statement: e.statement } : null };
    if (this.multi) {
      for (const [key, instance] of this.instances) if (instance === x.instance) o['instance'] = key;
    }
    return o;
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

  /** @internal */
  recordAudio(agent: string, channel: string, op: string, clip: WaveAudio | null, offsetMs: number): void {
    this.guard(() => {
      this.audio.push(clip === null
        ? { t: milli(this.clock.nowMs), agent, channel, op }
        : { t: milli(this.clock.nowMs), agent, channel, op, pcm16: pcmHash(clip), duration: milli(clip.durationMs), offset: milli(offsetMs) });
    }, undefined);
  }

  /** @internal */
  recordEncoded(agent: string, sent: EncodedAudio, offsetMs: number): void {
    this.guard(() => {
      this.audio.push({
        t: milli(this.clock.nowMs), agent, channel: 'speech', op: 'play', encoded: sha256(sent.data), type: sent.mediaType,
        duration: milli(sent.durationMs), offset: milli(offsetMs),
      });
    }, undefined);
  }

  /** @internal A runner error raised by a platform service of the fixture. */
  fail(error: ConformanceError): void {
    this.record(error);
  }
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

/** A recording output (CF §6.2 `audio`): clips started, encoded speech sent (played for its declared duration), and stops that cut sound still playing. */
class RecordingOutput implements EncodedAudioOutput {
  private soundingUntil = -1;
  constructor(private readonly session: ScriptRunSession, private readonly agent: string, private readonly channel: string) {}
  playEncoded(audio: EncodedAudio, offsetMs: number): void {
    this.session.recordEncoded(this.agent, audio, offsetMs);
    this.soundingUntil = this.session.nowMs + audio.durationMs - offsetMs;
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

/** The speech provider of `script-run` agents (CF §6.1 `speechProvider`): a script-run fixture has no `speech` objects, so a synthesis is a fixture error. */
class RunSpeechProvider implements SpeechProvider {
  readonly name = 'Conformance';
  constructor(private readonly session: ScriptRunSession) {}
  getVoices(): readonly SpeechVoice[] {
    return [ENGLISH, CZECH];
  }
  synthesize(): SpeechAudio {
    this.session.fail(new ConformanceError('fixture', "A Speak step of an agent with a speech provider needs a 'speech' object."));
    throw new Error('no speech object');
  }
}
