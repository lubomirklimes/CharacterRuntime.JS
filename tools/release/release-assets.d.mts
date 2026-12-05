export const PACKAGE_NAME: string;
export const REPOSITORY_URL: string;
export const HOMEPAGE: string;
export const SUMS: string;
export const STANDALONE_SINCE: string;
export const BROWSER_NAME: string;
export const SIMPLE_NAME: string;
export const BROWSER_BUNDLES: readonly string[];
export const BROWSER_FILES: readonly string[];
export const SIMPLE_FILES: readonly string[];
export const BROWSER_README: string;
export const STANDALONE_DIRECTORY: string;
export const SAMPLE_DIRECTORY: string;
export class ReleaseError extends Error {}
export interface ReleaseTag { tag: string; version: string; prerelease: boolean; distTag: 'latest' | 'preview' }
export interface AssetNames {
  npm: string;
  web: string;
  sums: string;
  /** From 1.1.0 only. */
  browser?: string;
  /** From 1.1.0 only. */
  simple?: string;
  /** The checksummed archives, sorted. */
  archives: string[];
  /** Every release file, SHA256SUMS.txt included, sorted. */
  all: string[];
}
export interface ReleaseReport {
  version: string;
  assets: Record<string, { size: number; sha256: string }>;
  npm: { files: number; exports: string[] };
  web: { files: number };
  browser?: { files: number; exports: number; bundles: Record<string, number> };
  simple?: { files: number; characterSha256: string };
}
export function parseTag(tag: string): ReleaseTag;
export function hasStandaloneAssets(version: string): boolean;
export function assetNames(version: string): AssetNames;
export function readTarGz(bytes: Uint8Array): Map<string, Uint8Array>;
export function writeZip(entries: ReadonlyArray<readonly [string, Uint8Array]>): Uint8Array;
export function readZip(bytes: Uint8Array): Map<string, Uint8Array>;
export function references(text: string): string[];
export function isLocal(reference: string): boolean;
export function bundleExports(code: string, format: 'iife' | 'es'): string[] | null;
export function verifyNpmPackage(bytes: Uint8Array, version: string): { files: number; exports: string[] };
export function verifyWebPlayer(bytes: Uint8Array): { files: number };
export function verifyBrowserDistribution(bytes: Uint8Array, version: string): { files: number; exports: number; bundles: Record<string, number> };
export function verifySimpleSample(bytes: Uint8Array, version: string): { files: number; characterSha256: string };
export function parseSums(content: string): Map<string, string>;
export function verifyRelease(directory: string, version: string): ReleaseReport;
export function writeSums(directory: string): void;
export function browserArchive(repository: string, version: string, standaloneDirectory?: string): Uint8Array;
export function buildRelease(repository: string, version: string, directory: string, options?: { standaloneDirectory?: string; sampleDirectory?: string }): ReleaseReport;
