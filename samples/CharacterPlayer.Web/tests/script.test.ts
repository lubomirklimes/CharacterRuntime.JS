import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AgentHost, CharacterSource, ManualClock, type AgentRequest, type CharacterAgent } from '../../../src/index.js';
import { CharacterPack, type PackScriptResult } from '../../../src/pack/index.js';
import { ScriptHost, type ScriptAdvanceResult } from '../../../src/script/index.js';
import { conformancePath } from '../../../tests/helpers/inputs.js';
import { enc, TestPack } from '../../../tests/pack/kit.js';
import { exampleCharacterBytes } from '../../../tests/script/support.js';
import type { PlayerCharacter, PlayerContext } from '../src/player-types.js';
import { EXAMPLE_NAMES, readExample, TEMPLATE } from '../src/script-examples.js';
import { ScriptSession, type ScriptPackageSource } from '../src/script.js';

// The Script tab's session without a browser: a script host over an agent host on a manual clock, a small player (characters, notes,
// tracked requests) and a package source. Time moves only through `scripts.advance`, whose results the session takes, as in the player.

class FakePlayer implements PlayerContext {
  characters: PlayerCharacter[] = [];
  notes: { category: string; text: string; error: boolean }[] = [];
  tracked: { request: AgentRequest; character: string }[] = [];
  note(category: 'Script' | 'Package', text: string, error = false): void {
    this.notes.push({ category, text, error });
  }
  track(request: AgentRequest, character: string): void {
    this.tracked.push({ request, character });
  }
  seed(): number {
    return 7;
  }
}

class FakePackages implements ScriptPackageSource {
  pack: CharacterPack | null = null;
  language: string | null = null;
  get languages(): readonly string[] | null {
    return this.language === null ? null : [this.language];
  }
  readScript(id: string): PackScriptResult | null {
    return this.pack?.readScript(id, this.languages) ?? null;
  }
}

function setup() {
  const clock = new ManualClock();
  const host = new AgentHost(clock);
  const scripts = new ScriptHost(host, clock);
  const player = new FakePlayer();
  const packages = new FakePackages();
  const session = new ScriptSession(scripts, player, packages);
  const source = CharacterSource.fromBytes(exampleCharacterBytes, 'Example.acs');
  const add = (name: string): CharacterAgent => {
    const agent = host.create(source, { name, idle: false });
    player.characters.push({ agent, displayName: name, origin: 'file' });
    return agent;
  };
  // As the player does: characters a script loads are listed as script characters and go when the script host unloads them.
  scripts.onCharacterLoaded = (e) => player.characters.push({ agent: e.agent, displayName: `${e.id} (script)`, origin: 'script' });
  scripts.onCharacterUnloaded = (e) => { player.characters = player.characters.filter((c) => c.agent !== e.agent); };
  const results: ScriptAdvanceResult[] = [];
  const advance = (ms: number, step = 50) => {
    const end = scripts.processedTime + ms;
    while (scripts.processedTime < end && !scripts.isSuspended) {
      const result = scripts.advance(Math.min(end, scripts.processedTime + step));
      results.push(result);
      session.take(result);
    }
    if (scripts.isSuspended) session.take(scripts.advance(scripts.processedTime));
  };
  const scriptCharacters = () => player.characters.filter((c) => c.origin === 'script');
  return { clock, host, scripts, player, packages, session, source, add, advance, results, scriptCharacters };
}

const SEQUENCE = `Version 1.0
Dim A As Character

Public Sub Main()
    Set A = HostCharacter("Ann")
    A.Show
    A.Play "Wave"
    A.Play "Greet"
    A.Hide
End Sub
`;

const FOREVER = `Version 1.0
Dim A As Character

Public Sub Main()
    Set A = HostCharacter("Ann")
    Set B = LoadCharacter("robot")
    Do
        A.Play "Wave"
    Loop
End Sub
`.replace('    Set B', 'Dim B As Character\n    Set B');

describe('script buffer and validation', () => {
  it('starts with the template, normalizes line ends, validates and binds a host character by its unique name', () => {
    const { session, add } = setup();
    expect(session.text).toBe(TEMPLATE);
    expect(session.kind).toBe('new');
    expect(session.name).toBe('New script');
    expect(session.fileName).toBe('script.charscript');
    expect(session.status).toBe('Not validated');
    expect(session.canRun).toBe(false);
    const assistant = add('assistant');
    session.loadText(TEMPLATE.replace(/\n/g, '\r\n'), 'file', 'greeting');
    expect(session.text).toBe(TEMPLATE);
    expect(session.fileName).toBe('greeting.charscript');
    const check = session.validate();
    expect(check.isValid).toBe(true);
    expect(session.status).toBe('Valid');
    expect(session.entries).toEqual(['Main']);
    expect(session.entry).toBe('Main');
    expect(session.rows.map((r) => [r.kindText, r.name, r.selectable, r.agent === assistant])).toEqual([['Host character', 'Assistant', true, true]]);
    expect(session.canRun).toBe(true);
    session.text = session.text + '\n';
    expect(session.isValidated).toBe(false);
    expect(session.status).toBe('Not validated');
    expect(session.canRun).toBe(false);
  });

  it('reports invalid text with line and column, maps a diagnostic to its span and refuses a stale one', () => {
    const { session } = setup();
    session.loadText('Version 1.0\nPublic Sub Main()\n    x = = 1\nEnd Sub\n', 'file', 'bad.charscript');
    const check = session.validate();
    expect(check.isValid).toBe(false);
    expect(session.status).toBe('Invalid');
    expect(session.canRun).toBe(false);
    const d = session.diagnostics.find((x) => x.isError)!;
    expect(d.span.startLine).toBe(3);
    expect(d.span.startColumn).toBeGreaterThan(1);
    const span = session.spanOf(d)!;
    expect(session.position(span.start)).toEqual({ line: d.span.startLine, column: d.span.startColumn });
    expect(span.end).toBeGreaterThanOrEqual(span.start);
    expect(session.run()).toBe(false);
    expect(session.message).toMatch(/Invalid/);
    session.text = session.text.replace('= = 1', '= 1');
    expect(session.spanOf(d)).toBeNull();
    expect(session.message).toMatch(/changed since these diagnostics/);
    expect(session.position(0)).toEqual({ line: 1, column: 1 });
    expect(session.position(12)).toEqual({ line: 2, column: 1 });
    expect(session.position(10_000)).toEqual({ line: 5, column: 1 });
  });

  it('discovers the entries with the inspector, selects Main by default and keeps a chosen entry', () => {
    const { session } = setup();
    session.loadText('Version 1.0\nPublic Sub Intro()\nEnd Sub\nPrivate Sub Helper()\nEnd Sub\nPublic Sub main()\nEnd Sub\n', 'file', 'two');
    session.validate();
    expect(session.entries).toEqual(['Intro', 'main']);
    expect(session.entry).toBe('main');
    session.entry = 'Intro';
    session.validate();
    expect(session.entry).toBe('Intro');
    session.loadText('Version 1.0\nPublic Sub First()\nEnd Sub\nPublic Sub Second()\nEnd Sub\n', 'file', 'no-main');
    session.validate();
    expect(session.entry).toBe('First');
    expect(session.entries).toEqual(['First', 'Second']);
    session.text += ' ';
    expect(session.entries).toEqual([]);
  });

  it('marks missing host character bindings and disables Run until one is bound', () => {
    const { session, add } = setup();
    const ben = add('Ben');
    session.validate();
    const row = session.rows[0]!;
    expect(row.agent).toBeNull();
    expect(session.missingBindings).toEqual([row]);
    expect(session.diagnostics.some((d) => d.isError)).toBe(true);
    expect(session.canRun).toBe(false);
    expect(session.choices.map((c) => c.displayName)).toEqual(['Ben']);
    session.bind(row, ben);
    expect(session.missingBindings).toEqual([]);
    expect(session.status).toBe('Valid');
    expect(session.canRun).toBe(true);
    // A previous choice is kept when the script is validated again.
    session.text += '\n';
    session.validate();
    expect(session.rows[0]!.agent).toBe(ben);
  });

  it('blocks scripts that need host objects', () => {
    const { session, add } = setup();
    add('guide');
    session.loadText(readFileSync(conformancePath('examples/script/09-host-capabilities.charscript'), 'utf8'), 'file', '09-host-capabilities.charscript');
    session.validate();
    expect(session.rows.some((r) => r.kind === 'host-object' && r.name.startsWith('editor ('))).toBe(true);
    expect(session.blockReason).toMatch(/^Host objects are not supported by this player: editor \(/);
    expect(session.canRun).toBe(false);
    expect(session.run()).toBe(false);
    expect(session.instance).toBeNull();
  });

  it('bundles the conformance examples themselves', () => {
    expect(EXAMPLE_NAMES).toEqual(['01-introduction.charscript', '07-dialogue.charscript', '08-parallel.charscript', '10-character-events.charscript', '18-movement-path.charscript']);
    for (const name of EXAMPLE_NAMES) expect(readExample(name)).toBe(readFileSync(conformancePath(`examples/script/${name}`), 'utf8'));
    expect(readExample('missing')).toBeNull();
  });
});

describe('script execution', () => {
  it('runs LoadCharacter through a loaded character\'s source as a script-owned copy, to completion', () => {
    const { session, add, advance, scriptCharacters, player, host } = setup();
    const robot = add('Robot');
    session.loadText(readExample('01-introduction.charscript')!, 'example', '01-introduction.charscript');
    session.validate();
    expect(session.rows.map((r) => [r.kindText, r.name, r.agent === robot])).toEqual([['LoadCharacter', 'robot', true]]);
    expect(session.canRun).toBe(true);
    expect(session.run()).toBe(true);
    expect(session.runLabel).toBe('standalone');
    expect(session.status).toBe('Running');
    advance(100);
    const owned = scriptCharacters();
    expect(owned.length).toBe(1);
    expect(owned[0]!.agent).not.toBe(robot);
    expect(owned[0]!.agent.source).toBe(robot.source);
    expect(session.isScriptOwned(owned[0]!.agent)).toBe(true);
    expect(session.isScriptOwned(robot)).toBe(false);
    expect(session.choices.map((c) => c.agent)).toEqual([robot]);
    advance(20_000);
    expect(session.status).toBe('Completed');
    expect(session.completion).toBe('Main: Completed');
    expect(session.events.map((e) => e.type)).toContain('script-ended');
    expect(session.events.some((e) => e.type === 'script-statement')).toBe(false);
    const submitted = session.events.filter((e) => e.type === 'script-submitted');
    expect(submitted.length).toBeGreaterThan(0);
    expect(player.tracked.length).toBe(submitted.length);
    expect(player.tracked[0]!.character).toBe('robot (script)');
    expect(session.events.find((e) => e.type === 'script-started')!.detail).toMatch(/^#\d+ Main$/);
    expect(session.events.every((e) => e.line === null || (e.line >= 1 && e.line <= 17))).toBe(true);
    // The instance stays (its character too) until End.
    expect(session.isAlive).toBe(true);
    expect(host.agents).toContain(owned[0]!.agent);
    expect(player.notes.some((n) => n.text === 'Run Main (standalone).')).toBe(true);
  });

  it('pauses before the next statement, steps one statement and resumes', () => {
    const { session, add, advance, scripts } = setup();
    add('Ann');
    session.loadText(SEQUENCE, 'file', 'sequence');
    expect(session.run()).toBe(true);
    advance(50);
    session.pause();
    expect(session.status).toBe('Pausing…');
    advance(1000);
    expect(scripts.isSuspended).toBe(true);
    expect(session.isSuspended).toBe(true);
    const line = session.currentLine!;
    expect(line).toBeGreaterThanOrEqual(6);
    expect(session.status).toBe(`Paused at line ${line}`);
    const time = scripts.processedTime;
    session.step();
    advance(5000);
    expect(session.isSuspended).toBe(true);
    expect(session.currentLine).toBe(line + 1);
    expect(scripts.processedTime).toBeGreaterThan(time);
    expect(session.events.some((e) => e.type === 'script-paused')).toBe(true);
    session.resume();
    expect(session.status).toBe('Running');
    advance(20_000);
    expect(session.status).toBe('Completed');
  });

  it('stops every execution while the instance and its script characters stay', () => {
    const { session, add, advance, scriptCharacters } = setup();
    add('Ann');
    add('robot');
    session.loadText(FOREVER, 'file', 'forever');
    expect(session.run()).toBe(true);
    advance(1000);
    expect(session.status).toBe('Running');
    expect(scriptCharacters().length).toBe(1);
    session.stop();
    advance(500);
    expect(session.isAlive).toBe(true);
    expect(session.status).toBe('Cancelled');
    expect(session.completion).toBe('Main: Cancelled');
    expect(scriptCharacters().length).toBe(1);
  });

  it('ends the instance: script characters are unloaded, the status is Ended and later events of it are ignored', () => {
    const { session, add, advance, scriptCharacters, results, player } = setup();
    const ann = add('Ann');
    add('robot');
    session.loadText(FOREVER, 'file', 'forever');
    session.run();
    advance(1000);
    expect(session.removeBlockedReason(scriptCharacters()[0]!)).toBe('Owned by the running script — use End');
    expect(session.removeBlockedReason(player.characters.find((c) => c.agent === ann)!)).toBe('Bound to the script as host character "Ann" — End the script first');
    expect(session.hostBindingOf(ann)).toBe('Ann');
    const old = results[results.length - 1]!;
    expect(old.scriptEvents.length).toBeGreaterThan(0);
    session.end();
    expect(session.instance).toBeNull();
    expect(session.shownInstance!.isDisposed).toBe(true);
    expect(scriptCharacters().length).toBe(0);
    expect(session.status).toBe('Ended');
    expect(session.hostBindingOf(ann)).toBeNull();
    expect(session.removeBlockedReason(player.characters.find((c) => c.agent === ann)!)).toBeNull();
    const count = session.events.length;
    advance(500);
    // A new Run replaces the shown instance: a late result of the ended one is stale.
    session.run();
    advance(100);
    const before = session.events.length;
    session.take(old);
    expect(session.events.length).toBe(before);
    expect(count).toBeGreaterThan(0);
    expect(player.notes.some((n) => n.text === 'Ended the script instance.')).toBe(true);
  });

  it('runs repeatedly: every Run ends the previous instance and starts with a fresh events list', () => {
    const { session, add, advance, scripts, player } = setup();
    add('Ann');
    session.loadText(SEQUENCE, 'file', 'sequence');
    session.run();
    advance(20_000);
    const first = session.instance!;
    expect(session.status).toBe('Completed');
    session.run();
    expect(first.isDisposed).toBe(true);
    expect(session.instance).not.toBe(first);
    expect(scripts.instances.length).toBe(1);
    expect(session.events.length).toBe(0);
    advance(20_000);
    expect(session.status).toBe('Completed');
    expect(session.events.filter((e) => e.type === 'script-started').length).toBe(1);
    expect(player.notes.filter((n) => n.text === 'Ended the script instance (a new Run).').length).toBe(1);
  });

  it('keeps the run\'s snapshot when the text is edited or replaced during a run', () => {
    const { session, add, advance } = setup();
    add('Ann');
    session.loadText(SEQUENCE, 'file', 'sequence');
    session.run();
    advance(50);
    session.text = 'Version 1.0\n' + session.text.replace('Version 1.0\n', '\n\n\n');
    expect(session.editedSinceRun).toBe(true);
    expect(session.status).toBe('Running');
    session.loadText(TEMPLATE, 'new', 'New script');
    expect(session.editedSinceRun).toBe(true);
    expect(session.isAlive).toBe(true);
    advance(20_000);
    expect(session.status).toBe('Completed');
    // Lines of events refer to the text of the run.
    expect(Math.max(...session.events.map((e) => e.line ?? 0))).toBeLessThanOrEqual(10);
    expect(session.runCheck!.text).toBe(SEQUENCE);
  });

  it('reports clicks and double clicks to a script with handlers (Idle, handlers active)', () => {
    const { session, add, advance, scriptCharacters } = setup();
    add('owl');
    session.loadText(readExample('10-character-events.charscript')!, 'example', '10-character-events.charscript');
    expect(session.run()).toBe(true);
    advance(20_000);
    expect(session.status).toBe('Idle (handlers active)');
    const owl = scriptCharacters()[0]!.agent;
    session.reportClick(owl, 1000);
    session.reportClick(owl, 1200);
    advance(50);
    expect(session.status).toBe('Running');
    advance(30_000);
    const started = session.events.filter((e) => e.type === 'script-started').map((e) => e.detail.replace(/^#\d+ /, ''));
    expect(started).toEqual(['Main', 'Owl_Click', 'Owl_Click', 'Owl_DoubleClick']);
    expect(session.status).toBe('Idle (handlers active)');
  });

  it('reports a listener error as the message and stays consistent', () => {
    const { session, add, advance, scripts, player } = setup();
    add('Ann');
    add('robot');
    session.loadText(FOREVER, 'file', 'forever');
    session.run();
    advance(500);
    scripts.onCharacterUnloaded = () => { throw new Error('listener broke'); };
    session.end();
    expect(session.message).toMatch(/listener broke/);
    expect(session.instance).toBeNull();
    expect(session.isAlive).toBe(false);
    expect(player.notes.some((n) => n.error && /listener broke/.test(n.text))).toBe(true);
    scripts.onCharacterUnloaded = null;
    expect(session.run()).toBe(true);
    expect(session.message).toBeNull();
  });

  it('bounds the events list', () => {
    const { session, add, advance } = setup();
    add('Ann');
    session.loadText('Version 1.0\nDim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("Ann")\n    Dim i As Long\n    For i = 1 To 400\n        A.Play "Wave"\n    Next\nEnd Sub\n', 'file', 'many');
    session.run();
    advance(400 * 400);
    expect(session.status).toBe('Completed');
    expect(session.events.length).toBe(ScriptSession.MAX_EVENTS);
    expect(session.events[session.events.length - 1]!.type).toBe('script-ended');
  });
});

describe('package scripts', () => {
  const SCRIPT = `Version 1.0
Event Said(ByVal Text As String)
Dim G As Character
Dim Host As Character
Public Sub Main()
    Set Host = HostCharacter("helper")
    Set G = LoadCharacter("guide")
    RaiseEvent Said(PREFIX & LoadResString("greeting"))
End Sub
`;

  function packWithScripts(): CharacterPack {
    const p = new TestPack(TestPack.baseManifest('en,cs'));
    p.manifest['id'] = 'org.example.player';
    p.character('guide', exampleCharacterBytes, 'characters/guide.acs');
    for (const language of ['en', 'cs']) {
      p.script('main', SCRIPT.replace('PREFIX', `"${language}:"`), {
        language, path: `scripts/main.${language}.charscript`, configure: (e) => (e['hostCharacters'] = ['helper']),
      });
    }
    p.script('neutral', SCRIPT.replace('PREFIX', '"neutral:"'), { configure: (e) => (e['hostCharacters'] = ['helper']) });
    p.resource('greeting', 'text/plain', enc('Hello'), { language: 'en', path: 'resources/greeting.en.txt' });
    p.resource('greeting', 'text/plain', enc('Ahoj'), { language: 'cs', path: 'resources/greeting.cs.txt' });
    return p.openValid();
  }

  const said = (session: ScriptSession) => session.events.filter((e) => e.type === 'script-raised').map((e) => e.detail.replace(/^#\d+ /, ''));

  it('opens a package script, binds the manifest host character, resolves resources and runs it', () => {
    const { session, packages, add, advance, scriptCharacters } = setup();
    packages.pack = packWithScripts();
    expect(session.openFromPackage('main')).toBe(true);
    expect(session.kind).toBe('package');
    expect(session.name).toBe('org.example.player: main (en)');
    expect(session.isPackageScript).toBe(true);
    expect(session.isEditedCopy).toBe(false);
    expect(session.fileName).toBe('main.charscript');
    session.validate();
    expect(session.rows.map((r) => [r.kindText, r.name, r.selectable, r.note])).toEqual([
      ['LoadCharacter', 'guide', false, 'from the package'],
      ['Host character', 'helper', true, 'a loaded character (never unloaded by the script)'],
      ['Resource', 'greeting', false, 'from the package (package default)'],
    ]);
    expect(session.canRun).toBe(false);
    expect(session.run()).toBe(false);
    const helper = add('Helper');
    session.bind(session.rows[1]!, helper);
    expect(session.blockReason).toBeNull();
    expect(session.canRun).toBe(true);
    expect(session.run()).toBe(true);
    expect(session.runLabel).toBe('package script');
    advance(5000);
    expect(said(session)).toEqual(['Said("en:Hello")']);
    expect(scriptCharacters().map((c) => c.displayName)).toEqual(['guide (script)']);
    expect(session.status).toBe('Completed');
    expect(session.hostBindingOf(helper)).toBe('helper');
  });

  it('reports unsatisfied manifest host requirements', () => {
    const { session, packages, add } = setup();
    packages.pack = packWithScripts();
    add('Other');
    session.openFromPackage('main');
    session.validate();
    expect(session.missingBindings.map((r) => r.name)).toEqual(['helper']);
    expect(session.blockReason).toBe('Unsatisfied host requirements: host character "helper"');
    expect(session.canRun).toBe(false);
  });

  it('selects the script and resource variants by the Resource language, with fallback', () => {
    const { session, packages, add, advance } = setup();
    packages.pack = packWithScripts();
    add('helper');
    session.openFromPackage('main');
    packages.language = 'cs';
    session.languageChanged();
    expect(session.name).toBe('org.example.player: main (cs)');
    expect(session.run()).toBe(true);
    advance(5000);
    expect(said(session)).toEqual(['Said("cs:Ahoj")']);
    // A language the package lacks falls back to the package's languages (en first).
    packages.language = 'de';
    session.languageChanged();
    expect(session.name).toBe('org.example.player: main (en)');
    session.run();
    advance(5000);
    expect(said(session)).toEqual(['Said("en:Hello")']);
    // The language-neutral script reads the resource in the Resource language, else the package's first language.
    session.openFromPackage('neutral');
    packages.language = 'cs';
    session.languageChanged();
    session.validate();
    expect(session.rows.find((r) => r.kind === 'resource')!.note).toBe('from the package (cs)');
    session.run();
    advance(5000);
    expect(said(session)).toEqual(['Said("neutral:Ahoj")']);
    packages.language = 'de';
    session.languageChanged();
    session.run();
    advance(5000);
    expect(said(session)).toEqual(['Said("neutral:Hello")']);
  });

  it('runs an edited copy with the package resolver and never changes the package', () => {
    const { session, packages, add, advance } = setup();
    const pack = packWithScripts();
    packages.pack = pack;
    add('helper');
    session.openFromPackage('main');
    session.text = session.text.replace('"en:"', '"edited:"');
    expect(session.isEditedCopy).toBe(true);
    expect(session.fileName).toBe('main-edited.charscript');
    expect(session.run()).toBe(true);
    expect(session.runLabel).toBe('edited copy');
    advance(5000);
    expect(said(session)).toEqual(['Said("edited:Hello")']);
    expect(pack.readScript('main', ['en']).text).toContain('"en:"');
    // An unmodified script follows the Resource language; an edited copy keeps its text.
    packages.language = 'cs';
    session.languageChanged();
    expect(session.text).toContain('"edited:"');
  });

  it('ends an instance created from a package before the package closes', () => {
    const { session, packages, add, advance, scriptCharacters, player } = setup();
    const pack = packWithScripts();
    packages.pack = pack;
    add('helper');
    session.openFromPackage('main');
    session.run();
    advance(100);
    session.endIfFrom(packWithScripts(), 'replaced');
    expect(session.isAlive).toBe(true);
    session.endIfFrom(pack, 'closed');
    expect(session.isAlive).toBe(false);
    expect(scriptCharacters().length).toBe(0);
    expect(player.notes.some((n) => n.text === 'Ended the script instance (package closed).')).toBe(true);
    pack.close();
    packages.pack = null;
    expect(session.isPackageScript).toBe(false);
    expect(session.blockReason).toBeNull();
    // The text stays as a standalone script.
    session.validate();
    expect(session.rows.find((r) => r.kind === 'resource')!.note).toBe('not available outside a package');
  });

  it('does not open a script the package cannot read', () => {
    const { session, packages } = setup();
    expect(session.openFromPackage('main')).toBe(false);
    packages.pack = packWithScripts();
    expect(session.openFromPackage('missing')).toBe(false);
    expect(session.kind).toBe('new');
  });
});
