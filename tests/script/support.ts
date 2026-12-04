// Shared test support of the hosting tests: synthetic characters (every byte made by tests/helpers/acs-builder) and a script host rig on
// a manual clock that records every agent-host step of the advance loop (CharacterScript.md §9.3), every script event and every RaiseEvent.
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { AgentHost, CharacterAgent, CharacterSource, ManualClock, type AgentOptions } from '../../src/index.js';
import { CharacterScript, ScriptInterfaceDescription } from '../../src/basic/binding/index.js';
import { ScriptScalarType, type ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHost, type ScriptAdvanceResult, type ScriptEvent, type ScriptHostExecution, type ScriptHostInstance,
  type ScriptInstanceOptions,
} from '../../src/script/index.js';
import { buildAcs, pcm16Sound, solid, type AnimationSpec, type FrameSpec } from '../helpers/acs-builder.js';
import { conformancePath } from '../helpers/inputs.js';

const frame = (extra: Partial<FrameSpec> = {}): FrameSpec => ({ ms: 100, layers: [[0, 0, 0]], ...extra });
/** A looping animation: frame 0 branches back to itself (100 %), exit path to frame 1. */
const loop = (name: string): AnimationSpec => ({ name, frames: [frame({ exit: 1, branches: [[0, 100]] }), frame()] });
const simple = (name: string, frames = 2): AnimationSpec => ({ name, frames: Array.from({ length: frames }, () => frame()) });

/**
 * The runtime-services character: Showing/Hiding, Speaking (looping), directional Moving (looping) and Gesturing states, idle levels, a
 * sound effect and a looping `Forever`. All frames are 100 ms; `Greet` has three frames.
 */
export const runtimeCharacterBytes = buildAcs({
  width: 24, height: 20,
  images: [solid(8, 6, 1), solid(4, 2, 2)],
  sounds: [pcm16Sound(250)],
  animations: [
    simple('Greet', 3), simple('Wave'), simple('Appear'), simple('Vanish'), loop('Talk'), loop('WalkLeft'), loop('WalkRight'), loop('WalkUp'),
    loop('WalkDown'), simple('PointLeft'), simple('PointRight'), simple('PointUp'), simple('PointDown'), simple('Idle1a', 1), simple('Idle1b', 1),
    simple('Idle2', 1), simple('Idle3', 1), { name: 'RestPose', frames: [frame()] }, { name: 'Chime', frames: [frame({ sound: 0 }), frame()] },
    loop('Forever'),
  ],
  states: {
    SHOWING: ['Appear'], HIDING: ['Vanish'], SPEAKING: ['Talk'], MOVINGLEFT: ['WalkLeft'], MOVINGRIGHT: ['WalkRight'], MOVINGUP: ['WalkUp'],
    MOVINGDOWN: ['WalkDown'], GESTURINGLEFT: ['PointLeft'], GESTURINGRIGHT: ['PointRight'], GESTURINGUP: ['PointUp'],
    GESTURINGDOWN: ['PointDown'], IDLINGLEVEL1: ['Idle1a', 'Idle1b'], IDLINGLEVEL2: ['Idle2'], IDLINGLEVEL3: ['Idle3'],
    GREETINGS: ['Greet', 'Wave', 'Missing'],
  },
});

export const runtimeSource = (): CharacterSource => CharacterSource.fromBytes(runtimeCharacterBytes, 'Runtime.acs');

/** A character with every animation the conformance examples play (two 100 ms frames; `Dance` loops until stopped). */
export const exampleCharacterBytes = buildAcs({
  width: 24, height: 20,
  images: [solid(8, 6, 1)],
  animations: [
    ...['Applause', 'Blink', 'Bow', 'Congratulate', 'Explain', 'Greet', 'Land', 'Laugh', 'Listen', 'RestPose', 'Sad', 'Surprised', 'Think',
      'Wave', 'Appear', 'Vanish', 'PointLeft', 'PointRight', 'PointUp', 'PointDown', 'Idle1', 'Idle2', 'Idle3'].map((n) => simple(n)),
    loop('Dance'), loop('Talk'), loop('WalkLeft'), loop('WalkRight'), loop('WalkUp'), loop('WalkDown'),
  ],
  states: {
    SHOWING: ['Appear'], HIDING: ['Vanish'], SPEAKING: ['Talk'], MOVINGLEFT: ['WalkLeft'], MOVINGRIGHT: ['WalkRight'], MOVINGUP: ['WalkUp'],
    MOVINGDOWN: ['WalkDown'], GESTURINGLEFT: ['PointLeft'], GESTURINGRIGHT: ['PointRight'], GESTURINGUP: ['PointUp'],
    GESTURINGDOWN: ['PointDown'], IDLINGLEVEL1: ['Idle1'], IDLINGLEVEL2: ['Idle2'], IDLINGLEVEL3: ['Idle3'],
  },
});

export const exampleSource = (): CharacterSource => CharacterSource.fromBytes(exampleCharacterBytes, 'Example.acs');

/** 8 kHz 8-bit mono PCM WAVE of `ms` milliseconds. */
export function pcmWave(ms: number): Uint8Array {
  const samples = ms * 8;
  const b = new Uint8Array(44 + samples);
  const v = new DataView(b.buffer);
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i); };
  text(0, 'RIFF'); v.setUint32(4, 36 + samples, true); text(8, 'WAVE'); text(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true);
  v.setUint16(34, 8, true); text(36, 'data'); v.setUint32(40, samples, true);
  b.fill(0x80, 44);
  return b;
}

/** The text of a conformance example script. */
export function example(name: string): string {
  return readFileSync(conformancePath(`examples/script/${name}`), 'utf8');
}

/** A host interface description from its JSON text (CS §10.2). */
export function iface(json: string): ScriptInterfaceDescription {
  const result = ScriptInterfaceDescription.fromJson(json);
  expect(result.description, result.diagnostics.map(String).join('; ')).toBeDefined();
  return result.description!;
}

export const CALC_JSON = `{"interface": "Calc", "events": [{"name": "Rang", "parameters": [{"name": "N", "type": "Long"}]}], "members": [
  {"name": "Add", "kind": "function", "returns": "Long", "parameters": [{"name": "A", "type": "Long"}, {"name": "B", "type": "Long"}]},
  {"name": "Hint", "kind": "sub", "optional": true, "parameters": []},
  {"name": "Count", "kind": "property", "type": "Long", "access": "readwrite"}]}`;

export const CODE_EDITOR_JSON = `{
  "interface": "CodeEditor",
  "members": [
    { "name": "HighlightLine", "kind": "sub", "parameters": [ { "name": "Line", "type": "Long" } ] },
    { "name": "ShowHint", "kind": "sub", "optional": true,
      "parameters": [ { "name": "Message", "type": "String" }, { "name": "Seconds", "type": "Integer", "default": 5 } ] },
    { "name": "LineCount", "kind": "function", "parameters": [], "returns": "Long" },
    { "name": "CurrentLine", "kind": "property", "type": "Long", "access": "read" },
    { "name": "ReadOnly", "kind": "property", "type": "Boolean", "access": "readwrite" }
  ],
  "events": [
    { "name": "RunFinished", "parameters": [ { "name": "Success", "type": "Boolean" } ] },
    { "name": "LineChanged", "parameters": [ { "name": "Line", "type": "Long" } ] },
    { "name": "TextChanged", "parameters": [] }
  ]
}`;

/** A script value as text: strings as is, Booleans as True/False, numbers in their shortest form. */
export function text(v: ScriptValue): string {
  if (v.type === ScriptScalarType.string) return v.stringValue!;
  if (v.type === ScriptScalarType.boolean) return v.booleanValue ? 'True' : 'False';
  return String(v.numericValue);
}

/** A parsed script (with `Version 1.0` prepended unless the text has one). */
export function parse(source: string) {
  const parsed = CharacterScript.parse(/^\s*Version /i.test(source) ? source : 'Version 1.0\n' + source);
  expect(parsed.success, parsed.diagnostics.map(String).join('; ')).toBe(true);
  return parsed.tree!;
}

/** A script host on a manual clock with the runtime-services character (idle off). */
export class Rig {
  readonly clock = new ManualClock();
  readonly agents = new AgentHost(this.clock);
  readonly host = new ScriptHost(this.agents, this.clock);
  /** The clock time of every `AgentHost.advance` the loop made. */
  readonly steps: number[] = [];
  readonly events: ScriptEvent[] = [];
  /** "name arg1 arg2 @time" for every script `RaiseEvent`. */
  readonly raised: string[] = [];

  constructor() {
    this.host.afterRuntimeAdvance = () => this.steps.push(this.clock.nowMs);
  }

  agent(name = 'a', options: Omit<AgentOptions, 'clock'> = {}): CharacterAgent {
    return this.agents.create(runtimeSource(), { name, visibility: 'visible', idle: false, ...options });
  }

  create(source: string, bindings?: ScriptBindings, options?: ScriptInstanceOptions): ScriptHostInstance {
    const created = this.host.createInstance(parse(source), bindings ?? new ScriptBindings(), options);
    expect(created.succeeded, created.refusals.join(', ') + ' ' + created.diagnostics.map(String).join('; ')).toBe(true);
    const instance = created.instance!;
    instance.onEventRaised = (e) => this.raised.push([e.name, ...e.arguments.map(text)].join(' ') + ' @' + this.host.processedTime);
    return instance;
  }

  run(instance: ScriptHostInstance, entry = 'Main', ...args: ScriptValue[]): ScriptHostExecution {
    const started = instance.run(entry, args);
    expect(started.succeeded, started.refusals.join(', ')).toBe(true);
    return started.execution!;
  }

  advance(target: number): ScriptAdvanceResult {
    const result = this.host.advance(target);
    for (const e of result.scriptEvents) this.events.push(e);
    return result;
  }

  of(type: ScriptEvent['type']): ScriptEvent[] {
    return this.events.filter((e) => e.type === type);
  }

  dispose(): void {
    this.host.dispose();
    this.agents.dispose();
  }
}

export { ScriptBindings };

/** The smallest statement id (§16.1) whose source text starts with `statement`, or -1. */
export function statementId(instance: ScriptHostInstance, statement: string): number {
  const program = instance.engine.program;
  const source = program.tree.text;
  let best = -1;
  for (const [id, s] of program.statementsById) {
    const t = source.substring(s.span.start, Math.min(s.span.end, source.length)).trim();
    if (t.startsWith(statement) && (best < 0 || id < best)) best = id;
  }
  expect(best, statement).toBeGreaterThanOrEqual(0);
  return best;
}
