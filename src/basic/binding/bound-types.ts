// Translated from CharacterRuntime.NET (MIT).

import { ScriptScalarType, scalarTypeName } from '../values/script-value.js';
import type { FieldDeclarator, TypeDeclaration } from '../syntax/script-nodes.js';
import { Keywords, ScriptTokenKind as K, type ScriptTokenKind } from '../syntax/script-token.js';
import { ASCII } from '../syntax/source-text.js';
import type { ScriptInterfaceDescription } from './script-environment.js';

/**
 * The value cell counts and element counts saturate here: every limit is far below, so saturation never changes a check (counts
 * below this value are exact).
 */
export const SATURATED_COUNT = Number.MAX_SAFE_INTEGER;

/** `a + b` saturating at `SATURATED_COUNT` (both non-negative). */
export function saturatingAdd(a: number, b: number): number {
  const r = a + b;
  return r > SATURATED_COUNT ? SATURATED_COUNT : r;
}

/** `a × b` saturating at `SATURATED_COUNT` (both non-negative). */
export function saturatingMultiply(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return a > SATURATED_COUNT / b ? SATURATED_COUNT : a * b;
}

/**
 * A static type (CharacterScript.md §6.1): a scalar, an object type (`Character`, `Resource`, a host interface), a record, an array,
 * the type of `Nothing`, or one of the binder's internal types (`ErrorType` after a reported error, `UncheckedType` for unchecked host
 * members, `VoidType` for calls without a value). Compare with `===` for the singletons, `TypeFacts.sameType` for identity of types.
 */
export abstract class BoundType {
  abstract get name(): string;
  get isScalar(): boolean { return false; }
  /** A numeric scalar type. */
  get isNumeric(): boolean { return false; }
  get isObject(): boolean { return false; }
  /** True for `ErrorType` and `UncheckedType`: no further diagnostics are reported for them. */
  get isLenient(): boolean { return false; }
  /**
   * Storage cells of one value of this type (§17.1): 1 for scalars and objects, the field cells of a record, the element count times
   * the element cells of a fixed-size array, 0 for a dynamic array. Saturates at `SATURATED_COUNT`.
   */
  abstract get cells(): number;
  toString(): string { return this.name; }

  /** True when this is the scalar type `scalar`. */
  is(scalar: ScriptScalarType): boolean {
    return this instanceof ScalarType && this.scalar === scalar;
  }

  /** The scalar type, or undefined for other types. */
  get scalarOf(): ScriptScalarType | undefined {
    return this instanceof ScalarType ? this.scalar : undefined;
  }
}

export class ScalarType extends BoundType {
  private constructor(readonly scalar: ScriptScalarType) { super(); }

  static readonly byte = new ScalarType(ScriptScalarType.byte);
  static readonly integer = new ScalarType(ScriptScalarType.integer);
  static readonly long = new ScalarType(ScriptScalarType.long);
  static readonly single = new ScalarType(ScriptScalarType.single);
  static readonly double = new ScalarType(ScriptScalarType.double);
  static readonly boolean = new ScalarType(ScriptScalarType.boolean);
  static readonly string = new ScalarType(ScriptScalarType.string);

  static of(type: ScriptScalarType): ScalarType {
    return SCALARS[type];
  }

  override get isNumeric(): boolean { return this.scalar <= ScriptScalarType.double; }
  get isIntegral(): boolean { return this.scalar <= ScriptScalarType.long; }
  override get name(): string { return scalarTypeName(this.scalar); }
  override get isScalar(): boolean { return true; }
  override get cells(): number { return 1; }
}

const SCALARS: readonly ScalarType[] = [
  ScalarType.byte, ScalarType.integer, ScalarType.long, ScalarType.single, ScalarType.double, ScalarType.boolean, ScalarType.string,
];

/** The three kinds of object types. */
export type ObjectKind = 'character' | 'resource' | 'host';

/**
 * `Character`, `Resource` or a host interface type (§10.2). A host interface type without a description (validation without an
 * environment) is unchecked: its members are reported as `unchecked-member`.
 */
export class ObjectType extends BoundType {
  private constructor(
    readonly kind: ObjectKind,
    private readonly typeName: string,
    private readonly description: ScriptInterfaceDescription | undefined,
  ) {
    super();
  }

  /** The interface description of a host type; undefined when unchecked. */
  get interface(): ScriptInterfaceDescription | undefined {
    return this.description;
  }

  static readonly character = new ObjectType('character', 'Character', undefined);
  static readonly resource = new ObjectType('resource', 'Resource', undefined);

  static host(name: string, description: ScriptInterfaceDescription | undefined): ObjectType {
    return new ObjectType('host', description?.name ?? name, description);
  }

  override get name(): string { return this.typeName; }
  override get isObject(): boolean { return true; }
  override get cells(): number { return 1; }

  sameAs(other: ObjectType): boolean {
    return this.kind === other.kind && (this.kind !== 'host' || ASCII.equalsIgnoringCase(this.name, other.name));
  }
}

/** The type of the literal `Nothing`: assignable to every object type. */
export class NothingType extends BoundType {
  static readonly instance = new NothingType();
  override get name(): string { return 'Nothing'; }
  override get isObject(): boolean { return true; }
  override get cells(): number { return 1; }
}

/** A field of a record: its index (the position in the record's storage) and type (a non-array type or a fixed-size array). */
export class RecordField {
  constructor(
    readonly name: string,
    readonly index: number,
    readonly type: BoundType,
    readonly declaration: FieldDeclarator,
  ) {}
}

/** A record type (§5.3): fields in declaration order with their cells. */
export class RecordType extends BoundType {
  private readonly fieldList: RecordField[] = [];
  /** Computed after all fields are resolved (and recursion has been excluded). */
  cellCount = 0;

  constructor(
    private readonly typeName: string,
    readonly declaration: TypeDeclaration,
    /** Position in `BoundProgram.records`. */
    readonly index: number,
  ) {
    super();
  }

  override get name(): string { return this.typeName; }
  override get cells(): number { return this.cellCount; }
  get fields(): readonly RecordField[] { return this.fieldList; }

  add(field: RecordField): void {
    this.fieldList.push(field);
  }

  field(name: string): RecordField | undefined {
    return this.fieldList.find((f) => ASCII.equalsIgnoringCase(f.name, name));
  }
}

/** One dimension of a fixed-size array (Long bounds). */
export interface ArrayBounds {
  readonly lower: number;
  readonly upper: number;
}

/**
 * An array type (§5.2): element type (never an array), rank and bounds. Fixed-size arrays have `isFixed` true and their constant
 * bounds; dynamic arrays have no bounds and an unknown rank; an array parameter (`Name() As T`) has unknown fixedness (`isFixed`
 * undefined) because it refers to the caller's array.
 */
export class ArrayType extends BoundType {
  constructor(
    readonly element: BoundType,
    readonly isFixed: boolean | undefined,
    readonly bounds: readonly ArrayBounds[] | undefined,
  ) {
    super();
  }

  /** The rank of a fixed-size array; undefined when it is decided at run time. */
  get rank(): number | undefined {
    return this.bounds?.length;
  }

  /** Elements of a fixed-size array (exact below `SATURATED_COUNT`, where it saturates). */
  get elementCount(): number {
    if (this.bounds === undefined) return 0;
    let n = 1;
    for (const b of this.bounds) n = saturatingMultiply(n, b.upper - b.lower + 1);
    return n;
  }

  override get name(): string { return this.element.name + '()'; }

  override get cells(): number {
    if (this.isFixed !== true) return 0;
    return saturatingMultiply(this.elementCount, this.element.cells);
  }
}

export class ErrorType extends BoundType {
  static readonly instance = new ErrorType();
  override get name(): string { return '?'; }
  override get isLenient(): boolean { return true; }
  override get cells(): number { return 0; }
}

/** The type of an unchecked host member access (no interface description): any use is accepted, nothing is executable. */
export class UncheckedType extends BoundType {
  static readonly instance = new UncheckedType();
  override get name(): string { return 'unchecked'; }
  override get isLenient(): boolean { return true; }
  override get cells(): number { return 1; }
}

/** The "type" of a call that returns no value. */
export class VoidType extends BoundType {
  static readonly instance = new VoidType();
  override get name(): string { return 'no value'; }
  override get cells(): number { return 0; }
}

export const TypeFacts = {
  /** Exact type identity (§7.4 `ByRef`: "exactly the parameter's type"); lenient types match everything. */
  sameType(a: BoundType, b: BoundType): boolean {
    if (a instanceof ScalarType && b instanceof ScalarType) return a.scalar === b.scalar;
    if (a instanceof ObjectType && b instanceof ObjectType) return a.sameAs(b);
    if (a instanceof RecordType && b instanceof RecordType) return a === b;
    if (a instanceof ArrayType && b instanceof ArrayType) return TypeFacts.sameType(a.element, b.element);
    return a.isLenient || b.isLenient;
  },

  /** The scalar type named by a type keyword. */
  scalarFromKeyword(kind: ScriptTokenKind): ScalarType | undefined {
    switch (kind) {
      case K.byte: return ScalarType.byte;
      case K.integer: return ScalarType.integer;
      case K.long: return ScalarType.long;
      case K.single: return ScalarType.single;
      case K.double: return ScalarType.double;
      case K.boolean: return ScalarType.boolean;
      case K.string: return ScalarType.string;
      default: return undefined;
    }
  },

  /** A scalar type by name (interface descriptions, §10.2), ignoring ASCII case. */
  scalarFromName(name: string | undefined): ScalarType | undefined {
    if (name === undefined) return undefined;
    const k = Keywords.lookup(name);
    return k === undefined ? undefined : TypeFacts.scalarFromKeyword(k);
  },
} as const;
