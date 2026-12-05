// The `pack-script-resources` kind of the CharacterPack suite (Conformance.md §14.5) through the pack bridge (CharacterPack.md §9
// "Scripts from a package", §12.2): the variant the bridge loads, the resource descriptions it gives the binding and the checker, what its
// resolver returns, and optionally a run of the script created with the bridge's `createInstance`. The runner adds no behavior.
import type { CharacterPack } from '../../src/pack/index.js';
import { PackScripts, type PackScriptLoadResult } from '../../src/scriptpack/index.js';
import type { ScriptResource } from '../../src/script/index.js';
import { ConformanceError, sha256, type Value } from './canonical.js';
import type { PackScriptResourcesRequest, PackScriptResourcesRunner } from './pack.js';
import { ScriptRunSession } from './script-run-session.js';

type Obj = { [key: string]: Value };

const compare = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1);

/** The hash of the bytes the resource's read returns (verified, CP §10.2), or null when the read fails. */
function readHash(resource: ScriptResource): string | null {
  try {
    return sha256(resource.readBytes());
  } catch {
    return null;
  }
}

/**
 * The run of CF §14.5: no agents and no host bindings, the bridge's `createInstance` with seed 0 and default limits, `Main`, one advance;
 * the script events and executions of CF §13.5, or the refusal. Not repeated in the variants of §13.6.
 */
function run(loaded: PackScriptLoadResult, advance: number): Value {
  const steps: Value[] = [{ op: 'scriptCreate', seed: 0 }, { op: 'scriptRun', entry: 'Main' }, { op: 'advance', target: advance }];
  const named = (name: string): Uint8Array => {
    throw new ConformanceError('fixture', `'${name}' is not an input of a pack-script-resources run.`);
  };
  const session = new ScriptRunSession({ agents: [], steps }, named, 'as-written', (host, bindings, options) => loaded.createInstance(host, bindings, options));
  const result = session.run() as Obj;
  for (const call of result['calls'] as Obj[]) if ('refused' in call) return { refused: call['refused']! };
  return { script: result['script']!, executions: result['executions']! };
}

/** The `pack-script-resources` runner of the pack suite (see `PackSuiteOptions.scriptResources`). */
export const packScriptResources: PackScriptResourcesRunner = async (pack: CharacterPack, request: PackScriptResourcesRequest, mode) => {
  const loaded = mode === 'async'
    ? await PackScripts.loadScriptAsync(pack, request.script, request.languages)
    : PackScripts.loadScript(pack, request.script, request.languages);
  if (loaded.error) return { error: loaded.error.code };
  const environment = [...loaded.resourceDescriptions!]
    .sort((a, b) => compare(a.id, b.id) || compare(a.language ?? null, b.language ?? null))
    .map((r) => ({ id: r.id, language: r.language ?? null, type: r.type, durationMs: r.durationMs ?? null }));
  const resolve = loaded.resolver!.resources;
  const resources = request.resources.map((id): Value => {
    const r = resolve ? resolve(id) : null;
    return r ? { id: r.id, language: r.language, type: r.mediaType, durationMs: r.durationMs, sha256: readHash(r) } : null;
  });
  const result: Obj = { language: loaded.language, environment, resources };
  if (request.advance !== null) result['run'] = run(loaded, request.advance);
  return result;
};
