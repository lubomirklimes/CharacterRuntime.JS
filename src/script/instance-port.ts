// Translated from CharacterRuntime.NET (MIT).

import { CharacterStyle, DisposedError, InvalidArgumentError, WaveAudio } from '../acs/index.js';
import {
  CharacterAgent, EncodedAudio, STOP_ALL_DEFAULT_KINDS, type AgentOptions, type AgentRequest, type CharacterSource, type SpeakOptions,
} from '../core/index.js';
import type { EventSymbol, ObjectMember } from '../basic/binding/index.js';
import { ScriptErrors, ScriptRuntimeError, ScriptScalarType, ScriptValue } from '../basic/values/index.js';
import {
  ScriptOperation, type ScriptArgument, type ScriptCallContext, type ScriptEngineHost, type ScriptObject,
  type ScriptErrorInfo, type ScriptExecution, type ScriptFiber, type ScriptInstance, type ScriptObservation, type ScriptStackEntry,
} from '../basic/execution/index.js';
import { CharacterHandle, HostObjectHandle, ResourceHandle, type RequestRecord } from './handles.js';
import { ScriptHostCallError, ScriptHostFault, ScriptHostMisuseError } from './script-host-errors.js';
import { HostValues, ScriptHostCall, type ScriptHostObject } from './script-host-object.js';
import type { ScriptHost } from './script-host.js';
import type { ScriptHostInstance } from './script-host-instance.js';
import {
  ScriptExecutionError, type ScriptBindings, type ScriptCallFrame, type ScriptEvent, type ScriptEventSource, type ScriptExecutionState,
  type ScriptResource,
} from './script-host-types.js';

function runtimeError(number: number, source?: string): ScriptRuntimeError {
  return new ScriptRuntimeError(number, undefined, source);
}

/** @internal Maps an engine error to the public error type. */
export function mapError(e: ScriptErrorInfo): ScriptExecutionError {
  return new ScriptExecutionError(e.number, e.description, e.source, e.statement < 0 ? null : e.statement, [...e.branch], e.callStack.map(mapFrame));
}

/** @internal */
export function mapFrame(s: ScriptStackEntry): ScriptCallFrame {
  return { procedure: s.procedure, statement: s.statement < 0 ? null : s.statement };
}

/**
 * A map that enumerates like a .NET `Dictionary`: insertion order, where an added key takes the slot most recently freed by a removal.
 * Used where enumeration order is observable (the order in which an ending instance unloads its characters).
 */
class SlotOrderedMap<V> {
  private readonly entries: ({ key: string; value: V } | null)[] = [];
  private readonly free: number[] = [];
  private readonly index = new Map<string, number>();
  get size(): number {
    return this.index.size;
  }
  get(key: string): V | undefined {
    const i = this.index.get(key);
    return i === undefined ? undefined : this.entries[i]?.value;
  }
  set(key: string, value: V): void {
    const existing = this.index.get(key);
    if (existing !== undefined) {
      this.entries[existing] = { key, value };
      return;
    }
    const f = this.free.pop();
    const i = f ?? this.entries.length;
    this.entries[i] = { key, value };
    this.index.set(key, i);
  }
  delete(key: string): void {
    const i = this.index.get(key);
    if (i === undefined) return;
    this.index.delete(key);
    this.entries[i] = null;
    this.free.push(i);
  }
  values(): V[] {
    return this.entries.filter((e): e is { key: string; value: V } => e !== null).map((e) => e.value);
  }
}

/**
 * @internal The object binding port of one instance (CharacterScript.md §14): the CharacterRuntime adapter (characters, §8), the resource
 * provider (§10.3) and the host capability adapter (host objects, §10.2). Every method runs synchronously inside a statement at the
 * script host's processed time T. Run-time failures are `ScriptRuntimeError`s with `Err.Source`. The adapter maps script calls onto the
 * existing runtime API (`CharacterAgent` requests and properties, `AgentHost` agents); it never schedules anything itself.
 */
export class InstancePort implements ScriptEngineHost {
  /** The longest `Speak`/`Think` text in UTF-16 code units (the runtime's limit, RT §19; §8.3). */
  static readonly maxTextLength = 4096;

  private readonly characters = new Map<CharacterAgent, CharacterHandle>();
  private readonly loaded = new SlotOrderedMap<CharacterHandle>();
  private readonly loads = new Map<string, number>();
  private readonly resources = new Map<string, ResourceHandle>();
  private readonly hostObjects = new Map<string, HostObjectHandle>();
  private readonly boundTargets: ScriptHostObject[] = [];

  constructor(readonly instance: ScriptHostInstance, readonly bindings: ScriptBindings) {}

  private get host(): ScriptHost {
    return this.instance.scriptHost;
  }
  get now(): number {
    return this.host.processedTime;
  }
  /** The instance's string limit in scalar values (§17): longer host strings are refused. */
  get maxStringLength(): number {
    return this.instance.engine.limits.maxStringLength;
  }
  nextExecutionId(): number {
    return this.host.nextExecutionId();
  }

  // ---- bindings

  bindHostObjects(): void {
    // one handle per object identity: an object bound under two names is one object for leases, events and Err.Source (the first binding
    // name in binding order)
    const byTarget = new Map<ScriptHostObject, HostObjectHandle>();
    for (const { name, object } of this.bindings.hostObjects) {
      let handle = byTarget.get(object);
      if (!handle) {
        handle = new HostObjectHandle(name, object);
        byTarget.set(object, handle);
        object.bind(this.instance, handle, this.instance.input, this.maxStringLength);
        this.boundTargets.push(object);
      }
      this.hostObjects.set(name, handle);
    }
  }

  unbindHostObjects(): void {
    for (const target of this.boundTargets) target.unbind(this.instance);
    this.boundTargets.length = 0;
  }

  /** The instance's handle of an agent (host-bound or script-owned and loaded), or null. */
  handleOf(agent: CharacterAgent): CharacterHandle | null {
    const h = this.characters.get(agent);
    return h && !h.unloaded ? h : null;
  }

  // ---- observations (§16.4)

  observe(observation: ScriptObservation): void {
    this.host.poll();
    const t = this.host.processedTime;
    const instance = this.instance;
    let e: ScriptEvent;
    switch (observation.kind) {
      case 'started':
        e = { type: 'script-started', timeMs: t, instance, execution: instance.wrap(observation.execution), entry: observation.entry, arguments: observation.arguments };
        break;
      case 'statement':
        e = { type: 'script-statement', timeMs: t, instance, execution: instance.wrap(observation.execution), statement: observation.statement, branch: observation.branch };
        break;
      case 'raised':
        e = { type: 'script-raised', timeMs: t, instance, execution: instance.wrap(observation.execution), event: observation.event, arguments: observation.arguments };
        break;
      case 'eventQueued':
        e = {
          type: observation.dropped ? 'script-event-dropped' : 'script-event-queued', timeMs: t, instance, event: observation.event,
          source: InstancePort.source(observation.source), arguments: observation.arguments,
        };
        break;
      case 'eventTaken':
        e = {
          type: 'script-event-taken', timeMs: t, instance, event: observation.event, source: InstancePort.source(observation.source),
          arguments: observation.arguments, execution: instance.wrap(observation.execution), by: observation.byHandler ? 'handler' : 'wait-for',
          statement: observation.byHandler ? null : observation.statement,
        };
        break;
      case 'eventRemoved':
        e = {
          type: 'script-event-removed', timeMs: t, instance, event: observation.event, source: InstancePort.source(observation.source),
          arguments: observation.arguments, by: observation.byEnd ? 'end' : 'rebinding',
        };
        break;
      case 'error': {
        const error = observation.error;
        e = {
          type: 'script-error', timeMs: t, instance, execution: instance.wrap(observation.execution), error: mapError(error),
          statement: error.statement < 0 ? null : error.statement, branch: error.branch, handled: observation.handled,
          callStack: error.callStack.map(mapFrame),
        };
        break;
      }
      case 'paused':
        e = {
          type: 'script-paused', timeMs: t, instance, execution: instance.wrap(observation.execution), branch: observation.branch,
          statement: observation.statement, reason: observation.reason, callStack: observation.callStack.map(mapFrame),
        };
        break;
      case 'ended': {
        const wrapped = instance.wrap(observation.execution);
        e = {
          type: 'script-ended', timeMs: t, instance, execution: wrapped, status: observation.status as ScriptExecutionState,
          error: observation.error ? mapError(observation.error) : null,
        };
        // The execution's completion is set before listeners hear script-ended.
        wrapped.finished();
        break;
      }
    }
    instance.emit(e);
  }

  private static source(source: ScriptObject): ScriptEventSource {
    if (source instanceof CharacterHandle) return { agent: source.agent, binding: null };
    return { agent: null, binding: source.sourceName };
  }

  // ---- characters (§8.1, §8.2)

  private isOnHost(agent: CharacterAgent): boolean {
    return this.host.agentHost.agents.includes(agent);
  }

  hostCharacter(_context: ScriptCallContext, name: string): ScriptObject {
    const agent = this.bindings.character(name);
    if (!agent || !this.isOnHost(agent)) throw runtimeError(ScriptErrors.characterUnavailable, name);
    const existing = this.characters.get(agent);
    if (existing) return existing;
    const handle = new CharacterHandle(agent, name, true);
    this.characters.set(agent, handle);
    return handle;
  }

  /**
   * `LoadCharacter(id)` (§8.1): the same handle while loaded; a new agent from the resolver, hidden at (0, 0); error 1031 when the
   * resolver does not have it or it cannot be loaded; 1050 when the instance already holds the limit of script-owned characters (counted
   * while loaded).
   */
  loadCharacter(context: ScriptCallContext, id: string): ScriptObject {
    const existing = this.loaded.get(id);
    if (existing) return existing;
    if (this.loaded.size >= this.instance.engine.limits.maxCharactersPerInstance) throw runtimeError(ScriptErrors.limitExceeded, id);
    let source: CharacterSource | null | undefined = null;
    try {
      source = this.bindings.resolver?.characters?.(id) ?? null;
    } catch (error) {
      if (error instanceof ScriptHostMisuseError) throw error;
      source = null;
    }
    if (!source) throw runtimeError(ScriptErrors.characterUnavailable, id);
    const options: AgentOptions = this.host.characterOptions?.(id) ?? {};
    // the resolver or the options callback cancelled the execution or disposed the instance or the host (§9.6, §9.7): no character is
    // loaded for it (it would outlive the instance's unloading)
    context.branch.throwIfCancelled();
    let agent: CharacterAgent;
    try {
      agent = this.host.agentHost.add(new CharacterAgent(source, {
        ...options, clock: this.host.agentHost.clock, visibility: 'hidden', position: { x: 0, y: 0 }, name: id,
      }));
    } catch (error) {
      if (error instanceof ScriptHostMisuseError) throw error;
      throw runtimeError(ScriptErrors.characterUnavailable, id);
    }
    const handle = new CharacterHandle(agent, id, false);
    this.characters.set(agent, handle);
    this.loaded.set(id, handle);
    this.loads.set(id, (this.loads.get(id) ?? 0) + 1);
    this.host.characterLoaded({ instance: this.instance, id, agent });
    return handle;
  }

  /** How many times the instance has loaded `id` (1 for the first load). */
  loadNumber(id: string): number {
    return this.loads.get(id) ?? 0;
  }

  /**
   * `Unload` (§8.2): error 5 for a host-bound character; otherwise the instance's requests of the character are cancelled (without error
   * in the unloading execution, 1020 in others) and the agent is removed from the agent host.
   */
  unload(context: ScriptCallContext, character: ScriptObject): void {
    const handle = this.character(character);
    if (handle.hostBound) throw runtimeError(ScriptErrors.invalidProcedureCall, handle.sourceName);
    const host = this.host;
    const mine = host.liveRequests.filter((r) => r.instance === this.instance && r.character === handle);
    for (const r of mine) if (!r.request.isTerminal && r.execution.engine === context.execution) r.ownCancel = true;
    for (const r of mine) r.request.cancel();
    host.afterRuntimeCall();
    this.unloadOwned(handle);
  }

  private unloadOwned(handle: CharacterHandle): void {
    handle.unloaded = true;
    this.loaded.delete(handle.sourceName);
    this.characters.delete(handle.agent);
    this.host.agentHost.unload(handle.agent);
    this.host.afterRuntimeCall();
    this.host.characterUnloaded({ instance: this.instance, id: handle.sourceName, agent: handle.agent });
  }

  /** The character of a handle; error 1031 once it is unloaded (by the script or, for a host-bound one, by the host). */
  private character(target: ScriptObject): CharacterHandle {
    if (!(target instanceof CharacterHandle)) throw new ScriptHostFault('A character member was called on another object.');
    if (target.unloaded || !this.isOnHost(target.agent)) throw runtimeError(ScriptErrors.characterUnavailable, target.sourceName);
    return target;
  }

  // ---- resources (§10.3)

  loadResource(_context: ScriptCallContext, id: string): ScriptObject {
    const existing = this.resources.get(id);
    if (existing) return existing;
    const handle = new ResourceHandle(this.resolve(id));
    this.resources.set(id, handle);
    return handle;
  }

  private resolve(id: string): ScriptResource {
    let resource: ScriptResource | null | undefined = null;
    try {
      resource = this.bindings.resolver?.resources?.(id) ?? null;
    } catch (error) {
      if (error instanceof ScriptHostMisuseError) throw error;
      resource = null;
    }
    if (!resource) throw runtimeError(ScriptErrors.resourceNotFound, id);
    return resource;
  }

  /**
   * `LoadResString(id)`: the UTF-8 text of a `text/plain` or `text/markdown` resource (a leading byte-order mark is not part of the text);
   * 1040, 1041, 1042 (the length limit, error 14, is the engine's).
   */
  loadResString(_context: ScriptCallContext, id: string): string {
    const resource = this.resources.get(id)?.resource ?? this.resolve(id);
    if (!resource.isType('text/plain') && !resource.isType('text/markdown')) throw runtimeError(ScriptErrors.resourceTypeMismatch, id);
    let bytes = InstancePort.bytes(resource);
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3);
    const text = strictUtf8(bytes);
    if (text === null) throw runtimeError(ScriptErrors.resourceInvalid, id);
    return text;
  }

  /** The resource's bytes: any error of the read function is error 1042, except SDK misuse. */
  static bytes(resource: ScriptResource): Uint8Array {
    try {
      return resource.readBytes();
    } catch (error) {
      if (error instanceof ScriptHostMisuseError) throw error;
      throw runtimeError(ScriptErrors.resourceInvalid, resource.id);
    }
  }

  // ---- host objects (§10.2)

  hostObject(_context: ScriptCallContext, name: string, _interfaceName: string): ScriptObject {
    const handle = this.hostObjects.get(name);
    if (!handle) throw runtimeError(ScriptErrors.characterUnavailable, name);
    return handle;
  }

  // ---- properties

  getProperty(_context: ScriptCallContext, target: ScriptObject, member: ObjectMember): ScriptValue {
    if (target instanceof ResourceHandle) {
      // strings from the host longer than the instance's string limit are error 1060 (§10.1)
      const text = member.resource === 'Name' ? target.resource.id : target.resource.mediaType;
      const value = HostValues.convert(ScriptValue.string(text), ScriptScalarType.string, this.maxStringLength);
      if (!value) throw runtimeError(ScriptErrors.hostCallFailed);
      return value;
    }
    if (target instanceof HostObjectHandle) {
      const accessors = target.target.propertyOf(member.name);
      const type = member.host?.type;
      if (!accessors || type === undefined) throw runtimeError(ScriptErrors.notSupportedMember, target.sourceName);
      let value: ScriptValue | undefined;
      try {
        value = HostValues.convert(accessors.get(), type, this.maxStringLength);
      } catch (error) {
        if (error instanceof ScriptHostMisuseError) throw error;
        value = undefined;
      }
      if (!value) throw runtimeError(ScriptErrors.hostCallFailed, target.sourceName);
      return value;
    }
    const handle = this.character(target);
    const agent = handle.agent;
    // A Double property value that is not finite (e.g. Width after Scale = 1E+307) is an overflow (error 6).
    const number = (n: number): ScriptValue => {
      const v = ScriptValue.double(n);
      if (!v) throw runtimeError(ScriptErrors.overflow, handle.sourceName);
      return v;
    };
    switch (member.character) {
      case 'Name': return ScriptValue.string(handle.sourceName);
      case 'Left': return number(agent.position.x);
      case 'Top': return number(agent.position.y);
      case 'Width': return number(agent.character.width * agent.scale);
      case 'Height': return number(agent.character.height * agent.scale);
      case 'Scale': return number(agent.scale);
      case 'Visible': return ScriptValue.boolean(agent.visibility === 'showing' || agent.visibility === 'visible');
      case 'IdleEnabled': return ScriptValue.boolean(agent.idleEnabled);
      case 'SoundEffectsEnabled': return ScriptValue.boolean(agent.soundEffects);
      case 'SpeechEnabled': return ScriptValue.boolean(agent.speechEnabled ?? (agent.character.style & CharacterStyle.voiceTts) !== 0);
      case 'BalloonEnabled': return ScriptValue.boolean(agent.balloonEnabled);
      default: throw new ScriptHostFault(`${member.name} is not a character property.`);
    }
  }

  setProperty(_context: ScriptCallContext, target: ScriptObject, member: ObjectMember, value: ScriptValue): void {
    if (target instanceof HostObjectHandle) {
      const setter = target.target.propertyOf(member.name)?.set;
      if (!setter) throw runtimeError(ScriptErrors.notSupportedMember, target.sourceName);
      try {
        setter(value);
      } catch (error) {
        if (error instanceof ScriptHostMisuseError) throw error;
        throw runtimeError(ScriptErrors.hostCallFailed, target.sourceName);
      }
      return;
    }
    const handle = this.character(target);
    const agent = handle.agent;
    const number = value.numericValue ?? Number.NaN;
    const flag = value.booleanValue ?? false;
    try {
      switch (member.character) {
        case 'Left': agent.setPosition(number, agent.position.y); break;
        case 'Top': agent.setPosition(agent.position.x, number); break;
        case 'Scale':
          if (!Number.isFinite(number) || number <= 0) throw runtimeError(ScriptErrors.invalidProcedureCall, handle.sourceName);
          agent.scale = number;
          break;
        case 'IdleEnabled': agent.idleEnabled = flag; break;
        case 'SoundEffectsEnabled': agent.soundEffects = flag; break;
        case 'SpeechEnabled': agent.speechEnabled = flag; break;
        case 'BalloonEnabled': agent.balloonEnabled = flag; break;
        default: throw new ScriptHostFault(`${member.name} is not a writable character property.`);
      }
    } catch (error) {
      if (error instanceof InvalidArgumentError) throw runtimeError(ScriptErrors.invalidProcedureCall, handle.sourceName);
      if (error instanceof DisposedError) throw runtimeError(ScriptErrors.characterUnavailable, handle.sourceName);
      throw error;
    }
    this.host.afterRuntimeCall();
  }

  // ---- methods

  invoke(context: ScriptCallContext, target: ScriptObject, member: ObjectMember, args: readonly ScriptArgument[]): ScriptOperation {
    if (target instanceof HostObjectHandle) return this.callHost(context, target, member, args);
    return this.callCharacter(context, this.character(target), member, args);
  }

  private callCharacter(context: ScriptCallContext, handle: CharacterHandle, member: ObjectMember, args: readonly ScriptArgument[]): ScriptOperation {
    const agent = handle.agent;
    const source = handle.sourceName;
    const host = this.host;
    const text = (i: number): string => args[i]?.value?.stringValue ?? '';
    const flag = (i: number): boolean => args[i]?.value?.booleanValue ?? false;
    const number = (i: number): number => args[i]?.value?.numericValue ?? Number.NaN;
    const which = member.character;
    if (which === undefined) throw new ScriptHostFault(`${member.name} is not a character method.`);
    switch (which) {
      case 'Stop':
        this.asOwner(handle, context, () => agent.stopAll(STOP_ALL_DEFAULT_KINDS));
        return ScriptOperation.done();
      case 'StopAll':
        this.asOwner(handle, context, () => agent.stopAll('all'));
        return ScriptOperation.done();
      case 'DismissBalloon':
        agent.dismissBalloon();
        host.afterRuntimeCall();
        return ScriptOperation.done();
      default:
        break;
    }
    const interrupt = which === 'Play' || which === 'PlayState' || which === 'Think' ? flag(1) : which === 'Speak' ? flag(3) : false;
    if ((which === 'Speak' || which === 'Think') && text(0).length > InstancePort.maxTextLength) throw runtimeError(ScriptErrors.invalidProcedureCall, source);
    let submit: () => AgentRequest;
    switch (which) {
      case 'Show': { const fast = flag(0); submit = () => agent.show({ fast }); break; }
      case 'Hide': { const fast = flag(0); submit = () => agent.hide({ fast }); break; }
      case 'Play': { const name = text(0); submit = () => agent.play(name, { interrupt }); break; }
      case 'PlayState': { const name = text(0); submit = () => agent.playState(name, { interrupt }); break; }
      case 'Think': { const t = text(0); submit = () => agent.think(t, { interrupt }); break; }
      case 'MoveTo': {
        const x = number(0), y = number(1);
        const speed = args[2]?.value?.numericValue;
        submit = () => agent.moveTo(x, y, speed === undefined ? {} : { speed });
        break;
      }
      case 'GestureAt': { const x = number(0), y = number(1); submit = () => agent.gestureAt(x, y); break; }
      case 'Wait': {
        const ms = args[0]?.value?.exactInteger ?? -1;
        if (ms < 0 || ms > CharacterAgent.maxWaitMs) throw runtimeError(ScriptErrors.invalidProcedureCall, source);
        submit = () => agent.wait(ms);
        break;
      }
      case 'Speak': {
        const audio = args[1]?.object instanceof ResourceHandle ? args[1].object : null;
        const balloon = args[2]?.value?.booleanValue;
        submit = InstancePort.speakSubmission(agent, text(0), audio, balloon, interrupt);
        break;
      }
      default: throw new ScriptHostFault(`${member.name} is not a character method.`);
    }
    const box: { request: AgentRequest | null } = { request: null };
    if (interrupt) this.asOwner(handle, context, () => (box.request = InstancePort.submit(handle, submit)));
    else box.request = InstancePort.submit(handle, submit);
    const submitted = box.request;
    if (!submitted) throw new ScriptHostFault('No request was submitted.');

    const execution = this.instance.wrap(context.execution);
    const record = host.track(submitted, handle, this.instance, execution, context.branch, context.statement, which === 'PlayState');
    const operation = new ScriptOperation();
    record.operation = operation;
    operation.abandoned = () => {
      if (!record.request.isTerminal) {
        record.ownCancel = true;
        record.request.cancel();
      }
      host.afterRuntimeCall();
    };
    this.instance.emit({
      type: 'script-submitted', timeMs: host.processedTime, instance: this.instance, execution, statement: context.statement,
      branch: context.branch.branchPath, agent, request: submitted,
    });
    host.afterRuntimeCall();
    return operation;
  }

  /**
   * `Speak … Audio:=` (§8.3, §10.3): WAV as recorded speech (RT §16.1), MP3 as encoded audio with the declared duration (R3, RT §16.5);
   * another type is 1041, an invalid entry 1042.
   */
  private static speakSubmission(agent: CharacterAgent, text: string, audio: ResourceHandle | null, balloon: boolean | undefined, interrupt: boolean): () => AgentRequest {
    const options: SpeakOptions = balloon === undefined ? { interrupt } : { balloon, interrupt };
    if (!audio) return () => agent.speak(text, options);
    const resource = audio.resource;
    if (resource.isType('audio/wav')) {
      const bytes = InstancePort.bytes(resource);
      let wave: WaveAudio;
      try {
        wave = WaveAudio.read(bytes);
      } catch (error) {
        if (error instanceof ScriptHostMisuseError) throw error;
        throw runtimeError(ScriptErrors.resourceInvalid, resource.id);
      }
      return () => agent.speak({ text, audio: wave }, options);
    }
    if (resource.isType(EncodedAudio.mpeg)) {
      const data = InstancePort.bytes(resource);
      let encoded: EncodedAudio;
      try {
        encoded = new EncodedAudio(data, EncodedAudio.mpeg, resource.durationMs ?? -1);
      } catch {
        throw runtimeError(ScriptErrors.resourceInvalid, resource.id);
      }
      return () => agent.speak(text, encoded, options);
    }
    throw runtimeError(ScriptErrors.resourceTypeMismatch, resource.id);
  }

  private static submit(handle: CharacterHandle, submit: () => AgentRequest): AgentRequest {
    try {
      return submit();
    } catch (error) {
      if (error instanceof DisposedError) throw runtimeError(ScriptErrors.characterUnavailable, handle.sourceName);
      if (error instanceof InvalidArgumentError) throw runtimeError(ScriptErrors.invalidProcedureCall, handle.sourceName);
      throw error;
    }
  }

  /**
   * `Stop`, `StopAll` and `Interrupt:=True` act on the whole agent (§8.2, §8.3): the requests of the same execution they end continue
   * their waiters without error; those of other executions and of the host raise 1020.
   */
  private asOwner(handle: CharacterHandle, context: ScriptCallContext, action: () => void): void {
    const host = this.host;
    const mine = host.liveRequests.filter((r) => r.character.agent === handle.agent && r.execution.engine === context.execution && !r.ownCancel);
    for (const r of mine) r.ownCancel = true;
    try {
      action();
    } catch (error) {
      if (error instanceof DisposedError) throw runtimeError(ScriptErrors.characterUnavailable, handle.sourceName);
      throw error;
    } finally {
      for (const r of mine) if (!r.request.isTerminal) r.ownCancel = false;
    }
    host.afterRuntimeCall();
  }

  /**
   * A host method call (§10.2): numbered per script host, reported (`script-host-call`, then `script-host-result` when it completes),
   * completed inside the handler or later as host input; an absent optional member is error 438.
   */
  private callHost(context: ScriptCallContext, target: HostObjectHandle, member: ObjectMember, args: readonly ScriptArgument[]): ScriptOperation {
    const description = member.host;
    if (!description) throw new ScriptHostFault('A host member without a description.');
    const handler = target.target.methodOf(description.name);
    if (!handler) return ScriptOperation.error(ScriptErrors.notSupportedMember, target.sourceName);
    const values: ScriptValue[] = [];
    args.forEach((a, i) => {
      if (a.value !== undefined) {
        values.push(a.value);
        return;
      }
      const d = description.parameters[i]?.defaultValue;
      if (d === undefined) throw new ScriptHostFault('A host argument is missing.');
      values.push(d);
    });
    const host = this.host;
    const number = host.nextCallNumber();
    const execution = this.instance.wrap(context.execution);
    this.instance.emit({
      type: 'script-host-call', timeMs: host.processedTime, instance: this.instance, execution, statement: context.statement,
      branch: context.branch.branchPath, call: number, object: target.sourceName, member: description.name, arguments: values,
    });
    const call = new ScriptHostCall(this.instance.input, number, target.sourceName, description, values, this.maxStringLength);
    // a failing handler is error 1060; SDK misuse inside it propagates as misuse
    try {
      handler(call);
    } catch (error) {
      if (error instanceof ScriptHostMisuseError) throw error;
      call.handlerFailed(error instanceof ScriptHostCallError ? error.number : undefined);
    }
    const operation = new ScriptOperation();
    const binding = target.sourceName;
    if (call.endHandler((result, error) => this.complete(operation, number, binding, result, error))) {
      this.complete(operation, number, binding, call.syncResult, call.syncError);
      return operation;
    }
    operation.abandoned = () => call.abandon();
    return operation;
  }

  private complete(operation: ScriptOperation, number: number, binding: string, result: ScriptValue | undefined, error: number | undefined): void {
    if (!operation.isPending || this.instance.isDisposed) return;
    this.instance.emit({
      type: 'script-host-result', timeMs: this.host.processedTime, instance: this.instance, call: number,
      result: error === undefined ? result ?? null : null, errorNumber: error ?? null,
    });
    if (error !== undefined) operation.fail(error, binding);
    else operation.complete(result);
  }

  // ---- events and lifetime

  raiseEvent(context: ScriptCallContext, event: EventSymbol, args: readonly ScriptValue[]): void {
    this.instance.raise(this.instance.wrap(context.execution), event.name, args);
  }

  executionFinished(execution: ScriptExecution): void {
    const host = this.host;
    if (execution.status !== 'completed') host.cancelOwned(host.liveRequests.filter((r) => r.execution.engine === execution));
    this.instance.forget(execution);
  }

  branchCancelled(branch: ScriptFiber): void {
    const host = this.host;
    host.cancelOwned(host.liveRequests.filter((r) => r.branch === branch || branch.isAncestor(r.branch)));
  }

  instanceEnded(_ended: ScriptInstance): void {
    const host = this.host;
    host.cancelOwned(host.liveRequests.filter((r: RequestRecord) => r.instance === this.instance));
    for (const handle of this.loaded.values()) this.unloadOwned(handle);
  }
}

/** Strict UTF-8 decoding (no replacement): null for ill-formed input (overlong forms, surrogates, truncated sequences). */
export function strictUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
