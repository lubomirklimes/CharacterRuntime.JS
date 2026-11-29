import type { MouthRecord } from './model.js';

/** The seven ACS mouth shapes, in record type order. */
export const MouthShape = { closed: 0, wide1: 1, wide2: 2, wide3: 3, wide4: 4, medium: 5, narrow: 6 } as const;
/** A mouth shape 0–6. */
export type MouthShape = (typeof MouthShape)[keyof typeof MouthShape];

/** Most mouth records a frame may carry. */
export const MAX_MOUTH_RECORDS = 7;
/** The image range assumed where the character's image count is not passed: indices that fit in 16 bits. */
export const SIXTEEN_BIT_IMAGE_RANGE = 0x10000;

/** The facts of the mouth rule (ACS.md §5) for one shape on one frame. */
export interface MouthShapeCheck {
  readonly shapeDefined: boolean;
  readonly hasLayers: boolean;
  readonly recordCount: number;
  readonly matches: number;
  /** The first record of the shape, or null. */
  readonly record: MouthRecord | null;
  readonly tooManyRecords: boolean;
  /** The single matching record's image index is not below the image count. */
  readonly imageOutOfRange: boolean;
  /** The single matching record cannot be drawn: Replace above 1, or the image is out of range. */
  readonly reservedFlags: boolean;
  /** The shape can be drawn on this frame. */
  readonly canDraw: boolean;
}

/** Evaluates the mouth rule for `shape` on a frame with `layerCount` image layers in a character with `imageCount` images. */
export function checkMouth(records: readonly MouthRecord[], shape: number, layerCount: number, imageCount = SIXTEEN_BIT_IMAGE_RANGE): MouthShapeCheck {
  let record: MouthRecord | null = null;
  let matches = 0;
  for (const r of records) if (r.shape === shape) { record ??= r; matches++; }
  const shapeDefined = Number.isInteger(shape) && shape >= 0 && shape <= 6;
  const hasLayers = layerCount > 0;
  const tooManyRecords = records.length > MAX_MOUTH_RECORDS;
  const imageOutOfRange = matches === 1 && !(record!.image < imageCount);
  const reservedFlags = matches === 1 && !(record!.replace <= 1 && record!.image < imageCount);
  return {
    shapeDefined, hasLayers, recordCount: records.length, matches, record, tooManyRecords, imageOutOfRange, reservedFlags,
    canDraw: shapeDefined && hasLayers && !tooManyRecords && matches === 1 && !reservedFlags,
  };
}

/** The refusal code of the mouth rule in its normative order (Conformance.md §7), or null when the shape is drawn. */
export function mouthRefusal(check: MouthShapeCheck): string | null {
  if (!check.shapeDefined) return 'mouth-shape';
  if (!check.hasLayers) return 'mouth-no-layers';
  if (check.tooManyRecords) return 'mouth-too-many-records';
  if (check.matches === 0) return 'mouth-shape-missing';
  if (check.matches > 1) return 'mouth-shape-duplicate';
  if (check.imageOutOfRange) return 'mouth-image-out-of-range';
  if (check.reservedFlags) return 'mouth-replace-flag';
  return null;
}
