// Translated from CharacterRuntime.NET (MIT).
//
// Interpreter-managed storage (CharacterScript.md §7.4 "Representation", §5.2, §5.3, §17.1). Every storage cell is one Slot: a scalar
// value, an object handle, or — for the locations that own compound storage — the record or the array variable it holds. Slots live in
// containers (`SlotStore`: module storage, static storage, frames, array storage, record fields); a location is a container and an
// index. There are no native addresses and no copy-back: a reference is a Location plus the storage unit it belongs to and the arrays
// it locks, so aliasing is explicit and survives suspension.

import { ArrayType, ObjectType, NothingType, RecordType, ScalarType, saturatingMultiply, type BoundType } from '../binding/bound-types.js';
import type { ScriptLimits } from '../syntax/script-diagnostic.js';
import { length as scalarCount } from '../values/scalar-text.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import { ScriptValue } from '../values/script-value.js';
import type { ScriptObject } from './host-port.js';

/**
 * One value or storage cell: a scalar, an object handle (`null` for `Nothing`, also the default of a slot that holds no value), the
 * record or the array a location owns, or — only in the frame slot of a reference parameter and in a record `With` holder — a reference.
 */
export type Slot = ScriptValue | ScriptObject | ScriptRecord | ScriptArray | Reference | null;

const NO_VALUE = ScriptValue.boolean(false);

/** The scalar value of a slot (the binder guarantees the slot holds one where this is read). */
export function slotValue(slot: Slot): ScriptValue {
  return slot instanceof ScriptValue ? slot : NO_VALUE;
}

/** The object handle of a slot, or null (`Nothing`, or a slot that holds no object). */
export function slotObject(slot: Slot): ScriptObject | null {
  if (slot === null || slot instanceof ScriptValue || slot instanceof ScriptRecord || slot instanceof ScriptArray || slot instanceof Reference) {
    return null;
  }
  return slot;
}

/** The record of a record slot. */
export function slotRecord(slot: Slot): ScriptRecord {
  if (slot instanceof ScriptRecord) return slot;
  throw new Error('CharacterScript: a record slot was expected (the program is not executable).');
}

/** The array of an array slot. */
export function slotArray(slot: Slot): ScriptArray {
  if (slot instanceof ScriptArray) return slot;
  throw new Error('CharacterScript: an array slot was expected (the program is not executable).');
}

let nextStoreId = 1;

/** A container of slots (§7.4 "Representation"): compared by identity. */
export class SlotStore {
  /** Identity for storage-unit keys. */
  readonly id = nextStoreId++;
  constructor(public slots: Slot[]) {}

  static ofCount(count: number): SlotStore {
    return new SlotStore(new Array<Slot>(count).fill(null));
  }

  get count(): number {
    return this.slots.length;
  }
}

/** A location: a slot of a container. */
export class Location {
  constructor(readonly store: SlotStore, readonly index: number) {}
  get slot(): Slot {
    return this.store.slots[this.index];
  }
  set slot(value: Slot) {
    this.store.slots[this.index] = value;
  }
}

/** A storage unit of §9.4 (a root variable's location: a module or static slot, or a frame slot), compared by `key`. */
export class StorageUnit {
  constructor(readonly store: SlotStore, readonly index: number) {}
  get key(): string {
    return `${this.store.id}:${this.index}`;
  }
}

/**
 * A record value (§5.3): its fields in declaration order. A record belongs to exactly one location; assignment copies field by field
 * into the target's own record, so references to its fields stay valid.
 */
export class ScriptRecord {
  constructor(readonly type: RecordType, readonly fields: SlotStore) {}
}

/**
 * An array variable (§5.2): fixed-size (storage from the start) or dynamic (storage after `ReDim`). Element indexes are flattened; the
 * layout is not observable. `locks` counts the live references into its elements.
 */
export class ScriptArray {
  private lowerBounds: number[] | undefined;
  private lengths: number[] | undefined;
  private storage: SlotStore | undefined;
  locks = 0;

  constructor(readonly element: BoundType, readonly isFixed: boolean) {}

  get lower(): readonly number[] | undefined { return this.lowerBounds; }
  get length(): readonly number[] | undefined { return this.lengths; }
  get elements(): SlotStore | undefined { return this.storage; }
  get hasStorage(): boolean { return this.storage !== undefined; }
  get rank(): number { return this.lowerBounds?.length ?? 0; }

  upper(dimension: number): number {
    return this.lowerBounds![dimension] + this.lengths![dimension] - 1;
  }

  setStorage(lower: readonly number[] | undefined, length: readonly number[] | undefined, elements: SlotStore | undefined): void {
    this.lowerBounds = lower === undefined ? undefined : [...lower];
    this.lengths = length === undefined ? undefined : [...length];
    this.storage = elements;
  }
}

/**
 * A reference (§7.4): the location a `ByRef` or array parameter (or a record `With`) refers to, the storage unit it belongs to (for the
 * `Parallel` write sets, §9.4) and the arrays it locks while alive (§5.2). Locks are taken when the reference is created and released
 * exactly once by `release()`.
 */
export class Reference {
  private released = false;

  constructor(readonly location: Location, readonly unit: StorageUnit, private readonly locks: readonly ScriptArray[]) {
    for (const a of locks) a.locks++;
  }

  /** A new reference to the same location (passing a reference parameter on, §7.4), with its own locks. */
  clone(): Reference {
    return new Reference(this.location, this.unit, this.locks);
  }

  get isReleased(): boolean {
    return this.released;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    for (const a of this.locks) a.locks--;
  }
}

/** The length of a string in Unicode scalar values (§17.1 string data, §17 string length). */
export function scalarLength(s: string): number {
  return s.length === 0 ? 0 : scalarCount(s);
}

function isCompound(slot: Slot): boolean {
  return slot instanceof ScriptRecord || slot instanceof ScriptArray;
}

/** Default values, copies and the accounting walks of §17.1. */
export const StorageOps = {
  /**
   * The default-initialized storage of a type (§5.1): 0, False, "", Nothing; records and fixed-size arrays recursively; a dynamic array
   * without storage.
   */
  defaultSlot(type: BoundType): Slot {
    if (type instanceof ScalarType) return ScriptValue.defaultValue(type.scalar);
    if (type instanceof RecordType) return StorageOps.newRecord(type);
    if (type instanceof ArrayType) return StorageOps.newArray(type);
    return null;
  },

  newRecord(type: RecordType): ScriptRecord {
    const fields = type.fields;
    const slots: Slot[] = new Array<Slot>(fields.length);
    for (let i = 0; i < fields.length; i++) slots[i] = StorageOps.defaultSlot(fields[i].type);
    return new ScriptRecord(type, new SlotStore(slots));
  },

  newArray(type: ArrayType): ScriptArray {
    const array = new ScriptArray(type.element, type.isFixed === true);
    if (type.isFixed === true && type.bounds !== undefined) {
      const lower = type.bounds.map((b) => b.lower);
      const length = type.bounds.map((b) => b.upper - b.lower + 1);
      array.setStorage(lower, length, StorageOps.newElements(type.element, type.elementCount));
    }
    return array;
  },

  newElements(element: BoundType, count: number): SlotStore {
    if (element instanceof ScalarType) return new SlotStore(new Array<Slot>(count).fill(ScriptValue.defaultValue(element.scalar)));
    if (element instanceof ObjectType || element instanceof NothingType) return SlotStore.ofCount(count);
    const slots: Slot[] = new Array<Slot>(count);
    for (let i = 0; i < count; i++) slots[i] = StorageOps.defaultSlot(element);
    return new SlotStore(slots);
  },

  /** The string data (§17.1) held by a slot, recursively: the scalar values of its strings. */
  strings(slot: Slot): number {
    if (slot instanceof ScriptValue) {
      return slot.stringLength ?? 0;
    }
    if (slot instanceof ScriptRecord) return StorageOps.storeStrings(slot.fields);
    if (slot instanceof ScriptArray) {
      const e = slot.elements;
      return e === undefined ? 0 : StorageOps.elementStrings(e);
    }
    return 0;
  },

  /** An array storage is homogeneous (one element type): when the first slot holds no string, record or array, none does. */
  isFlat(slots: readonly Slot[]): boolean {
    if (slots.length === 0) return true;
    const first = slots[0];
    if (first instanceof ScriptValue) return first.stringValue === undefined;
    return !isCompound(first);
  },

  /** The string data of an array storage. */
  elementStrings(store: SlotStore): number {
    if (StorageOps.isFlat(store.slots)) return 0;
    return StorageOps.storeStrings(store);
  },

  /** The string data of a container slot by slot (record fields, frames: heterogeneous). */
  storeStrings(store: SlotStore): number {
    return StorageOps.rangeStrings(store.slots, 0, store.slots.length);
  },

  rangeStrings(slots: readonly Slot[], from: number, to: number): number {
    let total = 0;
    for (let i = from; i < to; i++) total += StorageOps.strings(slots[i]);
    return total;
  },

  /** The storage cells (§17.1) of the current contents of a slot of the given type (a dynamic array: its current storage). */
  cells(type: BoundType, slot: Slot): number {
    if (type instanceof ArrayType) {
      if (slot instanceof ScriptArray && slot.elements !== undefined) return saturatingMultiply(slot.elements.count, type.element.cells);
      return 0;
    }
    return type.cells;
  },

  saturating(a: number, b: number): number {
    return saturatingMultiply(a, b);
  },

  /**
   * Copies a record value into an existing record of the same type (§5.3: by value, recursively; object fields copy the reference;
   * fixed-size array fields copy their elements). The caller has accounted for the string data.
   */
  copyInto(target: ScriptRecord, source: ScriptRecord): void {
    if (target === source) return;
    copyFields(target.fields, source.fields);
  },

  /** A detached deep copy of a slot's contents (array assignment, temporaries, function results). */
  clone(source: Slot): Slot {
    if (source instanceof ScriptRecord) return StorageOps.cloneRecord(source);
    if (source instanceof ScriptArray) return StorageOps.cloneArray(source);
    return source;
  },

  cloneRecord(r: ScriptRecord): ScriptRecord {
    return new ScriptRecord(r.type, StorageOps.cloneFields(r.fields));
  },

  cloneArray(a: ScriptArray): ScriptArray {
    const copy = new ScriptArray(a.element, a.isFixed);
    const e = a.elements;
    if (e !== undefined) copy.setStorage(a.lower, a.length, StorageOps.cloneElements(e));
    return copy;
  },

  /** A deep copy of an array storage (homogeneous: scalars or objects are copied at once). */
  cloneElements(elements: SlotStore): SlotStore {
    if (elements.slots.length > 0 && !isCompound(elements.slots[0])) return new SlotStore(elements.slots.slice());
    return StorageOps.cloneFields(elements);
  },

  /** A deep copy slot by slot. */
  cloneFields(elements: SlotStore): SlotStore {
    const copy = elements.slots.slice();
    for (let i = 0; i < copy.length; i++) {
      if (isCompound(copy[i])) copy[i] = StorageOps.clone(copy[i]);
    }
    return new SlotStore(copy);
  },

  /** Resets every element of an array storage to its default, in place (fixed-size `Erase`, §5.2). */
  reset(elements: SlotStore, element: BoundType): void {
    for (let i = 0; i < elements.count; i++) resetSlot(elements, i, element);
  },

  /** Replaces every reference to `target` in the slots by `Nothing` (§8.2 `Unload`), recursively. */
  clearObject(store: SlotStore, target: ScriptObject, cleared?: (index: number) => void): void {
    const slots = store.slots;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (s === target) {
        slots[i] = null;
        cleared?.(i);
      } else if (s instanceof ScriptRecord) {
        StorageOps.clearObject(s.fields, target);
      } else if (s instanceof ScriptArray) {
        const e = s.elements;
        if (e !== undefined) StorageOps.clearObject(e, target);
      }
    }
  },
} as const;

function copyStore(to: SlotStore, from: SlotStore): void {
  const n = to.count;
  // a fixed-size array field of scalars or objects: the whole storage at once (the same element type, the same length)
  if (n === from.count && n > 1 && !isCompound(from.slots[0]) && !isCompound(to.slots[0])) {
    to.slots = from.slots.slice();
    return;
  }
  copyFields(to, from);
}

/** Element by element (record fields are heterogeneous). */
function copyFields(to: SlotStore, from: SlotStore): void {
  const n = to.count;
  for (let i = 0; i < n; i++) {
    const t = to.slots[i];
    if (t instanceof ScriptRecord) {
      StorageOps.copyInto(t, slotRecord(from.slots[i]));
    } else if (t instanceof ScriptArray) {
      const target = t.elements;
      const source = slotArray(from.slots[i]).elements;
      if (target !== undefined && source !== undefined) copyStore(target, source);
    } else {
      to.slots[i] = from.slots[i];
    }
  }
}

function resetSlot(store: SlotStore, index: number, type: BoundType): void {
  const s = store.slots[index];
  if (s instanceof ScriptRecord) {
    const fields = s.type.fields;
    for (let i = 0; i < s.fields.count; i++) resetSlot(s.fields, i, fields[i].type);
  } else if (s instanceof ScriptArray) {
    const e = s.elements;
    if (e !== undefined) StorageOps.reset(e, s.element);
    else store.slots[index] = StorageOps.defaultSlot(type);
  } else {
    store.slots[index] = StorageOps.defaultSlot(type);
  }
}

/**
 * The two exact counts of §17.1 (storage cells and string data) of one instance, checked against its limits. Every failing allocation
 * or write is error 7 and changes nothing (the caller checks before it writes).
 */
export class StorageAccount {
  private cellCount = 0;
  private stringCount = 0;
  private readonly maxCells: number;
  private readonly maxStrings: number;
  private closed = false;

  constructor(readonly limits: ScriptLimits) {
    this.maxCells = limits.maxStorageCells;
    this.maxStrings = limits.maxStringData;
  }

  get cells(): number { return this.cellCount; }
  get stringData(): number { return this.stringCount; }

  /** Allocates cells and the string data of their initial values, or raises error 7. */
  allocate(cells: number, strings: number): void {
    if (cells > this.maxCells - this.cellCount || strings > this.maxStrings - this.stringCount) {
      throw new ScriptRuntimeError(ScriptErrors.outOfMemory);
    }
    this.cellCount += cells;
    this.stringCount += strings;
  }

  /** Checks that the counts can change by the deltas (after a release of the old storage), or raises error 7. */
  check(cellDelta: number, stringDelta: number): void {
    if (cellDelta > this.maxCells - this.cellCount || stringDelta > this.maxStrings - this.stringCount) {
      throw new ScriptRuntimeError(ScriptErrors.outOfMemory);
    }
  }

  apply(cellDelta: number, stringDelta: number): void {
    if (this.closed) return;
    this.cellCount += cellDelta;
    this.stringCount += stringDelta;
  }

  release(cells: number, strings: number): void {
    if (this.closed) return;
    this.cellCount -= cells;
    this.stringCount -= strings;
  }

  /** Disposal (§17.1 "End, disposal: release everything"): the counts are zero from now on. */
  close(): void {
    this.closed = true;
    this.cellCount = 0;
    this.stringCount = 0;
  }
}

/** An object operand: `Nothing` is error 91 (§6.1). @internal */
export function objectOperand(slot: Slot): ScriptObject {
  const o = slotObject(slot);
  if (o === null) throw new ScriptRuntimeError(ScriptErrors.objectNotSet);
  return o;
}

/** The cells of an argument temporary (§17.1): a record's cells, else 1. @internal */
export function temporaryCells(value: Slot): number {
  return value instanceof ScriptRecord ? value.type.cells : 1;
}

/** A temporary for a `ByRef` argument (§7.4), owned by the call's temporaries. @internal */
export function temporary(value: Slot, temporaries: SlotStore[]): Reference {
  const store = new SlotStore([value]);
  temporaries.push(store);
  return new Reference(new Location(store, 0), new StorageUnit(store, 0), []);
}
