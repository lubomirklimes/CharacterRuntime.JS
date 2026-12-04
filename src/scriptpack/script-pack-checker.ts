// Translated from CharacterRuntime.NET (MIT).

import {
  CharacterScript, ScriptInterfaceDescription, type ScriptEnvironment, type ScriptFacts,
} from '../basic/binding/index.js';
import type { ScriptDiagnostic } from '../basic/syntax/index.js';
import { scalarTypeName } from '../basic/values/index.js';
import {
  PackVersion, type PackScriptChecker, type ScriptCheckDiagnostic, type ScriptCheckEnvironment, type ScriptCheckFacts, type ScriptCheckRequest,
  type ScriptCheckResult,
} from '../pack/index.js';

/**
 * The pack bridge's script checker (CharacterPack.md §12.2, CharacterScript.md §14): implements the Pack module's port `PackScriptChecker`
 * with the CharacterScript `parse`, `validate` and `inspect` operations (CS §10.1). At the `content` level a script is parsed; at the `deep`
 * level it is validated against the package environment (characters with their animation and state names, the resources visible to the
 * variant, and the host interface descriptions the caller supplied). The pack maps the result (CP §12.2): this checker reports
 * CharacterScript diagnostics and facts unchanged.
 */
export class ScriptPackChecker implements PackScriptChecker {
  /**
   * @param supportedVersion the CharacterScript version the checker declares (default: the version this SDK implements, CS §3.1);
   *   conformance models older and newer checkers with it (Conformance.md §14.4). The analysis is always this SDK's.
   */
  constructor(readonly supportedVersion: PackVersion = PackVersion.of(CharacterScript.supportedMajor, CharacterScript.supportedMinor)) {}

  check(request: ScriptCheckRequest): ScriptCheckResult {
    const parsed = CharacterScript.parse(request.bytes);
    const tree = parsed.tree;
    // A script that does not parse has no reliable facts (CP §12.2: "null when the script could not be parsed far enough").
    if (!tree || tree.hasErrors) return { diagnostics: ScriptPackChecker.map(parsed.diagnostics), facts: null };
    const facts = ScriptPackChecker.facts(CharacterScript.inspect(tree));
    if (request.level !== 'deep') return { diagnostics: ScriptPackChecker.map(parsed.diagnostics), facts };
    const { environment, problems } = ScriptPackChecker.environment(request.environment);
    const diagnostics = ScriptPackChecker.map(CharacterScript.validate(tree, environment));
    return { diagnostics: [...problems, ...diagnostics], facts };
  }

  /**
   * The deep-check environment (CP §12.1): host bindings are not part of it — the pack compares the script's host requirements with the
   * manifest itself (`script-requirements`), so they are left unchecked here.
   */
  private static environment(environment: ScriptCheckEnvironment | null): { environment: ScriptEnvironment; problems: ScriptCheckDiagnostic[] } {
    if (!environment) return { environment: {}, problems: [] };
    const problems: ScriptCheckDiagnostic[] = [];
    const interfaces: ScriptInterfaceDescription[] = [];
    for (const json of environment.interfaceDescriptions) {
      const result = ScriptInterfaceDescription.fromJson(json);
      if (result.description) interfaces.push(result.description);
      problems.push(...ScriptPackChecker.map(result.diagnostics));
    }
    return {
      environment: {
        characters: environment.characters.map((c) => ({ id: c.id, animations: c.animations, states: c.states })),
        resources: environment.resources.map((r) => ({
          id: r.id, type: r.type, ...(r.language === null ? {} : { language: r.language }), ...(r.durationMs === null ? {} : { durationMs: r.durationMs }),
        })),
        // Without descriptions host members are unchecked (unchecked-member), never valid (CS §10.2, CP §12.1).
        ...(environment.interfaceDescriptions.length === 0 ? {} : { interfaces }),
      },
      problems,
    };
  }

  private static map(diagnostics: readonly ScriptDiagnostic[]): ScriptCheckDiagnostic[] {
    return diagnostics.map((d) => ({
      code: d.code, severity: d.isError ? 'error' : 'warning', line: d.span.startLine, column: d.span.startColumn, message: d.message,
    }));
  }

  private static facts(facts: ScriptFacts): ScriptCheckFacts {
    const version = facts.versionMajor !== undefined && facts.versionMinor !== undefined ? PackVersion.of(facts.versionMajor, facts.versionMinor) : null;
    return {
      version,
      // Entry points take scalar parameters only (CS §3.2; an array parameter is invalid-entry), so isArray is always false.
      publicSubs: facts.entries.map((e) => ({
        name: e.name,
        parameters: e.parameters.map((p) => ({ name: p.name, type: scalarTypeName(p.type), byRef: p.isByRef, optional: p.isOptional, isArray: false })),
      })),
      loadCharacterIds: [...facts.characterIds],
      loadResourceIds: [...facts.resourceIds],
      loadResStringIds: [...facts.resStringIds],
      hostCharacters: [...facts.hostCharacters],
      hostObjects: facts.hostObjects.map((o) => ({ name: o.name, interface: o.interface })),
    };
  }
}
