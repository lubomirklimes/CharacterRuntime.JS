import { buildAcs } from './acs-builder.js';

/**
 * A small synthetic character for the standalone-bundle tests (no private character assets): 64 × 64, palette index 0 transparent, a
 * 32 × 32 opaque square in the middle (Happy: the whole frame opaque), the animations the simple sample uses (Greet, Happy, Wave) and the Showing and IdlingLevel1 states.
 */
export function simpleCharacter(): Uint8Array {
  const size = 64;
  const pixels = Array.from({ length: size * size }, (_, i) => {
    const x = i % size, y = Math.floor(i / size);
    return x >= 16 && x < 48 && y >= 16 && y < 48 ? 1 : 0;
  });
  const still = (ms: number, image = 0) => ({ ms, layers: [[image, 0, 0]] as const });
  return buildAcs({
    width: size,
    height: size,
    transparent: 0,
    name: 'Simple',
    images: [{ width: size, height: size, pixels }, { width: size, height: size, pixels: new Array(size * size).fill(1) }],
    animations: [
      { name: 'Show', frames: [still(1500)] },
      { name: 'Greet', frames: [still(300), still(300)] },
      { name: 'Happy', frames: [still(300, 1), still(300, 1)] },
      { name: 'Wave', frames: [still(300)] },
      { name: 'Idle', frames: [still(200)] },
    ],
    states: { Showing: ['Show'], IdlingLevel1: ['Idle'] },
  });
}
