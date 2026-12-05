export const GLOBAL_NAME: string;
export const DEFAULT_DIRECTORY: string;
export const ENTRY: string;
export const BUNDLES: ReadonlyArray<{ file: string; format: 'iife' | 'es'; minify: boolean }>;
export interface StandaloneReport {
  directory: string;
  files: Record<string, { bytes: number; gzip: number }>;
  /** The bundled modules, relative to the repository (src/...). */
  modules: string[];
}
export function banner(format?: 'iife' | 'es'): string;
export function buildStandalone(directory?: string): Promise<StandaloneReport>;
