import { CharacterScript, Keywords } from '@lubomirklimes/character-runtime/script';
import { ACTION_LABELS, needsText, stepProblem, type SequenceStep } from './sequence.js';

/*
 * Export of a request sequence as CharacterScript (CharacterScript.md). The program binds each character of the sequence with
 * `HostCharacter` under its display name and runs the steps as consecutive statements of `Main`.
 *
 * Why plain statements keep the order and the times: a request method blocks until its request is terminal (§8.3, §9.2), so each step is
 * submitted at the end time of the step before it and, on an empty queue, starts at that time (Runtime.md §4.2). The sequence starts
 * every step at the end of the step before it too: the character's own queue keeps its steps in order, and a Wait on the previous step's
 * request holds any other character. The steps' start and end times and statuses are therefore the same (§9.1, V-1). What still differs
 * is listed in EXPORT_DIFFERENCES and, for one export, in its `notes`. Steps whose outcome would differ are refused instead.
 */

/** A successful export: the program, the `HostCharacter` names it needs (in first-use order) and the differences that apply to it. */
export interface SequenceExportSuccess {
  readonly ok: true;
  readonly source: string;
  readonly hostCharacters: readonly string[];
  readonly notes: readonly string[];
}

/** A refused export: every problem, with its 1-based step (0 for the sequence as a whole). */
export interface SequenceExportFailure {
  readonly ok: false;
  readonly problems: readonly ExportProblem[];
}

export interface ExportProblem {
  readonly step: number;
  readonly message: string;
}

export type SequenceExport = SequenceExportSuccess | SequenceExportFailure;

/** A diagnostic of {@link validateExportedScript}, with its 1-based line and column. */
export interface ExportDiagnostic {
  readonly line: number;
  readonly column: number;
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly message: string;
}

/** The documented differences between running a sequence and running its exported program. */
export const EXPORT_DIFFERENCES = {
  queued: 'Each request of the program is submitted when the step before it ends, so its request-queued (and a Play state\'s state-requested) record has that time; the sequence submits every request when it starts (CharacterScript.md §9.1 case 2). Start and end times, statuses and the order of the steps are the same.',
  failure: 'A failing step does not stop the program (On Error Resume Next), as in the sequence, and the program also reports it as a handled script error. A request refused at submission fails when its step is reached, not when the run starts, and the next step still starts after the step before it; in the sequence a step waiting for a refused request starts at once.',
  waits: 'The program submits no Wait requests: a character waiting for another character\'s step has an empty queue, where the sequence holds it with a Wait. With idle enabled it may therefore start an idle animation after 4 s (its next step then plays that animation\'s exit path first), and requests submitted from outside during the run run between the steps instead of after the sequence.',
  handover: 'The program continues at the exact end time of the previous step. In the player a sequence\'s Wait for a character added later can see the end only at the next frame (Runtime.md §4.4), so the sequence may hand over up to one frame later.',
  cancel: 'Cancelling the program cancels the running step and submits no further steps; stopping the sequence cancels every request it queued.',
} as const;

/** Names the language predefines (CharacterScript.md §8.1, §10, §11) or the program declares, compared ignoring ASCII case. */
const PREDEFINED = new Set([
  'Len', 'Left', 'Right', 'Mid', 'InStr', 'InStrRev', 'UCase', 'LCase', 'Trim', 'LTrim', 'RTrim', 'Space', 'Replace', 'Asc', 'Chr', 'Str',
  'Val', 'Hex', 'Oct', 'Abs', 'Sgn', 'Int', 'Fix', 'Round', 'Sqr', 'Sin', 'Cos', 'Tan', 'Atn', 'Log', 'Exp', 'Pi', 'Rnd', 'Randomize',
  'CByte', 'CInt', 'CLng', 'CSng', 'CDbl', 'CBool', 'CStr', 'CCur', 'CDec', 'CDate', 'CVar', 'CLngLng', 'LBound', 'UBound', 'Err',
  'LoadCharacter', 'HostCharacter', 'HostObject', 'LoadResource', 'LoadResString', 'vbCrLf', 'vbLf', 'vbTab', 'Character', 'Resource',
  'Main', 'Words',
].map((n) => n.toLowerCase()));

/** The local variable long texts are assembled in. */
const TEXT_VARIABLE = 'Words';
const INDENT = '    ';
/** Bytes we put on one physical line (the limit is 1,000 UTF-8 bytes, §4.1) and in one quoted piece. */
const LINE_BYTES = 900;
const PIECE_BYTES = 240;
/** Physical lines of one logical line (24 continuations, §4.1). */
const MAX_LINES = 25;
/** Pieces joined in one expression: a chain of `&` is as deep as it is long, and depth is limited to 32 (§17). */
const MAX_PIECES = 24;
/** Requests one character accepts at once: one running and 32 queued (Runtime.md §19). */
const MAX_REQUESTS = 33;

const encoder = new TextEncoder();
const utf8Length = (s: string) => encoder.encode(s).length;

/** The first unpaired surrogate of `s`, or -1. */
function unpairedSurrogate(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { i++; continue; }
    }
    if (c >= 0xd800 && c <= 0xdfff) return c;
  }
  return -1;
}

/** Code points written as `Chr$`: C0 and C1 controls, DEL, the line and paragraph separators and U+FEFF. */
const isSpecial = (cp: number) => cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 || cp === 0xfeff;

/**
 * The pieces of a constant CharacterScript string expression equal to `value`, to be joined with ` & `: quoted runs (a quote doubled,
 * other characters as they are, at most {@link PIECE_BYTES} bytes each) and `vbCrLf`, `vbLf`, `vbTab` or `Chr$(n)` for special characters
 * (a string literal cannot contain a line end, §4.2). `value` must hold Unicode scalar values only.
 */
export function stringPieces(value: string): string[] {
  const pieces: string[] = [];
  let run = '';
  const flush = () => {
    if (run.length > 0) pieces.push(`"${run}"`);
    run = '';
  };
  const chars = Array.from(value);
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]!.codePointAt(0)!;
    if (isSpecial(cp)) {
      flush();
      if (cp === 13 && chars[i + 1] === '\n') { pieces.push('vbCrLf'); i++; } else pieces.push(cp === 10 ? 'vbLf' : cp === 9 ? 'vbTab' : `Chr$(${cp})`);
      continue;
    }
    const text = chars[i] === '"' ? '""' : chars[i]!;
    if (utf8Length(run) + utf8Length(text) > PIECE_BYTES) flush();
    run += text;
  }
  flush();
  return pieces.length > 0 ? pieces : ['""'];
}

/** A numeric expression whose Double value is exactly `n` (finite): the shortest round-trip digits, `E` exponent, unary minus, `-0.0`. */
export function numberLiteral(n: number): string {
  if (Object.is(n, -0)) return '-0.0';
  const digits = String(Math.abs(n)).replace('e+', 'E').replace('e-', 'E-');
  return n < 0 ? `-${digits}` : digits;
}

/** A unique identifier for a display name: its ASCII letters, digits and `_`, never a reserved or predefined name (§4.2, §4.3). */
function identifierFor(name: string, used: Set<string>): string {
  let base = name.replace(/[^A-Za-z0-9_]/g, '').replace(/^[^A-Za-z]+/, '').slice(0, 40);
  if (base.length === 0) base = 'Actor';
  if (Keywords.lookup(base) !== undefined || PREDEFINED.has(base.toLowerCase())) base += 'Char';
  let id = base;
  for (let n = 2; used.has(id.toLowerCase()); n++) id = `${base}${n}`;
  used.add(id.toLowerCase());
  return id;
}

/** Parses and validates CharacterScript source against the host character names it may bind (CharacterScript.md §10.1). */
export function validateExportedScript(source: string, hostCharacters: readonly string[]): ExportDiagnostic[] {
  const parsed = CharacterScript.parse(source);
  const diagnostics = parsed.tree ? CharacterScript.validate(parsed.tree, { hostCharacters }) : parsed.diagnostics;
  return diagnostics.map((d) => ({ line: d.span.startLine, column: d.span.startColumn, severity: d.severity, code: d.code, message: d.message }));
}

/**
 * Why a Play state step cannot be exported, or null. In the sequence every request is queued at the start, and a state request is
 * interruptible (Runtime.md §4.3): queued behind other requests it is skipped when later ones are queued, at the head it is preempted
 * at once by the next request queued for the character, and another character's next step waits for its end. `PlayState` continues
 * when the state starts and the character's next request preempts it (CharacterScript.md §8.3, §9.1 case 6). They agree only for the
 * last step and for a first step followed by a step of the same character.
 */
function stateRefusal(steps: readonly SequenceStep[], i: number): string | null {
  const step = steps[i]!;
  if (i === steps.length - 1 || (i === 0 && steps[1]!.character === step.character)) return null;
  if (!steps.slice(i + 1).some((s) => s.character === step.character)) {
    return 'Play state: in the sequence the next step waits until the state request ends; CharacterScript\'s PlayState continues as soon as the state starts (CharacterScript.md §8.3), so the next step would start earlier.';
  }
  return i === 0
    ? `Play state: in the sequence ${step.character}'s next queued request (the Wait before its next step) preempts this state at once; in CharacterScript the state keeps playing until ${step.character}'s next step (CharacterScript.md §9.1 case 6).`
    : `Play state: the sequence skips this state request without starting it (Interrupted) because ${step.character}'s later requests are already queued; CharacterScript's PlayState always starts the state, and ${step.character}'s next step preempts it (CharacterScript.md §9.1 case 6).`;
}

/** Why step `i` cannot be exported faithfully, or null. */
function stepRefusal(steps: readonly SequenceStep[], i: number): string | null {
  const step = steps[i]!;
  const problem = stepProblem(step);
  if (problem) return problem;
  for (const [what, value] of [['character name', step.character], ['text', needsText(step.action) ? step.text! : '']] as const) {
    const s = unpairedSurrogate(value);
    if (s >= 0) return `The ${what} contains an unpaired surrogate (U+${s.toString(16).toUpperCase()}); CharacterScript strings hold Unicode scalar values only.`;
  }
  return step.action === 'state' ? stateRefusal(steps, i) : null;
}

/** The program lines that pass the string `pieces` to `call` (which ends with a space): inline, or assembled in `Words` first. */
function callWithText(call: string, pieces: readonly string[]): { lines: string[]; usesText: boolean } {
  const inline = `${INDENT}${call}${pieces.join(' & ')}`;
  if (pieces.length <= MAX_PIECES && utf8Length(inline) <= LINE_BYTES) return { lines: [inline], usesText: false };
  const lines: string[] = [];
  let line = '';
  let count = 0;
  for (const piece of pieces) {
    if (line !== '' && (count === MAX_PIECES - 1 || utf8Length(line) + 3 + utf8Length(piece) > LINE_BYTES)) { lines.push(line); line = ''; }
    if (line === '') count = 0;
    line = line !== '' ? `${line} & ${piece}` : `${INDENT}${TEXT_VARIABLE} = ${lines.length > 0 ? `${TEXT_VARIABLE} & ` : ''}${piece}`;
    count++;
  }
  lines.push(line, `${INDENT}${call}${TEXT_VARIABLE}`);
  return { lines, usesText: true };
}

/**
 * `Set v = HostCharacter(name)`, continued over several lines for a long name; null when the constant name needs more than
 * {@link MAX_PIECES} pieces or {@link MAX_LINES} lines.
 */
function bindingStatement(variable: string, name: string): string | null {
  const pieces = stringPieces(name);
  if (pieces.length > MAX_PIECES) return null;
  const lines = [`${INDENT}Set ${variable} = HostCharacter(`];
  for (const piece of pieces) {
    const last = lines[lines.length - 1]!;
    if (!last.endsWith('(') && utf8Length(last) + utf8Length(piece) + 8 > LINE_BYTES) lines.push(`${INDENT}${INDENT}${piece}`);
    else lines[lines.length - 1] = last.endsWith('(') ? last + piece : `${last} & ${piece}`;
  }
  return lines.length > MAX_LINES ? null : `${lines.join(' & _\n')})`;
}

/** The statement of one step. */
function stepLines(step: SequenceStep, v: string): { lines: string[]; usesText: boolean } {
  switch (step.action) {
    case 'play': case 'state': case 'speak': case 'think': {
      const member = { play: 'Play', state: 'PlayState', speak: 'Speak', think: 'Think' }[step.action];
      return callWithText(`${v}.${member} `, stringPieces(step.text!));
    }
    case 'show': case 'hide':
      return { lines: [`${INDENT}${v}.${step.action === 'show' ? 'Show' : 'Hide'}${step.fast ? ' Fast:=True' : ''}`], usesText: false };
    case 'move': case 'gesture':
      return { lines: [`${INDENT}${v}.${step.action === 'move' ? 'MoveTo' : 'GestureAt'} ${numberLiteral(step.x!)}, ${numberLiteral(step.y!)}`], usesText: false };
  }
}

/**
 * Exports `steps` as a CharacterScript program, or refuses with every step that prevents a faithful export: an invalid step, a Play
 * state step whose outcome differs (see `stateRefusal`), a string with an unpaired surrogate, a character with more requests than the
 * sequence can queue for it, or a character name too long for one logical line. The program is validated with the SDK before it is
 * returned; one that does not validate is a defect of the exporter and is reported as a problem of step 0.
 */
export function exportSequence(steps: readonly SequenceStep[]): SequenceExport {
  if (steps.length === 0) return { ok: false, problems: [{ step: 0, message: 'The sequence is empty.' }] };
  const problems: ExportProblem[] = [];
  steps.forEach((_, i) => {
    const refusal = stepRefusal(steps, i);
    if (refusal) problems.push({ step: i + 1, message: refusal });
  });
  if (problems.length > 0) return { ok: false, problems };

  // The sequence submits each character's steps, and the Wait before every step that follows another character's, at once.
  const requests = new Map<string, number>();
  steps.forEach((step, i) => {
    const before = requests.get(step.character) ?? 0;
    const count = before + (i > 0 && steps[i - 1]!.character !== step.character ? 2 : 1);
    requests.set(step.character, count);
    if (before <= MAX_REQUESTS && count > MAX_REQUESTS) {
      problems.push({ step: i + 1, message: `From this step the sequence submits more than ${MAX_REQUESTS} requests to ${step.character} at once (its steps and the Waits that order them); the runtime accepts one running and 32 queued requests per character, so the sequence fails the later ones with queue-limit, while the program would run them.` });
    }
  });

  const used = new Set<string>();
  const variables = new Map<string, string>();
  const bindings: string[] = [];
  steps.forEach((step, i) => {
    if (variables.has(step.character)) return;
    const variable = identifierFor(step.character, used);
    variables.set(step.character, variable);
    const statement = bindingStatement(variable, step.character);
    if (statement) bindings.push(statement);
    else problems.push({ step: i + 1, message: 'The character name is too long, or has too many control characters, for one constant CharacterScript expression.' });
  });
  if (problems.length > 0) return { ok: false, problems };

  let usesText = false;
  const body: string[] = [];
  steps.forEach((step, i) => {
    const { lines, usesText: text } = stepLines(step, variables.get(step.character)!);
    usesText ||= text;
    body.push(`${INDENT}' Step ${i + 1}: ${ACTION_LABELS[step.action]}`, ...lines);
  });

  const names = [...variables.keys()];
  const source = [
    `' Exported from a CharacterPlayer request sequence (${steps.length} step${steps.length === 1 ? '' : 's'}).`,
    '\' Each statement waits until its request ends, so each step starts when the step before it ends, as in the sequence.',
    'Version 1.0',
    'Option Explicit',
    '',
    ...names.map((n) => `Dim ${variables.get(n)} As Character`),
    '',
    'Public Sub Main()',
    ...(usesText ? [`${INDENT}Dim ${TEXT_VARIABLE} As String`] : []),
    ...bindings,
    `${INDENT}' A failing step does not stop the steps after it, as in the sequence.`,
    `${INDENT}On Error Resume Next`,
    ...body,
    'End Sub',
    '',
  ].join('\n');

  // `state-preempted` warns about a PlayState followed by a request of the same character: exported only where the sequence preempts too.
  const diagnostics = validateExportedScript(source, names).filter((d) => d.code !== 'state-preempted');
  if (diagnostics.length > 0) {
    return { ok: false, problems: diagnostics.map((d) => ({ step: 0, message: `The exported program does not validate (${d.line}:${d.column} ${d.code}: ${d.message}).` })) };
  }
  const notes: string[] = [EXPORT_DIFFERENCES.queued, EXPORT_DIFFERENCES.failure];
  if (names.length > 1) notes.push(EXPORT_DIFFERENCES.waits, EXPORT_DIFFERENCES.handover);
  notes.push(EXPORT_DIFFERENCES.cancel);
  if (steps[0]!.action === 'state' && steps.length > 1) {
    notes.push(`Step 1 (Play state) matches the sequence only when ${steps[0]!.character} has no other requests when the run starts; otherwise the sequence skips it.`);
  }
  return { ok: true, source, hostCharacters: names, notes };
}
