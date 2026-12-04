// The `debugInspect` step of `script-run` (Conformance.md §13.5 "Inspection"): records the execution contexts, the frames of the requested
// contexts, the module variables and pages of array elements through the public inspection operations of CharacterScript.md §16.6, in
// canonical form. It only reads; the run continues exactly as without the step.
import type { CharacterAgent } from '../../src/index.js';
import type { ScriptDebugVariable, ScriptExecutionContext, ScriptHostInstance } from '../../src/script/index.js';
import { ConformanceError, milli, type Value } from './canonical.js';
import { int, isObj, listOrEmpty, text, type Obj } from './script-kinds.js';
import { toTyped } from './typed-values.js';

const MEMBERS = ['op', 'instance', 'frames', 'module', 'elements'];

/** One `inspections` record of CF §13.5. */
export function recordInspection(index: number, instance: ScriptHostInstance, step: Obj, agentName: (agent: CharacterAgent) => string): Value {
  for (const key of Object.keys(step)) if (!MEMBERS.includes(key)) throw new ConformanceError('fixture', 'Unknown debugInspect member: ' + key);
  const contexts = instance.executionContexts();
  const frames: Value[] = [];
  for (const request of requests(step, 'frames')) {
    const context = find(contexts, request);
    frames.push({
      execution: int(request, 'execution'), branch: path(request),
      frames: context === undefined ? [] : instance.frames(context).map((f): Value => ({
        procedure: f.procedure, statement: f.statement, variables: variables(f.variables, agentName),
      })),
    });
  }
  const moduleFlag = step['module'];
  const module = moduleFlag === true ? variables(instance.moduleVariables({ elements: false }), agentName) : null;
  const elements: Value[] = [];
  for (const request of requests(step, 'elements')) {
    let variable: ScriptDebugVariable | undefined;
    const name = text(request, 'variable');
    if ('execution' in request) {
      const context = find(contexts, request);
      if (context === undefined) throw new ConformanceError('fixture', 'An element page names a context that does not exist.');
      const frame = instance.frames(context)[int(request, 'frame', 0)];
      variable = frame?.variables.find((v) => v.name === name);
    } else {
      variable = instance.moduleVariables({ elements: false }).find((v) => v.name === name);
    }
    for (const field of listOrEmpty(request, 'fields')) variable = variable?.children?.find((c) => c.name === field);
    if (variable?.array == null) throw new ConformanceError('fixture', 'An element page names a variable that is not an array.');
    elements.push(variables(instance.arrayElements(variable, int(request, 'start', 0), int(request, 'count')), agentName));
  }
  return {
    step: index, suspended: instance.isSuspended, suspendPending: instance.suspendPending,
    contexts: contexts.map(context), frames, module, elements,
  };
}

function requests(step: Obj, key: string): Obj[] {
  return listOrEmpty(step, key).map((r) => {
    if (!isObj(r)) throw new ConformanceError('fixture', `An item of '${key}' is not an object.`);
    return r;
  });
}

function path(request: Obj): Value {
  return listOrEmpty(request, 'branch').map((b) => {
    if (typeof b !== 'number') throw new ConformanceError('fixture', 'A branch path lists statement ids.');
    return b;
  });
}

function find(contexts: readonly ScriptExecutionContext[], request: Obj): ScriptExecutionContext | undefined {
  const execution = int(request, 'execution');
  const branch = path(request) as number[];
  return contexts.find((c) => c.execution.id === execution && c.branch.length === branch.length && c.branch.every((b, i) => b === branch[i]));
}

function context(c: ScriptExecutionContext): Value {
  return {
    execution: c.execution.id, branch: [...c.branch], kind: c.kind, parent: c.parent === null ? null : [...c.parent],
    parallel: c.parallel === null ? null : { statement: c.parallel.statement, any: c.parallel.any, index: c.parallel.position },
    state: c.state, wait: c.wait, until: c.wakeTimeMs === null ? null : milli(c.wakeTimeMs),
    procedure: c.procedure, statement: c.statement, suspension: c.isSuspension,
    callStack: c.callStack.map((f): Value => ({ procedure: f.procedure, statement: f.statement })),
  };
}

function variables(list: readonly ScriptDebugVariable[], agentName: (agent: CharacterAgent) => string): Value[] {
  return list.map((v): Value => ({
    name: v.name, type: v.type, category: v.category, passing: v.passing, withEvents: v.withEvents,
    line: v.declaration === null ? null : v.declaration.startLine, column: v.declaration === null ? null : v.declaration.startColumn,
    value: value(v, agentName),
  }));
}

function value(v: ScriptDebugVariable, agentName: (agent: CharacterAgent) => string): Value {
  const a = v.array;
  if (a !== null) {
    return {
      array: {
        elementType: a.elementType, allocated: a.allocated, fixed: a.fixed, rank: a.rank,
        bounds: a.allocated ? a.bounds.map((b): Value => [b.lower, b.upper]) : null, count: a.count,
      },
    };
  }
  if (v.value !== null) return toTyped(v.value);
  if (v.children !== null) return { fields: variables(v.children, agentName) };
  switch (v.objectKind) {
    case 'character': return { character: agentName(v.agent!) };
    case 'resource': return { resource: v.object };
    case 'host-object': return { hostObject: v.object };
    default: return null;
  }
}
