import { InvalidArgumentError } from '../acs/errors.js';
import { textWords, type SpeechWordMark, type TextWord } from './text.js';

/** Where the mouth timing of a speech comes from (Runtime.md §15.1). */
export type LipSyncSource = 'none' | 'provider-visemes' | 'phonemes' | 'recorded-cues' | 'approximate';

/** A mouth cue: from `timeMs` on, the ACS shape `shape` (null = the frame's own mouth, no overlay). */
export interface VisemeCue {
  readonly timeMs: number;
  readonly shape: number | null;
}

/** A phoneme in IPA as a provider reports it. */
export interface SpeechPhoneme {
  readonly offsetMs: number;
  readonly durationMs: number;
  readonly ipa: string;
}

/** Most cues of one speech. */
export const MAX_CUES = 4096;

/** The ACS shape of each SAPI 5 viseme class 0–21 (class 0, silence, is shown as no overlay). */
const SAPI_SHAPES = [0, 2, 4, 5, 3, 2, 5, 6, 6, 5, 6, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0];

/** The ACS shape of a SAPI 5 viseme class; class 0 (silence) is null. */
export function shapeOfViseme(sapiViseme: number): number | null {
  if (sapiViseme === 0) return null;
  const shape = SAPI_SHAPES[sapiViseme];
  if (shape === undefined) throw new RangeError('SAPI viseme classes are 0..21.');
  return shape;
}

/** The SAPI 5 viseme class of an IPA phoneme (length and stress marks ignored; unknown symbols by their first character, else 19). */
export function visemeOfPhoneme(ipa: string): number {
  const p = trimEnd(trimStart(ipa.trim(), 'ˈˌ'), 'ː:ˈˌ');
  switch (p) {
    case '': case '_': case '.': return 0;
    case 'æ': case 'ə': case 'ʌ': case 'a': return 1;
    case 'ɑ': case 'ɒ': return 2;
    case 'ɔ': return 3;
    case 'ɛ': case 'e': case 'eɪ': case 'ʊ': return 4;
    case 'ɝ': case 'ɚ': case 'ɜ': return 5;
    case 'j': case 'i': case 'ɪ': case 'ɨ': case 'y': return 6;
    case 'w': case 'u': return 7;
    case 'oʊ': case 'o': case 'əʊ': return 8;
    case 'aʊ': return 9;
    case 'ɔɪ': return 10;
    case 'aɪ': return 11;
    case 'h': return 12;
    case 'ɹ': case 'r': case 'ɾ': return 13;
    case 'l': return 14;
    case 's': case 'z': return 15;
    case 'ʃ': case 'tʃ': case 'dʒ': case 'ʒ': return 16;
    case 'θ': case 'ð': return 17;
    case 'f': case 'v': return 18;
    case 'd': case 't': case 'n': return 19;
    case 'k': case 'g': case 'ɡ': case 'ŋ': return 20;
    case 'p': case 'b': case 'm': return 21;
    default: return p.length > 1 ? visemeOfPhoneme(p.substring(0, 1)) : 19;
  }
}

function trimStart(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i]!)) i++;
  return s.substring(i);
}
function trimEnd(s: string, chars: string): string {
  let i = s.length;
  while (i > 0 && chars.includes(s[i - 1]!)) i--;
  return s.substring(0, i);
}

const LETTER = /^\p{L}$/u;

/** The SAPI 5 viseme class the spelling approximation uses for a letter (Runtime.md §15.2). */
export function letterClass(c: string): number {
  const lower = c.toLowerCase();
  const l = lower.length === 1 ? lower : c;
  if ('aáàâäãåą'.includes(l)) return 2;
  if ('eéěèêëę'.includes(l)) return 4;
  if ('iíìîïyýÿ'.includes(l)) return 6;
  if ('oóòôöõő'.includes(l)) return 8;
  if ('uúůùûüűw'.includes(l)) return 7;
  if ('mbp'.includes(l)) return 21;
  if ('fv'.includes(l)) return 18;
  return LETTER.test(l) ? 19 : 0;
}

/** Sorted, bounded cues that end with the frame's own mouth at the speech end; consecutive equal shapes are merged. */
export function boundCues(cues: readonly VisemeCue[], durationMs: number): VisemeCue[] {
  const sorted = cues.filter((c) => Number.isFinite(c.timeMs) && c.timeMs >= 0).map((c, i) => ({ c, i }))
    .sort((a, b) => a.c.timeMs - b.c.timeMs || a.i - b.i).map((x) => x.c);
  const result: VisemeCue[] = [];
  for (const cue of sorted) {
    if (result.length > 0 && result[result.length - 1]!.shape === cue.shape) continue;
    if (result.length >= MAX_CUES - 1) break;
    result.push(cue);
  }
  const end = Math.max(durationMs, result.length > 0 ? result[result.length - 1]!.timeMs : 0);
  if (result.length === 0 || result[result.length - 1]!.shape !== null) result.push({ timeMs: end, shape: null });
  return result;
}

/** Phoneme timing mapped through the SAPI classes. */
export function cuesFromPhonemes(phonemes: readonly SpeechPhoneme[], durationMs: number): VisemeCue[] {
  return [...phonemes.map((p) => ({ timeMs: p.offsetMs, shape: shapeOfViseme(visemeOfPhoneme(p.ipa)) })), { timeMs: durationMs, shape: null }];
}

/**
 * Approximate lip-sync from spelling (not phoneme-accurate): each word's interval (from word marks, or the text distributed by length)
 * is shared equally by its letters over 85 % of it (at least all but 80 ms); punctuation and the gaps between words close the mouth.
 */
export function approximateCues(text: string, marks: readonly SpeechWordMark[], durationMs: number): VisemeCue[] {
  const words = textWords(text);
  if (words.length === 0 || !(durationMs > 0)) return [];
  const spans: { start: number; end: number; word: TextWord }[] = [];
  if (marks.length > 0) {
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      let start = i === 0 ? 0 : spans[i - 1]!.start;
      for (const m of marks) if (m.textStart >= w.start && m.textStart < w.start + w.length) { start = m.offsetMs; break; }
      spans.push({ start, end: -1, word: w });
    }
  } else {
    const total = text.length;
    for (const w of words) spans.push({ start: (durationMs * w.start) / total, end: -1, word: w });
  }
  for (let i = 0; i < spans.length; i++) {
    const next = i + 1 < spans.length ? spans[i + 1]!.start : durationMs;
    const length = Math.max(0, next - spans[i]!.start);
    spans[i]!.end = spans[i]!.start + Math.min(length, Math.max(length * 0.85, length - 80));
  }
  const cues: VisemeCue[] = [];
  for (const { start, end, word } of spans) {
    if (end <= start) continue;
    const step = (end - start) / Math.max(1, word.length);
    for (let k = 0; k < word.length; k++) cues.push({ timeMs: start + k * step, shape: shapeOfViseme(letterClass(text[word.start + k]!)) });
    cues.push({ timeMs: end, shape: null });
  }
  return boundCues(cues, durationMs);
}

/** The cues of a speech and their source, in order of preference (Runtime.md §15.1). */
export function buildLipSync(speech: { durationMs: number; words: readonly SpeechWordMark[]; visemes: readonly VisemeCue[]; phonemes: readonly SpeechPhoneme[] },
  text: string, recorded: boolean): { cues: VisemeCue[]; source: LipSyncSource } {
  if (speech.visemes.length > 0) return { cues: boundCues(speech.visemes, speech.durationMs), source: recorded ? 'recorded-cues' : 'provider-visemes' };
  if (speech.phonemes.length > 0) return { cues: boundCues(cuesFromPhonemes(speech.phonemes, speech.durationMs), speech.durationMs), source: 'phonemes' };
  if (textWords(text).length === 0) return { cues: [], source: 'none' };
  return { cues: approximateCues(text, speech.words, speech.durationMs), source: 'approximate' };
}

/** @internal A mouth timeline: the shape at a time is the latest cue at or before it. */
export class MouthTimeline {
  private cues: readonly VisemeCue[] = [];
  load(source: readonly VisemeCue[]): void {
    if (source.length > MAX_CUES) throw new InvalidArgumentError('Viseme event limit exceeded.');
    let last = -1;
    for (const cue of source) {
      if (!Number.isFinite(cue.timeMs) || cue.timeMs < 0 || cue.timeMs < last || (cue.shape !== null && !(Number.isInteger(cue.shape) && cue.shape >= 0 && cue.shape <= 6)))
        throw new InvalidArgumentError('Invalid viseme timestamp/order/shape.');
      last = cue.timeMs;
    }
    this.cues = source;
  }
  at(time: number): number | null {
    let lo = 0, hi = this.cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cues[mid]!.timeMs <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? null : this.cues[lo - 1]!.shape;
  }
}
