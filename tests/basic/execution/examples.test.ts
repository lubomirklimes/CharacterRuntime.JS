// The approved example programs run on the engine with a fake host that completes every request and host call at once.
import { describe, expect, it } from 'vitest';
import { ScalarType } from '../../../src/basic/binding/index.js';
import { ScriptOperation } from '../../../src/basic/execution/index.js';
import { ScriptValue } from '../../../src/basic/values/index.js';
import { example, exampleNames } from '../syntax/support.js';
import { TestHost, instance } from './support.js';

function runExample(name: string): { entry: string; status: string; error: number | undefined }[] {
  const source = example(name);
  const results: { entry: string; status: string; error: number | undefined }[] = [];
  const probe = instance(source, new TestHost());
  const entries = probe.program.procedures.filter((p) => p.isEntry);
  for (const entry of entries) {
    const host = new TestHost();
    host.resStrings.set('welcome-text', 'Welcome!');
    host.onInvoke = (call) => ScriptOperation.done(probeType(call.member));
    const inst = instance(source, host);
    const args = entry.parameters.filter((p) => !p.isOptional).map((p) => ScriptValue.defaultValue((p.type as ScalarType).scalar));
    const run = inst.run(entry.name, args);
    expect(run.refusals).toEqual([]);
    const execution = run.execution!;
    host.advanceFully(inst, 0);
    // events the examples wait for
    for (let round = 0; round < 3 && execution.status === 'running'; round++) {
      for (const c of host.characters.values()) {
        inst.deliverEvent(c, 'Click', []);
        inst.deliverEvent(c, 'DoubleClick', []);
      }
      for (const o of host.hostObjects.values()) {
        inst.deliverEvent(o, 'RunFinished', [ScriptValue.boolean(true)]);
        inst.deliverEvent(o, 'TextChanged', []);
      }
      host.advanceFully(inst, host.now + 1_000_000);
    }
    results.push({ entry: entry.name, status: execution.status, error: execution.error?.number });
    inst.dispose();
    expect(inst.account.cells).toBe(0);
  }
  return results;
}

/** A host function's value (`LineCount` is the only host function of the examples' interface). */
function probeType(member: string): ScriptValue | undefined {
  return member === 'LineCount' ? ScriptValue.long(10) : undefined;
}

describe('approved examples', () => {
  for (const name of exampleNames()) {
    it(name, () => {
      const results = runExample(name);
      expect(results.length).toBeGreaterThan(0);
      for (const r of results) expect(['completed', 'running', 'ended'], `${name} ${r.entry}: ${r.status} ${r.error}`).toContain(r.status);
    });
  }
});
