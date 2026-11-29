import type { BalloonState, Point } from './balloon.js';
import type { LipSyncSource } from './lipsync.js';
import type { RequestEndReason, RequestKind } from './scheduler.js';

/** Visibility states (Runtime.md §10). */
export type AgentVisibility = 'hidden' | 'showing' | 'visible' | 'hiding';

/** Why an animation segment begins (Runtime.md §18). */
export type AnimationCause = 'animation' | 'named-return' | 'interrupt-exit' | 'exit-return' | 'release-exit';

interface EventBase {
  /** Logical time in milliseconds. */
  readonly timeMs: number;
  /** The id of the agent that raised the event. */
  readonly agentId: number;
}

/** The typed runtime events (Runtime.md §18; canonical form Conformance.md §6.3). */
export type AgentEvent = EventBase & (
  | { readonly type: 'request-queued'; readonly requestId: number; readonly kind: RequestKind; readonly name: string }
  | { readonly type: 'request-started'; readonly requestId: number; readonly kind: RequestKind; readonly name: string; readonly animation: number }
  | { readonly type: 'request-completed'; readonly requestId: number; readonly kind: RequestKind; readonly name: string }
  | { readonly type: 'request-cancelled'; readonly requestId: number; readonly kind: RequestKind; readonly name: string; readonly reason: RequestEndReason }
  | { readonly type: 'request-failed'; readonly requestId: number; readonly kind: RequestKind; readonly name: string; readonly code: string; readonly detail: string }
  | { readonly type: 'animation-started'; readonly requestId: number; readonly animation: number; readonly animationName: string; readonly frame: number; readonly cause: AnimationCause }
  | { readonly type: 'frame'; readonly requestId: number; readonly animation: number; readonly frame: number; readonly isReturn: boolean; readonly resting: boolean }
  | { readonly type: 'sound-cue'; readonly requestId: number; readonly animation: number; readonly frame: number; readonly sound: number }
  | { readonly type: 'state-requested'; readonly requestId: number; readonly state: string }
  | { readonly type: 'paused' }
  | { readonly type: 'resumed' }
  | { readonly type: 'visibility'; readonly visibility: AgentVisibility }
  | { readonly type: 'idle-level'; readonly level: number }
  | { readonly type: 'move-started'; readonly requestId: number; readonly from: Point; readonly to: Point; readonly durationMs: number }
  | { readonly type: 'move-ended'; readonly requestId: number; readonly position: Point; readonly completed: boolean }
  | { readonly type: 'position'; readonly position: Point }
  | { readonly type: 'scale'; readonly scale: number }
  | { readonly type: 'speech-started'; readonly requestId: number; readonly text: string; readonly voice: string | null; readonly lipSync: LipSyncSource; readonly durationMs: number; readonly note: string }
  | { readonly type: 'speech-word'; readonly requestId: number; readonly word: number; readonly textStart: number; readonly textLength: number }
  | { readonly type: 'speech-ended'; readonly requestId: number; readonly completed: boolean }
  | { readonly type: 'mouth'; readonly requestId: number; readonly shape: number | null }
  | { readonly type: 'balloon'; readonly balloon: BalloonState }
  | { readonly type: 'runtime-error'; readonly source: 'speech' | 'speech-audio' | 'exit-cycle' | 'return-skipped'; readonly message: string }
);

/** The event types. */
export type AgentEventType = AgentEvent['type'];

/** Distributes an event union member over its type. */
export type AgentEventOf<T extends AgentEventType> = Extract<AgentEvent, { type: T }>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** @internal An event before the agent id is attached. */
export type PendingEvent = DistributiveOmit<AgentEvent, 'agentId'>;
