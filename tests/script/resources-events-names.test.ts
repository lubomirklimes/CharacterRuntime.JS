import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../src/index.js';
import { CharacterScript, ScriptInterfaceDescription } from '../../src/basic/binding/index.js';
import { ScriptLimits } from '../../src/basic/syntax/index.js';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHostMisuseError, ScriptHostObject, ScriptResource, ScriptResourceError, type ScriptEvent, type ScriptHostCall,
  type ScriptHostExecution, type ScriptHostInstance,
} from '../../src/script/index.js';
import { CALC_JSON, iface, pcmWave, Rig } from './support.js';

const rigs: Rig[] = [];
const newRig = () => {
  const rig = new Rig();
  rigs.push(rig);
  return rig;
};
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
});

const at = (r: string) => r.substring(0, r.indexOf(' @'));
const utf8 = (s: string) => new TextEncoder().encode(s);
const resource = (id: string, mediaType: string, read: () => Uint8Array, durationMs?: number) =>
  new ScriptResource({ id, mediaType, read, ...(durationMs === undefined ? {} : { durationMs }) });

// Resources (CharacterScript.md §10.3): `LoadResource` and `LoadResString` through the resolver, read once at first use, errors 1040, 1041
// and 1042; recorded speech from WAV (RT §16.1) and MP3 with its declared duration (R3, RT §16.5).
describe('script host resources', () => {
  const TEXT = `Event Out(ByVal S As String)
Public Sub Main()
    On Error Resume Next
    Dim S As String
    S = LoadResString("hello")
    RaiseEvent Out(S & "|" & CStr(Err.Number))
End Sub
`;

  function runText(r: ScriptResource | null): string {
    const rig = newRig();
    const instance = rig.create(TEXT, new ScriptBindings({ resolver: { resources: (id) => (id === 'hello' ? r : null) } }));
    rig.run(instance);
    rig.advance(0);
    rig.run(instance);
    rig.advance(1);
    return rig.raised.map(at).join(' ');
  }

  it('decodes text without its byte-order mark and reads it once', () => {
    let reads = 0;
    const r = resource('hello', 'text/plain', () => {
      reads++;
      return new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('Ahoj 😀')]);
    });
    expect(runText(r)).toBe('Out Ahoj 😀|0 Out Ahoj 😀|0');
    expect(reads).toBe(1);
  });

  it('reports resource errors', () => {
    expect(runText(null)).toBe('Out |1040 Out |1040');
    expect(runText(resource('hello', 'audio/wav', () => pcmWave(10)))).toBe('Out |1041 Out |1041');
    expect(runText(resource('hello', 'text/plain', () => new Uint8Array([0x48, 0xc3, 0x28])))).toBe('Out |1042 Out |1042');
    expect(runText(resource('hello', 'text/plain', () => new Uint8Array([0xed, 0xa0, 0x80])))).toBe('Out |1042 Out |1042'); // a surrogate
    let reads = 0;
    const failing = resource('hello', 'text/markdown', () => {
      reads++;
      throw new ScriptResourceError('integrity');
    });
    expect(runText(failing)).toBe('Out |1042 Out |1042');
    expect(reads).toBe(1); // a failed read is kept too
    // a resolver that throws resolves nothing
    const rig = newRig();
    const instance = rig.create(TEXT, new ScriptBindings({ resolver: { resources: () => { throw new Error('resolver bug'); } } }));
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised.map(at)).toEqual(['Out |1040']);
  });

  it('propagates misuse from a resource read function', () => {
    const rig = newRig();
    const instance = rig.create(TEXT, new ScriptBindings({
      resolver: { resources: () => resource('hello', 'text/plain', () => { throw ScriptHostMisuseError.operation('read misuse'); }) },
    }));
    rig.run(instance);
    expect(() => rig.host.advance(0)).toThrow(ScriptHostMisuseError);
  });

  it('requires audio/mpeg resources to declare their duration', () => {
    expect(() => resource('x', 'audio/mpeg', () => new Uint8Array())).toThrow(ScriptHostMisuseError);
    expect(() => resource('x', 'audio/mpeg', () => new Uint8Array(), 600_001)).toThrow(ScriptHostMisuseError);
    expect(() => resource('x', 'audio/mpeg', () => new Uint8Array(), 1.5)).toThrow(ScriptHostMisuseError);
    expect(() => resource('x', 'audio/wav', () => new Uint8Array(), 10)).toThrow(ScriptHostMisuseError);
    expect(resource('x', 'AUDIO/MPEG', () => new Uint8Array(), 0).durationMs).toBe(0);
  });

  function speak(r: ScriptResource): { lines: string[]; events: ScriptEvent[] } {
    const rig = newRig();
    const agent = rig.agent();
    const b = new ScriptBindings({ resolver: { resources: (id) => (id === 'hi' ? r : null) } }).bindCharacter('a', agent);
    const instance = rig.create(`Event Out(ByVal S As String)
Dim A As Character
Public Sub Main()
    Set A = HostCharacter("a")
    A.Speak "Hi", Audio:=LoadResource("hi")
    RaiseEvent Out("spoken")
End Sub
`, b);
    rig.run(instance);
    const runtime = rig.advance(5000).runtimeEvents;
    return { lines: [...rig.raised, ...runtime.filter((e: AgentEvent) => e.type === 'speech-ended').map((e) => 'Ended @' + e.timeMs)], events: rig.events };
  }

  it('times recorded speech by its audio or its declared duration', () => {
    // 8 kHz 8-bit: 400 ms of audio. The request ends one 100 ms frame after the speech, when the held Speaking animation has left through
    // its release exit (RT §4.1).
    const wav = speak(resource('hi', 'audio/wav', () => pcmWave(400)));
    expect(wav.lines).toContain('Ended @400');
    expect(wav.lines).toContain('Out spoken @500');
    // MPEG-1 Layer III, 32 kHz, 32 kbit/s: 144-byte frames of 36 ms; 10 frames, declared 360 ms.
    const frames: number[] = [];
    for (let i = 0; i < 10; i++) frames.push(0xff, 0xfb, 0x18, 0xc0, ...new Array<number>(140).fill(0));
    const mpeg = speak(resource('hi', 'audio/mpeg', () => Uint8Array.from(frames), 360));
    expect(mpeg.lines).toContain('Ended @360');
    expect(mpeg.lines).toContain('Out spoken @460');
    expect(mpeg.events.filter((e) => e.type === 'script-request-ended').map((e) => e.status)).toEqual(['completed']);
  });

  it('raises 1041 for speech from a resource of another type and 1042 for an invalid WAVE', () => {
    for (const [r, number] of [
      [resource('hi', 'text/plain', () => utf8('x')), 1041],
      [resource('hi', 'audio/wav', () => utf8('not a wave')), 1042],
    ] as const) {
      const rig = newRig();
      const b = new ScriptBindings({ resolver: { resources: () => r } }).bindCharacter('a', rig.agent());
      const instance = rig.create('Dim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\n    A.Speak "Hi", Audio:=LoadResource("hi")\nEnd Sub\n', b);
      const execution = rig.run(instance);
      rig.advance(100);
      expect(execution.error!.number).toBe(number);
      expect(execution.error!.source).toBe('hi');
      expect(rig.of('script-submitted')).toEqual([]);
    }
  });
});

// The event queue (CharacterScript.md §9.5) as host input (§9.3): events are stamped T and moved into the instance at the next settle
// round, where the capacity of 64 is checked and `script-event-dropped` is recorded, in delivery order; nothing is processed reentrantly;
// cancellation, disposal, listener exceptions and the per-advance budget between two advances keep the host consistent.
describe('script host event queue', () => {
  const WAITING = `Event Out(ByVal S As String)
Dim WithEvents C As Calc
Public Sub Main()
    Set C = HostObject("calc")
    Sleep 1000
End Sub
Private Sub C_Rang(ByVal N As Long)
    RaiseEvent Out("rang " & CStr(N))
End Sub
`;

  function start(source = WAITING, add?: (self: ScriptHostObject, call: ScriptHostCall) => void):
    { rig: Rig; instance: ScriptHostInstance; calc: ScriptHostObject; main: ScriptHostExecution } {
    const rig = newRig();
    const calc: ScriptHostObject = new ScriptHostObject(iface(CALC_JSON)).property('Count', () => ScriptValue.long(0), () => {});
    calc.method('Add', (c) => (add ? add(calc, c) : c.complete(ScriptValue.long(0))));
    const instance = rig.create(source, new ScriptBindings().bindHostObject('calc', calc));
    const main = rig.run(instance);
    rig.advance(0);
    return { rig, instance, calc, main };
  }

  const eventRecords = (rig: Rig) => rig.events.filter((e) => e.type.startsWith('script-event-'))
    .map((e) => `${e.type.substring(13)} ${e.arguments![0]!.longValue} @${e.timeMs}`);

  it('drops overflow in delivery order at the next settle', () => {
    const { rig, calc } = start();
    rig.advance(5);
    for (let i = 1; i <= 70; i++) calc.raiseEvent('Rang', [ScriptValue.long(i)]);
    expect(eventRecords(rig)).toEqual([]); // host input: nothing happens before the next advance
    rig.advance(5); // advance(T): the input is moved in at T
    const expected = [...Array.from({ length: 64 }, (_, i) => `queued ${i + 1} @5`), ...Array.from({ length: 6 }, (_, i) => `dropped ${i + 65} @5`)];
    expect(eventRecords(rig)).toEqual(expected);
    for (let i = 0; i < 3; i++) rig.advance(5); // repeated updates at the same time are harmless
    expect(eventRecords(rig)).toEqual(expected);
    rig.advance(1000); // Main ends; the 64 handlers run in arrival order, one at a time
    expect(rig.raised).toEqual(Array.from({ length: 64 }, (_, i) => `Out rang ${i + 1} @1000`));
  });

  it('queues events delivered inside a host call after the statement', () => {
    const { rig, main } = start(`Event Out(ByVal S As String)
Dim WithEvents C As Calc
Public Sub Main()
    Dim N As Long
    Set C = HostObject("calc")
    N = C.Add(1, 2): RaiseEvent Out("after " & CStr(N))
    Wait For C.Rang(N)
    RaiseEvent Out("took " & CStr(N))
End Sub
`, (self, c) => {
      self.raiseEvent('Rang', [ScriptValue.long(7)]);
      c.complete(ScriptValue.long(3));
    });
    expect(rig.raised).toEqual(['Out after 3 @0', 'Out took 7 @0']);
    expect(eventRecords(rig)).toEqual(['queued 7 @0', 'taken 7 @0']);
    expect(main.state).toBe('completed');
  });

  it('keeps the input when an execution is cancelled before the next advance', () => {
    const { rig, calc, main } = start();
    calc.raiseEvent('Rang', [ScriptValue.long(1)]);
    expect(main.cancel()).toBe(true);
    expect(main.state).toBe('cancelled');
    rig.advance(0);
    // the instance is idle: the event is queued at T and its handler starts at once
    expect(eventRecords(rig)).toEqual(['queued 1 @0', 'taken 1 @0']);
    expect(rig.raised).toEqual(['Out rang 1 @0']);
  });

  it('discards the input when the instance is disposed before the next advance', () => {
    const { rig, instance, calc, main } = start();
    calc.raiseEvent('Rang', [ScriptValue.long(1)]);
    instance.dispose();
    const result = rig.advance(10);
    expect(result.reachedTarget).toBe(true);
    expect(eventRecords(rig)).toEqual([]);
    expect(rig.raised).toEqual([]);
    expect(main.state).toBe('cancelled');
    expect(calc.bindingCount).toBe(0);
  });

  it('propagates a failing listener after the settle and stays consistent', () => {
    const { rig, instance, calc } = start();
    let dropped = 0;
    instance.onScriptEvent = (e) => {
      if (e.type === 'script-event-dropped' && ++dropped === 1) throw new RangeError('listener');
    };
    for (let i = 1; i <= 66; i++) calc.raiseEvent('Rang', [ScriptValue.long(i)]);
    expect(() => rig.host.advance(0)).toThrow(RangeError);
    expect(dropped).toBe(2); // the settle finished: both drops were recorded before the exception propagated
    const next = rig.advance(1000); // the next advance returns the events not yet returned and runs on
    expect(next.reachedTarget).toBe(true);
    expect(next.scriptEvents.filter((e) => e.type === 'script-event-dropped').length).toBe(2);
    expect(rig.raised.length).toBe(64);
  });

  for (const dispose of [false, true]) {
    it(`keeps the host consistent when the stopped instance is ${dispose ? 'disposed' : 'cancelled'} between budget-limited advances`, () => {
      const rig = newRig();
      rig.host.setAdvanceBudget(50);
      const instance = rig.create('Event Out(ByVal S As String)\nPublic Sub Main()\n Dim i As Long\n Do\n i = i + 1\n Loop\nEnd Sub\n');
      const other = rig.create('Event Out(ByVal S As String)\nPublic Sub Main()\n Sleep 5\n RaiseEvent Out("other")\nEnd Sub\n');
      const spinning = rig.run(instance);
      const sleeping = rig.run(other);
      expect(rig.host.advance(10).reachedTarget).toBe(false);
      expect(rig.host.processedTime).toBe(0);
      if (dispose) instance.dispose();
      else expect(spinning.cancel()).toBe(true);
      expect(spinning.state).toBe('cancelled');
      let advances = 0;
      while (!rig.advance(10).reachedTarget) expect(++advances).toBeLessThan(10);
      expect(sleeping.state).toBe('completed');
      expect(rig.raised).toEqual(['Out other @5']);
    });
  }

  it('fails zero-duration waits and recursion at the per-time limit', () => {
    const rig = newRig();
    const b = new ScriptBindings().bindCharacter('a', rig.agent());
    const yielding = rig.run(rig.create('Public Sub Main()\n Do\n Sleep 0\n Loop\nEnd Sub\n'));
    const waiting = rig.run(rig.create('Dim A As Character\nPublic Sub Main()\n Set A = HostCharacter("a")\n Do\n A.Wait 0\n Loop\nEnd Sub\n', b));
    const recursing = rig.run(rig.create('Public Sub Main()\n R\nEnd Sub\nPrivate Sub R()\n On Error Resume Next\n R\n R\nEnd Sub\n'));
    const branches = rig.run(rig.create('Public Sub Main()\n Parallel\n Branch\n Do\n Sleep 0\n Loop\n Branch\n Do\n Sleep 0\n Loop\n End Parallel\nEnd Sub\n'));
    let advances = 0;
    while (!rig.advance(0).reachedTarget) expect(++advances).toBeLessThan(10);
    for (const x of [yielding, waiting, recursing, branches]) {
      expect(x.state).toBe('failed');
      expect(x.error!.number).toBe(1050);
    }
  });

  it('delivers character clicks only for characters the instance holds', () => {
    const rig = newRig();
    const a = rig.agent('a'), stranger = rig.agent('s');
    const instance = rig.create(`Event Out(ByVal S As String)
Dim WithEvents A As Character
Public Sub Main()
    Set A = HostCharacter("a")
End Sub
Private Sub A_Click()
    RaiseEvent Out("click")
End Sub
Private Sub A_DoubleClick()
    RaiseEvent Out("double")
End Sub
`, new ScriptBindings().bindCharacter('a', a));
    rig.run(instance);
    instance.reportClick(a); // queued before the subscription exists: moved in at the first settle, before Main runs
    rig.advance(0);
    instance.reportClick(stranger);
    instance.reportDoubleClick(a);
    instance.reportClick(a);
    rig.advance(10);
    expect(rig.raised).toEqual(['Out double @0', 'Out click @0']);
  });
});

// Names and text at the host boundary (CharacterScript.md §4.2, §6.1, §10): identifiers and interface names are ASCII and compare ignoring
// ASCII case only; binding names and ids are data matched exactly, any Unicode allowed; strings from the host are scalar sequences.
describe('names and text at the host boundary', () => {
  for (const json of [
    '{"interface": "Edıtor", "members": []}',
    '{"interface": "Editor", "members": [{"name": "Lıne", "kind": "sub", "parameters": []}]}',
    '{"interface": "Editor", "events": [{"name": "RanK", "parameters": []}]}',
    '{"interface": "Editor", "members": [{"name": "Go", "kind": "sub", "parameters": [{"name": "ſpeed", "type": "Long"}]}]}',
    '{"interface": "Editor", "members": [{"name": "Go", "kind": "sub", "parameters": []}, {"name": "GO", "kind": "sub", "parameters": []}]}',
  ]) {
    it(`refuses interface names that are not identifiers: ${json}`, () => {
      const result = ScriptInterfaceDescription.fromJson(json);
      expect(result.description).toBeUndefined();
      expect(result.diagnostics.some((d) => d.code === 'interface-invalid')).toBe(true);
    });
  }

  it('matches host members ignoring ASCII case only', () => {
    const calc = new ScriptHostObject(iface(CALC_JSON));
    calc.method('ADD', (c) => c.complete(ScriptValue.long(1))).property('count', () => ScriptValue.long(0), () => {});
    expect(() => calc.method('Ａdd', (c) => c.complete())).toThrow(ScriptHostMisuseError); // fullwidth A
    expect(() => calc.method('Hınt', (c) => c.complete())).toThrow(ScriptHostMisuseError); // dotless i
    expect(() => calc.raiseEvent('RANK', [ScriptValue.long(1)])).toThrow(ScriptHostMisuseError);
    calc.raiseEvent('rAnG', [ScriptValue.long(1)]);
  });

  it('matches entry and argument names ignoring ASCII case only', () => {
    const rig = newRig();
    const instance = rig.create('Event Out(ByVal S As String)\nPublic Sub Main(ByVal Size As String)\n    RaiseEvent Out(Size)\nEnd Sub\n');
    expect(instance.run('MAİN', [ScriptValue.string('x')]).refusals).toEqual(['unknown-entry']);
    expect(instance.run('maın', [ScriptValue.string('x')]).refusals).toEqual(['unknown-entry']);
    expect(instance.run('main', null, [{ name: 'ſize', value: ScriptValue.string('x') }]).refusals).toEqual(['argument-missing', 'argument-unknown']);
    expect(instance.run('mAiN', null, [{ name: 'sIZE', value: ScriptValue.string('Žluťoučký 😀') }]).succeeded).toBe(true);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out Žluťoučký 😀 @0']);
  });

  it('matches binding names exactly, any Unicode allowed', () => {
    const rig = newRig();
    const b = new ScriptBindings().bindCharacter('Sová 🦉', rig.agent());
    const instance = rig.create('Event Out(ByVal S As String)\nPublic Sub Main()\n    Dim A As Character\n    Set A = HostCharacter("Sová 🦉")\n    RaiseEvent Out(A.Name & " " & CStr(Len(A.Name)))\nEnd Sub\n', b);
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out Sová 🦉 6 @0']);
    // another case of a non-ASCII letter, or of an ASCII one, or another normalization form, is another name
    for (const name of ['SOVÁ 🦉', 'sová 🦉', 'Sová 🦉']) {
      const parsed = CharacterScript.parse(`Version 1.0\nPublic Sub Main()\n    Dim A As Character\n    Set A = HostCharacter("${name}")\nEnd Sub\n`);
      const created = rig.host.createInstance(parsed.tree!, b);
      expect(created.succeeded).toBe(false);
      expect(created.refusals).toEqual(['host-object-missing']);
    }
  });

  it('requires resource ids and media types to be scalar sequences', () => {
    expect(() => resource('bad\uD800', 'text/plain', () => new Uint8Array())).toThrow(ScriptHostMisuseError);
    expect(() => resource('ok', 'text/plain\uDC00', () => new Uint8Array())).toThrow(ScriptHostMisuseError);
    expect(() => resource('\uDC00\uD800', 'text/plain', () => new Uint8Array())).toThrow(ScriptHostMisuseError);
    expect(resource('pozdrav-😀', 'text/plain', () => new Uint8Array()).id).toBe('pozdrav-😀');
  });

  it('raises 1060 for resource properties longer than the string limit', () => {
    const rig = newRig();
    const longId = 'x'.repeat(70_000);
    const b = new ScriptBindings({ resolver: { resources: (id) => resource(id === 'r' ? longId : 'pozdrav-😀', 'text/plain', () => utf8('hi')) } });
    const instance = rig.create(`Event Out(ByVal S As String)
Public Sub Main()
    On Error Resume Next
    Dim R As Resource
    Set R = LoadResource("r")
    Dim N As Long
    N = Len(R.Name)
    RaiseEvent Out(CStr(N) & " " & CStr(Err.Number))
    Err.Clear
    Set R = LoadResource("s")
    RaiseEvent Out(R.Name & " " & CStr(Len(R.Name)) & " " & R.MediaType & " " & CStr(Err.Number))
End Sub
`, b);
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 0 1060 @0', 'Out pozdrav-😀 9 text/plain 0 @0']);
  });

  it('refuses host strings longer than the instance limit at the boundary', () => {
    const rig = newRig();
    const calc = new ScriptHostObject(iface(CALC_JSON)).method('Add', (c) => c.complete(ScriptValue.long(0)))
      .property('Count', () => ScriptValue.long(0), () => {});
    const json = '{"interface": "Texts", "members": [{"name": "Get", "kind": "function", "returns": "String", "parameters": []}], "events": [{"name": "Said", "parameters": [{"name": "S", "type": "String"}]}]}';
    const texts = new ScriptHostObject(iface(json)).method('Get', (c) => c.complete(ScriptValue.string('x'.repeat(20))));
    const b = new ScriptBindings().bindHostObject('calc', calc).bindHostObject('texts', texts);
    const instance = rig.create('Event Out(ByVal S As String)\nDim WithEvents T As Texts\nPublic Sub Main(ByVal S As String)\n    Set T = HostObject("texts")\n    On Error Resume Next\n    Dim V As String\n    V = T.Get()\n    RaiseEvent Out(CStr(Err.Number))\nEnd Sub\nPrivate Sub T_Said(ByVal S As String)\nEnd Sub\n', b,
      { limits: new ScriptLimits({ maxStringLength: 10 }) });
    expect(instance.run('Main', [ScriptValue.string('x'.repeat(11))]).refusals).toEqual(['argument-type']);
    rig.run(instance, 'Main', ScriptValue.string('short'));
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 1060 @0']);
    expect(() => texts.raiseEvent('Said', [ScriptValue.string('x'.repeat(11))])).toThrow(ScriptHostMisuseError);
    texts.raiseEvent('Said', [ScriptValue.string('x'.repeat(10))]);
  });
});
