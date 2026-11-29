// Text segmentation shared by pacing, balloons and approximate lip-sync. Words are maximal runs of non-whitespace UTF-16 code units;
// lengths for pacing and wrapping are counted in text elements (extended grapheme clusters), so diacritics and combining sequences
// count once (Runtime.md §14.3, §20).

/** A word of a text: UTF-16 start offset and length. */
export interface TextWord {
  readonly start: number;
  readonly length: number;
}

/** White space as Unicode defines it (Zs, Zl, Zp and the control spaces), per UTF-16 code unit. */
export function isWhiteSpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x20 || code === 0x85 || code === 0xa0 || code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000;
}

let segmenter: Intl.Segmenter | null | undefined;
function graphemes(): Intl.Segmenter | null {
  if (segmenter === undefined) segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  return segmenter;
}

/** The text elements of a string (grapheme clusters; code points where the platform has no segmentation). */
export function textElements(text: string): string[] {
  const s = graphemes();
  if (s) return Array.from(s.segment(text), (x) => x.segment);
  return Array.from(text);
}

/** The number of text elements. */
export function textLength(text: string): number {
  return textElements(text).length;
}

/** The words of a text. */
export function textWords(text: string): TextWord[] {
  const words: TextWord[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    const space = i === text.length || isWhiteSpace(text.charCodeAt(i));
    if (!space && start < 0) start = i;
    else if (space && start >= 0) {
      words.push({ start, length: i - start });
      start = -1;
    }
  }
  return words;
}

/** Reading-time pacing settings (Runtime.md §14.1). */
export interface PacingOptions {
  readonly characterMs: number;
  readonly wordMs: number;
  readonly minimumMs: number;
}

/** A word mark: offset from the start of the speech and the word's UTF-16 range. */
export interface SpeechWordMark {
  readonly offsetMs: number;
  readonly textStart: number;
  readonly textLength: number;
}

/** Reading-time pacing: each word takes wordMs + characterMs per text element; the duration is at least minimumMs. */
export function pacedSpeech(text: string, options: PacingOptions): { durationMs: number; words: SpeechWordMark[] } {
  const words: SpeechWordMark[] = [];
  let t = 0;
  for (const w of textWords(text)) {
    words.push({ offsetMs: t, textStart: w.start, textLength: w.length });
    t += options.wordMs + options.characterMs * textLength(text.substring(w.start, w.start + w.length));
  }
  return { durationMs: Math.max(options.minimumMs, t), words };
}

/**
 * Wraps at whitespace to at most `charsPerLine` text elements per line; explicit line breaks are kept and longer words are broken.
 * Returns each line with its UTF-16 start offset in the text.
 */
export function wrapText(text: string, charsPerLine: number): { start: number; text: string }[] {
  charsPerLine = Math.max(1, charsPerLine);
  const lines: { start: number; text: string }[] = [];
  let paragraphStart = 0;
  for (const paragraph of text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    let lineStart = -1, line = '', lineLength = 0;
    for (const word of textWords(paragraph)) {
      let w = paragraph.substring(word.start, word.start + word.length);
      let wl = textLength(w);
      if (lineLength > 0 && lineLength + 1 + wl > charsPerLine) {
        lines.push({ start: paragraphStart + lineStart, text: line });
        line = '';
        lineLength = 0;
      }
      while (wl > charsPerLine) {
        if (lineLength > 0) {
          lines.push({ start: paragraphStart + lineStart, text: line });
          line = '';
          lineLength = 0;
        }
        const head = textElements(w).slice(0, charsPerLine).join('');
        lines.push({ start: paragraphStart + word.start + (word.length - w.length), text: head });
        w = w.substring(head.length);
        wl -= charsPerLine;
      }
      if (lineLength === 0) {
        lineStart = word.start + (word.length - w.length);
        line = w;
        lineLength = wl;
      } else {
        line += ' ' + w;
        lineLength += 1 + wl;
      }
    }
    if (lineLength > 0) lines.push({ start: paragraphStart + lineStart, text: line });
    else if (paragraph.length === 0 && lines.length > 0) lines.push({ start: paragraphStart, text: '' });
    paragraphStart += paragraph.length + 1;
  }
  return lines;
}
