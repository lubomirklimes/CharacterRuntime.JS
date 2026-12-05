export const REGISTRY: string;
export const OIDC_DIST_TAG_NPM: Record<number, [number, number, number]>;
export class PublishError extends Error {}
export interface RegistryState { versions: Map<string, string | null>; tags: Map<string, string> }
export interface PublishOutcome {
  version: string;
  distTag: string;
  integrity: string;
  published: boolean;
  alreadyPublished: boolean;
  tag: 'set-by-publish' | 'updated' | 'already-correct' | 'kept-newer';
  previousTag: string | null;
  dryRun: boolean;
  changed: boolean;
}
export function parseSemver(version: string): { core: [bigint, bigint, bigint]; pre: string[] };
export function compareSemver(a: string, b: string): number;
export function supportsOidcDistTag(npmVersion: string): boolean;
export function readPackument(json: unknown): RegistryState;
export function fetchPackument(name: string, options?: {
  fetchImpl?: (url: string, init?: object) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
  registry?: string;
  log?: (message: string) => void;
}): Promise<RegistryState>;
export function plan(state: RegistryState, release: { version: string; integrity: string; distTag: string }):
  { publish: boolean; tag: 'none' | 'add' | 'keep-newer'; current: string | null };
export function publishRelease(
  release: { version: string; integrity: string; distTag: string; archive: string },
  io: {
    read: () => Promise<RegistryState>;
    npm: (args: string[]) => number;
    sleep: (ms: number) => Promise<void>;
    log?: (message: string) => void;
    dryRun?: boolean;
    waitAttempts?: number;
  },
): Promise<PublishOutcome>;
export function describe(outcome: PublishOutcome): string;
