import type { CharacterAgent } from './agent.js';
import type { RequestEndReason, RequestKind, RequestRecord, RequestStatus } from './scheduler.js';

/** The terminal outcome of a request. */
export interface RequestResult {
  readonly requestId: number;
  readonly kind: RequestKind;
  readonly name: string;
  readonly status: RequestStatus;
  readonly reason: RequestEndReason;
  /** Diagnostic text (not normative). */
  readonly detail: string;
  /** The failure code of a failed request (Runtime.md §4.2), otherwise an empty string. */
  readonly failureCode: string;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number;
}

/** Progress of the speech of a Speak or Think request. */
export type SpeechProgress = 'none' | 'synthesizing' | 'ready' | 'speaking' | 'ended';

/**
 * The handle of one submitted request. Every accepted request reaches exactly one terminal state; {@link started} and
 * {@link completion} always resolve, never reject.
 */
export class AgentRequest {
  /** The request id within its agent (1, 2, 3 … in submission order). */
  id = 0;
  private statusValue: RequestStatus = 'queued';
  private reasonValue: RequestEndReason = 'none';
  private detailValue = '';
  private failureCodeValue = '';
  private startedAt: number | null = null;
  private endedAt: number | null = null;
  private speechValue: SpeechProgress = 'none';
  private speechAudio = false;
  private speechMs: number | null = null;
  private speechNoteValue = '';
  private resolveStarted!: (value: boolean) => void;
  private resolveCompletion!: (value: RequestResult) => void;
  private startedSettled = false;
  /** Resolves with true when the request started, false when it ended without starting. */
  readonly started: Promise<boolean>;
  /** Resolves with the outcome once the request is terminal. */
  readonly completion: Promise<RequestResult>;

  /** @internal */
  constructor(readonly agent: CharacterAgent, readonly kind: RequestKind, readonly name: string, readonly waitTarget: AgentRequest | null = null) {
    this.started = new Promise((resolve) => (this.resolveStarted = resolve));
    this.completion = new Promise((resolve) => (this.resolveCompletion = resolve));
  }

  get status(): RequestStatus {
    return this.statusValue;
  }
  get reason(): RequestEndReason {
    return this.reasonValue;
  }
  get detail(): string {
    return this.detailValue;
  }
  get failureCode(): string {
    return this.failureCodeValue;
  }
  get startedAtMs(): number | null {
    return this.startedAt;
  }
  /** The logical time of the terminal state, or null while queued or running. */
  get endedAtMs(): number | null {
    return this.endedAt;
  }
  get isTerminal(): boolean {
    return this.endedAt !== null;
  }
  /** Speak/Think: where the speech is. */
  get speechProgress(): SpeechProgress {
    return this.speechValue;
  }
  /** Speak/Think: the speech has audio (synthesized or recorded). */
  get speechHasAudio(): boolean {
    return this.speechAudio;
  }
  /** Speak/Think: the speech duration once known. */
  get speechDurationMs(): number | null {
    return this.speechMs;
  }
  /** Speak/Think: how the speech is produced and why it has no audio, when it has none. */
  get speechNote(): string {
    return this.speechNoteValue;
  }

  /** Cancels the request (queued: removed; running: stops gracefully). False when it is already terminal. */
  cancel(): boolean {
    return this.agent.cancel(this);
  }

  /** Cancels the request gracefully when `signal` aborts. The outcome is still reported by {@link completion}. */
  cancelOn(signal: AbortSignal): this {
    if (signal.aborted) {
      this.cancel();
      return this;
    }
    const abort = () => this.cancel();
    signal.addEventListener('abort', abort, { once: true });
    void this.completion.then(() => signal.removeEventListener('abort', abort));
    return this;
  }

  /** @internal */
  setSpeech(progress: SpeechProgress, audio: boolean | null, durationMs: number | null, note: string | null): void {
    this.speechValue = progress;
    if (audio !== null) this.speechAudio = audio;
    if (durationMs !== null) this.speechMs = durationMs;
    if (note !== null) this.speechNoteValue = note;
  }

  /** @internal */
  update(record: RequestRecord): void {
    if (this.endedAt !== null) return;
    this.id = record.id;
    this.statusValue = record.status;
    this.reasonValue = record.reason;
    this.detailValue = record.detail;
    this.failureCodeValue = record.failureCode;
    this.startedAt = record.startedAtMs;
    let start: boolean | null = record.status === 'running' ? true : null;
    if (record.status === 'completed' || record.status === 'cancelled' || record.status === 'failed') {
      this.endedAt = record.endedAtMs ?? record.queuedAtMs;
      start ??= this.startedAt !== null;
      const result: RequestResult = {
        requestId: this.id, kind: this.kind, name: this.name, status: this.statusValue, reason: this.reasonValue, detail: this.detailValue,
        failureCode: this.failureCodeValue, startedAtMs: this.startedAt, endedAtMs: this.endedAt,
      };
      this.settleStarted(start);
      this.resolveCompletion(result);
    } else if (start !== null) this.settleStarted(start);
  }

  private settleStarted(value: boolean): void {
    if (this.startedSettled) return;
    this.startedSettled = true;
    this.resolveStarted(value);
  }
}
