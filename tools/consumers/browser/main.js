// Browser consumer, bundled by Vite from the installed package: the runtime (through './browser', without BrowserCharacterHost), a
// CharacterScript parse/bind/validate and evaluation, a package opened, validated deep and its script run. The result is published on
// `window.consumerResult` as { ok, checks, failures, eval }.
import { AgentHost, CharacterSource, ManualClock } from '@lubomirklimes/character-runtime/browser';
import { CharacterScript, ScriptEvalRunner, ScriptHost } from '@lubomirklimes/character-runtime/script';
import { CharacterPack, formatPackDiagnostic } from '@lubomirklimes/character-runtime/pack';
import { PackScripts, ScriptPackChecker } from '@lubomirklimes/character-runtime/scriptpack';
import { EVAL_EXPECTED, EVAL_PROGRAM } from '../programs.mjs';

const checks = [];
const failures = [];
function check(name, condition, detail = '') {
  (condition ? checks : failures).push(condition ? name : `${name}: ${detail}`);
}

async function bytesOf(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function main() {
  const acs = await bytesOf('/inputs/runtime.acs');
  const archive = await bytesOf('/inputs/pack-basic.charpack');

  // runtime
  const clock = new ManualClock();
  const agents = new AgentHost(clock);
  const agent = agents.create(CharacterSource.fromBytes(acs, 'runtime.acs'), { name: 'runtime', idle: false });
  const done = [];
  agent.on((e) => { if (e.type === 'request-completed') done.push(`${e.kind}@${e.timeMs}`); });
  agent.show();
  agent.play('Greet');
  for (let t = 0; t <= 1000; t += 50) { clock.set(t); agents.advance(); }
  check('runtime: Show and Play complete', done.join(' ') === 'show@200 play@500', done.join(' '));
  check('runtime: a frame composes', agent.composeFrame() !== null);
  agents.dispose();

  // CharacterScript: the binder (separate modules) must survive bundling
  const parsed = CharacterScript.parse('Version 1.0\nPublic Sub Main()\n    Dim N As Long\n    N = Foo(2)\nEnd Sub\n');
  const diagnostics = CharacterScript.validate(parsed.tree).map(String);
  check('script: validate reports the binder diagnostic', diagnostics.length === 1 && /^4:9 error unknown-name/.test(diagnostics[0]), diagnostics.join('; '));
  const bound = CharacterScript.bind(CharacterScript.parse('Version 1.0\nPublic Sub Main()\nEnd Sub\n').tree);
  check('script: bind produces an executable program', bound.program.isExecutable === true);
  const result = ScriptEvalRunner.run(EVAL_PROGRAM, { seed: 7 });
  const raised = result.raised.map((r) => r.arguments.map((a) => a.stringValue).join(','));
  check('script: ScriptEvalRunner result', result.status === 'completed' && JSON.stringify(raised) === JSON.stringify(EVAL_EXPECTED), JSON.stringify(raised));

  // pack + scriptpack
  const opened = CharacterPack.open(archive);
  check('pack: opens', opened.succeeded, JSON.stringify(opened.error));
  const pack = opened.pack;
  check('one CharacterSource class across ./browser and ./pack', pack.openCharacter('guide').source instanceof CharacterSource);
  const blobOpened = await CharacterPack.openAsync(new Blob([archive]));
  check('pack: opens from a Blob', blobOpened.succeeded, JSON.stringify(blobOpened.error));
  const report = pack.validate('deep', new ScriptPackChecker());
  check('pack: deep validation with ScriptPackChecker', report.result === 'valid', report.diagnostics.map(formatPackDiagnostic).join('; '));
  check('pack: damaged archive diagnostic', CharacterPack.open(archive.slice(0, 100)).error?.code === 'archive-structure');
  const loaded = PackScripts.loadScript(pack, 'intro', ['en']);
  check('scriptpack: loads the script', loaded.succeeded, JSON.stringify(loaded.error));
  const scriptClock = new ManualClock();
  const scriptAgents = new AgentHost(scriptClock);
  const scripts = new ScriptHost(scriptAgents, scriptClock);
  const execution = loaded.createInstance(scripts).get().run().get();
  for (let t = 50; execution.state === 'running' && t <= 30_000; t += 50) scripts.advance(t);
  check('scriptpack: the script completes', execution.state === 'completed', String(execution.error));
  scripts.dispose();
  scriptAgents.dispose();
  return { ok: failures.length === 0, checks, failures, eval: { status: result.status, raised } };
}

window.consumerResult = main().catch((e) => ({ ok: false, checks, failures: [...failures, `exception: ${e?.stack ?? e}`] }));
window.consumerResult.then((r) => { document.getElementById('result').textContent = JSON.stringify(r, null, 2); });
