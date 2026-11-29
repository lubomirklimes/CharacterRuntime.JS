/**
 * A runtime clock: monotonic milliseconds as a finite, non-negative number (Runtime.md §2). The runtime never starts timers; a host
 * reads time from a clock and advances agents with it.
 */
export interface Clock {
  readonly nowMs: number;
}

function check(t: number): number {
  if (!Number.isFinite(t) || t < 0) throw new RangeError('Clock times are finite and non-negative.');
  return t;
}

/** A clock that moves only when told to (tests, deterministic hosts, offline rendering). */
export class ManualClock implements Clock {
  private now: number;
  constructor(start = 0) {
    this.now = check(start);
  }
  get nowMs(): number {
    return this.now;
  }
  /** Moves the clock forward by `ms` (≥ 0) and returns the new time. */
  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('A clock advances by a finite, non-negative amount.');
    return (this.now = check(this.now + ms));
  }
  /** Sets the clock to `time`, which must not be earlier than the current time. */
  set(time: number): void {
    if (check(time) < this.now) throw new RangeError('The clock is monotonic.');
    this.now = time;
  }
}

/**
 * The platform's monotonic counter (`performance.now()`), starting at 0 when created. Each read is the difference since creation, so
 * no error accumulates.
 */
export class SystemClock implements Clock {
  private readonly start = performance.now();
  private last = 0;
  get nowMs(): number {
    const t = performance.now() - this.start;
    if (t > this.last) this.last = t;
    return this.last;
  }
}

/** A clock read through a host function, which must be monotonic. */
export class DelegateClock implements Clock {
  constructor(private readonly read: () => number) {}
  get nowMs(): number {
    return this.read();
  }
}
