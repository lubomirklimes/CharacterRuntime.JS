export const PACKAGE_NAME: string;
export const REPOSITORY_URL: string;
export const SUMS: string;
export class ReleaseError extends Error {}
export interface ReleaseTag { tag: string; version: string; prerelease: boolean; distTag: 'latest' | 'preview' }
export interface ReleaseReport {
  version: string;
  assets: Record<string, { size: number; sha256: string }>;
  npm: { files: number; exports: string[] };
  web: { files: number };
}
export function parseTag(tag: string): ReleaseTag;
export function assetNames(version: string): { npm: string; web: string; sums: string };
export function readTarGz(bytes: Uint8Array): Map<string, Uint8Array>;
export function writeZip(entries: ReadonlyArray<readonly [string, Uint8Array]>): Uint8Array;
export function readZip(bytes: Uint8Array): Map<string, Uint8Array>;
export function verifyNpmPackage(bytes: Uint8Array, version: string): { files: number; exports: string[] };
export function verifyWebPlayer(bytes: Uint8Array): { files: number };
export function parseSums(content: string): Map<string, string>;
export function verifyRelease(directory: string, version: string): ReleaseReport;
export function writeSums(directory: string): void;
export function buildRelease(repository: string, version: string, directory: string): ReleaseReport;
