import { DisposedError, InvalidArgumentError } from '../acs/errors.js';
import { CharacterAgent, type AgentOptions } from './agent.js';
import { ManualClock, SystemClock, type Clock } from './clock.js';
import type { AgentEvent } from './events.js';
import { CharacterSource, type CharacterInput } from './source.js';

/**
 * Several independent agents on one clock, advanced in the order they were added (Runtime.md §17). The host shares only time and the
 * update order, which makes cross-agent waits deterministic.
 */
export class AgentHost {
  private readonly list: CharacterAgent[] = [];
  private disposed = false;
  readonly clock: Clock;

  constructor(clock: Clock = new SystemClock()) {
    this.clock = clock;
  }

  get agents(): readonly CharacterAgent[] {
    return [...this.list];
  }

  /** Creates an agent for a source on this host's clock and adds it. */
  create(source: CharacterSource, options: Omit<AgentOptions, 'clock'> = {}): CharacterAgent {
    return this.add(new CharacterAgent(source, { ...options, clock: this.clock }));
  }

  /** Loads a character (URL, Blob/File, ArrayBuffer or typed array) and adds an agent for it. */
  async load(input: CharacterInput, options: Omit<AgentOptions, 'clock'> = {}): Promise<CharacterAgent> {
    return this.create(await CharacterSource.load(input), options);
  }

  /** Adds an agent created on this host's clock (advanced after the agents added before it). */
  add(agent: CharacterAgent): CharacterAgent {
    if (agent.clock !== this.clock) throw new InvalidArgumentError('The agent uses another clock; create it on this host.');
    if (this.disposed) throw new DisposedError('The host has been disposed.');
    if (!this.list.includes(agent)) this.list.push(agent);
    return agent;
  }

  /** Removes and disposes one agent (its requests are cancelled, which releases waits of other agents on them). */
  unload(agent: CharacterAgent): boolean {
    const index = this.list.indexOf(agent);
    if (index < 0) return false;
    this.list.splice(index, 1);
    agent.dispose();
    return true;
  }

  /** Advances every agent to `now` (default: the clock), in the order added, and returns all their events. */
  advance(now: number = this.clock.nowMs): AgentEvent[] {
    if (this.disposed) return [];
    const all: AgentEvent[] = [];
    for (const agent of [...this.list]) all.push(...agent.advance(now));
    return all;
  }

  /**
   * The earliest {@link CharacterAgent.nextDueTime} of this host's agents, or null when none has scheduled work (Runtime.md §4.7). A host
   * that sleeps until this time (or until a call or an asynchronous completion) misses no work.
   */
  nextDueTime(): number | null {
    if (this.disposed) return null;
    let due: number | null = null;
    for (const agent of this.list) {
      const t = agent.nextDueTime();
      if (t !== null && (due === null || t < due)) due = t;
    }
    return due;
  }

  /** With a manual clock: advances in steps until `done()` holds or `maxMs` passed. */
  runUntil(done: () => boolean, stepMs = 10, maxMs = 600_000): void {
    const clock = this.clock;
    if (!(clock instanceof ManualClock)) throw new InvalidArgumentError('runUntil needs a ManualClock.');
    const end = clock.nowMs + maxMs;
    this.advance();
    while (!done() && clock.nowMs < end) {
      clock.advance(stepMs);
      this.advance();
    }
  }

  /** Disposes every agent; every request handle completes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const agents = [...this.list];
    this.list.length = 0;
    for (const agent of agents) agent.dispose();
  }
}
