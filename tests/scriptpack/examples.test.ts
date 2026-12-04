import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { CharacterPack, PackCodes } from '../../src/pack/index.js';
import { ScriptValue } from '../../src/basic/values/index.js';
import { ScriptBindings, ScriptHostObject } from '../../src/script/index.js';
import { PackScripts, ScriptPackChecker } from '../../src/scriptpack/index.js';
import { conformancePath } from '../helpers/inputs.js';
import { enc, JPEG, mp3, PNG, sha, TestZip } from '../pack/kit.js';
import { CODE_EDITOR_JSON, exampleCharacterBytes, iface, pcmWave, Rig } from '../script/support.js';

// The five CharacterPack example manifests (conformance/examples/pack) with the CharacterScript examples they name. A script entry that is
// a script example carries that file's real size and SHA-256 (layouts.md), which is checked; every other entry is a placeholder, so the
// packages are built here from the manifests with synthetic content of each declared media type (sizes and hashes recomputed, the ACS
// `guid` of placeholder characters dropped), opened, validated deep through the pack with this bridge's checker and the `CodeEditor`
// interface, and the scripts of examples 04 and 05 are run from their packages.

type Json = { [key: string]: unknown };

/** The script example each manifest script path holds (layouts.md); other variants are placeholders. */
const EXAMPLE_OF: Record<string, string> = {
  'scripts/intro.charscript': '01-introduction.charscript',
  'scripts/sorting-dialogue.charscript': '07-dialogue.charscript',
  'scripts/introductions.charscript': '05-procedures.charscript',
  'scripts/lesson.charscript': '13-educational-assistant.charscript',
  'scripts/en/welcome.charscript': '14-pack-resources.charscript',
};

const exampleBytes = (name: string) => new Uint8Array(readFileSync(conformancePath(`examples/script/${name}`)));
const manifest = (name: string): Json => JSON.parse(readFileSync(conformancePath(`examples/pack/${name}`), 'utf8')) as Json;

function placeholder(kind: string, item: Json): Uint8Array {
  if (kind === 'characters') return exampleCharacterBytes;
  switch (item['type']) {
    case 'image/png': return PNG;
    case 'image/jpeg': return JPEG;
    case 'audio/wav': return pcmWave(700);
    case 'audio/mpeg': return mp3(Math.round(((item['durationMs'] as number) * 44100) / 1152000));
    case 'application/json': return enc('{"exercises": []}');
    case 'text/markdown': return enc('# Placeholder\n');
    case 'text/plain': return enc(item['id'] === 'welcome-text' ? 'Welcome to the forest!' : 'placeholder');
    default: throw new Error(`no placeholder for ${String(item['type'])}`);
  }
}

/** The package of a manifest example: real example scripts, synthetic content elsewhere. */
function buildPackage(name: string): { bytes: Uint8Array; realScripts: string[] } {
  const m = manifest(name);
  const zip = new TestZip();
  const files: [string, Uint8Array][] = [];
  const realScripts: string[] = [];
  for (const kind of ['characters', 'scripts', 'resources']) {
    for (const item of (m[kind] as Json[] | undefined) ?? []) {
      const path = item['path'] as string;
      let data: Uint8Array;
      if (kind === 'scripts') {
        const real = EXAMPLE_OF[path];
        // the cs and de variants of layout 5 are placeholders: they hold the en example
        data = exampleBytes(real ?? '14-pack-resources.charscript');
        if (real) realScripts.push(path);
      } else {
        data = placeholder(kind, item);
        delete item['guid'];
      }
      item['size'] = data.length;
      item['sha256'] = sha(data);
      files.push([path, data]);
    }
  }
  zip.add('characterpack.json', enc(JSON.stringify(m)));
  for (const [path, data] of files) zip.add(path, data, true);
  return { bytes: zip.build().bytes, realScripts };
}

const rigs: Rig[] = [];
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
});

describe('the conformance pack examples', () => {
  const names = ['01-single-character.json', '02-character-with-script.json', '03-dialogue.json', '04-educational-assistant.json', '05-localized-collection.json'];

  it('declare the real size and SHA-256 of the script examples they name', () => {
    let checked = 0;
    for (const name of names) {
      for (const item of (manifest(name)['scripts'] as Json[] | undefined) ?? []) {
        const real = EXAMPLE_OF[item['path'] as string];
        if (!real) continue;
        const bytes = exampleBytes(real);
        expect([name, item['size'], item['sha256']]).toEqual([name, bytes.length, sha(bytes)]);
        checked++;
      }
    }
    expect(checked).toBe(5);
  });

  for (const name of names) {
    it(`builds, opens and validates deep: ${name}`, () => {
      const { bytes } = buildPackage(name);
      const opened = CharacterPack.open(bytes);
      expect(opened.succeeded, JSON.stringify(opened.error)).toBe(true);
      const pack = opened.pack!;
      const report = pack.validate('deep', new ScriptPackChecker(), [CODE_EDITOR_JSON]);
      const errors = report.diagnostics.filter((d) => d.severity === 'error');
      expect(errors, JSON.stringify(report.diagnostics)).toEqual([]);
      expect(report.result).toBe('valid');
      // without the interface description a script using a host object is unchecked, never valid (CS §10.2, CP §12.1)
      const unchecked = pack.validate('deep', new ScriptPackChecker());
      expect(unchecked.result).toBe(name.startsWith('04') ? 'valid-unchecked' : 'valid');
      // without a checker every script is unchecked
      if (pack.scripts.length > 0) expect(pack.validate('content').diagnostics.some((d) => d.code === PackCodes.scriptUnchecked)).toBe(true);
    });
  }

  it('runs the lesson of example 04 from its package', () => {
    const pack = CharacterPack.open(buildPackage('04-educational-assistant.json').bytes).pack!;
    const loaded = PackScripts.loadScript(pack, 'lesson');
    expect(loaded.succeeded, JSON.stringify(loaded.error)).toBe(true);
    const rig = new Rig();
    rigs.push(rig);
    const description = iface(CODE_EDITOR_JSON);
    const calls: string[] = [];
    const editor = new ScriptHostObject(description)
      .method('HighlightLine', (c) => {
        calls.push(`HighlightLine ${c.arguments[0]!.longValue}`);
        c.complete();
      })
      .method('LineCount', (c) => c.complete(ScriptValue.long(3)))
      .property('CurrentLine', () => ScriptValue.long(1))
      .property('ReadOnly', () => ScriptValue.boolean(false), () => {});
    // the manifest requires the editor host object
    expect(loaded.createInstance(rig.host).refusals).toEqual([PackCodes.scriptRequirements]);
    const instance = loaded.createInstance(rig.host, new ScriptBindings().bindHostObject('editor', editor)).get();
    const raised: string[] = [];
    instance.onEventRaised = (e) => raised.push(`${e.name}(${e.arguments[0]!.longValue})`);
    const spoken: { text: string; start: number; end: number }[] = [];
    const advance = (t: number) => {
      for (const e of rig.host.advance(t).runtimeEvents) {
        if (e.type === 'speech-started') spoken.push({ text: e.text, start: e.timeMs, end: Number.NaN });
        if (e.type === 'speech-ended') spoken[spoken.length - 1]!.end = e.timeMs;
      }
    };
    const lesson = instance.run('Lesson').get();
    advance(10_000);
    expect(lesson.state).toBe('completed');
    for (let step = 1; step <= 3; step++) {
      editor.raiseEvent('RunFinished', [ScriptValue.boolean(true)]);
      advance(10_000 + step * 10_000);
    }
    expect(spoken.map((s) => s.text)).toEqual(['Today we write our first loop.', 'Type: For i = 1 To 3', 'Inside the loop, write what should repeat.',
      'Close the loop with Next i, then run the program.', 'You wrote your first loop. Well done!']);
    for (const s of spoken.slice(0, 4)) expect(s.end - s.start).toBe(700); // the package's WAV recordings
    expect(raised).toEqual(['StepCompleted(1)', 'StepCompleted(2)', 'StepCompleted(3)']);
    expect(calls).toEqual(['HighlightLine 1', 'HighlightLine 2', 'HighlightLine 3']);
  });

  for (const language of ['en', 'cs', 'de'] as const) {
    it(`runs the ${language} welcome of example 05 with the variant's resources`, async () => {
      const bytes = buildPackage('05-localized-collection.json').bytes;
      const pack = language === 'de'
        ? (await CharacterPack.openAsync(new Blob([bytes as BlobPart]))).pack!
        : CharacterPack.open(bytes).pack!;
      const loaded = language === 'de' ? await PackScripts.loadScriptAsync(pack, 'welcome', [language]) : PackScripts.loadScript(pack, 'welcome', [language]);
      expect(loaded.succeeded, JSON.stringify(loaded.error)).toBe(true);
      expect(loaded.language).toBe(language);
      const rig = new Rig();
      rigs.push(rig);
      const execution = loaded.createInstance(rig.host).get().run().get();
      const result = rig.host.advance(60_000);
      expect(execution.state, String(execution.error)).toBe('completed');
      const started = result.runtimeEvents.filter((e) => e.type === 'speech-started');
      const ended = result.runtimeEvents.filter((e) => e.type === 'speech-ended');
      expect(started.map((e) => (e as { text: string }).text)).toEqual(['Welcome to the forest!']);
      // R3: the recording of the variant's language is timed by its declared duration (CP §8.1)
      const declared = { en: 9120, cs: 9740, de: 10430 }[language];
      expect(ended[0]!.timeMs - started[0]!.timeMs).toBe(declared);
      expect(rig.agents.agents.map((a) => a.name)).toEqual(['owl', 'fox', 'bear']);
    });
  }
});
