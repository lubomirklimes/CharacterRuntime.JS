// Translated from CharacterRuntime.NET (MIT).

import type { ScriptInterfaceDescription, ScriptInterfaceMember } from '../basic/binding/index.js';
import { ScriptConversions, ScriptErrors, ScriptValue, ScalarText, isNumericType, type ScriptScalarType } from '../basic/values/index.js';
import { ScriptHostCallError, ScriptHostMisuseError } from './script-host-errors.js';
import type { HostObjectHandle } from './handles.js';
import type { ScriptHostInstance } from './script-host-instance.js';

/** A host method handler: called synchronously inside the script's statement with the call to complete now or later. */
export type ScriptHostMethod = (call: ScriptHostCall) => void;

interface PropertyAccessors {
  readonly get: () => ScriptValue;
  readonly set: ((value: ScriptValue) => void) | null;
}

interface Binding {
  readonly instance: ScriptHostInstance;
  readonly handle: HostObjectHandle;
  readonly input: HostInputQueue;
  readonly maxStringLength: number;
}

/**
 * A host object (CharacterScript.md §10.2): application functionality a script reaches through `HostObject("name")`, described by an
 * interface. The host implements the interface's methods (`method`, `asyncMethod`) and properties (`property`) with functions — there is
 * no reflection and no access to arbitrary application objects; a member marked optional may be left out (calling it is error 438).
 * Every required member must be implemented before the object is bound at `createInstance`. `raiseEvent` delivers an event to every
 * instance the object is bound to, as host input (§9.3). Members are matched ignoring ASCII case, as the script matches them.
 */
export class ScriptHostObject {
  private readonly methods = new Map<string, ScriptHostMethod>();
  private readonly properties = new Map<string, PropertyAccessors>();
  private bindings: Binding[] = [];

  constructor(readonly interfaceDescription: ScriptInterfaceDescription) {
    if (!interfaceDescription || typeof interfaceDescription.member !== 'function')
      throw ScriptHostMisuseError.argument('A host object needs an interface description.');
  }

  /** The interface description (alias of `interfaceDescription`). */
  get interface(): ScriptInterfaceDescription {
    return this.interfaceDescription;
  }

  /**
   * Implements the `sub` or `function` `name`. The handler is called synchronously inside the script's statement, at the script host's
   * processed time; it completes the call there or later (§10.2, a blocking point). A handler that throws `ScriptHostCallError` fails
   * the call with its number; any other error is error 1060 (unless it is `ScriptHostMisuseError`, which propagates).
   * @throws ScriptHostMisuseError when the interface has no such method.
   */
  method(name: string, handler: ScriptHostMethod): this {
    const member = this.interfaceDescription.member(name);
    if (!member || member.kind === 'property' || typeof handler !== 'function')
      throw ScriptHostMisuseError.argument(`The interface ${this.interfaceDescription.name} has no method ${name}.`);
    this.methods.set(lower(member.name), handler);
    return this;
  }

  /**
   * Implements the `sub` or `function` `name` with a Promise at the API boundary: `body` is called with the converted arguments and an
   * `AbortSignal` that aborts when the script abandons the call (§9.6); the value it resolves with completes the call, a rejection with
   * `ScriptHostCallError` fails it with its number, any other rejection fails it with 1060. The call is always deferred: the completion
   * is host input (§9.3), moved in by the first `advance` that starts after the Promise settled — never inside the statement that made
   * the call, even when the Promise is already resolved. So the logical time at which the statement resumes depends on when the Promise
   * settles relative to the host's `advance` calls (a host that needs determinism awaits its work between advances).
   */
  asyncMethod(name: string, body: (args: readonly ScriptValue[], signal: AbortSignal) => Promise<ScriptValue | null | undefined> | ScriptValue | null | undefined): this {
    if (typeof body !== 'function') throw ScriptHostMisuseError.argument('An asynchronous host method needs a body.');
    return this.method(name, (call) => {
      call.deferOnly();
      const controller = new AbortController();
      call.onCancel(() => controller.abort());
      let promise: Promise<ScriptValue | null | undefined>;
      try {
        promise = Promise.resolve(body(call.arguments, controller.signal));
      } catch (error) {
        promise = Promise.reject(error);
      }
      promise.then(
        (value) => call.complete(value ?? undefined),
        (error: unknown) => {
          if (error instanceof ScriptHostCallError && error.number !== undefined && isHostErrorNumber(error.number)) call.fail(error.number);
          else call.fail();
        },
      );
    });
  }

  /**
   * Implements the property `name`: reads and writes are synchronous (§10.2). A `readwrite` property needs `set`. A getter or setter that
   * throws is error 1060 in the script.
   * @throws ScriptHostMisuseError when the interface has no such property, or a `readwrite` property has no setter.
   */
  property(name: string, get: () => ScriptValue, set?: (value: ScriptValue) => void): this {
    const member = this.interfaceDescription.member(name);
    if (!member || member.kind !== 'property' || typeof get !== 'function')
      throw ScriptHostMisuseError.argument(`The interface ${this.interfaceDescription.name} has no property ${name}.`);
    if (member.isWritable && typeof set !== 'function') throw ScriptHostMisuseError.argument(`The property ${name} is readwrite: it needs a setter.`);
    this.properties.set(lower(member.name), { get, set: set ?? null });
    return this;
  }

  /**
   * Raises the interface event `name` to every instance this object is bound to (§9.5 "Multiple instances"). The arguments are converted
   * to the event's parameter types as for assignment (§6.2). Each instance queues the event at the next `settle` of its script host,
   * stamped with the host's processed time.
   * @throws ScriptHostMisuseError for a missing event, a wrong number of arguments, a value that does not convert, or a String longer than
   *   the string limit of an instance the event goes to.
   */
  raiseEvent(name: string, args: readonly ScriptValue[] = []): void {
    const e = this.interfaceDescription.event(name);
    if (!e) throw ScriptHostMisuseError.argument(`The interface ${this.interfaceDescription.name} has no event ${name}.`);
    if (args.length !== e.parameters.length) throw ScriptHostMisuseError.argument(`The event ${e.name} takes ${e.parameters.length} arguments.`);
    this.bindings = this.bindings.filter((b) => !b.instance.isDisposed);
    const targets = [...this.bindings];
    const maxLength = targets.length === 0 ? HostValues.maxStringLength : Math.min(...targets.map((t) => t.maxStringLength));
    const values: ScriptValue[] = [];
    for (let i = 0; i < args.length; i++) {
      const argument = args[i]!;
      if (!(argument instanceof ScriptValue)) throw ScriptHostMisuseError.argument(`Argument ${i + 1} of ${e.name} is not a ScriptValue.`);
      const s = argument.stringValue;
      if (s !== undefined && ScalarText.length(s) > maxLength)
        throw ScriptHostMisuseError.argument(`Argument ${i + 1} of ${e.name} is longer than the string limit (${maxLength} scalar values).`);
      const converted = HostValues.convert(argument, e.parameters[i]!.type, maxLength);
      if (!converted) throw ScriptHostMisuseError.argument(`Argument ${i + 1} of ${e.name} does not convert to the parameter type.`);
      values.push(converted);
    }
    const eventName = e.name;
    for (const target of targets) {
      const { instance, handle } = target;
      target.input.enqueue(() => instance.deliverEvent(handle, eventName, values));
    }
  }

  /** @internal */
  methodOf(name: string): ScriptHostMethod | undefined {
    return this.methods.get(lower(name));
  }
  /** @internal */
  propertyOf(name: string): PropertyAccessors | undefined {
    return this.properties.get(lower(name));
  }

  /** @internal Misuse unless every required member is implemented (checked at `createInstance`). */
  checkImplemented(binding: string): void {
    for (const m of this.interfaceDescription.members) {
      if (m.isOptional) continue;
      const key = lower(m.name);
      const present = m.kind === 'property' ? this.properties.has(key) : this.methods.has(key);
      if (!present)
        throw ScriptHostMisuseError.argument(`The host object '${binding}' does not implement the required member ${this.interfaceDescription.name}.${m.name}.`);
    }
  }

  /** @internal */
  bind(instance: ScriptHostInstance, handle: HostObjectHandle, input: HostInputQueue, maxStringLength: number): void {
    this.bindings.push({ instance, handle, input, maxStringLength });
  }
  /** @internal */
  unbind(instance: ScriptHostInstance): void {
    this.bindings = this.bindings.filter((b) => b.instance !== instance && !b.instance.isDisposed);
  }
  /** @internal The instances the object is bound to (tests). */
  get bindingCount(): number {
    return this.bindings.filter((b) => !b.instance.isDisposed).length;
  }
}

function isHostErrorNumber(n: number): boolean {
  return Number.isInteger(n) && n >= 20_000 && n <= 29_999;
}

type Outcome = readonly [ScriptValue | undefined, number | undefined];

/**
 * One call of a host method (CharacterScript.md §10.2), handed to the method's handler. Complete it with `complete` (a `function` needs a
 * value that converts to its declared type and, a String, fits the instance's string limit; another value fails the call with error 1060)
 * or `fail` (20,000–29,999, or no number: 1060) — inside the handler (the statement continues at once) or later (the statement resumes in
 * the script host's next `settle`). When the script abandons the call (§9.6) `isCancelled` becomes true and the `onCancel` handlers run;
 * a completion after that, and every completion after the first, is ignored.
 */
export class ScriptHostCall {
  private completed = false;
  private inside = true;
  private cancelled = false;
  private deferredOnly = false;
  private early: Outcome | null = null;
  private deferred: ((result: ScriptValue | undefined, error: number | undefined) => void) | null = null;
  private cancelHandlers: (() => void)[] = [];
  /** @internal */
  syncResult: ScriptValue | undefined;
  /** @internal */
  syncError: number | undefined;

  /** @internal */
  constructor(
    private readonly input: HostInputQueue,
    /** The call number (1, 2, … per script host, §16.4). */
    readonly number: number,
    /** The binding name of the object. */
    readonly binding: string,
    private readonly memberDescription: ScriptInterfaceMember,
    private readonly values: readonly ScriptValue[],
    private readonly maxStringLength: number,
  ) {}

  /** The arguments, converted to the parameter types, defaults filled. */
  get arguments(): readonly ScriptValue[] {
    return this.values;
  }

  /** The member in its declared spelling. */
  get member(): string {
    return this.memberDescription.name;
  }
  get isCompleted(): boolean {
    return this.completed;
  }
  /** The script abandoned the call (§9.6). */
  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** Registers `handler` to run when the script abandons the call (at once when it already did). */
  onCancel(handler: () => void): void {
    if (this.cancelled) {
      handler();
      return;
    }
    this.cancelHandlers.push(handler);
  }

  /** Completes the call (a `sub` ignores `result`). */
  complete(result?: ScriptValue | null): void {
    this.finish(result ?? undefined, undefined);
  }

  /**
   * Fails the call with a host error 20,000–29,999, or without a number (error 1060).
   * @throws ScriptHostMisuseError for a number outside 20,000 … 29,999.
   */
  fail(number?: number): void {
    if (number !== undefined && !isHostErrorNumber(number))
      throw ScriptHostMisuseError.argument('Host errors are 20,000 to 29,999 (CharacterScript.md §10.2).');
    this.finish(undefined, number ?? ScriptErrors.hostCallFailed);
  }

  /** The value or the error of a completion, as the script sees it: a function result that does not convert is error 1060. */
  private outcome(result: ScriptValue | undefined, error: number | undefined): Outcome {
    if (error !== undefined) return [undefined, error];
    if (this.memberDescription.kind !== 'function') return [undefined, undefined];
    const type = this.memberDescription.type;
    if (result instanceof ScriptValue && type !== undefined) {
      const converted = HostValues.convert(result, type, this.maxStringLength);
      if (converted) return [converted, undefined];
    }
    return [undefined, ScriptErrors.hostCallFailed];
  }

  private finish(result: ScriptValue | undefined, error: number | undefined): void {
    if (this.completed) return;
    this.completed = true;
    const [r, e] = this.outcome(result, error);
    if (this.inside) {
      if (this.deferredOnly) this.early = [r, e];
      else {
        this.syncResult = r;
        this.syncError = e;
      }
      return;
    }
    const later = this.deferred;
    this.deferred = null;
    this.input.enqueue(() => later?.(r, e));
  }

  /**
   * @internal The handler returned: from now on a completion is host input applied by `apply` at the next settle. Returns true when the
   * call completed inside the handler.
   */
  endHandler(apply: (result: ScriptValue | undefined, error: number | undefined) => void): boolean {
    this.inside = false;
    if (this.early) {
      const [r, e] = this.early;
      this.early = null;
      this.input.enqueue(() => apply(r, e), true);
      return false;
    }
    if (!this.completed) this.deferred = apply;
    return this.completed;
  }

  /** @internal The call completes only as host input, never synchronously inside the handler (`asyncMethod`). */
  deferOnly(): void {
    this.deferredOnly = true;
  }

  /** @internal The handler threw: a host failure (1060, or the `ScriptHostCallError`'s number) unless it completed before throwing. */
  handlerFailed(number: number | undefined): void {
    this.finish(undefined, number !== undefined && isHostErrorNumber(number) ? number : ScriptErrors.hostCallFailed);
  }

  /** @internal The script abandoned the call: signal cancellation; later completions are ignored. */
  abandon(): void {
    if (this.completed) return;
    this.completed = true;
    this.cancelled = true;
    this.deferred = null;
    const handlers = this.cancelHandlers;
    this.cancelHandlers = [];
    for (const h of handlers) h();
  }
}

/**
 * @internal Host input (clicks, host object events, host call completions), queued in delivery order and moved into the instances at the
 * next settle round (§9.3 "Host event delivery"). Never processed reentrantly.
 *
 * Input delivered between two `advance` calls (including every Promise continuation: JavaScript runs none during a synchronous advance)
 * is moved in by the next advance before anything else runs. An advance takes the input enqueued before it began, plus the input its own
 * synchronous callbacks enqueue while it runs (host calls, listeners); input marked `foreign` during an advance waits for the next one.
 * Taking stops at the first item that is not admitted, keeping the delivery order.
 */
export class HostInputQueue {
  private items: { sequence: number; admitted: boolean; action: () => void }[] = [];
  private head = 0;
  private nextSequence = 0;
  private limit = 0;
  private advancing = false;
  private closed = false;

  /** Queues `action`; `foreign` queues it as if delivered from outside the running advance. */
  enqueue(action: () => void, foreign = false): void {
    if (this.closed) return;
    this.items.push({ sequence: this.nextSequence++, admitted: !foreign && this.advancing, action });
  }
  /** An advance begins: the input enqueued so far is takeable. */
  begin(): void {
    this.limit = this.nextSequence;
    this.advancing = true;
  }
  /** The advance ended: input is queued for the next one. */
  end(): void {
    this.advancing = false;
  }
  private get takeable(): boolean {
    const item = this.items[this.head];
    return item !== undefined && (item.sequence < this.limit || item.admitted);
  }
  take(): (() => void) | null {
    if (!this.takeable) return null;
    const action = this.items[this.head]!.action;
    this.head++;
    if (this.head === this.items.length) {
      this.items = [];
      this.head = 0;
    } else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      this.items.splice(0, this.head);
      this.head = 0;
    }
    return action;
  }
  get hasItems(): boolean {
    return this.takeable;
  }
  /** Drops the pending input; a closed queue drops later input too (a disposed script host). */
  clear(close: boolean): void {
    this.items = [];
    this.head = 0;
    if (close) this.closed = true;
  }
}

/** @internal Host values converted to a declared scalar type as for assignment (§6.2, §10.2). */
export const HostValues = {
  /** The string limit of CS §17 (scalar values). */
  maxStringLength: 65_536,

  /**
   * The value as `type`, or undefined: numbers convert to any numeric type (overflow: no value), Strings and Booleans only to their own
   * type; a String longer than `maxLength` scalar values (the receiving instance's string limit) has no value.
   */
  convert(value: ScriptValue, type: ScriptScalarType, maxLength: number): ScriptValue | undefined {
    if (!(value instanceof ScriptValue)) return undefined;
    const s = value.stringValue;
    if (s !== undefined && ScalarText.length(s) > maxLength) return undefined;
    if (value.type === type) return value;
    if (!value.isNumeric || !isNumericType(type)) return undefined;
    try {
      return ScriptConversions.toNumeric(value, type);
    } catch {
      return undefined;
    }
  },
};

function lower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
