/** The character model shared by ACS 2.x and ACS 1.5 files (ACS.md §3–§5, ACS15.md §6). Read-only by contract. */

/** The file format a character was read from. */
export type CharacterFormat = 'acs2' | 'acs15';

/** A localized name block entry. */
export interface LocalizedName {
  /** Windows LANGID. */
  readonly language: number;
  readonly name: string;
  readonly description: string;
  readonly extra: string;
}

/** One image layer of a frame: an image index and its offset in frame coordinates. Layer 0 is in front. */
export interface FrameLayer {
  readonly image: number;
  readonly x: number;
  readonly y: number;
}

/** A frame branch record: zero-based target frame and probability in percent. */
export interface FrameBranch {
  readonly target: number;
  readonly percent: number;
}

/** A 14-byte mouth overlay record (ACS.md §5). */
export interface MouthRecord {
  /** Shape 0–6 (Closed, Wide1, Wide2, Wide3, Wide4, Medium, Narrow); other values are preserved and never drawn. */
  readonly shape: number;
  /** Replace byte: 1 = the overlay replaces layer 0. */
  readonly replace: number;
  /** 32-bit image index. */
  readonly image: number;
  readonly x: number;
  readonly y: number;
  /** Anchor words: preserved, not used by CharacterRuntime. */
  readonly anchorX: number;
  readonly anchorY: number;
}

export interface Frame {
  readonly layers: readonly FrameLayer[];
  /** −1 none; ≥ 0 a sound index; other negative values play nothing. */
  readonly sound: number;
  /** Duration in 1/100 s; 0 = untimed control frame. */
  readonly durationTicks: number;
  /** Exit value (Runtime.md §6). */
  readonly exitFrame: number;
  readonly branches: readonly FrameBranch[];
  readonly mouths: readonly MouthRecord[];
}

export interface Animation {
  /** The name in the animation index (lookups ignore case). */
  readonly name: string;
  /** The name stored in the animation record. */
  readonly storedName: string;
  /** 0 named return, 1 exit branches, 2 none; above 2 is refused by playback. */
  readonly returnType: number;
  readonly returnName: string;
  readonly frames: readonly Frame[];
  /** Bytes after the last frame (preserved; playback refuses characters that have any). */
  readonly trailingBytes: Uint8Array;
}

/** Data that is preserved without being interpreted (ACS.md §11). */
export interface RetainedBlock {
  readonly kind: string;
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/** The parsed TTS block (ACS.md §3.2). */
export interface TtsMetadata {
  readonly engine: string;
  readonly mode: string;
  readonly speed: number;
  readonly pitch: number;
  readonly voice: TtsVoice | null;
}

export interface TtsVoice {
  readonly language: number;
  readonly languageText: string;
  /** 0 neutral, 1 female, 2 male. */
  readonly gender: number;
  readonly age: number;
  readonly style: string;
}

/** The parsed balloon block (ACS.md §3.3). Colors are COLORREF words (0x00BBGGRR). */
export interface BalloonMetadata {
  readonly lines: number;
  readonly charsPerLine: number;
  readonly foreColor: number;
  readonly backColor: number;
  readonly borderColor: number;
  readonly fontName: string;
  readonly fontHeight: number;
  readonly fontWeight: number;
  readonly unknownWord1: number;
  readonly unknownWord2: number;
}

/** A loaded character (ACS 2.x, or ACS 1.5 presented through the same model). */
export interface Character {
  readonly format: CharacterFormat;
  readonly major: number;
  readonly minor: number;
  /** GUID in its standard lowercase text form. */
  readonly guid: string;
  readonly width: number;
  readonly height: number;
  readonly transparentIndex: number;
  readonly style: number;
  /** The u32 after Style (ACS 2.x; 0 for ACS 1.5). */
  readonly headerWord: number;
  readonly names: readonly LocalizedName[];
  /** Palette words 0x00RRGGBB as stored (the high byte is reserved, not alpha). */
  readonly palette: Uint32Array;
  /** States in file order: name as stored → animation names. */
  readonly states: ReadonlyMap<string, readonly string[]>;
  readonly animations: readonly Animation[];
  readonly imageCount: number;
  readonly soundCount: number;
  readonly retained: readonly RetainedBlock[];
  /** Format observations that do not prevent loading. */
  readonly warnings: readonly string[];
}

/** Style bits (ACS.md §3.1). */
export const CharacterStyle = {
  voiceNone: 0x10,
  voiceTts: 0x20,
  balloonNone: 0x100,
  balloonOn: 0x200,
  sizeToText: 0x10000,
  noAutoHide: 0x20000,
  noAutoPace: 0x40000,
  systemCharacter: 0x100000,
} as const;
