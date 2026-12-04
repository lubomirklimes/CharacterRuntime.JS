// No retention: after run, settle and dispose, the instance, its program and syntax tree, its executions and their fibers (Parallel
// branches, handler executions) are released once the host lets go of them. JavaScript collects cycles, so these tests check that
// nothing outside the run (a module-level cache, a registry, a host callback) keeps them reachable: weak references observed after a
// full garbage collection.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { BoundProgram } from '../../../src/basic/binding/index.js';
import type { ScriptExecution, ScriptFiber, ScriptInstance } from '../../../src/basic/execution/index.js';
import { TestHost, outEvent, start } from './support.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** Weak observers of everything a run creates. */
class Watch {
  instance: WeakRef<ScriptInstance> | undefined;
  program: WeakRef<BoundProgram> | undefined;
  tree: WeakRef<object> | undefined;
  host: WeakRef<TestHost> | undefined;
  readonly executions: WeakRef<ScriptExecution>[] = [];
  readonly fibers: WeakRef<ScriptFiber>[] = [];

  seeInstance(instance: ScriptInstance): void {
    this.instance = new WeakRef(instance);
    this.program = new WeakRef(instance.program);
    this.tree = new WeakRef(instance.program.tree);
    for (const e of instance.executions) this.seeExecution(e);
    for (const b of instance.branches()) {
      this.fibers.push(new WeakRef(b.execution.root));
      this.seeExecution(b.execution);
    }
    const stack = instance.executions.map((e) => e.root);
    for (let f = stack.pop(); f !== undefined; f = stack.pop()) {
      this.fibers.push(new WeakRef(f));
      stack.push(...(f.children ?? []));
    }
  }

  seeExecution(e: ScriptExecution): void {
    this.executions.push(new WeakRef(e));
  }

  async expectReleased(): Promise<void> {
    // a WeakRef keeps its target alive until the end of the current job
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    gc();
    expect(this.instance?.deref(), 'instance').toBeUndefined();
    expect(this.program?.deref(), 'program').toBeUndefined();
    expect(this.tree?.deref(), 'syntax tree').toBeUndefined();
    expect(this.host?.deref(), 'host').toBeUndefined();
    expect(this.executions.every((w) => w.deref() === undefined), 'executions').toBe(true);
    expect(this.fibers.every((w) => w.deref() === undefined), 'fibers').toBe(true);
  }
}

const parallel = outEvent + `Public Sub Main()
    Parallel
    Branch
        Sleep 10
        RaiseEvent Out("a")
    Branch
        Parallel Any
        Branch
            Sleep 5
        Branch
            Sleep 50
        End Parallel
    End Parallel
End Sub
`;

describe('ExecReleaseTests', () => {
  it('emptyMain_RunSettleDispose_ReleasesEverything', async () => {
    const watch = new Watch();
    (() => {
      const host = new TestHost();
      watch.host = new WeakRef(host);
      const { instance, execution } = start('Public Sub Main()\nEnd Sub\n', host);
      watch.seeInstance(instance);
      watch.seeExecution(execution);
      watch.fibers.push(new WeakRef(execution.root));
      expect(execution.status).toBe('completed');
      instance.dispose();
    })();
    await watch.expectReleased();
  });

  it('parallel_Completed_ReleasesEverything', async () => {
    const watch = new Watch();
    (() => {
      const host = new TestHost();
      watch.host = new WeakRef(host);
      const { instance, execution } = start(parallel, host);
      watch.seeInstance(instance); // while the branches run
      watch.seeExecution(execution);
      host.advance(instance, 100);
      expect(execution.status).toBe('completed');
      expect(host.out).toEqual(['Out a']);
      instance.dispose();
    })();
    await watch.expectReleased();
  });

  it('parallel_DisposedWhileBranchesWait_ReleasesEverything', async () => {
    const watch = new Watch();
    (() => {
      const host = new TestHost();
      watch.host = new WeakRef(host);
      const { instance, execution } = start(parallel, host);
      watch.seeInstance(instance);
      host.advance(instance, 7);
      instance.dispose();
      expect(execution.status).toBe('cancelled');
    })();
    await watch.expectReleased();
  });

  it('handlerRuns_AndPendingRequest_ReleasesEverything', async () => {
    const watch = new Watch();
    (() => {
      const host = new TestHost();
      watch.host = new WeakRef(host);
      const { instance } = start(outEvent + `Dim WithEvents Owl As Character
Public Sub Main()
    Set Owl = LoadCharacter("owl")
End Sub
Private Sub Owl_Click()
    RaiseEvent Out("click")
    Owl.Play "Wave"
End Sub
`, host);
      watch.seeInstance(instance);
      instance.deliverEvent(host.character('owl'), 'Click', []);
      host.advance(instance, 0);
      watch.seeInstance(instance); // the handler execution, waiting for its request
      expect(host.out).toEqual(['Out click']);
      expect(host.pending).toHaveLength(1);
      instance.dispose();
    })();
    await watch.expectReleased();
  });
});
