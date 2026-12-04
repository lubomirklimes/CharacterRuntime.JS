import type { BalloonMetadata } from '../acs/model.js';
import { CharacterStyle } from '../acs/model.js';
import { wrapText } from './text.js';

export type BalloonKind = 'speech' | 'thought';

/** A point in logical surface units. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Presentation settings of a balloon (colors are COLORREF words 0x00BBGGRR; font height LOGFONT-style, negative = pixel height). */
export interface BalloonStyle {
  readonly foreColor: number;
  readonly backColor: number;
  readonly borderColor: number;
  readonly fontName: string;
  readonly fontHeight: number;
  readonly fontWeight: number;
  readonly lines: number;
  readonly charsPerLine: number;
  readonly sizeToText: boolean;
  readonly autoHide: boolean;
  readonly autoPace: boolean;
}

/** The default style for characters without a balloon block: black on light yellow, Tahoma 13, 2 lines × 32 characters. */
export const DEFAULT_BALLOON_STYLE: BalloonStyle = {
  foreColor: 0x000000, backColor: 0xe1ffff, borderColor: 0x000000, fontName: 'Tahoma', fontHeight: -13, fontWeight: 400, lines: 2, charsPerLine: 32,
  sizeToText: false, autoHide: true, autoPace: true,
};

/** The balloon style of a character from its balloon block and Style bits (Runtime.md §14.2). */
export function balloonStyleFor(style: number, balloon: BalloonMetadata | null): BalloonStyle {
  let b = DEFAULT_BALLOON_STYLE;
  if (balloon) {
    b = {
      ...b, foreColor: balloon.foreColor & 0xffffff, backColor: balloon.backColor & 0xffffff, borderColor: balloon.borderColor & 0xffffff,
      fontName: balloon.fontName.length > 0 ? balloon.fontName : b.fontName, fontHeight: balloon.fontHeight !== 0 ? balloon.fontHeight : b.fontHeight,
      fontWeight: balloon.fontWeight !== 0 ? balloon.fontWeight : b.fontWeight, lines: balloon.lines > 0 ? balloon.lines : b.lines,
      charsPerLine: balloon.charsPerLine > 0 ? balloon.charsPerLine : b.charsPerLine,
    };
  }
  return { ...b, sizeToText: (style & CharacterStyle.sizeToText) !== 0, autoHide: (style & CharacterStyle.noAutoHide) === 0, autoPace: (style & CharacterStyle.noAutoPace) === 0 };
}

/**
 * The logical state of a word balloon (no rendering). `lines` are the wrapped lines of the whole text; `visibleLines` is the window of
 * at most `style.lines` lines that contains the revealed text. Hosts draw it near `anchor` (the top centre of the character).
 */
export interface BalloonState {
  readonly requestId: number;
  readonly kind: BalloonKind;
  readonly text: string;
  readonly revealedLength: number;
  readonly visible: boolean;
  readonly complete: boolean;
  readonly style: BalloonStyle;
  readonly lines: readonly string[];
  readonly visibleLines: readonly string[];
  readonly anchor: Point;
}

/** The state of a hidden balloon. */
export const HIDDEN_BALLOON: BalloonState = {
  requestId: 0, kind: 'speech', text: '', revealedLength: 0, visible: false, complete: true, style: DEFAULT_BALLOON_STYLE, lines: [], visibleLines: [],
  anchor: { x: 0, y: 0 },
};

/** @internal The balloon state machine of one agent. */
export class BalloonController {
  private current: BalloonState = HIDDEN_BALLOON;
  private layout: { start: number; text: string }[] = [];
  private hideAt: number | null = null;
  constructor(private readonly emit: (time: number, state: BalloonState) => void) {}
  get state(): BalloonState {
    return this.current;
  }
  /** When an auto-hiding balloon hides (null: no hide is pending). */
  get hideTime(): number | null {
    return this.hideAt;
  }
  show(time: number, request: number, kind: BalloonKind, text: string, style: BalloonStyle, anchor: Point, revealAll: boolean): void {
    this.layout = wrapText(text, style.charsPerLine);
    this.hideAt = null;
    this.set(time, { requestId: request, kind, text, revealedLength: revealAll ? text.length : 0, visible: true, complete: false, style, lines: this.layout.map((l) => l.text), visibleLines: [], anchor });
  }
  /** Reveals the text up to `length` UTF-16 units (monotonic). */
  reveal(time: number, request: number, length: number): void {
    const s = this.current;
    if (!s.visible || s.requestId !== request) return;
    length = Math.min(Math.max(length, s.revealedLength), s.text.length);
    if (length !== s.revealedLength) this.set(time, { ...s, revealedLength: length });
  }
  finish(time: number, request: number, completed: boolean, hideDelay: number): void {
    const s = this.current;
    if (!s.visible || s.requestId !== request) return;
    if (completed) this.set(time, { ...s, revealedLength: s.text.length, complete: true });
    if (!completed || this.current.style.autoHide) this.hideAt = completed ? time + hideDelay : time;
    if (this.hideAt !== null && this.hideAt <= time) this.hide(time);
  }
  move(anchor: Point): void {
    const s = this.current;
    if (s.visible && (s.anchor.x !== anchor.x || s.anchor.y !== anchor.y)) this.current = { ...s, anchor };
  }
  tick(now: number): void {
    if (this.hideAt !== null && this.hideAt <= now) this.hide(this.hideAt);
  }
  shift(delta: number): void {
    if (this.hideAt !== null) this.hideAt += delta;
  }
  hide(time: number): void {
    this.hideAt = null;
    if (this.current.visible) this.set(time, { ...HIDDEN_BALLOON, style: this.current.style });
  }
  private set(time: number, next: BalloonState): void {
    if (next.visible) {
      // The visible window: the last `lines` lines that contain revealed text (the balloon scrolls with the speech).
      let revealedLine = 0;
      for (let i = 0; i < this.layout.length; i++) if (this.layout[i]!.start < Math.max(1, next.revealedLength)) revealedLine = i;
      const lines = Math.max(1, next.style.lines), first = Math.max(0, revealedLine - lines + 1);
      next = { ...next, visibleLines: this.layout.slice(first, first + lines).map((l) => l.text) };
    }
    this.current = next;
    this.emit(time, next);
  }
}
