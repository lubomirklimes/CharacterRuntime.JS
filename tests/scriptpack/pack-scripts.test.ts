import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../src/index.js';
import { CharacterPack, PackCodes, PackVersion } from '../../src/pack/index.js';
import { ScriptBindings, ScriptHostMisuseError, type ScriptHostExecution } from '../../src/script/index.js';
import { PackScriptLoadError, PackScripts, ScriptPackChecker, type PackScriptLoadResult } from '../../src/scriptpack/index.js';
import { enc, TestPack } from '../pack/kit.js';
import { Rig, runtimeCharacterBytes } from '../script/support.js';

// The pack bridge's run path (CharacterPack.md §12.2, CharacterScript.md §8.1, §10.3): a complete synthetic package — a character, a script
// in two languages, localized text, WAV and MP3 speech, manifest and hashes — opened, validated deep and run headless on a manual clock;
// `script-unsupported` without parsing; the manifest's host requirements; resource failures at first use.

const rigs: Rig[] = [];
const newRig = () => {
  const rig = new Rig();
  rigs.push(rig);
  return rig;
};
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
});

const SCRIPT = `Version 1.0
Event Said(ByVal Text As String)
Dim G As Character
Dim Host As Character
Public Sub Main()
    Set Host = HostCharacter("helper")
    Set G = LoadCharacter("guide")
    G.Show
    RaiseEvent Said(PREFIX & LoadResString("greeting"))
    G.Speak "Hi", Audio:=LoadResource("hi-wav")
    G.Speak "Hi", Audio:=LoadResource("hi-mp3")
    G.Play "Wave"
    RaiseEvent Said("done")
End Sub
`;

/** MPEG-1 Layer III, 32 kHz, 32 kbit/s, mono: 144-byte frames of 36 ms (CP §8.1). */
function mp3(frames: number): Uint8Array {
  const s: number[] = [];
  for (let i = 0; i < frames; i++) s.push(0xff, 0xfb, 0x18, 0xc0, ...new Array<number>(140).fill(0));
  return Uint8Array.from(s);
}

/** 16-bit mono PCM at 8 kHz (silence). */
function wave(ms: number): Uint8Array {
  const samples = ms * 8;
  const b = new Uint8Array(44 + samples * 2);
  const v = new DataView(b.buffer);
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i); };
  text(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); text(8, 'WAVE'); text(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); text(36, 'data'); v.setUint32(40, samples * 2, true);
  return b;
}

function packageBytes(options: { requires?: string; tamper?: (path: string, data: Uint8Array) => Uint8Array; script?: string } = {}): Uint8Array {
  const p = new TestPack(TestPack.baseManifest('en,cs'));
  p.manifest['id'] = 'org.example.complete';
  p.manifest['requires'] = { characterScript: options.requires ?? '1.0' };
  p.character('guide', runtimeCharacterBytes, 'characters/guide.acs');
  for (const [language, prefix] of [['en', '"en:"'], ['cs', '"cs:"']] as const) {
    p.script('main', (options.script ?? SCRIPT).replace('PREFIX', prefix), {
      language, path: `scripts/main.${language}.charscript`, configure: (e) => (e['hostCharacters'] = ['helper']),
    });
  }
  p.resource('greeting', 'text/plain', enc('Hello'), { language: 'en', path: 'resources/greeting.en.txt' });
  p.resource('greeting', 'text/plain', new Uint8Array([0xef, 0xbb, 0xbf, ...enc('Ahoj')]), { language: 'cs', path: 'resources/greeting.cs.txt' });
  p.resource('hi-wav', 'audio/wav', wave(400), { path: 'resources/hi.wav' });
  p.resource('hi-mp3', 'audio/mpeg', mp3(10), { path: 'resources/hi.mp3', durationMs: 360 });
  if (options.tamper) for (const f of p.files) f.data = options.tamper(f.path, f.data);
  return p.build();
}

function open(bytes: Uint8Array): CharacterPack {
  const opened = CharacterPack.open(bytes);
  expect(opened.succeeded, JSON.stringify(opened.error)).toBe(true);
  return opened.pack!;
}

function runHeadless(loaded: PackScriptLoadResult): { said: string[]; runtime: AgentEvent[]; execution: ScriptHostExecution; rig: Rig } {
  expect(loaded.succeeded, JSON.stringify(loaded.error)).toBe(true);
  const rig = newRig();
  const created = loaded.createInstance(rig.host, new ScriptBindings().bindCharacter('helper', rig.agent('helper')));
  expect(created.succeeded, created.refusals.join(', ') + ' ' + created.diagnostics.map(String).join('; ')).toBe(true);
  const said: string[] = [];
  created.instance!.onEventRaised = (e) => said.push(e.arguments[0]!.stringValue + ' @' + rig.host.processedTime);
  const execution = created.instance!.run().get();
  const runtime = [...rig.advance(10_000).runtimeEvents];
  return { said, runtime, execution, rig };
}

describe('PackScripts', () => {
  it('validates a complete package deep and runs it headless', () => {
    const pack = open(packageBytes());
    const report = pack.validate('deep', new ScriptPackChecker());
    expect(report.result, JSON.stringify(report.diagnostics)).toBe('valid');
    const { said, runtime, execution, rig } = runHeadless(PackScripts.loadScript(pack, 'main'));
    expect(execution.state, String(execution.error)).toBe('completed');
    // Show (Appear: 2 frames) ends at 200; the WAV speech lasts its 400 ms of audio (200–600) and the request ends with the release frame
    // of the held Speaking animation (RT §4.1) at 700; the MP3 speech its declared 360 ms (700–1060), its request at 1160; Wave has 2 frames.
    expect(said).toEqual(['en:Hello @200', 'done @1360']);
    expect(runtime.filter((e) => e.type === 'speech-ended').map((e) => e.timeMs)).toEqual([600, 1060]);
    expect(rig.agents.agents.length).toBe(2); // the host-bound helper and the script's guide
  });

  it('runs a package opened from an asynchronous input with the same outcome', async () => {
    const opened = await CharacterPack.openAsync(new Blob([packageBytes() as BlobPart]));
    const pack = opened.pack!;
    expect(() => PackScripts.loadScript(pack, 'main')).toThrow(); // synchronous reads need a synchronous input
    const loaded = await PackScripts.loadScriptAsync(pack, 'main', ['cs']);
    const { said, execution } = runHeadless(loaded);
    expect(execution.state, String(execution.error)).toBe('completed');
    expect(said).toEqual(['cs:Ahoj @200', 'done @1360']);
    expect(loaded.characterDescriptions!.map((c) => [c.id, c.isInvalid ?? false])).toEqual([['guide', false]]);
  });

  it('selects the resources by the variant language', () => {
    const pack = open(packageBytes());
    const { said, execution } = runHeadless(PackScripts.loadScript(pack, 'main', ['cs-CZ']));
    expect(execution.state).toBe('completed');
    expect(said[0]).toBe('cs:Ahoj @200'); // the cs variant, its cs text, the byte-order mark removed
    const loaded = PackScripts.loadScript(pack, 'main', ['cs']);
    expect(loaded.language).toBe('cs');
    expect(loaded.entry!.path).toBe('scripts/main.cs.charscript');
    const resolver = loaded.resolver!;
    const greeting = resolver.resources!('greeting')!;
    expect([greeting.language, greeting.mediaType]).toEqual(['cs', 'text/plain']);
    expect(resolver.resources!('hi-mp3')!.durationMs).toBe(360);
    expect(resolver.resources!('missing')).toBeNull();
    expect(resolver.characters!('missing')).toBeNull();
    expect(resolver.characters!('guide')).not.toBeNull();
  });

  it('refuses a package that requires a newer language without parsing', () => {
    const pack = open(packageBytes({ requires: '1.1' }));
    const loaded = PackScripts.loadScript(pack, 'main');
    expect(loaded.succeeded).toBe(false);
    expect(loaded.error!.code).toBe(PackCodes.scriptUnsupported);
    expect(loaded.entry).toBeNull();
    expect(loaded.diagnostics).toEqual([]);
    expect(() => loaded.get()).toThrow(PackScriptLoadError);
    expect(() => loaded.createInstance(newRig().host)).toThrow(ScriptHostMisuseError);
    // a bridge that supports 1.1 reads it
    expect(PackScripts.loadScript(pack, 'main', null, null, PackVersion.of(1, 1)).succeeded).toBe(true);
  });

  it('reports read and parse errors', () => {
    const pack = open(packageBytes());
    expect(PackScripts.loadScript(pack, 'other').error!.code).toBe(PackCodes.unknownId);
    const broken = open(packageBytes({ tamper: (path, data) => (path.endsWith('.charscript') ? Uint8Array.from([...data.subarray(0, data.length - 1), 0x20]) : data) }));
    // The entry's hash no longer matches: the read fails its integrity check before parsing.
    expect(PackScripts.loadScript(broken, 'main').error!.code).toBe(PackCodes.integrity);
    const invalid = open(packageBytes({ script: 'Version 1.0\nPublic Sub Main(\n' }));
    const parsed = PackScripts.loadScript(invalid, 'main');
    expect(parsed.error!.code).toBe(PackCodes.scriptInvalid);
    expect(parsed.error!.path).toBe('scripts/main.en.charscript');
    expect(parsed.error!.detail).toBe(parsed.diagnostics.find((d) => d.isError)!.code);
    expect(parsed.tree).toBeNull();
  });

  it('checks the manifest\'s host requirements', () => {
    const pack = open(packageBytes());
    const loaded = PackScripts.loadScript(pack, 'main');
    const rig = newRig();
    expect(loaded.createInstance(rig.host).refusals).toEqual([PackCodes.scriptRequirements]);
    expect(rig.host.instances).toEqual([]);
  });

  it('matches host binding names exactly against the manifest', () => {
    const pack = open(packageBytes());
    const loaded = PackScripts.loadScript(pack, 'main');
    const rig = newRig();
    const refused = loaded.createInstance(rig.host, new ScriptBindings().bindCharacter('Helper', rig.agent('Helper')));
    expect(refused.refusals).toEqual([PackCodes.scriptRequirements]);
    expect(rig.host.instances).toEqual([]);
  });

  it('replaces any resolver of the host bindings with the package\'s', () => {
    const pack = open(packageBytes());
    const loaded = PackScripts.loadScript(pack, 'main');
    const rig = newRig();
    const bindings = new ScriptBindings({ resolver: { characters: () => null, resources: () => null } }).bindCharacter('helper', rig.agent('helper'));
    const instance = loaded.createInstance(rig.host, bindings).get();
    const execution = instance.run().get();
    rig.advance(10_000);
    expect(execution.state).toBe('completed');
    expect(bindings.resolver).not.toBeNull(); // the host's bindings are not changed
  });

  it('raises 1042 at the first use of a resource that fails its check', () => {
    // The WAV entry is replaced after hashing: the package opens (entries are read lazily), the script fails at the Speak.
    const pack = open(packageBytes({ tamper: (path, data) => (path === 'resources/hi.wav' ? Uint8Array.from([...data.subarray(0, data.length - 2), 0xff, 0xff]) : data) }));
    const { said, execution } = runHeadless(PackScripts.loadScript(pack, 'main'));
    expect(said).toEqual(['en:Hello @200']);
    expect(execution.state).toBe('failed');
    expect(execution.error!.number).toBe(1042);
  });

  it('keeps entries read before closing valid', () => {
    const pack = open(packageBytes());
    const resolver = PackScripts.createResolver(pack, ['en']);
    const early = resolver.resources!('greeting')!;
    const late = resolver.resources!('greeting')!; // a separate, unread resource object
    const rig = newRig();
    const instance = rig.create(`Event Said(ByVal Text As String)
Public Sub A()
    RaiseEvent Said(LoadResString("a"))
End Sub
Public Sub B()
    RaiseEvent Said(LoadResString("b"))
End Sub
`, new ScriptBindings({ resolver: { resources: (id) => (id === 'a' ? early : late) } }));
    rig.run(instance, 'A');
    rig.advance(0);
    pack.close();
    rig.run(instance, 'A');
    rig.advance(1);
    expect(rig.raised).toEqual(['Said Hello @0', 'Said Hello @0']); // each run is taken by the settle at T
    // A resource first used after closing cannot be read: 1042 (CS §10.3, CP §12).
    const execution = rig.run(instance, 'B');
    rig.advance(2);
    expect(execution.error!.number).toBe(1042);
  });

  for (const [statement, code] of [
    ['Set G = LoadCharacter("robot")', 'character-unresolved'],
    ['Set G = LoadCharacter("guide")\n    G.Play "Dance"', 'unknown-animation'],
    ['Set G = LoadCharacter("guide")\n    G.PlayState "FLYING"', 'unknown-state'],
    ['Dim R As Resource\n    Set R = LoadResource("nothing")', 'resource-unresolved'],
    ['RaiseEvent Said(LoadResString("nothing"))', 'resource-unresolved'],
  ] as const) {
    it(`refuses the instance for unresolved package names (${code})`, () => {
      // CS §9.7, §14: resolution failures at createInstance are diagnostics; no instance is created.
      const script = 'Version 1.0\nEvent Said(ByVal Text As String)\nDim G As Character\nDim Host As Character\nPublic Sub Main()\n    '
        + 'Set Host = HostCharacter("helper")\n    ' + statement + '\nEnd Sub\n';
      const pack = open(packageBytes({ script }));
      const loaded = PackScripts.loadScript(pack, 'main');
      expect(loaded.succeeded).toBe(true);
      const rig = newRig();
      const created = loaded.createInstance(rig.host, new ScriptBindings().bindCharacter('helper', rig.agent('helper')));
      expect(created.succeeded).toBe(false);
      expect(created.refusals).toContain(code);
      expect(created.diagnostics.some((d) => d.code === code && d.isError)).toBe(true);
      expect(rig.host.instances).toEqual([]);
    });
  }

  it('describes the package for the variant', () => {
    const pack = open(packageBytes());
    const en = PackScripts.loadScript(pack, 'main', ['en']);
    expect(en.characterDescriptions!.length).toBe(1);
    const guide = en.characterDescriptions![0]!;
    expect(guide.id).toBe('guide');
    expect(guide.animations).toContain('Wave');
    expect(guide.states).toContain('GREETINGS');
    expect(guide.isInvalid ?? false).toBe(false);
    // The en variant sees the en greeting only; the neutral resources and the MP3's declared duration.
    expect(en.resourceDescriptions!.map((r) => [r.id, r.language ?? null])).toEqual([['greeting', 'en'], ['hi-wav', null], ['hi-mp3', null]]);
    expect(en.resourceDescriptions!.find((r) => r.id === 'hi-mp3')!.durationMs).toBe(360);
    const cs = PackScripts.loadScript(pack, 'main', ['cs']);
    expect(cs.resourceDescriptions!.find((r) => r.id === 'greeting')!.language).toBe('cs');
  });

  it('describes an unreadable character as invalid', () => {
    const pack = open(packageBytes({ tamper: (path, data) => (path === 'characters/guide.acs' ? Uint8Array.from([...data.subarray(0, data.length - 1), data[data.length - 1]! ^ 0xff]) : data) }));
    const loaded = PackScripts.loadScript(pack, 'main');
    expect(loaded.characterDescriptions!.map((c) => c.isInvalid)).toEqual([true]);
    const rig = newRig();
    expect(loaded.createInstance(rig.host, new ScriptBindings().bindCharacter('helper', rig.agent('helper'))).succeeded).toBe(false);
  });
});

// CP §9 "Scripts from a package": a variant in language L resolves LoadResource / LoadResString with the preference list [L] only (then
// the neutral variant, then the package's `languages`), the same variants deep validation describes for it (CP §12.1); the
// language-neutral variant uses the host's preferences, or the package's `languages` when the host passes none.
describe('PackScripts resource language selection', () => {
  const STORY = `Version 1.0
Event Said(ByVal Greeting As String, ByVal Title As String)
Public Sub Main()
    Dim V As Resource
    Set V = LoadResource("voice")
    RaiseEvent Said(LoadResString("greeting"), LoadResString("title"))
End Sub
`;

  /** A script `story` in `scriptLanguage` (null: neutral); `greeting` and `voice` neutral (unless `noNeutral`) and in the other languages. */
  function storyPackage(options: { languages: string; scriptLanguage: string | null; noNeutral?: boolean; others?: string[] }): Uint8Array {
    const p = new TestPack(TestPack.baseManifest(options.languages));
    p.script('story', STORY, options.scriptLanguage === null ? {} : { language: options.scriptLanguage });
    p.resource('title', 'text/plain', enc('Příběh'), { language: 'cs' });
    if (!options.noNeutral) {
      p.resource('greeting', 'text/plain', enc('Hi (neutral)'));
      p.resource('voice', 'audio/mpeg', mp3(50), { durationMs: 1800 });
    }
    for (const [i, language] of (options.others ?? ['en']).entries()) {
      p.resource('greeting', 'text/plain', enc(`Hello (${language})`), { language });
      p.resource('voice', 'audio/mpeg', mp3(25 + i), { language, durationMs: (25 + i) * 36 });
    }
    return p.build();
  }

  type Picked = [id: string, language: string | null, durationMs: number | null];
  const picked = (loaded: PackScriptLoadResult): Picked[] => ['greeting', 'title', 'voice'].map((id) => {
    const r = loaded.resolver!.resources!(id)!;
    return [id, r.language, r.durationMs];
  });
  const described = (loaded: PackScriptLoadResult): Picked[] =>
    [...loaded.resourceDescriptions!].sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => [r.id, r.language ?? null, r.durationMs ?? null]);

  /** Loads `story` through both bridge paths (synchronous input, then a Blob) and checks that they agree. */
  async function load(bytes: Uint8Array, languages: readonly string[] | null): Promise<PackScriptLoadResult> {
    const loaded = PackScripts.loadScript(open(bytes), 'story', languages);
    expect(loaded.succeeded, JSON.stringify(loaded.error)).toBe(true);
    const asyncPack = (await CharacterPack.openAsync(new Blob([bytes as BlobPart]))).pack!;
    const loadedAsync = await PackScripts.loadScriptAsync(asyncPack, 'story', languages);
    expect(loadedAsync.language).toBe(loaded.language);
    expect(picked(loadedAsync)).toEqual(picked(loaded));
    expect(described(loadedAsync)).toEqual(described(loaded));
    for (const id of ['greeting', 'title', 'voice'])
      expect(loadedAsync.resolver!.resources!(id)!.readBytes()).toEqual(loaded.resolver!.resources!(id)!.readBytes());
    return loaded;
  }

  const NEUTRAL: Picked[] = [['greeting', null, null], ['title', 'cs', null], ['voice', null, 1800]];

  it.each([['no host preferences', null], ['[cs, en]', ['cs', 'en']], ['[en]', ['en']]] as const)(
    'resolves a cs script with [cs] only, the neutral variants before en (%s)', async (_, languages) => {
      const loaded = await load(storyPackage({ languages: 'en,cs', scriptLanguage: 'cs' }), languages);
      expect(loaded.language).toBe('cs');
      expect(picked(loaded)).toEqual(NEUTRAL);
      expect(picked(loaded)).toEqual(described(loaded)); // what runs is what deep validation describes (CP §12.1)
    });

  it('falls back to the package languages for a variant without a neutral resource, ignoring the host', async () => {
    const loaded = await load(storyPackage({ languages: 'de,en,cs', scriptLanguage: 'cs', noNeutral: true, others: ['en', 'de'] }), ['en']);
    expect(loaded.language).toBe('cs');
    expect(picked(loaded)).toEqual([['greeting', 'de', null], ['title', 'cs', null], ['voice', 'de', 26 * 36]]);
    expect(picked(loaded)).toEqual(described(loaded));
  });

  it('truncates a regional variant language (cs-CZ selects cs)', async () => {
    const loaded = await load(storyPackage({ languages: 'en,cs,cs-CZ', scriptLanguage: 'cs-CZ' }), ['en']);
    expect(loaded.language).toBe('cs-CZ');
    expect(picked(loaded)).toEqual(NEUTRAL);
    expect(picked(loaded)).toEqual(described(loaded));
  });

  it('resolves a neutral script with the host preferences, or the package languages without them', async () => {
    const bytes = storyPackage({ languages: 'en,cs', scriptLanguage: null });
    const en: Picked[] = [['greeting', 'en', null], ['title', 'cs', null], ['voice', 'en', 900]];
    const host = await load(bytes, ['en']);
    expect(host.language).toBeNull();
    expect(picked(host)).toEqual(en);
    expect(picked(await load(bytes, ['de']))).toEqual(NEUTRAL); // no de: the neutral variant before the package languages
    expect(picked(await load(bytes, null))).toEqual(en); // the package's languages: en
  });

  it('runs a localized script with the resources it was validated with', () => {
    const loaded = PackScripts.loadScript(open(storyPackage({ languages: 'en,cs', scriptLanguage: 'cs' })), 'story', ['en']);
    const rig = newRig();
    const created = loaded.createInstance(rig.host);
    expect(created.succeeded, created.refusals.join(', ') + ' ' + created.diagnostics.map(String).join('; ')).toBe(true);
    const said: string[] = [];
    created.instance!.onEventRaised = (e) => said.push(e.arguments.map((a) => a.stringValue).join(' | '));
    const execution = created.instance!.run().get();
    rig.advance(0);
    expect(execution.state, String(execution.error)).toBe('completed');
    expect(said).toEqual(['Hi (neutral) | Příběh']);
  });
});
