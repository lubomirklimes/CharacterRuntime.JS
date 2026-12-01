import type { AgentRequest, CharacterAgent, RequestResult } from '@lubomirklimes/character-runtime/browser';

/** The request kinds a sequence step can submit (each is one public request method of the agent). */
export const STEP_ACTIONS = ['play', 'state', 'show', 'hide', 'speak', 'think', 'move', 'gesture'] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

export const ACTION_LABELS: Record<StepAction, string> = {
  play: 'Play', state: 'Play state', show: 'Show', hide: 'Hide', speak: 'Speak', think: 'Think', move: 'Move to', gesture: 'Gesture at',
};

/** One step: a request of one character. `text` is the animation, state or speech text; `x`/`y` the target of Move to / Gesture at. */
export interface SequenceStep {
  readonly character: string;
  readonly action: StepAction;
  readonly text?: string;
  readonly x?: number;
  readonly y?: number;
  /** Show/Hide without the Showing/Hiding animation. */
  readonly fast?: boolean;
}

/** The file identifier of a saved sequence. This is the player's own request list, not a character scripting format. */
export const PROGRAM_FORMAT = 'CharacterPlayer.Web request sequence';
export const PROGRAM_VERSION = 1;
const MAX_STEPS = 1000;
const MAX_TEXT = 4096;

export const needsText = (a: StepAction) => a === 'play' || a === 'state' || a === 'speak' || a === 'think';
export const needsPoint = (a: StepAction) => a === 'move' || a === 'gesture';

export function stepArgument(step: SequenceStep): string {
  if (needsText(step.action)) return step.text ?? '';
  if (needsPoint(step.action)) return `${step.x ?? 0}, ${step.y ?? 0}`;
  return step.fast ? 'fast' : '';
}

/** Validates one step; returns the problem or null. */
export function stepProblem(step: SequenceStep): string | null {
  if (!STEP_ACTIONS.includes(step.action)) return `Unknown action ${String(step.action)}.`;
  if (typeof step.character !== 'string' || step.character.length === 0) return 'The step has no character.';
  if (needsText(step.action) && (typeof step.text !== 'string' || step.text.trim().length === 0)) return `${ACTION_LABELS[step.action]} needs ${step.action === 'speak' || step.action === 'think' ? 'text' : 'a name'}.`;
  if (typeof step.text === 'string' && step.text.length > MAX_TEXT) return 'The text is too long.';
  if (needsPoint(step.action) && !(Number.isFinite(step.x) && Number.isFinite(step.y))) return `${ACTION_LABELS[step.action]} needs finite x and y.`;
  return null;
}

/** The sequence as a JSON document (steps only; characters are referred to by their player display names). */
export function serializeProgram(steps: readonly SequenceStep[]): string {
  const clean = steps.map((s) => ({
    character: s.character, action: s.action,
    ...(needsText(s.action) ? { text: s.text ?? '' } : {}),
    ...(needsPoint(s.action) ? { x: s.x ?? 0, y: s.y ?? 0 } : {}),
    ...((s.action === 'show' || s.action === 'hide') && s.fast ? { fast: true } : {}),
  }));
  return JSON.stringify({ format: PROGRAM_FORMAT, version: PROGRAM_VERSION, steps: clean }, null, 2) + '\n';
}

/** Reads a saved sequence. Throws an Error that names the first problem. */
export function parseProgram(text: string): SequenceStep[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('The file is not JSON.');
  }
  const d = doc as { format?: unknown; version?: unknown; steps?: unknown };
  if (!d || typeof d !== 'object' || d.format !== PROGRAM_FORMAT) throw new Error('The file is not a CharacterPlayer.Web request sequence.');
  if (d.version !== PROGRAM_VERSION) throw new Error(`Unsupported sequence version ${String(d.version)}.`);
  if (!Array.isArray(d.steps)) throw new Error('The sequence has no step list.');
  if (d.steps.length > MAX_STEPS) throw new Error(`The sequence has more than ${MAX_STEPS} steps.`);
  return d.steps.map((raw: unknown, i: number) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const step: SequenceStep = {
      character: typeof r['character'] === 'string' ? r['character'] : '',
      action: r['action'] as StepAction,
      ...(typeof r['text'] === 'string' ? { text: r['text'] } : {}),
      ...(typeof r['x'] === 'number' ? { x: r['x'] } : {}),
      ...(typeof r['y'] === 'number' ? { y: r['y'] } : {}),
      ...(r['fast'] === true ? { fast: true } : {}),
    };
    const problem = stepProblem(step);
    if (problem) throw new Error(`Step ${i + 1}: ${problem}`);
    return step;
  });
}

/** Submits one step as a request of `agent` (one public SDK call). */
export function submitStep(agent: CharacterAgent, step: SequenceStep): AgentRequest {
  switch (step.action) {
    case 'play': return agent.play(step.text!);
    case 'state': return agent.playState(step.text!);
    case 'show': return agent.show({ fast: !!step.fast });
    case 'hide': return agent.hide({ fast: !!step.fast });
    case 'speak': return agent.speak(step.text!);
    case 'think': return agent.think(step.text!);
    case 'move': return agent.moveTo(step.x!, step.y!);
    case 'gesture': return agent.gestureAt(step.x!, step.y!);
  }
}

/** The submitted requests of one step: its own request and the Wait that orders it after the previous step of another character. */
export interface StepRun {
  readonly agent: CharacterAgent;
  readonly wait: AgentRequest | null;
  readonly request: AgentRequest;
}

/**
 * One run of a sequence. Every step is submitted at once to its character's request queue: the runtime keeps each character's steps in
 * order, and a step whose character differs from the previous step's is preceded by a Wait on that step's request, so the whole
 * sequence plays in order across characters. The player only submits and cancels; progress and outcomes come from the request handles.
 */
export class SequenceRun {
  readonly steps: readonly StepRun[];
  /** Resolves when every submitted request is terminal. */
  readonly done: Promise<readonly RequestResult[]>;

  private constructor(steps: StepRun[]) {
    this.steps = steps;
    this.done = Promise.all(steps.flatMap((s) => (s.wait ? [s.wait.completion, s.request.completion] : [s.request.completion])));
  }

  /**
   * Submits the steps. `resolve` maps a step's character name to a loaded agent. Throws without submitting anything when a step is
   * invalid or names a character that is not loaded.
   */
  static start(steps: readonly SequenceStep[], resolve: (character: string) => CharacterAgent | null): SequenceRun {
    if (steps.length === 0) throw new Error('The sequence is empty.');
    const agents = steps.map((step, i) => {
      const problem = stepProblem(step);
      if (problem) throw new Error(`Step ${i + 1}: ${problem}`);
      const agent = resolve(step.character);
      if (!agent) throw new Error(`Step ${i + 1}: no loaded character is named ${step.character}.`);
      return agent;
    });
    const runs: StepRun[] = [];
    let previous: StepRun | null = null;
    let wait: AgentRequest | null = null;
    try {
      steps.forEach((step, i) => {
        const agent = agents[i]!;
        wait = previous && previous.agent !== agent ? agent.wait(previous.request) : null;
        const run: StepRun = { agent, wait, request: submitStep(agent, step) };
        wait = null;
        runs.push(run);
        previous = run;
      });
    } catch (e) {
      // A refused submission (for example text over the balloon limit) leaves no partial run behind.
      (wait as AgentRequest | null)?.cancel();
      new SequenceRun(runs).stop();
      throw new Error(`Step ${runs.length + 1}: ${(e as Error).message}`);
    }
    return new SequenceRun(runs);
  }

  get finished(): boolean {
    return this.steps.every((s) => s.request.isTerminal && (s.wait?.isTerminal ?? true));
  }

  /** Cancels every request of the run that is not terminal yet (later steps first, so no queued step starts meanwhile). */
  stop(): number {
    let count = 0;
    for (const s of [...this.steps].reverse()) {
      if (s.request.cancel()) count++;
      if (s.wait?.cancel()) count++;
    }
    return count;
  }
}
