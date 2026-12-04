// Consumer of the integration entry ('./scriptpack'): validates a package with a script and a character deep through ScriptPackChecker,
// loads the script with PackScripts and runs it on a ScriptHost with a manual clock. The classes are shared across the entries.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AgentHost, CharacterSource, ManualClock } from '@lubomirklimes/character-runtime';
import { CharacterPack, formatPackDiagnostic } from '@lubomirklimes/character-runtime/pack';
import { ScriptHost } from '@lubomirklimes/character-runtime/script';
import { PackScripts, ScriptPackChecker } from '@lubomirklimes/character-runtime/scriptpack';

const opened = CharacterPack.open(new Uint8Array(readFileSync('inputs/pack-basic.charpack')));
assert.equal(opened.succeeded, true, JSON.stringify(opened.error));
const pack = opened.pack;
assert.ok(pack.openCharacter('guide').source instanceof CharacterSource, 'one CharacterSource class across the entries');
const report = pack.validate('deep', new ScriptPackChecker());
assert.equal(report.result, 'valid', report.diagnostics.map(formatPackDiagnostic).join('; '));

const outcomes = [];
for (const language of ['en', 'cs']) {
  const loaded = PackScripts.loadScript(pack, 'intro', [language]);
  assert.equal(loaded.succeeded, true, JSON.stringify(loaded.error));
  assert.equal(loaded.language, language);
  const clock = new ManualClock();
  const agents = new AgentHost(clock);
  const scripts = new ScriptHost(agents, clock);
  const created = loaded.createInstance(scripts);
  assert.equal(created.succeeded, true, created.refusals.join(', '));
  const execution = created.instance.run().get();
  const runtimeEvents = [];
  for (let t = 50; execution.state === 'running' && t <= 30_000; t += 50) runtimeEvents.push(...scripts.advance(t).runtimeEvents);
  assert.equal(execution.state, 'completed', String(execution.error));
  assert.equal(agents.agents.length, 1, 'the script loaded the package character');
  const speech = runtimeEvents.find((e) => e.type === 'speech-started');
  assert.ok(speech, 'the script spoke');
  outcomes.push(`${language}: ${speech.text.slice(0, 20)} @${speech.timeMs}`);
  scripts.dispose();
  agents.dispose();
}
console.log(outcomes.join(' | '));
assert.deepEqual(outcomes, ['en: Hello! Welcome to th @100', 'cs: Dobrý den! @100']);
pack.close();
console.log('scriptpack consumer ok');
