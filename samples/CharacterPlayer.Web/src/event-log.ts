import type { AgentEvent } from '@lubomirklimes/character-runtime/browser';

/** Event history categories. Frames, sounds, words/mouth and balloon updates are frequent and hidden by default. */
export const CATEGORIES = ['Player', 'Package', 'Script', 'Request', 'Animation', 'Frame', 'Sound', 'Visibility', 'Idle', 'Movement', 'Speech', 'Words/mouth', 'Balloon', 'Error'] as const;
export type EventCategory = (typeof CATEGORIES)[number];
export const HIDDEN_BY_DEFAULT: ReadonlySet<EventCategory> = new Set(['Frame', 'Sound', 'Words/mouth', 'Balloon']);

/** One line of the history: a runtime event or a player message. */
export interface LogRow {
  readonly seq: number;
  /** Runtime clock time in milliseconds. */
  readonly timeMs: number;
  /** Wall-clock time the row was recorded. */
  readonly wallTime: number;
  readonly character: string;
  readonly agentId: number;
  readonly category: EventCategory;
  readonly type: string;
  readonly text: string;
  readonly event: AgentEvent | null;
}

export function categoryOf(e: AgentEvent): EventCategory {
  switch (e.type) {
    case 'request-queued': case 'request-started': case 'request-completed': case 'request-cancelled': case 'request-failed': return 'Request';
    case 'animation-started': case 'state-requested': case 'paused': case 'resumed': return 'Animation';
    case 'frame': return 'Frame';
    case 'sound-cue': return 'Sound';
    case 'visibility': return 'Visibility';
    case 'idle-level': return 'Idle';
    case 'move-started': case 'move-ended': case 'position': case 'scale': return 'Movement';
    case 'speech-started': case 'speech-ended': return 'Speech';
    case 'speech-word': case 'mouth': return 'Words/mouth';
    case 'balloon': return 'Balloon';
    case 'runtime-error': return 'Error';
  }
}

const point = (p: { x: number; y: number }) => `(${Math.round(p.x)}, ${Math.round(p.y)})`;

/** A short description of a runtime event (its type, request and the values that matter). */
export function describeEvent(e: AgentEvent): string {
  switch (e.type) {
    case 'request-queued': return `#${e.requestId} ${e.kind} queued: ${e.name}`;
    case 'request-started': return `#${e.requestId} ${e.kind} started: ${e.name}`;
    case 'request-completed': return `#${e.requestId} ${e.kind} completed: ${e.name}`;
    case 'request-cancelled': return `#${e.requestId} ${e.kind} ${e.reason === 'interrupted' ? 'interrupted' : 'cancelled'} (${e.reason}): ${e.name}`;
    case 'request-failed': return `#${e.requestId} ${e.kind} failed [${e.code}]: ${e.name} — ${e.detail}`;
    case 'animation-started': return `#${e.requestId} animation ${e.animationName} from frame ${e.frame + 1} (${e.cause})`;
    case 'frame': return `#${e.requestId} frame ${e.frame + 1} of animation ${e.animation}${e.isReturn ? ' (return)' : ''}${e.resting ? ' (resting)' : ''}`;
    case 'sound-cue': return `#${e.requestId} sound ${e.sound} at frame ${e.frame + 1}`;
    case 'state-requested': return `#${e.requestId} state ${e.state}`;
    case 'paused': return 'paused';
    case 'resumed': return 'resumed';
    case 'visibility': return `visibility ${e.visibility}`;
    case 'idle-level': return `idle level ${e.level}`;
    case 'move-started': return `#${e.requestId} move ${point(e.from)} → ${point(e.to)} in ${Math.round(e.durationMs)} ms`;
    case 'move-ended': return `#${e.requestId} move ${e.completed ? 'ended' : 'stopped'} at ${point(e.position)}`;
    case 'position': return `position ${point(e.position)}`;
    case 'scale': return `scale ${e.scale}`;
    case 'speech-started': return `#${e.requestId} speech started, ${Math.round(e.durationMs)} ms, voice ${e.voice ?? 'none'}, lip-sync ${e.lipSync}${e.note ? ' — ' + e.note : ''}`;
    case 'speech-word': return `#${e.requestId} word ${e.word + 1}`;
    case 'speech-ended': return `#${e.requestId} speech ${e.completed ? 'ended' : 'cancelled'}`;
    case 'mouth': return `#${e.requestId} mouth ${e.shape ?? 'closed'}`;
    case 'balloon': return e.balloon.visible ? `#${e.balloon.requestId} ${e.balloon.kind} balloon ${e.balloon.revealedLength}/${e.balloon.text.length}` : 'balloon hidden';
    case 'runtime-error': return `${e.source}: ${e.message}`;
  }
}

/**
 * The bounded event history: keeps the newest `kept` rows, so long playback cannot grow memory without bound. Listeners receive each
 * appended batch; `cleared` listeners run after {@link clear}.
 */
export class EventLog {
  private readonly list: LogRow[] = [];
  private seq = 0;
  private readonly appended = new Set<(rows: readonly LogRow[]) => void>();
  private readonly cleared = new Set<() => void>();

  constructor(readonly kept = 5000) {}

  get rows(): readonly LogRow[] {
    return this.list;
  }

  /** Records runtime events; `nameOf` gives the character label of an agent id (null: the event is dropped). */
  addEvents(events: readonly AgentEvent[], nameOf: (agentId: number) => string | null): void {
    const now = Date.now();
    const batch: LogRow[] = [];
    for (const e of events) {
      const character = nameOf(e.agentId);
      if (character === null) continue;
      batch.push({ seq: ++this.seq, timeMs: e.timeMs, wallTime: now, character, agentId: e.agentId, category: categoryOf(e), type: e.type, text: describeEvent(e), event: e });
    }
    this.push(batch);
  }

  /** Records a player message (loading, removal, sequence progress, browser speech outcomes, errors). */
  note(timeMs: number, character: string, agentId: number, text: string, category: EventCategory = 'Player', type = 'player'): void {
    this.push([{ seq: ++this.seq, timeMs, wallTime: Date.now(), character, agentId, category, type, text, event: null }]);
  }

  private push(batch: LogRow[]): void {
    if (batch.length === 0) return;
    this.list.push(...batch);
    if (this.list.length > this.kept) this.list.splice(0, this.list.length - this.kept);
    for (const listener of [...this.appended]) listener(batch);
  }

  clear(): void {
    this.list.length = 0;
    for (const listener of [...this.cleared]) listener();
  }

  onAppended(listener: (rows: readonly LogRow[]) => void): () => void {
    this.appended.add(listener);
    return () => this.appended.delete(listener);
  }

  onCleared(listener: () => void): () => void {
    this.cleared.add(listener);
    return () => this.cleared.delete(listener);
  }

  /** The rows as JSON Lines (time, agent id, character, category, type, text and the typed event). */
  toJsonLines(rows: readonly LogRow[] = this.list): string {
    return rows.map((r) => JSON.stringify({ timeMs: r.timeMs, wallTime: new Date(r.wallTime).toISOString(), agentId: r.agentId, character: r.character, category: r.category, type: r.type, text: r.text, event: r.event })).join('\n') + (rows.length ? '\n' : '');
  }
}
