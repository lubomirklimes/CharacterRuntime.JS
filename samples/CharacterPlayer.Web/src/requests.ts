import type { AgentEvent, AgentRequest, CharacterAgent, RequestKind, RequestStatus } from '@lubomirklimes/character-runtime/browser';

/**
 * One runtime request in the request list. Rows are created for the requests the player submits (with their handles) and for requests
 * the runtime submits itself (idle), and are refreshed from the handle, which is authoritative, and from request events.
 */
export interface RequestRow {
  readonly key: string;
  readonly agent: CharacterAgent;
  readonly character: string;
  readonly id: number;
  readonly kind: RequestKind;
  readonly name: string;
  handle: AgentRequest | null;
  status: RequestStatus;
  reason: string;
  detail: string;
  queuedAtMs: number | null;
  startedAtMs: number | null;
  endedAtMs: number | null;
}

export const isTerminal = (status: RequestStatus) => status === 'completed' || status === 'cancelled' || status === 'failed';

/** The speech progress of a Speak/Think request, as reported by its handle. */
export function speechText(r: AgentRequest): string {
  const duration = r.speechDurationMs === null ? '?' : `${(r.speechDurationMs / 1000).toFixed(1)} s`;
  switch (r.speechProgress) {
    case 'synthesizing': return 'synthesizing…';
    case 'ready': return r.status === 'queued' ? `ready (${duration}${r.speechHasAudio ? ' audio' : ', no audio'}), queued` : `ready (${duration})`;
    case 'speaking': return r.speechHasAudio ? `speaking, ${duration} audio` : `speaking without audio data — ${r.speechNote}`;
    case 'ended': return r.speechHasAudio ? `spoken, ${duration} audio` : `ended without audio data — ${r.speechNote}`;
    default: return '';
  }
}

const keyOf = (agentId: number, id: number) => `${agentId}:${id}`;

/** The bounded request list of every loaded character (terminal rows are dropped first). */
export class RequestList {
  private readonly index = new Map<string, RequestRow>();
  private readonly list: RequestRow[] = [];

  constructor(readonly kept = 300) {}

  get rows(): readonly RequestRow[] {
    return this.list;
  }

  find(key: string): RequestRow | undefined {
    return this.index.get(key);
  }

  /** Tracks a request the player submitted. */
  track(request: AgentRequest, character: string): RequestRow {
    const key = keyOf(request.agent.id, request.id);
    let row = this.index.get(key);
    if (!row) {
      row = { key, agent: request.agent, character, id: request.id, kind: request.kind, name: request.name, handle: request, status: request.status, reason: '', detail: '', queuedAtMs: null, startedAtMs: null, endedAtMs: null };
      this.add(row);
    }
    row.handle ??= request;
    refresh(row);
    return row;
  }

  /** Applies a request event; creates the row of a request the runtime submitted itself. Returns whether a row changed. */
  apply(agent: CharacterAgent, character: string, e: AgentEvent): boolean {
    if (e.type !== 'request-queued' && e.type !== 'request-started' && e.type !== 'request-completed' && e.type !== 'request-cancelled' && e.type !== 'request-failed') return false;
    const key = keyOf(agent.id, e.requestId);
    let row = this.index.get(key);
    if (!row) {
      if (e.type !== 'request-queued') return false;
      const handle = [agent.activeRequest, ...agent.queuedRequests].find((r) => r?.id === e.requestId) ?? null;
      row = { key, agent, character, id: e.requestId, kind: e.kind, name: e.name, handle, status: 'queued', reason: '', detail: '', queuedAtMs: null, startedAtMs: null, endedAtMs: null };
      this.add(row);
    }
    switch (e.type) {
      case 'request-queued': row.queuedAtMs ??= e.timeMs; break;
      case 'request-started': row.startedAtMs ??= e.timeMs; if (!row.handle) row.status = 'running'; break;
      case 'request-completed': row.endedAtMs ??= e.timeMs; if (!row.handle) { row.status = 'completed'; row.reason = 'completed'; } break;
      case 'request-cancelled': row.endedAtMs ??= e.timeMs; if (!row.handle) { row.status = 'cancelled'; row.reason = e.reason; } break;
      case 'request-failed': row.endedAtMs ??= e.timeMs; if (!row.handle) { row.status = 'failed'; row.reason = 'failed'; row.detail = e.detail; } break;
    }
    refresh(row);
    return true;
  }

  /** Refreshes every row that is not terminal from its handle. */
  refreshRunning(): void {
    for (const row of this.list) if (!isTerminal(row.status)) refresh(row);
  }

  private add(row: RequestRow): void {
    this.index.set(row.key, row);
    this.list.push(row);
    while (this.list.length > this.kept) {
      const i = this.list.findIndex((r) => isTerminal(r.status));
      this.remove(this.list[i >= 0 ? i : 0]!);
    }
  }

  private remove(row: RequestRow): void {
    const i = this.list.indexOf(row);
    if (i >= 0) this.list.splice(i, 1);
    this.index.delete(row.key);
  }

  clearFinished(): void {
    for (const row of this.list.filter((r) => isTerminal(r.status))) this.remove(row);
  }

  removeCharacter(agent: CharacterAgent): void {
    for (const row of this.list.filter((r) => r.agent === agent)) this.remove(row);
  }
}

function refresh(row: RequestRow): void {
  const h = row.handle;
  if (!h) return;
  row.status = h.status;
  row.startedAtMs = h.startedAtMs ?? row.startedAtMs;
  row.endedAtMs = h.endedAtMs ?? row.endedAtMs;
  row.detail = h.detail.length === 0 && h.speechProgress !== 'none' ? speechText(h) : h.detail;
  row.reason = h.reason === 'none' ? '' : h.reason;
}
