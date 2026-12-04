// Translated from CharacterRuntime.NET (MIT).

import { ScriptDiagnostic, ScriptDiagnosticCodes as Codes } from '../syntax/script-diagnostic.js';
import { DoEventsStatement, VariableDeclarator, type ScriptNode } from '../syntax/script-nodes.js';
import { ASCII, type SourceSpan } from '../syntax/source-text.js';
import { Binder } from './binder.js';
import { ProcedureSummary, type CallSite, type Effects } from './binder-context.js';
import {
  BoundAssignment, BoundBinary, BoundBuiltinCall, BoundCallStatement, BoundConversion, BoundDo, BoundElementReference, BoundFieldReference,
  BoundFor, BoundIf, BoundIntrinsicCall, BoundIs, BoundMemberCall, BoundNothing, BoundParallel, BoundProcedureCall, BoundPropertyAssignment,
  BoundPropertyRead, BoundRaiseEvent, BoundReference, BoundSelect, BoundSet, BoundUnary, BoundUnchecked, BoundWith, BoundWithReference,
  type BoundBlock, type BoundBranch, type BoundExpression, type BoundStatement, type Intrinsic,
} from './bound-nodes.js';
import type { EventKind, ProcedureSymbol, VariableSymbol } from './symbols.js';

declare module './binder.js' {
  interface Binder {
    sinks(): Effects[];
    recordWrite(target: BoundReference, at: ScriptNode): void;
    recordLease(target: BoundExpression, at: ScriptNode): void;
    recordCall(site: CallSite): void;
    recordSource(root: VariableSymbol, value: BoundExpression): void;
    resolveObjectName(intrinsic: Intrinsic, name: string, at: ScriptNode): void;
    analyze(): void;
  }
}

export function isText(type: string): boolean {
  return ASCII.equalsIgnoringCase(type, 'text/plain') || ASCII.equalsIgnoringCase(type, 'text/markdown');
}

export function isAudio(type: string): boolean {
  return ASCII.equalsIgnoringCase(type, 'audio/wav') || ASCII.equalsIgnoringCase(type, 'audio/mpeg');
}

// ───────────────────────────── recording during binding ─────────────────────────────

// ───────────────────────────── analyses ─────────────────────────────

/**
 * The may-write / may-lease / waits / DoEvents / End fixed point over the call graph (§7.4, §9.4, §9.5). A worklist re-examines the
 * callers of a procedure whose summary grew; the least fixed point is the same as the reference implementation's round-robin iteration.
 */
function summarize(b: Binder): void {
  const callers = new Map<ProcedureSymbol, Set<ProcedureSymbol>>();
  for (const p of b.procedures) {
    const s = new ProcedureSummary(p.parameters.length);
    b.summaries.set(p, s);
    const e = b.procedureEffects.get(p);
    if (e === undefined) continue;
    for (const v of e.writes) addUnit(p, s, v, true);
    for (const v of e.leases) addUnit(p, s, v, false);
    for (const k of e.waits) s.waits.add(k);
    s.doEvents = e.doEvents.length > 0;
    s.end = e.ends.length > 0;
    for (const site of e.calls) {
      let set = callers.get(site.callee);
      if (set === undefined) {
        set = new Set();
        callers.set(site.callee, set);
      }
      set.add(p);
    }
  }
  const queue: ProcedureSymbol[] = [...b.procedures];
  const queued = new Set(queue);
  while (queue.length > 0) {
    const p = queue.shift()!;
    queued.delete(p);
    const e = b.procedureEffects.get(p);
    if (e === undefined) continue;
    const s = b.summaries.get(p)!;
    let changed = false;
    for (const site of e.calls) {
      const c = b.summaries.get(site.callee)!;
      if (merge(s.writes, c.writes)) changed = true;
      if (merge(s.leases, c.leases)) changed = true;
      if (merge(s.waits, c.waits)) changed = true;
      if (c.doEvents && !s.doEvents) { s.doEvents = true; changed = true; }
      if (c.end && !s.end) { s.end = true; changed = true; }
      for (let i = 0; i < site.roots.length; i++) {
        const root = site.roots[i];
        if (root === undefined) continue;
        if (c.writeParameter[i] && (site.kinds[i] === 'reference' || site.kinds[i] === 'array') && addUnit(p, s, root, true)) changed = true;
        if (c.leaseParameter[i] && addUnit(p, s, root, false)) changed = true;
      }
    }
    if (!changed) continue;
    for (const caller of callers.get(p) ?? []) {
      if (queued.has(caller)) continue;
      queued.add(caller);
      queue.push(caller);
    }
  }
}

function merge<T>(into: Set<T>, from: ReadonlySet<T>): boolean {
  const before = into.size;
  for (const x of from) into.add(x);
  return into.size !== before;
}

function addUnit(p: ProcedureSymbol, s: ProcedureSummary, v: VariableSymbol, write: boolean): boolean {
  if (v.kind === 'parameter' && v.procedure === p) {
    const flags = write ? s.writeParameter : s.leaseParameter;
    if (flags[v.parameterIndex]) return false;
    flags[v.parameterIndex] = true;
    return true;
  }
  if (v.kind === 'module' || v.kind === 'static') {
    const set = write ? s.writes : s.leases;
    if (set.has(v)) return false;
    set.add(v);
    return true;
  }
  return false;
}

/** The storage units, object units and event kinds of a sink including those reached through its calls. */
function expand(b: Binder, e: Effects): { writes: Set<VariableSymbol>; leases: Set<VariableSymbol>; waits: Set<EventKind> } {
  const writes = new Set(e.writes);
  const leases = new Set(e.leases);
  const waits = new Set(e.waits);
  for (const site of e.calls) {
    const c = b.summaries.get(site.callee)!;
    merge(writes, c.writes);
    merge(leases, c.leases);
    merge(waits, c.waits);
    for (let i = 0; i < site.roots.length; i++) {
      const root = site.roots[i];
      if (root === undefined) continue;
      if (c.writeParameter[i] && (site.kinds[i] === 'reference' || site.kinds[i] === 'array')) writes.add(root);
      if (c.leaseParameter[i]) leases.add(root);
    }
  }
  return { writes, leases, waits };
}

/** `loop-variable-assigned` through a `ByRef` argument whose parameter the callee may write (§7.2, §7.4). */
function checkLoopVariables(b: Binder): void {
  for (const { variable, context } of b.forChecks) {
    for (const site of context.calls) {
      for (let i = 0; i < site.roots.length; i++) {
        if (site.kinds[i] !== 'reference' || site.roots[i] !== variable || !b.summaries.get(site.callee)!.writeParameter[i]) continue;
        b.currentStatement = site.syntax;
        b.report(Codes.loopVariableAssigned, site.arguments_[i] ?? site.syntax,
          `'${site.callee.name}' may write its ByRef parameter '${site.callee.parameters[i].name}', which receives the loop variable '${variable.name}'; pass (${variable.name}) or declare the parameter ByVal (CharacterScript.md §7.2, §7.4).`);
      }
    }
  }
}

function bySpan(units: Iterable<VariableSymbol>): VariableSymbol[] {
  return [...units].sort((x, y) => (x.span.start !== y.span.start ? x.span.start - y.span.start : ASCII.ordinalCompare(x.name, y.name)));
}

function intersection<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  const result = new Set<T>();
  for (const x of a) if (b.has(x)) result.add(x);
  return result;
}

/**
 * The static rules of `Parallel` (§9.4): `branch-assignment`, `character-conflict`, `event-observed-twice`, `invalid-in-branch`; and
 * the write sets for the run-time alias check.
 */
function checkParallels(b: Binder): void {
  for (const { block, branches: branchEffects } of b.parallels) {
    const expanded = branchEffects.map((e) => expand(b, e));
    for (let i = 0; i < expanded.length; i++) block.branches[i].writeSet.push(...bySpan(expanded[i].writes));
    b.currentStatement = block.syntax;
    const header = block.syntax.firstToken!;
    for (let i = 0; i < expanded.length; i++) {
      for (let j = i + 1; j < expanded.length; j++) {
        const shared = bySpan(intersection(expanded[i].writes, expanded[j].writes));
        if (shared.length > 0) {
          b.report(Codes.branchAssignment, header,
            `Branches ${i + 1} and ${j + 1} both write ${shared.map((v) => `'${v.name}'`).join(', ')}; a storage unit may be written by one branch only (CharacterScript.md §9.4).`,
            sites(branchEffects[i].writeSites, branchEffects[j].writeSites, shared, block.branches[i], block.branches[j]));
        }
        const leased = bySpan(intersection(expanded[i].leases, expanded[j].leases));
        if (leased.length > 0) {
          b.report(Codes.characterConflict, header,
            `Branches ${i + 1} and ${j + 1} both use ${leased.map((v) => `'${v.name}'`).join(', ')} for requests, property writes or host calls; one object belongs to one branch (CharacterScript.md §9.4).`,
            sites(branchEffects[i].leaseSites, branchEffects[j].leaseSites, leased, block.branches[i], block.branches[j]));
        }
        const events = [...intersection(expanded[i].waits, expanded[j].waits)].map(String).sort();
        if (events.length > 0) {
          b.report(Codes.eventObservedTwice, header, `Branches ${i + 1} and ${j + 1} both wait for ${events.join(', ')} (CharacterScript.md §9.4, §9.5).`,
            [block.branches[i].span, block.branches[j].span]);
        }
      }
    }
    for (const effects of branchEffects) {
      for (const node of [...effects.doEvents, ...effects.ends]) {
        b.currentStatement = node;
        b.report(Codes.invalidInBranch, node, `${node instanceof DoEventsStatement ? 'DoEvents' : 'End'} is not allowed in a Parallel branch (CharacterScript.md §9.4).`);
      }
      for (const site of effects.calls) {
        const s = b.summaries.get(site.callee)!;
        if (!s.doEvents && !s.end) continue;
        b.currentStatement = site.syntax;
        b.report(Codes.invalidInBranch, site.syntax,
          `'${site.callee.name}' reaches ${s.doEvents ? 'DoEvents' : 'End'}, which is not allowed in a Parallel branch or in a procedure called from one (CharacterScript.md §9.4).`);
      }
    }
  }
}

function sites(a: ReadonlyMap<VariableSymbol, ScriptNode>, b: ReadonlyMap<VariableSymbol, ScriptNode>, units: readonly VariableSymbol[],
  first: BoundBranch, second: BoundBranch): SourceSpan[] {
  const v = units[0];
  return [a.get(v)?.span ?? first.span, b.get(v)?.span ?? second.span];
}

/** `invalid-doevents`: `DoEvents` in a handler or in a procedure a handler calls (§9.5). */
function checkHandlers(b: Binder): void {
  for (const p of b.procedures) {
    const e = b.procedureEffects.get(p);
    if (p.handledEvent === undefined || e === undefined) continue;
    for (const node of e.doEvents) {
      b.currentStatement = node;
      b.report(Codes.invalidDoEvents, node, 'DoEvents is not allowed in an event handler: handlers never run inside another handler (CharacterScript.md §9.5).');
    }
    for (const site of e.calls) {
      if (!b.summaries.get(site.callee)!.doEvents) continue;
      b.currentStatement = site.syntax;
      b.report(Codes.invalidDoEvents, site.syntax,
        `'${site.callee.name}' reaches DoEvents, which is not allowed in an event handler or in a procedure called from one (CharacterScript.md §9.5).`);
    }
  }
}

/** `event-observed-twice`: an event kind with a handler and a `Wait For` (§9.5). */
function checkObservedTwice(b: Binder): void {
  for (const { kind, at } of b.waits) {
    const handler = b.handlers.get(kind);
    if (handler === undefined) continue;
    b.currentStatement = at;
    b.report(Codes.eventObservedTwice, at, `The event ${kind} has a handler (${handler.name}); it cannot also be taken by Wait For (CharacterScript.md §9.5).`,
      [handler.span]);
  }
}

// ───────────────────────────── resolution of names (§16.3) ─────────────────────────────

/**
 * The ids of the characters (or resources) an expression may refer to, in order of first appearance; undefined when unknown
 * (parameters, host characters, computed objects). A depth-first search over the `Set` sources of the variables, iterative.
 */
function sources(b: Binder, e: BoundExpression, loader: Intrinsic): string[] | undefined {
  const result: string[] = [];
  const seen = new Set<string>();
  const visited = new Set<VariableSymbol>();
  const stack: BoundExpression[] = [e];
  while (stack.length > 0) {
    const x = stack.pop()!;
    if (x instanceof BoundIntrinsicCall && x.intrinsic === loader) {
      const id = x.name!;
      if (!seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
      continue;
    }
    if (x instanceof BoundWithReference) {
      stack.push(x.with.target);
      continue;
    }
    if (!(x instanceof BoundReference)) return undefined;
    const root = x.root;
    if (root === undefined) return undefined;
    if (root.kind === 'parameter' || b.sourceUnknown.has(root)) return undefined;
    if (visited.has(root)) continue;
    visited.add(root);
    const values = b.setSources.get(root) ?? [];
    for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
  }
  return result;
}

/** Literal animation and state names against the characters, `Speak Audio:=` resources against their types (§16.3). */
function checkRequests(b: Binder): void {
  for (const { call, statement } of b.requestChecks) {
    b.currentStatement = statement;
    const member = call.member.character;
    if (member === 'Speak') {
      const resources = b.env?.resources;
      const audio = call.arguments[1];
      if (resources === undefined || audio === undefined) continue;
      const ids = sources(b, audio, 'loadResource');
      if (ids === undefined) continue;
      for (const id of ids) {
        const wrong = resources.find((r) => r.id === id && !isAudio(r.type));
        if (wrong !== undefined) {
          b.report(Codes.resourceType, audio.syntax, `Speak plays audio/wav or audio/mpeg resources; "${id}" is ${wrong.type} (CharacterScript.md §10.3).`);
        }
      }
      continue;
    }
    const characters = b.env?.characters;
    if (characters === undefined) continue;
    const argument = call.arguments[0]!;
    const isPlay = member === 'Play';
    const constant = argument.constant;
    if (constant === undefined) {
      b.warn(Codes.uncheckedName, argument.syntax, `The ${isPlay ? 'animation' : 'state'} name is computed and cannot be checked (CharacterScript.md §16.3).`);
      continue;
    }
    const candidates = sources(b, call.target, 'loadCharacter');
    if (candidates === undefined || candidates.length === 0) continue;
    const described = candidates.map((id) => characters.find((c) => c.id === id)).filter((c) => c !== undefined);
    if (described.length === 0) continue;
    const name = constant.stringValue ?? '';
    const has = (names: readonly string[] | undefined, n: string): boolean => (names ?? []).some((x) => ASCII.equalsIgnoringCase(x, n));
    const list = described.map((c) => `"${c.id}"`).join(', ');
    if (described.every((c) => !has(isPlay ? c.animations : c.states, name))) {
      b.report(isPlay ? Codes.unknownAnimation : Codes.unknownState, argument.syntax,
        `${list} has no ${isPlay ? 'animation' : 'state'} "${name}" (CharacterScript.md §8.3).`);
    } else if (described.every((c) => has(isPlay ? c.unavailableAnimations : c.unusableStates, name))) {
      b.report(isPlay ? Codes.unavailableAnimation : Codes.stateUnusable, argument.syntax,
        `The ${isPlay ? 'animation' : 'state'} "${name}" cannot be played by ${list} (CharacterScript.md §8.3).`);
    }
  }
}

// ───────────────────────────── warnings ─────────────────────────────

/** `unused-variable`: a declared variable that is never referenced. */
function checkUnused(b: Binder): void {
  for (const v of [...b.moduleVariables, ...b.locals]) {
    // a declaration with missing-type gives no unused-variable follow-on (§16.3)
    const declaration = v.declaration;
    if (v.referenced || !(declaration instanceof VariableDeclarator) || declaration.typeName === undefined) continue;
    b.currentStatement = declaration.parent;
    b.diagnostics.push(new ScriptDiagnostic(Codes.unusedVariable, 'warning', v.span, `The variable '${v.name}' is never used.`,
      Binder.statementIdOf(b.currentStatement)));
  }
}

/**
 * `state-preempted` (§9.1 case 6): a `PlayState` followed in the same block by a request on the same character with no other blocking
 * statement in between.
 */
function checkStatePreempted(b: Binder): void {
  for (const p of b.procedures) {
    if (p.body === undefined) continue;
    for (const block of blocks(p.body)) {
      const statements = block.statements;
      for (let i = 0; i < statements.length; i++) {
        const first = statements[i];
        if (!(first instanceof BoundCallStatement) || !(first.call instanceof BoundMemberCall) || first.call.member.character !== 'PlayState') continue;
        const key = targetKey(first.call.target);
        for (let j = i + 1; j < statements.length; j++) {
          const next = statements[j];
          if (next instanceof BoundCallStatement && next.call instanceof BoundMemberCall) {
            const call = next.call;
            if (call.member.isRequest) {
              if (targetKey(call.target) === key && !containsCall(call.target) && call.arguments.every((a) => a === undefined || !containsCall(a))) {
                b.currentStatement = first.syntax;
                b.warn(Codes.statePreempted, first.syntax, 'The state starts and is preempted at once by the next request of the same character (CharacterScript.md §9.1 case 6).');
              }
              break;
            }
            if (call.member.character === 'DismissBalloon' && !containsCall(call.target)) continue;
            break;
          }
          if ((next instanceof BoundAssignment || next instanceof BoundSet || next instanceof BoundPropertyAssignment || next instanceof BoundRaiseEvent)
            && !expressions(next).some(containsCall)) continue;
          break;
        }
      }
    }
  }
}

function targetKey(e: BoundExpression): string {
  if (e instanceof BoundWithReference) return `with#${e.slot}`;
  return e.syntax.tokens().map((t) => ASCII.upper(t.canonicalText)).join(' ');
}

/** A block and every block nested in its statements (iterative, in pre-order). */
export function blocks(block: BoundBlock): BoundBlock[] {
  const result: BoundBlock[] = [];
  const stack: BoundBlock[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    result.push(current);
    const inner: BoundBlock[] = [];
    for (const s of current.statements) {
      if (s instanceof BoundIf) {
        for (const c of s.clauses) inner.push(c.body);
        if (s.elseBlock !== undefined) inner.push(s.elseBlock);
      } else if (s instanceof BoundSelect) {
        for (const c of s.cases) inner.push(c.body);
        if (s.elseCase !== undefined) inner.push(s.elseCase.body);
      } else if (s instanceof BoundFor || s instanceof BoundDo || s instanceof BoundWith) {
        inner.push(s.body);
      } else if (s instanceof BoundParallel) {
        for (const branch of s.branches) inner.push(branch.body);
      }
    }
    for (let i = inner.length - 1; i >= 0; i--) stack.push(inner[i]);
  }
  return result;
}

function expressions(s: BoundStatement): BoundExpression[] {
  if (s instanceof BoundAssignment || s instanceof BoundSet) return [s.target, s.value];
  if (s instanceof BoundPropertyAssignment) return [s.target, s.value];
  if (s instanceof BoundRaiseEvent) return [...s.arguments];
  return [];
}

/** True when evaluating the expression may block or run script code (a procedure or host call). */
export function containsCall(e: BoundExpression): boolean {
  if (e instanceof BoundProcedureCall || e instanceof BoundMemberCall || e instanceof BoundUnchecked) return true;
  if (e instanceof BoundConversion || e instanceof BoundUnary) return containsCall(e.operand);
  if (e instanceof BoundBinary || e instanceof BoundIs) return containsCall(e.left) || containsCall(e.right);
  if (e instanceof BoundBuiltinCall) return e.arguments.some(containsCall);
  if (e instanceof BoundIntrinsicCall) return e.arguments.some((a) => a !== undefined && containsCall(a));
  if (e instanceof BoundPropertyRead) return containsCall(e.target);
  if (e instanceof BoundElementReference) return containsCall(e.array) || e.indexes.some(containsCall);
  if (e instanceof BoundFieldReference) return containsCall(e.record);
  return false;
}

/** Installs this part's methods on the binder class (called once by the binder entry point). @internal */
export function installBinderAnalysis(binder: typeof Binder): void {
  /** The effect sinks of the current position: the procedure and every enclosing `Branch`. */
  binder.prototype.sinks = function (this: Binder): Effects[] {
    if (this.proc === undefined || this.procEffects === undefined) return [];
    const result = [this.procEffects];
    for (const c of this.contexts) if (c.effects !== undefined) result.push(c.effects);
    return result;
  };

  binder.prototype.recordWrite = function (this: Binder, target: BoundReference, at: ScriptNode): void {
    const root = target.root;
    if (root === undefined) return;
    for (const e of this.sinks()) {
      e.writes.add(root);
      if (!e.writeSites.has(root)) e.writeSites.set(root, at);
    }
  };

  binder.prototype.recordLease = function (this: Binder, target: BoundExpression, at: ScriptNode): void {
    if (!(target instanceof BoundReference)) return;
    const root = target.root;
    if (root === undefined) return;
    for (const e of this.sinks()) {
      e.leases.add(root);
      if (!e.leaseSites.has(root)) e.leaseSites.set(root, at);
    }
  };

  binder.prototype.recordCall = function (this: Binder, site: CallSite): void {
    for (const e of this.sinks()) e.calls.push(site);
    for (const c of this.contexts) if (c.kind === 'for') c.calls.push(site);
  };

  /** A value assigned with `Set` to storage of `root` (for the resolution of animation, state and resource names, §16.3). */
  binder.prototype.recordSource = function (this: Binder, root: VariableSymbol, value: BoundExpression): void {
    if (value instanceof BoundNothing) return;
    let list = this.setSources.get(root);
    if (list === undefined) {
      list = [];
      this.setSources.set(root, list);
    }
    list.push(value);
  };

  /** Facts and environment resolution of `LoadCharacter`, `HostCharacter`, `LoadResource`, `LoadResString`. */
  binder.prototype.resolveObjectName = function (this: Binder, intrinsic: Intrinsic, name: string, at: ScriptNode): void {
    switch (intrinsic) {
      case 'loadCharacter': {
        this.loadCharacterIds.add(name);
        const characters = this.env?.characters;
        if (characters !== undefined) {
          const c = characters.find((x) => x.id === name);
          if (c !== undefined) {
            if (c.isInvalid === true) this.report(Codes.characterInvalid, at, `The character "${name}" cannot be read (CharacterScript.md §8.1, CharacterPack.md §7).`);
          } else {
            this.report(Codes.characterUnresolved, at, `There is no character "${name}" (CharacterScript.md §8.1).`);
          }
        }
        return;
      }
      case 'hostCharacter': {
        this.hostCharacterNames.add(name);
        const bound = this.env?.hostCharacters;
        if (bound !== undefined && !bound.includes(name)) {
          this.report(Codes.hostObjectMissing, at, `The host binds no character named "${name}" (CharacterScript.md §8.1, §10.1).`);
        }
        return;
      }
      case 'loadResource': {
        this.loadResourceIds.add(name);
        const resources = this.env?.resources;
        if (resources !== undefined && !resources.some((r) => r.id === name)) {
          this.report(Codes.resourceUnresolved, at, `There is no resource "${name}" (CharacterScript.md §10.3).`);
        }
        return;
      }
      case 'loadResString': {
        this.loadResStringIds.add(name);
        const all = this.env?.resources;
        if (all !== undefined) {
          const variants = all.filter((r) => r.id === name);
          const wrong = variants.find((r) => !isText(r.type));
          if (variants.length === 0) this.report(Codes.resourceUnresolved, at, `There is no resource "${name}" (CharacterScript.md §10.3).`);
          else if (wrong !== undefined) {
            this.report(Codes.resourceType, at, `LoadResString reads text/plain or text/markdown resources; "${name}" is ${wrong.type} (CharacterScript.md §10.3).`);
          }
        }
        return;
      }
      default:
        return;
    }
  };

  binder.prototype.analyze = function (this: Binder): void {
    summarize(this);
    for (const p of this.procedures) {
      const s = this.summaries.get(p)!;
      p.mayWriteParameter = [...s.writeParameter];
      for (const v of s.writes) p.mayWriteGlobals.add(v);
    }
    checkLoopVariables(this);
    checkParallels(this);
    checkHandlers(this);
    checkObservedTwice(this);
    checkRequests(this);
    checkUnused(this);
    checkStatePreempted(this);
    this.currentStatement = undefined;
  };
}
