// Translated from CharacterRuntime.NET (MIT).

import type { ScriptNode } from '../syntax/script-nodes.js';
import type { ArgumentKind, BoundBlock, BoundWith } from './bound-nodes.js';
import type { EventKind, ProcedureSymbol, VariableSymbol } from './symbols.js';

/** The direct effects of a procedure body or of a `Branch` (§7.4 static analysis, §9.4 write sets). */
export class Effects {
  /** Storage units written directly (assignment, `Set`, `ReDim`, `Erase`, `For`, `Wait For` captures). */
  readonly writes = new Set<VariableSymbol>();
  /** Object variables used for ordinary operations (requests, property writes, `DismissBalloon`, host calls), §9.4. */
  readonly leases = new Set<VariableSymbol>();
  readonly writeSites = new Map<VariableSymbol, ScriptNode>();
  readonly leaseSites = new Map<VariableSymbol, ScriptNode>();
  readonly waits = new Set<EventKind>();
  readonly calls: CallSite[] = [];
  readonly doEvents: ScriptNode[] = [];
  readonly ends: ScriptNode[] = [];
}

/**
 * A call of a script procedure: per parameter the argument kind and the variable whose storage the argument designates; `arguments` is
 * the argument expression written for each parameter (undefined when omitted).
 */
export class CallSite {
  constructor(
    readonly callee: ProcedureSymbol,
    readonly kinds: readonly ArgumentKind[],
    readonly roots: readonly (VariableSymbol | undefined)[],
    readonly syntax: ScriptNode,
    readonly arguments_: readonly (ScriptNode | undefined)[],
  ) {}
}

/** What a procedure may do, directly or through the procedures it calls (fixed point over the static call graph). */
export class ProcedureSummary {
  readonly writeParameter: boolean[];
  readonly leaseParameter: boolean[];
  /** Module variables and `Static` locals. */
  readonly writes = new Set<VariableSymbol>();
  readonly leases = new Set<VariableSymbol>();
  readonly waits = new Set<EventKind>();
  doEvents = false;
  end = false;

  constructor(parameters: number) {
    this.writeParameter = new Array<boolean>(parameters).fill(false);
    this.leaseParameter = new Array<boolean>(parameters).fill(false);
  }
}

export type ContextKind = 'branch' | 'for' | 'do' | 'while' | 'with';

/** An enclosing block during statement binding. */
export class Context {
  with: BoundWith | undefined;
  forVariable: VariableSymbol | undefined;
  /** The effects of a branch (§9.4). */
  effects: Effects | undefined;
  /** The body of a branch: the scope of its labels. */
  body: BoundBlock | undefined;
  /** Calls inside a `For` body (for `loop-variable-assigned` through `ByRef`). */
  readonly calls: CallSite[] = [];

  constructor(readonly kind: ContextKind, readonly node: ScriptNode) {}
}
