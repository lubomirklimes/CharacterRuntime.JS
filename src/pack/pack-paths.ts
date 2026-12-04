// Entry paths (CharacterPack.md §6.1).

/** The manifest's fixed name (§2.2). */
export const MANIFEST_PATH = 'characterpack.json';
/** The reserved root directory for detached signatures (§6.1, §11.3). */
export const SIGNATURES_PREFIX = 'signatures/';
const MAX_PATH_BYTES = 200, MAX_SEGMENTS = 8, MAX_SEGMENT_LENGTH = 64;
const DEVICE_NAMES: ReadonlySet<string> = new Set(['con', 'prn', 'aux', 'nul']);

/**
 * True when `path` is a valid entry path: ASCII, 1–8 segments separated by `/`, at most 200 bytes, each segment matching
 * `[a-z0-9_-]([a-z0-9._-]{0,62}[a-z0-9_-])?`, and no segment whose part before its first `.` is a Windows device name.
 */
export function isValidPackPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH_BYTES) return false;
  const segments = path.split('/');
  if (segments.length > MAX_SEGMENTS) return false;
  return segments.every(isValidSegment);
}

function isEdge(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2d;
}

function isValidSegment(s: string): boolean {
  if (s.length === 0 || s.length > MAX_SEGMENT_LENGTH) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!(isEdge(c) || (c === 0x2e && i > 0 && i < s.length - 1))) return false;
  }
  const dot = s.indexOf('.');
  return !isDeviceName(dot < 0 ? s : s.substring(0, dot));
}

function isDeviceName(stem: string): boolean {
  if (DEVICE_NAMES.has(stem)) return true;
  return stem.length === 4 && (stem.startsWith('com') || stem.startsWith('lpt')) && stem[3]! >= '1' && stem[3]! <= '9';
}

/** True for a path under the reserved `signatures/` directory (including the directory entry itself). */
export function isReservedPackPath(path: string): boolean {
  return path.startsWith(SIGNATURES_PREFIX);
}
