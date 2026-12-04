// Consumer of the CharacterScript entry ('./script'): parse and validate with diagnostics, a deterministic BASIC-only evaluation through
// ScriptEvalRunner, a script driving a host character (Show, Speak, Wait, Play) through ScriptHost on a manual clock, the debugger's
// inspection (execution contexts, frames, variable categories, array metadata and pages, a cancelled pending pause) and the semantic model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AgentHost, CharacterSource, ManualClock } from '@lubomirklimes/character-runtime';
import { CharacterScript, ScriptBindings, ScriptEvalRunner, ScriptHost } from '@lubomirklimes/character-runtime/script';
import { EVAL_EXPECTED, EVAL_PROGRAM, HOST_SCRIPT } from './programs.mjs';

// parse: a syntax error with its position
const broken = CharacterScript.parse('Version 1.0\nPublic Sub Main()\n    X = 1 +\nEnd Sub\n');
assert.equal(broken.success, false);
assert.deepEqual(broken.diagnostics.filter((d) => d.isError).map((d) => d.code), ['unexpected-token']);

// validate: the binder's static diagnostics
const parsed = CharacterScript.parse('Version 1.0\nPublic Sub Main()\n    Dim N As Long\n    N = Foo(2)\nEnd Sub\n');
assert.equal(parsed.success, true);
const diagnostics = CharacterScript.validate(parsed.tree);
assert.deepEqual(diagnostics.map((d) => d.code), ['unknown-name']);
assert.match(String(diagnostics[0]), /^4:9 error unknown-name/);

// a deterministic evaluation
const result = ScriptEvalRunner.run(EVAL_PROGRAM, { seed: 7 });
assert.equal(result.diagnostics, undefined, String(result.diagnostics));
const raised = result.raised.map((r) => r.arguments.map((a) => a.stringValue).join(','));
console.log('EVAL ' + JSON.stringify({ status: result.status, raised }));
assert.equal(result.status, 'completed');
assert.deepEqual(raised, EVAL_EXPECTED);

// a script on a host character
const clock = new ManualClock();
const agents = new AgentHost(clock);
const scripts = new ScriptHost(agents, clock);
const helper = agents.create(CharacterSource.fromBytes(readFileSync('inputs/runtime.acs'), 'runtime.acs'), { name: 'helper', idle: false });
const tree = CharacterScript.parse(HOST_SCRIPT).tree;
const created = scripts.createInstance(tree, new ScriptBindings().bindCharacter('helper', helper));
assert.equal(created.succeeded, true, created.refusals.join(', ') + created.diagnostics.map(String).join('; '));
const said = [];
created.instance.onEventRaised = (e) => said.push(`${e.arguments[0].stringValue}@${scripts.processedTime}`);
const execution = created.instance.run().get();
const runtime = [];
for (let t = 50; execution.state === 'running' && t <= 20_000; t += 50) runtime.push(...scripts.advance(t).runtimeEvents);
assert.equal(execution.state, 'completed', String(execution.error));
assert.deepEqual(said, ['shown@200', 'done@2300']);
assert.deepEqual(runtime.filter((e) => e.type === 'request-completed').map((e) => `${e.kind}@${e.timeMs}`),
  ['show@200', 'speak@1500', 'wait@2000', 'play@2300']);
scripts.dispose();
agents.dispose();

// debugger inspection (§16.6) and the semantic model (§16.7)
const INSPECTED = 'Version 1.0\nDim Values(1 To 3) As Long\n\nPublic Sub Main()\n    Dim N As Long\n    Values(2) = 7\n    Parallel\n    Branch\n'
  + '        N = 1\n        Sleep 100\n    Branch\n        Sleep 50\n    End Parallel\nEnd Sub\n';
const inspectedTree = CharacterScript.parse(INSPECTED).tree;
const model = CharacterScript.analyze(inspectedTree);
assert.equal(model.isComplete, true);
assert.deepEqual(model.symbols.map((s) => `${s.name}:${s.kind}`), ['Values:module-variable', 'Main:sub', 'N:local']);
assert.equal(model.symbolAt(INSPECTED.indexOf('Values(2)')).name, 'Values');
const debugClock = new ManualClock();
const debugAgents = new AgentHost(debugClock);
const debugScripts = new ScriptHost(debugAgents, debugClock);
const inspected = debugScripts.createInstance(inspectedTree, new ScriptBindings()).instance;
const debugged = inspected.run().get();
debugScripts.advance(0);
const contexts = inspected.executionContexts();
assert.deepEqual(contexts.map((c) => `${c.kind} ${c.state} ${c.wait} ${c.branch.length}`),
  ['execution waiting branches 0', 'branch waiting sleep 1', 'branch waiting sleep 1']);
assert.deepEqual(inspected.frames(contexts[0])[0].variables.map((v) => `${v.name} ${v.category} ${v.value.longValue}`), ['N local 1']);
const values = inspected.moduleVariables({ elements: false })[0];
assert.deepEqual([values.name, values.category, values.array.elementType, values.array.count, values.array.bounds[0].lower], ['Values', 'module', 'Long', 3, 1]);
assert.equal(inspected.arrayInfo(values).count, 3);
assert.deepEqual(inspected.arrayElements(values, 1, 1).map((e) => `${e.name}=${e.value.longValue} ${e.category}`), ['(2)=7 element']);
inspected.suspend();
assert.equal(inspected.suspendPending, true);
assert.equal(inspected.cancelSuspend(), true);
for (let t = 10; debugged.state === 'running' && t <= 1000; t += 10) debugScripts.advance(t);
assert.equal(debugged.state, 'completed');
assert.equal(debugScripts.processedTime, 100);
debugScripts.dispose();
debugAgents.dispose();
console.log('script consumer ok');
