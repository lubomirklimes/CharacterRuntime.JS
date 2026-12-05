export const SAMPLE_NAME: string;
export const DEFAULT_SAMPLE_DIRECTORY: string;
export const SAMPLE_FILES: readonly string[];
export function zipName(version: string): string;
export function references(text: string): string[];
export function isLocal(reference: string): boolean;
export interface SampleReport {
  folder: string;
  zip: string;
  zipBytes: number;
  version: string;
  files: Record<string, number>;
  bundles: Record<string, { bytes: number; gzip: number }>;
}
export function buildSample(directory?: string, options?: { bundleDirectory?: string }): Promise<SampleReport>;
