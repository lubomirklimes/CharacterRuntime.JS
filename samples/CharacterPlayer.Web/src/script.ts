import type { AgentRequest, CharacterAgent } from '@lubomirklimes/character-runtime/browser';
import { PackCodes, type CharacterPack, type PackScriptEntry, type PackScriptResult } from '@lubomirklimes/character-runtime/pack';
import {
  CharacterScript, ScriptBindings, ScriptScalarType, type ScriptAdvanceResult, type ScriptCharacterDescription, type ScriptCreateResult,
  type ScriptDiagnostic, type ScriptEnvironment, type ScriptEvent, type ScriptExecutionError, type ScriptExecutionState, type ScriptFacts,
  type ScriptHost, type ScriptHostExecution, type ScriptHostInstance, type ScriptResolver, type ScriptSyntaxTree, type ScriptValue,
} from '@lubomirklimes/character-runtime/script';
import { PackScripts, type PackScriptLoadResult } from '@lubomirklimes/character-runtime/scriptpack';
import type { PlayerCharacter, PlayerContext } from './player-types.js';
import { TEMPLATE } from './script-examples.js';

/** Where the Script buffer came from. */
export type ScriptSourceKind = 'new' | 'example' | 'file' | 'package';

/** What a Bindings row supplies: a `LoadCharacter` id, a `HostCharacter` name, a resource id or a `HostObject`. */
export type ScriptBindingKind = 'character' | 'host-character' | 'resource' | 'host-object';

const KIND_TEXT: Record<ScriptBindingKind, string> = {
  'character': 'LoadCharacter', 'host-character': 'Host character', 'resource': 'Resource', 'host-object': 'Host object',
};

/** What the Script session needs from the Package session: the open pack, the Resource language and script reading. */
export interface ScriptPackageSource {
  readonly pack: CharacterPack | null;
  readonly language: string | null;
  readonly languages: readonly string[] | null;
  /** `pack.readScript(id, languages)` keeping an error as that entry's diagnostic; null without a pack. */
  readScript(id: string): PackScriptResult | null;
}

/** One row of the Bindings list. `agent` is the player character chosen for a selectable row. */
export class ScriptBindingRow {
  /** The loaded player character bound to a selectable row, or null. */
  agent: CharacterAgent | null = null;

  constructor(
    readonly kind: ScriptBindingKind,
    readonly name: string,
    /** The user chooses a loaded player character for this row. */
    readonly selectable: boolean,
    readonly note: string,
  ) {}

  get kindText(): string {
    return KIND_TEXT[this.kind];
  }
}

/** A validation (or refused instance creation) of one snapshot of the Script text: the tree, the diagnostics and the facts. */
export class ScriptCheck {
  constructor(
    readonly text: string,
    readonly tree: ScriptSyntaxTree | null,
    readonly diagnostics: readonly ScriptDiagnostic[],
    readonly facts: ScriptFacts | null,
  ) {}

  get isValid(): boolean {
    return this.tree !== null && this.facts !== null && !this.diagnostics.some((d) => d.isError);
  }
}

/** One row of the script events list (`script-statement` is not listed: too frequent). */
export interface ScriptEventRow {
  readonly sequence: number;
  readonly type: string;
  readonly timeMs: number;
  readonly line: number | null;
  readonly detail: string;
}

interface PackageLoad {
  readonly pack: CharacterPack;
  readonly id: string;
  readonly language: string | null;
  readonly result: PackScriptLoadResult;
}

const normalize = (value: string) => value.replace(/\r\n?/g, '\n');
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function valueText(v: ScriptValue): string {
  if (v.type === ScriptScalarType.string) return `"${v.stringValue ?? ''}"`;
  if (v.type === ScriptScalarType.boolean) return v.booleanValue ? 'True' : 'False';
  if (v.isInteger && v.exactInteger !== undefined) return String(v.exactInteger);
  return v.toString();
}

function requestText(request: AgentRequest | undefined): string {
  return request ? `#${request.id} ${request.kind} ${request.name}` : '';
}

function describe(e: ScriptEvent): string {
  const args = () => (e.arguments && e.arguments.length > 0 ? `(${e.arguments.map(valueText).join(', ')})` : '');
  const error = (x: ScriptExecutionError | null | undefined) => (x ? ` error ${x.number}: ${x.errorDescription}` : '');
  const id = `#${e.execution?.id ?? ''}`;
  switch (e.type) {
    case 'script-started': return `${id} ${e.entry ?? ''}${args()}`;
    case 'script-submitted': return `${id} ${e.agent?.name ?? ''}: ${requestText(e.request)}`;
    case 'script-request-ended': return `${id} ${e.agent?.name ?? ''}: ${requestText(e.request)} ${e.status ?? ''}${e.code ? ` (${e.code})` : ''}`;
    case 'script-raised': return `${id} ${e.event ?? ''}${args()}`;
    case 'script-error': return `${id}${error(e.error)}${e.handled === true ? ' (handled)' : ''}`;
    case 'script-paused': return `${id} ${e.reason ?? ''}`;
    case 'script-ended': return `${id} ${e.status ?? ''}${error(e.error)}`;
    case 'script-host-call': return `${id} ${e.object ?? ''}.${e.member ?? ''}${args()}`;
    default: {
      const from = e.source?.agent ? ` from ${e.source.agent.name}` : e.source?.binding ? ` from ${e.source.binding}` : '';
      return `${e.event ?? ''}${args()}${from}${e.by ? ` by ${e.by}` : ''}`;
    }
  }
}

/**
 * The Script tab's state over the player's one {@link ScriptHost}: the text buffer and where it came from, Validate (parse, inspect,
 * validate against the environment a Run would use), the Entry, the Bindings, the running instance and its execution, the status words
 * (derived from SDK state only), the current line and the bounded script events list. Every operation is one SDK call; the instance runs
 * only inside the player's frame (`scripts.advance`), whose result the player passes to {@link take}. No listener is installed on an
 * instance: its events arrive through `take`, and events of an instance that is no longer shown are dropped.
 */
export class ScriptSession {
  /** Rows kept in the script events list. */
  static readonly MAX_EVENTS = 500;
  /** Two clicks on the same character within this time also report a double click (the stage reports pointer presses). */
  static readonly DOUBLE_CLICK_MS = 500;

  private readonly rowList: ScriptBindingRow[] = [];
  private eventList: ScriptEventRow[] = [];
  private readonly liveHostCharacters = new Map<string, CharacterAgent>();
  private sequence = 0;
  private buffer = '';
  private load: PackageLoad | null = null;
  private instancePack: CharacterPack | null = null;
  private lastStatement: number | null = null;
  private lastClick: { agent: CharacterAgent; at: number } | null = null;
  private changes = 0;

  private kindValue: ScriptSourceKind = 'new';
  private nameValue = '';
  private sourcePackValue: CharacterPack | null = null;
  private packageScriptIdValue: string | null = null;
  private originalTextValue: string | null = null;
  private checkValue: ScriptCheck | null = null;
  private diagnosticsValue: readonly ScriptDiagnostic[] = [];
  private diagnosticsTextValue: string | null = null;
  private messageValue: string | null = null;
  private instanceValue: ScriptHostInstance | null = null;
  private shownInstanceValue: ScriptHostInstance | null = null;
  private executionValue: ScriptHostExecution | null = null;
  private runCheckValue: ScriptCheck | null = null;
  private runEntryValue: string | null = null;
  private runLabelValue: string | null = null;

  /** The Entry Run starts (Main when present). */
  entry: string | null = null;

  constructor(private readonly scripts: ScriptHost, private readonly player: PlayerContext, private readonly packages: ScriptPackageSource) {
    this.loadText(TEMPLATE, 'new', 'New script');
  }

  // ───────────────────────────── buffer ─────────────────────────────

  /** The editor text (applies to the next Validate or Run); CR LF and CR become LF. */
  get text(): string {
    return this.buffer;
  }
  set text(value: string) {
    this.buffer = normalize(value ?? '');
  }

  get kind(): ScriptSourceKind {
    return this.kindValue;
  }
  /** The buffer's name: "New script", the example or file name, or "package-id: script-id". */
  get name(): string {
    return this.nameValue;
  }
  /** The package of a buffer opened from the Package tab. */
  get sourcePack(): CharacterPack | null {
    return this.sourcePackValue;
  }
  get packageScriptId(): string | null {
    return this.packageScriptIdValue;
  }
  /** The unmodified text of a package script. */
  get originalText(): string | null {
    return this.originalTextValue;
  }
  /** The buffer is a script of the currently open package (closing the package makes it a standalone text). */
  get isPackageScript(): boolean {
    return this.kindValue === 'package' && this.sourcePackValue !== null && this.sourcePackValue === this.packages.pack;
  }
  /** A package script whose text was changed: it runs as an "edited copy" with the package's resolver (the package is never rewritten). */
  get isEditedCopy(): boolean {
    return this.isPackageScript && this.buffer !== this.originalTextValue;
  }
  /** A suggested file name for Save. */
  get fileName(): string {
    switch (this.kindValue) {
      case 'package': return `${this.packageScriptIdValue ?? 'script'}${this.isEditedCopy ? '-edited' : ''}.charscript`;
      case 'new': return 'script.charscript';
      default: return this.nameValue.toLowerCase().endsWith('.charscript') ? this.nameValue : `${this.nameValue}.charscript`;
    }
  }
  /**
   * Changes whenever the buffer was replaced, validated or a binding changed (a view rebuilds its editor text, Entry, Bindings and
   * Diagnostics when it differs from the one it showed).
   */
  get revision(): number {
    return this.changes;
  }

  /** Replaces the buffer (New, an example or a file). The running instance, if any, keeps running. */
  loadText(source: string, kind: ScriptSourceKind, name: string): void {
    this.text = source;
    this.kindValue = kind;
    this.nameValue = name;
    this.sourcePackValue = null;
    this.packageScriptIdValue = null;
    this.originalTextValue = null;
    this.load = null;
    this.checkValue = null;
    this.diagnosticsValue = [];
    this.diagnosticsTextValue = null;
    this.messageValue = null;
    this.rowList.length = 0;
    this.changes++;
  }

  /**
   * Opens a script of the current package into the buffer (`readScript(id)` for the Resource language); the package is never rewritten.
   * False (with the entry's diagnostic in the Package tab) when the script cannot be read.
   */
  openFromPackage(id: string): boolean {
    const pack = this.packages.pack;
    if (!pack) return false;
    let read: PackScriptResult | null;
    try {
      read = this.packages.readScript(id);
    } catch (error) {
      this.messageValue = `Could not read script "${id}": ${errorText(error)}`;
      return false;
    }
    if (!read || read.error || read.text === null) return false;
    this.loadText(read.text, 'package', `${pack.manifest.id}: ${id}${read.language !== null ? ` (${read.language})` : ''}`);
    this.sourcePackValue = pack;
    this.packageScriptIdValue = id;
    this.originalTextValue = this.buffer;
    return true;
  }

  /** After the Resource language changed: an unmodified package script is read again in the selected variant. */
  languageChanged(): void {
    this.load = null;
    if (this.isPackageScript && !this.isEditedCopy && this.packageScriptIdValue !== null) this.openFromPackage(this.packageScriptIdValue);
    else this.changes++;
  }

  // ───────────────────────────── validation ─────────────────────────────

  /** The latest validation (of `check.text`, which may differ from the buffer now). */
  get check(): ScriptCheck | null {
    return this.checkValue;
  }
  /** The diagnostics shown: of the latest validation or of a refused instance creation. */
  get diagnostics(): readonly ScriptDiagnostic[] {
    return this.diagnosticsValue;
  }
  /** The text the shown diagnostics refer to. */
  get diagnosticsText(): string | null {
    return this.diagnosticsTextValue;
  }
  get isValidated(): boolean {
    return this.checkValue !== null && this.checkValue.text === this.buffer;
  }
  /** The entry points (`Public Sub`) of the validated text, from the SDK inspector. */
  get entries(): readonly string[] {
    return this.isValidated ? (this.checkValue!.facts?.entries.map((e) => e.name) ?? []) : [];
  }
  get rows(): readonly ScriptBindingRow[] {
    return this.rowList;
  }
  /** The latest message of an operation (refusal, failure, a stale diagnostic). */
  get message(): string | null {
    return this.messageValue;
  }
  /** Sets (or clears) the message, for example when a file could not be opened. */
  setMessage(message: string | null): void {
    this.messageValue = message;
  }

  /** Parses the buffer, inspects it (Entries, Bindings), and validates it against the environment a Run would use. */
  validate(): ScriptCheck {
    const snapshot = this.buffer;
    this.messageValue = null;
    const parsed = CharacterScript.parse(snapshot);
    const tree = parsed.tree ?? null;
    if (!tree || tree.hasErrors) return this.checked(new ScriptCheck(snapshot, tree, parsed.diagnostics, null));
    const facts = CharacterScript.inspect(tree);
    this.updateRows(facts);
    const check = new ScriptCheck(snapshot, tree, CharacterScript.validate(tree, this.environment()), facts);
    const names = facts.entries.map((e) => e.name);
    if (this.entry === null || !names.includes(this.entry))
      this.entry = names.find((n) => n.toLowerCase() === 'main') ?? names[0] ?? null;
    return this.checked(check);
  }

  private checked(check: ScriptCheck): ScriptCheck {
    this.checkValue = check;
    this.diagnosticsValue = check.diagnostics;
    this.diagnosticsTextValue = check.text;
    this.changes++;
    return check;
  }

  /** The player characters a row can be bound to (script characters are owned by their instance and are not offered). */
  get choices(): readonly PlayerCharacter[] {
    return this.player.characters.filter((c) => c.origin !== 'script');
  }

  /** Binds a selectable row to a loaded player character (null: not bound); an existing validation of the current text is repeated. */
  bind(row: ScriptBindingRow, agent: CharacterAgent | null): void {
    if (!row.selectable || !this.rowList.includes(row)) return;
    row.agent = agent;
    this.bindingChanged();
  }

  /** A binding changed: an existing validation of the current text is repeated (the environment changed). */
  bindingChanged(): void {
    if (this.isValidated) this.validate();
    else this.changes++;
  }

  /** The package load of the buffer's script (cached per package, id and Resource language). */
  private packageLoad(): PackScriptLoadResult | null {
    const id = this.packageScriptIdValue;
    if (!this.isPackageScript || id === null) return null;
    const pack = this.sourcePackValue!;
    const l = this.load;
    if (l && l.pack === pack && l.id === id && l.language === this.packages.language) return l.result;
    const result = PackScripts.loadScript(pack, id, this.packages.languages);
    this.load = { pack, id, language: this.packages.language, result };
    return result;
  }

  /** The manifest entry of the package script for the Resource language, or null. */
  private packageEntry(): PackScriptEntry | null {
    if (!this.isPackageScript || this.packageScriptIdValue === null) return null;
    try {
      return this.sourcePackValue!.selectScript(this.packageScriptIdValue, this.packages.languages);
    } catch {
      return null;
    }
  }

  private updateRows(facts: ScriptFacts): void {
    const present = new Set(this.player.characters.map((c) => c.agent));
    const previous = new Map<string, CharacterAgent>();
    for (const r of this.rowList) if (r.agent && present.has(r.agent)) previous.set(`${r.kind}\u0000${r.name}`, r.agent);
    this.rowList.length = 0;
    const fromPackage = this.isPackageScript;
    const entry = fromPackage ? this.packageEntry() : null;
    const add = (row: ScriptBindingRow) => this.rowList.push(row);
    for (const id of facts.characterIds)
      add(new ScriptBindingRow('character', id, !fromPackage, fromPackage ? 'from the package' : 'a loaded character (the script loads its own copy)'));
    for (const name of new Set([...facts.hostCharacters, ...(entry?.hostCharacters ?? [])]))
      add(new ScriptBindingRow('host-character', name, true, 'a loaded character (never unloaded by the script)'));
    for (const id of new Set([...facts.resourceIds, ...facts.resStringIds]))
      add(new ScriptBindingRow('resource', id, false, fromPackage ? `from the package (${this.packages.language ?? 'package default'})` : 'not available outside a package'));
    const objects = [...facts.hostObjects, ...(entry?.hostObjects ?? [])].map((o) => `${o.name} (${o.interface})`);
    for (const name of new Set(objects)) add(new ScriptBindingRow('host-object', name, false, 'not supported by this player'));
    const choices = this.choices;
    for (const row of this.rowList) {
      if (!row.selectable) continue;
      const kept = previous.get(`${row.kind}\u0000${row.name}`);
      if (kept) {
        row.agent = kept;
        continue;
      }
      const match = choices.filter((c) => c.agent.name.toLowerCase() === row.name.toLowerCase());
      if (match.length === 1) row.agent = match[0]!.agent;
    }
  }

  /** The bound rows of `kind` whose character is still loaded in the player. */
  private bound(kind: ScriptBindingKind): { name: string; agent: CharacterAgent }[] {
    const present = new Set(this.player.characters.map((c) => c.agent));
    return this.rowList.filter((r) => r.kind === kind && r.agent !== null && present.has(r.agent)).map((r) => ({ name: r.name, agent: r.agent! }));
  }

  /**
   * The validation environment of the next Run: the package's descriptions for a package script, the bound loaded characters for a
   * standalone one (resources are not checked there: `LoadResource` is error 1040 at run time).
   */
  private environment(): ScriptEnvironment {
    const hostCharacters = this.bound('host-character').map((b) => b.name);
    let loaded: PackScriptLoadResult | null = null;
    try {
      loaded = this.packageLoad();
    } catch (error) {
      this.messageValue = `Package: ${errorText(error)}`;
    }
    if (loaded) {
      return {
        ...(loaded.characterDescriptions ? { characters: loaded.characterDescriptions } : {}),
        ...(loaded.resourceDescriptions ? { resources: loaded.resourceDescriptions } : {}),
        hostCharacters,
      };
    }
    return { characters: this.describeBound(), hostCharacters };
  }

  private describeBound(): ScriptCharacterDescription[] {
    return this.bound('character').map(({ name, agent }) => ({
      id: name, animations: agent.animations, states: agent.states,
      unavailableAnimations: agent.source.document.unavailableAnimations.map((u) => u.name),
    }));
  }

  /**
   * Why Run is disabled for the validated text, or null: host objects (the player binds none), a package script the package cannot load,
   * or unsatisfied manifest host requirements.
   */
  get blockReason(): string | null {
    const hostObjects = this.rowList.filter((r) => r.kind === 'host-object').map((r) => r.name);
    if (hostObjects.length > 0) return `Host objects are not supported by this player: ${hostObjects.join(', ')}`;
    if (!this.isPackageScript) return null;
    let loaded: PackScriptLoadResult | null;
    try {
      loaded = this.packageLoad();
    } catch (error) {
      return `Package: ${errorText(error)}`;
    }
    if (loaded?.error) return `Package: ${loaded.error.code} — ${loaded.error.message}`;
    const missing = this.isEditedCopy ? '' : this.requirements();
    return missing.length > 0 ? `Unsatisfied host requirements: ${missing}` : null;
  }

  /** The manifest's host requirements of the package script that the Bindings do not satisfy. */
  private requirements(): string {
    const entry = this.packageEntry();
    if (!entry) return '';
    const bound = new Set(this.bound('host-character').map((b) => b.name));
    return [
      ...entry.hostCharacters.filter((n) => !bound.has(n)).map((n) => `host character "${n}"`),
      ...entry.hostObjects.map((o) => `host object "${o.name}" (${o.interface})`),
    ].join(', ');
  }

  /** Run is enabled only after a successful Validate of the current text, with an Entry and nothing blocking. */
  get canRun(): boolean {
    return this.isValidated && this.checkValue!.isValid && this.entry !== null && this.blockReason === null;
  }

  /** The selectable rows without a loaded character (shown as missing; host characters left unbound fail validation or the Run). */
  get missingBindings(): readonly ScriptBindingRow[] {
    const present = new Set(this.player.characters.map((c) => c.agent));
    return this.rowList.filter((r) => r.selectable && (r.agent === null || !present.has(r.agent)));
  }

  // ───────────────────────────── execution ─────────────────────────────

  /** The live instance (null after End or before the first Run). */
  get instance(): ScriptHostInstance | null {
    return this.instanceValue;
  }
  /** The instance whose events are listed (stays after End until the next Run; events of any other instance are stale). */
  get shownInstance(): ScriptHostInstance | null {
    return this.shownInstanceValue;
  }
  /** The execution of the Entry the latest Run started. */
  get execution(): ScriptHostExecution | null {
    return this.executionValue;
  }
  /** The validation the instance was created from (lines of statement ids refer to its text). */
  get runCheck(): ScriptCheck | null {
    return this.runCheckValue;
  }
  get runEntry(): string | null {
    return this.runEntryValue;
  }
  /** "package script", "edited copy" or "standalone". */
  get runLabel(): string | null {
    return this.runLabelValue;
  }
  get events(): readonly ScriptEventRow[] {
    return this.eventList;
  }
  get isAlive(): boolean {
    return this.instanceValue !== null && !this.instanceValue.isDisposed;
  }
  get isSuspended(): boolean {
    return this.isAlive && this.instanceValue!.isSuspended;
  }
  get isIdle(): boolean {
    return !this.isAlive || this.instanceValue!.isIdle;
  }
  /** The buffer differs from the text of the running instance: edits apply to the next Run. */
  get editedSinceRun(): boolean {
    return this.isAlive && this.runCheckValue !== null && this.runCheckValue.text !== this.buffer;
  }
  /** The script host's processed logical time T in milliseconds. */
  get processedTime(): number {
    return this.scripts.processedTime;
  }

  /** Validates, ends the previous instance, creates a new one with the Bindings from the validated snapshot and starts the Entry. */
  run(): boolean {
    const check = this.validate();
    if (!check.isValid) return this.refuse('Invalid — see the diagnostics.');
    const reason = this.blockReason;
    if (reason !== null) return this.refuse(reason);
    const entry = this.entry;
    if (entry === null) return this.refuse('The script has no Entry (a Public Sub).');
    this.end('a new Run');
    const hostCharacters = this.bound('host-character');
    const options = { seed: this.player.seed() };
    const withHosts = (bindings: ScriptBindings) => {
      for (const { name, agent } of hostCharacters) bindings.bindCharacter(name, agent);
      return bindings;
    };
    let created: ScriptCreateResult;
    let from: CharacterPack | null = null;
    let label: string;
    try {
      const loaded = this.packageLoad();
      if (loaded) {
        from = this.sourcePackValue;
        if (!this.isEditedCopy) {
          created = loaded.createInstance(this.scripts, withHosts(new ScriptBindings()), options);
          label = 'package script';
        } else {
          created = this.scripts.createInstance(check.tree!, withHosts(new ScriptBindings({
            resolver: loaded.resolver, characterDescriptions: loaded.characterDescriptions, resourceDescriptions: loaded.resourceDescriptions,
          })), options);
          label = 'edited copy';
        }
      } else {
        const sources = new Map(this.bound('character').map((b) => [b.name, b.agent.source] as const));
        // LoadCharacter(id) gets the bound player character's source: the script creates its own agent from it (a script character).
        const resolver: ScriptResolver = { characters: (id) => sources.get(id) ?? null };
        created = this.scripts.createInstance(check.tree!, withHosts(new ScriptBindings({ resolver, characterDescriptions: this.describeBound() })), options);
        label = 'standalone';
      }
    } catch (error) {
      return this.refuse(`Run failed: ${errorText(error)}`, true);
    }
    this.eventList = [];
    this.lastStatement = null;
    this.lastClick = null;
    this.runCheckValue = check;
    this.runEntryValue = entry;
    this.runLabelValue = label;
    this.executionValue = null;
    const instance = created.instance;
    if (!instance) {
      this.diagnosticsValue = created.diagnostics;
      this.diagnosticsTextValue = check.text;
      this.changes++;
      return this.refuse(created.refusals.includes(PackCodes.scriptRequirements)
        ? `Unsatisfied host requirements: ${this.requirements()}`
        : `Refused: ${created.refusals.join(', ')}`);
    }
    // The instance is shown before it starts, so the events `run` produces are not taken for stale ones.
    this.instanceValue = instance;
    this.shownInstanceValue = instance;
    this.instancePack = from;
    this.liveHostCharacters.clear();
    for (const { name, agent } of hostCharacters) this.liveHostCharacters.set(name, agent);
    let execution: ScriptHostExecution | null;
    let refusals: readonly string[] = [];
    try {
      instance.tracing = true;
      const started = instance.run(entry);
      execution = started.execution;
      refusals = started.refusals;
    } catch (error) {
      this.end();
      return this.refuse(`Run failed: ${errorText(error)}`, true);
    }
    if (!execution) {
      this.end();
      return this.refuse(`Run refused: ${refusals.join(', ')}`);
    }
    this.executionValue = execution;
    this.player.note('Script', `Run ${entry} (${label}).`);
    return true;
  }

  private refuse(message: string, error = false): false {
    this.messageValue = message;
    if (error) this.player.note('Script', message, true);
    return false;
  }

  /** Runs an instance operation; a listener or misuse error becomes the message (the session stays consistent). */
  private guard(action: string, body: (instance: ScriptHostInstance) => void): void {
    const instance = this.instanceValue;
    if (!instance || instance.isDisposed) return;
    try {
      body(instance);
    } catch (error) {
      this.refuse(`${action} failed: ${errorText(error)}`, true);
    }
  }

  /** A pause was requested and has not taken effect yet (the SDK's `suspendPending`). */
  get isPausePending(): boolean {
    return this.isAlive && this.instanceValue!.suspendPending;
  }

  /** Pause: `instance.suspend()` (before the next statement any execution runs). */
  pause(): void {
    if (this.isSuspended) return;
    this.guard('Pause', (i) => {
      i.suspend();
    });
  }

  /** Resume: `instance.resume()`, or `cancelSuspend()` while a pause has not taken effect yet. */
  resume(): void {
    this.guard('Resume', (i) => {
      if (i.isSuspended) i.resume();
      else i.cancelSuspend();
    });
  }

  /** Step: `instance.stepInto()` while suspended (one statement, into procedures). */
  step(): void {
    if (!this.isSuspended) return;
    this.guard('Step', (i) => i.stepInto());
  }

  /** Stop: cancels every running execution; the instance (and its script characters) stays. */
  stop(): void {
    this.guard('Stop', (i) => {
      for (const execution of i.executions) execution.cancel();
      i.cancelSuspend(); // a pause requested before Stop must not stop the next run
    });
  }

  /** End: `instance.dispose()` — cancels everything, unloads its script characters, removes its handlers. */
  end(reason?: string): void {
    const instance = this.instanceValue;
    if (!instance) return;
    this.instanceValue = null;
    this.instancePack = null;
    this.lastClick = null;
    this.liveHostCharacters.clear();
    try {
      if (!instance.isDisposed) instance.dispose();
    } catch (error) {
      this.refuse(`End: ${errorText(error)}`, true);
    }
    this.player.note('Script', reason === undefined ? 'Ended the script instance.' : `Ended the script instance (${reason}).`);
  }

  /** Ends the instance when it was created from `pack` (before the package is closed or replaced). */
  endIfFrom(pack: CharacterPack, reason: string): void {
    if (this.instanceValue !== null && this.instancePack === pack) this.end(`package ${reason}`);
    if (this.load?.pack === pack) this.load = null;
    this.changes++;
  }

  /**
   * A click on a character of the stage: `reportClick` (and `reportDoubleClick` for a second click on the same character within
   * {@link DOUBLE_CLICK_MS}) while an instance is alive.
   */
  reportClick(agent: CharacterAgent, nowMs: number): void {
    if (!this.isAlive) {
      this.lastClick = null;
      return;
    }
    this.guard('Click', (i) => {
      i.reportClick(agent);
      const last = this.lastClick;
      if (last && last.agent === agent && nowMs - last.at <= ScriptSession.DOUBLE_CLICK_MS) {
        i.reportDoubleClick(agent);
        this.lastClick = null;
      } else {
        this.lastClick = { agent, at: nowMs };
      }
    });
  }

  /** The host character name `agent` is bound as in the live instance, or null. */
  hostBindingOf(agent: CharacterAgent): string | null {
    if (!this.isAlive) return null;
    for (const [name, bound] of this.liveHostCharacters) if (bound === agent) return name;
    return null;
  }

  /** The agent is a script character (loaded by `LoadCharacter`; its instance owns it). */
  isScriptOwned(agent: CharacterAgent): boolean {
    return this.player.characters.some((c) => c.agent === agent && c.origin === 'script');
  }

  /**
   * Manual Remove policy: a script character belongs to its instance (End unloads it); a bound host character stays while the instance
   * lives. Null when the character may be removed.
   */
  removeBlockedReason(character: PlayerCharacter): string | null {
    if (character.origin === 'script') return 'Owned by the running script — use End';
    const name = this.hostBindingOf(character.agent);
    return name !== null ? `Bound to the script as host character "${name}" — End the script first` : null;
  }

  /** Takes the script events one advance returned (events of an instance that is no longer shown are stale and dropped). */
  take(result: ScriptAdvanceResult): void {
    const shown = this.shownInstanceValue;
    if (!shown) return;
    for (const e of result.scriptEvents) {
      if (e.instance !== shown) continue;
      if (e.type === 'script-statement') {
        this.lastStatement = e.statement ?? null;
        continue;
      }
      if (e.type === 'script-paused') {
        this.lastStatement = e.statement ?? this.lastStatement;
      }
      if (e.type === 'script-submitted' && e.request) {
        const agent = e.request.agent;
        try {
          this.player.track(e.request, this.player.characters.find((c) => c.agent === agent)?.displayName ?? agent.name);
        } catch (error) {
          this.messageValue = `Request list: ${errorText(error)}`;
        }
      }
      this.eventList.push({ sequence: ++this.sequence, type: e.type, timeMs: e.timeMs, line: this.line(e.statement ?? null), detail: describe(e) });
    }
    if (this.eventList.length > ScriptSession.MAX_EVENTS) this.eventList.splice(0, this.eventList.length - ScriptSession.MAX_EVENTS);
  }

  private line(statement: number | null): number | null {
    const tree = this.runCheckValue?.tree;
    if (statement === null || !tree || statement < 0 || statement >= tree.statements.length) return null;
    return tree.statements[statement]!.span.startLine;
  }

  // ───────────────────────────── status ─────────────────────────────

  /**
   * The status words, derived only from SDK state: Not validated, Valid, Invalid, Running, Pausing…, Paused at line N, Completed, Failed,
   * Cancelled, Ended, Idle (handlers active).
   */
  get status(): string {
    const instance = this.instanceValue;
    if (!instance) {
      const run = this.runCheckValue;
      if (this.shownInstanceValue?.isDisposed && run && run.text === this.buffer && this.checkValue === run) return 'Ended';
      return !this.isValidated ? 'Not validated' : this.checkValue!.isValid ? 'Valid' : 'Invalid';
    }
    if (instance.isDisposed) return 'Ended';
    if (instance.isSuspended) return `Paused at line ${this.currentLine ?? '?'}`;
    if (!instance.isIdle) return instance.suspendPending ? 'Pausing…' : 'Running';
    const state: ScriptExecutionState | undefined = this.executionValue?.state;
    switch (state) {
      case 'failed': return 'Failed';
      case 'cancelled': return 'Cancelled';
      case 'ended': return 'Ended';
      default: return this.runCheckValue?.facts?.observedEvents.some((o) => o.hasHandler) ? 'Idle (handlers active)' : 'Completed';
    }
  }

  /** The line of the running statement (the suspended one when paused), in the text of the run. */
  get currentLine(): number | null {
    const instance = this.instanceValue;
    const suspended = instance && !instance.isDisposed ? instance.suspendedStatement : null;
    return this.line(suspended ?? this.lastStatement);
  }

  /** The completion of the Entry's execution: state and error number, description and line. */
  get completion(): string | null {
    const x = this.executionValue;
    if (!x || x.state === 'running') return null;
    const e = x.error;
    const line = e ? this.line(e.statement) : null;
    return `${x.entry}: ${capitalize(x.state)}${e ? ` — error ${e.number}: ${e.errorDescription}${line !== null ? ` (line ${line})` : ''}` : ''}`;
  }

  /** The span of a diagnostic in the buffer, or null with {@link message} saying why (the text changed since). */
  spanOf(diagnostic: ScriptDiagnostic): { start: number; end: number } | null {
    if (this.diagnosticsTextValue !== this.buffer) {
      this.messageValue = 'The text changed since these diagnostics — Validate again.';
      return null;
    }
    const length = this.buffer.length;
    const start = Math.min(Math.max(diagnostic.span.start, 0), length);
    return { start, end: Math.min(Math.max(diagnostic.span.end, start), length) };
  }

  /** Line and column (1-based) of a text offset of the buffer. */
  position(offset: number): { line: number; column: number } {
    const text = this.buffer;
    const at = Math.min(Math.max(offset, 0), text.length);
    let line = 1;
    let start = 0;
    for (let i = 0; i < at; i++) {
      if (text.charCodeAt(i) === 10) {
        line++;
        start = i + 1;
      }
    }
    return { line, column: at - start + 1 };
  }
}
