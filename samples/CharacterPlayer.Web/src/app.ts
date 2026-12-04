import {
  CharacterSource, CharacterStyle, WaveAudio, languageOfLangId, type AgentEvent, type AgentOptions, type AgentRequest, type BrowserCharacterHost, type CharacterAgent,
  type SpeechVoice,
} from '@lubomirklimes/character-runtime/browser';
import type { CharacterOrigin, PlayerCharacter, PlayerContext } from './player-types.js';
import { exportSequence } from './sequence-export.js';
import { PackageSession } from './package.js';
import { PackageView } from './package-view.js';
import { PlayerRuntime } from './runtime.js';
import { ScriptSession } from './script.js';
import { ScriptView } from './script-view.js';
import { byId, download, h, ms, pickFile, setOptions } from './dom.js';
import { CATEGORIES, EventLog, HIDDEN_BY_DEFAULT, type EventCategory, type LogRow } from './event-log.js';
import { isTerminal, RequestList, speechText, type RequestRow } from './requests.js';
import {
  ACTION_LABELS, needsPoint, needsText, parseProgram, SequenceRun, serializeProgram, STEP_ACTIONS, stepArgument, type SequenceStep, type StepAction,
} from './sequence.js';

/** One loaded character: its agent and what the player shows about it. */
interface Loaded {
  readonly agent: CharacterAgent;
  readonly displayName: string;
  readonly origin: CharacterOrigin;
  readonly fileName: string;
  readonly bytes: number | null;
  readonly loadMs: number;
  readonly seed: number;
  animation: string | null;
  state: string | null;
}

/** Options for newly opened characters (remembered in the browser). */
interface NewCharacterOptions {
  showOnOpen: boolean;
  idleOnOpen: boolean;
  speechAudioOnOpen: boolean;
  idleDelaySeconds: number;
}

const OPTIONS_KEY = 'CharacterPlayer.Web.options';
const LAYOUT_KEY = 'CharacterPlayer.Web.layout';
const SHOWN_EVENT_ROWS = 600;
const LIVE_INTERVAL_MS = 200;

const js = (value: string) => JSON.stringify(value.length > 40 ? value.slice(0, 40) + '…' : value);

/**
 * The CharacterPlayer.Web shell. Every character operation is one call of the public CharacterRuntime.JS API on the selected character;
 * the player keeps no scheduler, timer, compositor or speech engine of its own. Request status, frames and speech progress shown here are
 * read from the runtime (request handles, agent state and events).
 */
export class PlayerApp implements PlayerContext {
  readonly runtime: PlayerRuntime;
  readonly host: BrowserCharacterHost;
  readonly packages: PackageSession;
  readonly script: ScriptSession;
  private readonly packageView: PackageView;
  private readonly scriptView: ScriptView;
  private packageRequests = 0;
  readonly log = new EventLog(5000);
  readonly requests = new RequestList(300);
  private readonly list: Loaded[] = [];
  private readonly names = new Map<number, string>();
  private selected: Loaded | null = null;
  private selectedRequest: string | null = null;
  private steps: SequenceStep[] = [];
  private run: SequenceRun | null = null;
  private runSteps: readonly SequenceStep[] = [];
  private options: NewCharacterOptions;
  private drag: { agent: CharacterAgent; dx: number; dy: number; x: number; y: number; moved: boolean; pointer: number } | null = null;
  private loading = 0;
  private requestsDirty = true;
  private eventsDirty = true;
  private readonly shownCategories = new Set<EventCategory>(CATEGORIES.filter((c) => !HIDDEN_BY_DEFAULT.has(c)));
  private readonly disposers: (() => void)[] = [];
  private liveTimer = 0;
  private disposed = false;
  private readonly stage = byId('stage');

  constructor() {
    this.runtime = new PlayerRuntime(this.stage);
    this.host = this.runtime.host;
    this.options = loadOptions();
    // Runtime events reach the log from both sources: the script host's advance (the clock moves only there) and the host's tick at the
    // unchanged time (work due after calls made between frames).
    this.disposers.push(this.runtime.onFrame((result) => {
      if (result.runtimeEvents.length > 0) this.onEvents(result.runtimeEvents);
    }));
    this.disposers.push(this.host.onEvents((events) => this.onEvents(events)));
    const scripts = this.runtime.scripts;
    // Characters a script loads get the player's options for new characters (Web Audio, browser speech, a seed); the script host makes
    // them start hidden at (0, 0) under their id. They are listed as script characters, owned by their script instance.
    scripts.characterOptions = () => this.characterOptions(Math.floor(Math.random() * 0x7fffffff));
    scripts.onCharacterLoaded = (e) => this.addScriptCharacter(e.agent, e.id);
    scripts.onCharacterUnloaded = (e) => this.removeScriptCharacter(e.agent);
    this.packages = new PackageSession();
    this.script = new ScriptSession(scripts, this, this.packages);
    // Closing or replacing the package first ends a script instance that runs from it (it reads the package lazily).
    this.packages.closing = (pack, reason) => this.script.endIfFrom(pack, reason);
    this.packageView = new PackageView(byId('tab-package'), this.packages, {
      onLoadCharacter: (id) => void this.loadPackageCharacter(id),
      onOpenScript: (id) => {
        if (this.script.openFromPackage(id)) {
          this.scriptView.render();
          this.showTab('script');
        }
        this.packageView.render();
      },
      onClose: () => this.closePackage(),
      onLanguageChanged: () => {
        this.script.languageChanged();
        this.scriptView.render();
      },
    });
    this.scriptView = new ScriptView(byId('tab-script'), this.script, { onChanged: () => this.renderCharacters() });
    this.disposers.push(this.runtime.onFrame((result) => this.script.take(result)));
    this.packageView.render();
    this.scriptView.render();
    if (this.host.speech) {
      this.disposers.push(this.host.speech.onUtterance((o) => {
        const name = this.names.get(o.agentId) ?? `#${o.agentId}`;
        this.log.note(this.now(), name, o.agentId, `#${o.requestId} browser speech ${o.outcome}${o.error ? ': ' + o.error : ''}`, o.outcome === 'error' ? 'Error' : 'Speech', 'browser-speech');
      }));
      this.disposers.push(this.host.speech.onVoicesChanged(() => this.renderVoices()));
    }
    this.bindToolbar();
    this.bindLists();
    this.bindStage();
    this.bindInspector();
    this.bindRequests();
    this.bindSequence();
    this.bindEvents();
    this.bindKeyboard();
    this.bindLayout();
    this.renderAll();
    this.runtime.start();
    this.liveTimer = window.setInterval(() => this.updateLive(), LIVE_INTERVAL_MS);
    window.addEventListener('pagehide', () => this.dispose());
  }

  // ---- player context (Package and Script tabs) ----------------------------------------------------------------------------------

  get characters(): readonly PlayerCharacter[] {
    return this.list;
  }

  note(category: 'Script' | 'Package', text: string, error = false): void {
    this.log.note(this.now(), category === 'Script' ? 'script' : 'package', 0, text, error ? 'Error' : category);
  }

  track(request: AgentRequest, character: string): void {
    this.requests.track(request, character);
    this.requestsDirty = true;
  }

  seed(): number {
    return Math.floor(Math.random() * 0x7fffffff);
  }

  /** The options of a character the player creates (the browser host adds audio and speech to the characters it creates itself). */
  private characterOptions(seed: number): Omit<AgentOptions, 'clock'> {
    const o = this.options;
    const audio = this.host.audio;
    return {
      seed,
      idle: o.idleOnOpen ? { enabled: true, firstDelayMs: o.idleDelaySeconds * 1000, intervalMs: o.idleDelaySeconds * 1000 } : false,
      ...(o.speechAudioOnOpen ? { speechEnabled: true } : {}),
      ...(audio ? { audio: () => audio.createOutput(), speechAudio: () => audio.createOutput() } : {}),
      ...(this.host.speech?.available ? { speech: this.host.speech } : {}),
    };
  }

  private now(): number {
    return this.host.host.clock.nowMs;
  }

  // ---- characters ----------------------------------------------------------------------------------------------------------------

  /** Loads a character from a local file or a URL and adds it to the stage. Load problems are reported, never thrown. */
  async load(input: File | string): Promise<CharacterAgent | null> {
    const fileName = typeof input === 'string' ? decodeURIComponent(input.split(/[?#]/)[0]!.split('/').pop() || input) : input.name;
    this.loading++;
    this.setStatus(`Opening ${fileName}…`);
    this.updateCommands();
    const started = performance.now();
    try {
      const source = await CharacterSource.load(input);
      if (this.disposed) return null;
      return this.addCharacter(source, 'file', fileName, typeof input === 'string' ? null : input.size, started);
    } catch (e) {
      const message = (e as Error).message;
      const hint = typeof input === 'string' && e instanceof TypeError ? ' The server may not allow cross-origin requests.' : '';
      this.setStatus(`Cannot open ${fileName}: ${message}${hint}`, true);
      this.log.note(this.now(), 'player', 0, `Cannot open ${fileName}: ${message}${hint}`, 'Error');
      return null;
    } finally {
      this.loading--;
      this.renderAll();
    }
  }

  /** Opens local files by type: characters (.acs), a package (.charpack, the last one wins) and a script (.charscript) into the Script tab. */
  async openFiles(files: readonly File[]): Promise<void> {
    const kind = (f: File) => (/\.charpack$/i.test(f.name) ? 'pack' : /\.charscript$/i.test(f.name) ? 'script' : /\.acs$/i.test(f.name) ? 'acs' : null);
    const ignored = files.filter((f) => kind(f) === null);
    if (ignored.length > 0) this.setStatus(`Ignored ${ignored.length} file(s) that are not .acs characters, .charpack packages or .charscript scripts.`, true);
    for (const file of files) {
      const k = kind(file);
      if (k === 'acs') await this.load(file);
      else if (k === 'pack') await this.openPackage(file);
      else if (k === 'script') {
        await this.scriptView.openFile(file);
        this.showTab('script');
      }
    }
  }

  /** Loads a character or a package (by its .charpack extension) from a URL. */
  async openUrl(url: string): Promise<void> {
    if (/\.charpack$/i.test(url.split(/[?#]/)[0]!)) await this.openPackage(url);
    else await this.load(url);
  }

  /**
   * Opens a package from a local file or a URL (its bytes stay in the browser), replacing the open one: a script instance created from the
   * old package is ended first; characters already loaded from it stay. Opening checks the structure; nothing is executed or loaded.
   */
  async openPackage(input: File | string): Promise<boolean> {
    const fileName = typeof input === 'string' ? decodeURIComponent(input.split(/[?#]/)[0]!.split('/').pop() || input) : input.name;
    const token = ++this.packageRequests;
    this.loading++;
    this.setStatus(`Opening ${fileName}…`);
    this.updateCommands();
    try {
      let bytes: Uint8Array;
      if (typeof input === 'string') {
        const response = await fetch(input);
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
        bytes = new Uint8Array(await response.arrayBuffer());
      } else {
        bytes = new Uint8Array(await input.arrayBuffer());
      }
      // A later open (or the player's disposal) superseded this one while the bytes were read.
      if (this.disposed || token !== this.packageRequests) return false;
      const result = this.packages.open(bytes, fileName);
      const pack = result.pack;
      const text = pack
        ? `Opened package ${pack.manifest.id} ${pack.manifest.version}: ${pack.characters.length} character(s), ${pack.scripts.length} script(s), ${pack.resources.length} resource(s).`
        : `Package ${fileName} refused: ${result.error ? `${result.error.code} — ${result.error.message}` : 'invalid package'}`;
      this.note('Package', text, !pack);
      this.setStatus(text, !pack);
      this.showTab('package');
      return !!pack;
    } catch (e) {
      const message = (e as Error).message;
      const hint = typeof input === 'string' && e instanceof TypeError ? ' The server may not allow cross-origin requests.' : '';
      this.setStatus(`Cannot open ${fileName}: ${message}${hint}`, true);
      this.note('Package', `Cannot open ${fileName}: ${message}${hint}`, true);
      return false;
    } finally {
      this.loading--;
      this.packageView.render();
      this.renderAll();
    }
  }

  /** Loads one character of the open package into the stage (the package's own entry; the player owns the character). */
  loadPackageCharacter(id: string): CharacterAgent | null {
    const pack = this.packages.pack;
    if (!pack) return null;
    const started = performance.now();
    const result = this.packages.openCharacter(id);
    this.packageView.render();
    if (!result?.source) {
      const text = `Character ${id} not loaded: ${result?.error ? `${result.error.code} — ${result.error.message}` : 'unknown character'}`;
      this.setStatus(text, true);
      this.note('Package', text, true);
      return null;
    }
    const entry = pack.characters.find((c) => c.id === id);
    const name = entry?.name?.resolve(this.packages.languages ?? undefined) ?? null;
    return this.addCharacter(result.source, 'package', `${pack.manifest.id}/${id}`, entry?.size ?? null, started, name ?? undefined);
  }

  /** Closes the package: a script instance running from it ends; characters loaded from it stay. */
  closePackage(): void {
    if (!this.packages.pack && !this.packages.opened) return;
    this.packages.close();
    this.note('Package', 'Closed the package.');
    this.setStatus('Closed the package.');
    this.packageView.render();
    this.renderAll();
  }

  /**
   * Hosts an agent for an opened source (a file, a URL or a character of the open package) and lists it. The player owns it: a package
   * character keeps its bytes when the package is closed.
   */
  addCharacter(source: CharacterSource, origin: 'file' | 'package', fileName: string, bytes: number | null, started = performance.now(), label?: string): CharacterAgent {
    const seed = this.seed();
    const agent = this.host.add(source, this.characterOptions(seed));
    const loadMs = performance.now() - started;
    const base = label ?? agent.name;
    const same = this.list.filter((c) => c.displayName === base || c.displayName.startsWith(`${base} (`)).length;
    const loaded: Loaded = {
      agent, displayName: same === 0 ? base : `${base} (${same + 1})`, origin, fileName, bytes, loadMs, seed, animation: null, state: null,
    };
    this.chooseDefaults(loaded);
    this.place(agent);
    this.list.push(loaded);
    this.names.set(agent.id, loaded.displayName);
    const c = agent.character;
    const unavailable = agent.source.document.unavailableAnimations;
    this.log.note(this.now(), loaded.displayName, agent.id,
      `Opened ${fileName} (${formatName(agent)}, ${c.width} × ${c.height}, ${c.animations.length} animations, ${c.states.size} states, seed ${seed}) in ${Math.round(loadMs)} ms.`);
    if (unavailable.length > 0) this.log.note(this.now(), loaded.displayName, agent.id, `${unavailable.length} animation(s) unavailable: ${unavailable.map((u) => u.name).join(', ')}.`, 'Error');
    this.select(loaded);
    if (this.options.showOnOpen) this.submit(loaded, 'show()', (a) => a.show());
    this.setStatus(`${loaded.displayName}: ${c.animations.length} animations, ${c.states.size} states, loaded in ${Math.round(loadMs)} ms.`);
    return agent;
  }

  private chooseDefaults(loaded: Loaded): void {
    const agent = loaded.agent;
    loaded.animation = agent.animations.find((a) => /^(greet|greeting|wave)$/i.test(a) && !agent.source.document.isUnavailable(a))
      ?? agent.animations.find((a) => !agent.source.document.isUnavailable(a)) ?? null;
    loaded.state = agent.states.find((s) => agent.character.states.get(s)!.length > 0) ?? null;
  }

  /** A script loaded a character (`LoadCharacter`): the host presents it and the list shows it as owned by the script. */
  private addScriptCharacter(agent: CharacterAgent, id: string): void {
    if (this.disposed) return;
    this.host.attach(agent);
    const same = this.list.filter((c) => c.origin === 'script' && c.agent.name === agent.name).length;
    const loaded: Loaded = {
      agent, displayName: `${id} (script${same === 0 ? '' : ` ${same + 1}`})`, origin: 'script', fileName: id, bytes: null, loadMs: 0, seed: 0,
      animation: null, state: null,
    };
    this.chooseDefaults(loaded);
    this.list.push(loaded);
    this.names.set(agent.id, loaded.displayName);
    this.log.note(this.now(), loaded.displayName, agent.id, `The script loaded character "${id}".`, 'Script');
    if (!this.selected) this.select(loaded);
    else this.renderAll();
  }

  /** The script host unloaded a script character (Unload, End or disposal): its view and list entry go. */
  private removeScriptCharacter(agent: CharacterAgent): void {
    this.host.remove(agent);
    const index = this.list.findIndex((c) => c.agent === agent);
    if (index < 0) return;
    const [loaded] = this.list.splice(index, 1);
    this.requests.removeCharacter(agent);
    if (this.disposed) return;
    this.log.note(this.now(), loaded!.displayName, agent.id, `The script unloaded character "${loaded!.fileName}".`, 'Script');
    if (this.selected === loaded) this.select(this.list[Math.min(index, this.list.length - 1)] ?? null);
    this.requestsDirty = true;
    this.renderAll();
  }

  /**
   * Initial position: the first character centred on the stage, further ones to the right of the rightmost one (wrapping to the left
   * edge), at the largest quarter-step scale that fits the stage (as the other reference players).
   */
  private place(agent: CharacterAgent): void {
    const { width: sw, height: sh } = this.stageSize();
    const w = agent.character.width, hgt = agent.character.height;
    const fit = Math.min(sw / w, sh / hgt);
    if (fit < 1) agent.scale = Math.max(0.25, Math.floor(fit * 4) / 4);
    const s = agent.scale;
    const y = Math.round(Math.max(0, (sh - hgt * s) / 2));
    const others = this.list.map((c) => c.agent);
    let x = others.length === 0 ? (sw - w * s) / 2 : Math.max(...others.map((o) => o.position.x + o.character.width * o.scale)) + 16;
    if (x + w * s > sw) x = 16 * (others.length % 4);
    agent.setPosition(Math.round(Math.max(0, x)), y);
  }

  /** Removes one character: its requests end (reason `disposed`), its speech and sounds stop and its canvas and balloon are removed. */
  remove(loaded: Loaded | null = this.selected): void {
    if (!loaded) return;
    const index = this.list.indexOf(loaded);
    if (index < 0) return;
    const blocked = this.removeBlockedReason(loaded);
    if (blocked) {
      this.setStatus(`${loaded.displayName} cannot be removed: ${blocked}.`, true);
      return;
    }
    const pending = [loaded.agent.activeRequest, ...loaded.agent.queuedRequests].filter((r): r is AgentRequest => r !== null);
    this.list.splice(index, 1);
    this.host.remove(loaded.agent);
    this.requests.removeCharacter(loaded.agent);
    this.log.note(this.now(), loaded.displayName, loaded.agent.id, `Removed ${loaded.displayName}; ${pending.length} request(s) ended with reason ${pending[0]?.reason ?? 'disposed'}.`);
    this.setStatus(this.list.length === 0 ? 'No character loaded.' : `Removed ${loaded.displayName}. ${this.list.length} character(s) loaded.`);
    if (this.selected === loaded) this.select(this.list[Math.min(index, this.list.length - 1)] ?? null);
    this.requestsDirty = true;
    this.renderAll();
  }

  /**
   * Why a character cannot be removed now, or null: a script character belongs to its script instance (End unloads it); a character
   * bound to the script as a host character stays while the instance lives.
   */
  private removeBlockedReason(loaded: Loaded): string | null {
    if (loaded.origin === 'script') return 'owned by the running script — use End in the Script tab';
    const name = this.script.hostBindingOf(loaded.agent);
    return name !== null ? `bound to the script as host character "${name}" — End the script first` : null;
  }

  private select(loaded: Loaded | null): void {
    this.selected = loaded;
    for (const c of this.list) this.host.canvasOf(c.agent)?.classList.toggle('selected', c === loaded && this.list.length > 1);
    if (loaded) {
      byId<HTMLInputElement>('target-x').value = String(Math.round(loaded.agent.position.x));
      byId<HTMLInputElement>('target-y').value = String(Math.round(loaded.agent.position.y));
    }
    document.title = loaded ? `${loaded.displayName} — CharacterPlayer` : 'CharacterPlayer';
    this.renderAll();
  }

  private byName(name: string): CharacterAgent | null {
    return (this.list.find((c) => c.displayName === name) ?? this.list.find((c) => c.agent.name === name))?.agent ?? null;
  }

  private loadedOf(agent: CharacterAgent): Loaded | undefined {
    return this.list.find((c) => c.agent === agent);
  }

  // ---- runtime calls -------------------------------------------------------------------------------------------------------------

  /** Submits a request of a character and tracks its handle. Refused calls (invalid arguments) are reported in the status bar. */
  private submit(loaded: Loaded | null, code: string, call: (agent: CharacterAgent) => AgentRequest): AgentRequest | null {
    if (!loaded) return null;
    try {
      const request = call(loaded.agent);
      this.requests.track(request, loaded.displayName);
      this.requestsDirty = true;
      let text = `${loaded.displayName}.${code} → #${request.id} ${request.status}`;
      if (request.status === 'failed') text = `${loaded.displayName}.${code} → #${request.id} failed: ${request.detail}`;
      else if (request.kind === 'speak' && loaded.agent.speechEnabled !== false && !this.host.speech?.available) text += ' — this browser has no speech synthesis; speech is paced without audio';
      this.setStatus(text, request.status === 'failed');
      return request;
    } catch (e) {
      this.setStatus(`${loaded.displayName}.${code} refused: ${(e as Error).message}`, true);
      this.log.note(this.now(), loaded.displayName, loaded.agent.id, `${code} refused: ${(e as Error).message}`, 'Error');
      return null;
    }
  }

  /** An immediate (not queued) operation on the selected character. */
  private act(code: string, call: (agent: CharacterAgent) => unknown): void {
    const loaded = this.selected;
    if (!loaded) return;
    try {
      const result = call(loaded.agent);
      // A call's count (stopAll) is shown; an assignment's value is already in the code.
      this.setStatus(`${loaded.displayName}.${code}${typeof result === 'number' && !code.includes(' = ') ? ` → ${result}` : ''}`);
    } catch (e) {
      this.setStatus(`${loaded.displayName}.${code} refused: ${(e as Error).message}`, true);
    }
    this.updateLive();
  }

  private play(interrupt: boolean): void {
    const animation = this.selected?.animation;
    if (animation) this.submit(this.selected, `play(${js(animation)}${interrupt ? ', { interrupt: true }' : ''})`, (a) => a.play(animation, { interrupt }));
  }

  private playState(interrupt: boolean): void {
    const state = this.selected?.state;
    if (state) this.submit(this.selected, `playState(${js(state)}${interrupt ? ', { interrupt: true }' : ''})`, (a) => a.playState(state, { interrupt }));
  }

  private target(): { x: number; y: number; speed: number } {
    const num = (id: string, fallback: number) => {
      const v = Number(byId<HTMLInputElement>(id).value);
      return Number.isFinite(v) ? v : fallback;
    };
    return { x: num('target-x', 0), y: num('target-y', 0), speed: Math.max(0, num('move-speed', 400)) };
  }

  private setTarget(x: number, y: number): void {
    byId<HTMLInputElement>('target-x').value = String(Math.round(x));
    byId<HTMLInputElement>('target-y').value = String(Math.round(y));
  }

  /** Sets the scale keeping the character's centre in place. */
  private setScale(value: number): void {
    const loaded = this.selected;
    if (!loaded || !Number.isFinite(value)) return;
    const a = loaded.agent;
    const s = a.scale, next = Math.min(8, Math.max(0.1, value));
    if (s === next) return;
    const p = a.position;
    this.act(`scale = ${next}`, () => {
      a.scale = next;
      a.setPosition(Math.round(p.x + (a.character.width * (s - next)) / 2), Math.round(p.y + (a.character.height * (s - next)) / 2));
    });
    this.renderInspector();
  }

  private speechTextValue(): string {
    return byId<HTMLTextAreaElement>('speech-text').value;
  }

  private async speakRecorded(): Promise<void> {
    const loaded = this.selected;
    const file = loaded ? await pickFile('.wav,audio/wav') : null;
    if (!loaded || !file) return;
    try {
      const audio = WaveAudio.read(new Uint8Array(await file.arrayBuffer()));
      const text = this.speechTextValue();
      this.submit(loaded, `speak({ text: ${js(text)}, audio })`, (a) => a.speak({ text, audio }));
    } catch (e) {
      this.setStatus(`Cannot speak ${file.name}: ${(e as Error).message}`, true);
    }
  }

  // ---- runtime events ------------------------------------------------------------------------------------------------------------

  private onEvents(events: readonly AgentEvent[]): void {
    this.log.addEvents(events, (id) => this.names.get(id) ?? null);
    let changed = false;
    for (const e of events) {
      const loaded = this.list.find((c) => c.agent.id === e.agentId);
      if (loaded && this.requests.apply(loaded.agent, loaded.displayName, e)) changed = true;
      if (e.type === 'visibility') changed = true;
    }
    if (changed) {
      this.requestsDirty = true;
      this.renderCharacters();
    }
  }

  // ---- toolbar ---------------------------------------------------------------------------------------------------------------------

  private bindToolbar(): void {
    const files = byId<HTMLInputElement>('file-input');
    files.addEventListener('change', async () => {
      const list = [...(files.files ?? [])];
      files.value = '';
      await this.openFiles(list);
    });
    const urlBar = byId<HTMLFormElement>('url-bar');
    const urlInput = byId<HTMLInputElement>('url-input');
    byId('url-toggle').addEventListener('click', () => {
      urlBar.hidden = !urlBar.hidden;
      if (!urlBar.hidden) urlInput.focus();
    });
    byId('url-cancel').addEventListener('click', () => (urlBar.hidden = true));
    urlBar.addEventListener('submit', (e) => {
      e.preventDefault();
      const url = urlInput.value.trim();
      if (!url) return;
      urlBar.hidden = true;
      void this.openUrl(url);
    });
    byId('remove').addEventListener('click', () => this.remove());
    const fast = () => byId<HTMLInputElement>('fast').checked;
    byId('show').addEventListener('click', () => this.submit(this.selected, `show(${fast() ? '{ fast: true }' : ''})`, (a) => a.show({ fast: fast() })));
    byId('hide').addEventListener('click', () => this.submit(this.selected, `hide(${fast() ? '{ fast: true }' : ''})`, (a) => a.hide({ fast: fast() })));
    byId('play').addEventListener('click', () => this.play(false));
    byId('interrupt').addEventListener('click', () => this.play(true));
    byId('play-state').addEventListener('click', () => this.playState(false));
    byId('state-now').addEventListener('click', () => this.playState(true));
    byId('stop').addEventListener('click', () => this.act('activeRequest.cancel()', (a) => a.activeRequest?.cancel()));
    byId('stop-all').addEventListener('click', () => this.act('stopAll()', (a) => a.stopAll()));
    byId('pause').addEventListener('click', () => this.act(this.selected?.agent.isPaused ? 'resume()' : 'pause()', (a) => (a.isPaused ? a.resume() : a.pause())));
    byId('reset').addEventListener('click', () => this.act('reset()', (a) => a.reset()));
    byId('audio-enable').addEventListener('click', async () => {
      const state = await this.host.audio?.resume();
      this.setStatus(`Audio: ${state ?? 'unavailable'}.`);
      this.updateLive();
    });
  }

  // ---- left pane ------------------------------------------------------------------------------------------------------------------

  private bindLists(): void {
    byId('animation-filter').addEventListener('input', () => this.renderAnimations());
    const list = byId('character-list');
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Delete') this.remove();
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const i = this.selected ? this.list.indexOf(this.selected) : -1;
        const next = this.list[Math.max(0, Math.min(this.list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) this.select(next);
        e.preventDefault();
      }
    });
    const animations = byId('animation-list');
    animations.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.play(e.shiftKey);
    });
    const states = byId('state-list');
    states.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.playState(e.shiftKey);
    });
  }

  private renderCharacters(): void {
    const list = byId('character-list');
    byId('character-count').textContent = this.list.length ? `(${this.list.length})` : '';
    if (this.list.length === 0) {
      list.replaceChildren(h('li', { className: 'empty', text: 'No character loaded.' }));
      return;
    }
    list.replaceChildren(...this.list.map((c) => {
      const unavailable = c.agent.source.document.unavailableAnimations.length;
      const warnings = c.agent.character.warnings.length;
      const item = h('li', { role: 'option', 'aria-selected': c === this.selected ? 'true' : 'false', title: `${c.fileName}${c.agent.isPaused ? ' (paused)' : ''}` },
        h('span', { className: 'name', text: c.displayName }),
        unavailable + warnings > 0 ? h('span', { className: 'flag', title: `${unavailable} unavailable animation(s), ${warnings} warning(s)`, text: '!' }) : null,
        h('span', { className: 'sub', text: `${formatName(c.agent)} · ${c.agent.visibility}${c.agent.isPaused ? ' · paused' : ''}` }));
      item.addEventListener('click', () => this.select(c));
      return item;
    }));
  }

  private renderAnimations(): void {
    const loaded = this.selected;
    const list = byId('animation-list');
    const summary = byId('animation-summary');
    if (!loaded) {
      list.replaceChildren();
      byId('animation-count').textContent = '';
      summary.textContent = '';
      return;
    }
    const doc = loaded.agent.source.document;
    const filter = byId<HTMLInputElement>('animation-filter').value.trim().toLowerCase();
    // Animations a damaged ACS 1.5 file lists but cannot provide are shown as unavailable with the reason.
    const names = [...loaded.agent.animations, ...doc.unavailableAnimations.map((u) => u.name).filter((n) => !loaded.agent.animations.some((a) => a.toLowerCase() === n.toLowerCase()))];
    byId('animation-count').textContent = `(${names.length})`;
    list.replaceChildren(...names.filter((n) => !filter || n.toLowerCase().includes(filter)).map((name) => {
      const problem = doc.unavailableAnimations.find((u) => u.name.toLowerCase() === name.toLowerCase());
      const item = h('li', {
        role: 'option', 'aria-selected': name === loaded.animation ? 'true' : 'false', className: problem ? 'unavailable' : '',
        title: problem ? `Unavailable: ${problem.message}` : `${animationSummary(loaded.agent, name)} — double-click to play`, text: name,
      });
      item.addEventListener('click', () => {
        loaded.animation = name;
        this.renderAnimations();
        this.updateCommands();
      });
      item.addEventListener('dblclick', () => {
        loaded.animation = name;
        this.play(false);
        this.renderAnimations();
      });
      return item;
    }));
    summary.textContent = loaded.animation ? `${loaded.animation}: ${animationSummary(loaded.agent, loaded.animation)}` : '';
  }

  private renderStates(): void {
    const loaded = this.selected;
    const list = byId('state-list');
    const summary = byId('state-summary');
    if (!loaded) {
      list.replaceChildren();
      byId('state-count').textContent = '';
      summary.textContent = '';
      return;
    }
    const states = loaded.agent.character.states;
    byId('state-count').textContent = `(${states.size})`;
    list.replaceChildren(...[...states.keys()].map((state) => {
      const item = h('li', { role: 'option', 'aria-selected': state === loaded.state ? 'true' : 'false', title: `${states.get(state)!.join(', ')} — double-click to play`, text: state });
      item.addEventListener('click', () => {
        loaded.state = state;
        this.renderStates();
        this.updateCommands();
      });
      item.addEventListener('dblclick', () => {
        loaded.state = state;
        this.playState(false);
        this.renderStates();
      });
      return item;
    }));
    summary.textContent = loaded.state ? `${loaded.state}: ${states.get(loaded.state)?.join(', ') || 'no animations'}` : '';
  }

  // ---- stage -----------------------------------------------------------------------------------------------------------------------

  private stageSize(): { width: number; height: number } {
    return { width: Math.max(1, this.stage.clientWidth), height: Math.max(1, this.stage.clientHeight) };
  }

  /** Stage coordinates (CSS pixels from the stage's top-left corner, the units of character positions). */
  private stagePoint(e: MouseEvent): { x: number; y: number } {
    const r = this.stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The topmost character whose presented frame is opaque at a stage point (the host's renderer does the pixel test). */
  private agentAt(p: { x: number; y: number }): CharacterAgent | null {
    const agents = this.host.agents;
    for (let i = agents.length - 1; i >= 0; i--) {
      const agent = agents[i]!;
      const f = agent.currentFrame;
      if (!f.visible) continue;
      const x = p.x - f.position.x, y = p.y - f.position.y;
      if (x < 0 || y < 0 || x >= f.width * f.scale || y >= f.height * f.scale) continue;
      if (this.host.rendererOf(agent)?.hitTest(x, y)) return agent;
    }
    return null;
  }

  private bindStage(): void {
    const stage = this.stage;
    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const p = this.stagePoint(e);
      const agent = this.agentAt(p);
      if (agent) {
        const loaded = this.loadedOf(agent);
        if (loaded && loaded !== this.selected) this.select(loaded);
        // A running script observes clicks on its characters (Click, DoubleClick events); host input taken at the next advance.
        this.script.reportClick(agent, this.now());
        this.drag ={ agent, dx: p.x - agent.position.x, dy: p.y - agent.position.y, x: p.x, y: p.y, moved: false, pointer: e.pointerId };
        stage.setPointerCapture(e.pointerId);
      } else if (this.selected) {
        // Empty stage: walk the selected character so that its centre arrives at the point.
        const a = this.selected.agent;
        const x = Math.round(p.x - (a.character.width * a.scale) / 2), y = Math.round(p.y - (a.character.height * a.scale) / 2);
        const speed = this.target().speed;
        this.setTarget(x, y);
        this.submit(this.selected, `moveTo(${x}, ${y}, { speed: ${speed} })`, (agent) => agent.moveTo(x, y, { speed }));
      }
      e.preventDefault();
    });
    stage.addEventListener('pointermove', (e) => {
      const d = this.drag;
      if (!d || e.pointerId !== d.pointer) return;
      const p = this.stagePoint(e);
      if (!d.moved && Math.hypot(p.x - d.x, p.y - d.y) < 3) return;
      d.moved = true;
      d.agent.setPosition(Math.round(p.x - d.dx), Math.round(p.y - d.dy));
    });
    const end = (e: PointerEvent) => {
      const d = this.drag;
      if (!d || e.pointerId !== d.pointer) return;
      this.drag = null;
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      if (d.moved) {
        const p = d.agent.position;
        this.setTarget(p.x, p.y);
        const loaded = this.loadedOf(d.agent);
        if (loaded) this.setStatus(`${loaded.displayName}.setPosition(${Math.round(p.x)}, ${Math.round(p.y)})`);
      }
    };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
    // The context menu is suppressed on the stage only: right-click gestures toward the point.
    stage.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!this.selected) return;
      const p = this.stagePoint(e);
      const x = Math.round(p.x), y = Math.round(p.y);
      this.submit(this.selected, `gestureAt(${x}, ${y})`, (a) => a.gestureAt(x, y));
    });

    new ResizeObserver(() => {
      const { width, height } = this.stageSize();
      byId('stage-size').textContent = `Stage ${width} × ${height}`;
    }).observe(stage);

    const wrap = byId('stage-wrap');
    const background = byId<HTMLSelectElement>('stage-background');
    background.addEventListener('change', () => {
      wrap.className = `stage-wrap bg-${background.value}`;
      saveLayout({ background: background.value });
    });
    const layout = loadLayout();
    if (typeof layout['background'] === 'string' && [...background.options].some((o) => o.value === layout['background'])) {
      background.value = layout['background'];
      wrap.className = `stage-wrap bg-${background.value}`;
    }

    // Drag and drop of character files anywhere on the page.
    const overlay = byId('drop-overlay');
    let depth = 0;
    const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      depth++;
      overlay.hidden = false;
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      if (--depth <= 0) {
        depth = 0;
        overlay.hidden = true;
      }
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      overlay.hidden = true;
      await this.openFiles([...(e.dataTransfer?.files ?? [])]);
    });
  }

  // ---- right pane --------------------------------------------------------------------------------------------------------------------

  private bindInspector(): void {
    byId('speak').addEventListener('click', () => this.speak(false));
    byId('speak-now').addEventListener('click', () => this.speak(true));
    byId('think').addEventListener('click', () => {
      const text = this.speechTextValue();
      this.submit(this.selected, `think(${js(text)})`, (a) => a.think(text));
    });
    byId('speak-wave').addEventListener('click', () => void this.speakRecorded());
    byId('speech-cancel').addEventListener('click', () => this.act("stopAll(['speak', 'think'])", (a) => a.stopAll(['speak', 'think'])));
    byId('balloon-dismiss').addEventListener('click', () => this.act('dismissBalloon()', (a) => a.dismissBalloon()));
    const check = (id: string, apply: (agent: CharacterAgent, value: boolean) => void, code: string) =>
      byId<HTMLInputElement>(id).addEventListener('change', (e) => {
        const value = (e.target as HTMLInputElement).checked;
        this.act(`${code} = ${value}`, (a) => apply(a, value));
      });
    check('balloon-enabled', (a, v) => (a.balloonEnabled = v), 'balloonEnabled');
    check('idle-enabled', (a, v) => (a.idleEnabled = v), 'idleEnabled');
    check('sound-effects', (a, v) => (a.soundEffects = v), 'soundEffects');
    byId<HTMLSelectElement>('speech-mode').addEventListener('change', (e) => {
      const v = (e.target as HTMLSelectElement).value;
      const value = v === 'on' ? true : v === 'off' ? false : null;
      this.act(`speechEnabled = ${value}`, (a) => (a.speechEnabled = value));
      this.renderInspector();
    });
    byId<HTMLSelectElement>('speech-language').addEventListener('change', () => this.renderVoices());
    byId<HTMLSelectElement>('speech-voice').addEventListener('change', (e) => {
      const id = (e.target as HTMLSelectElement).value || null;
      this.act(`voiceId = ${id === null ? 'null' : js(id)}`, (a) => (a.voiceId = id));
      this.renderInspector();
    });
    const rate = byId<HTMLInputElement>('speech-rate');
    rate.addEventListener('input', () => {
      byId('speech-rate-value').textContent = `${rate.value} %`;
      this.act(`speechRatePercent = ${rate.value}`, (a) => (a.speechRatePercent = Number(rate.value)));
    });
    const pitch = byId<HTMLInputElement>('speech-pitch');
    pitch.addEventListener('input', () => {
      if (!this.host.speech) return;
      this.host.speech.pitch = Number(pitch.value);
      byId('speech-pitch-value').textContent = Number(pitch.value).toFixed(1);
    });
    const volume = byId<HTMLInputElement>('speech-volume');
    volume.addEventListener('input', () => {
      if (!this.host.speech) return;
      this.host.speech.volume = Number(volume.value);
      byId('speech-volume-value').textContent = `${Math.round(Number(volume.value) * 100)} %`;
    });

    byId('move-to').addEventListener('click', () => {
      const { x, y, speed } = this.target();
      this.submit(this.selected, `moveTo(${x}, ${y}, { speed: ${speed} })`, (a) => a.moveTo(x, y, { speed }));
    });
    byId('place').addEventListener('click', () => {
      const { x, y } = this.target();
      this.act(`setPosition(${x}, ${y})`, (a) => a.setPosition(x, y));
    });
    byId('gesture-at').addEventListener('click', () => {
      const { x, y } = this.target();
      this.submit(this.selected, `gestureAt(${x}, ${y})`, (a) => a.gestureAt(x, y));
    });
    byId('centre').addEventListener('click', () => {
      const a = this.selected?.agent;
      if (!a) return;
      const { width, height } = this.stageSize();
      const x = Math.round(Math.max(0, (width - a.character.width * a.scale) / 2)), y = Math.round(Math.max(0, (height - a.character.height * a.scale) / 2));
      this.setTarget(x, y);
      this.act(`setPosition(${x}, ${y})`, (agent) => agent.setPosition(x, y));
    });
    const scale = byId<HTMLInputElement>('scale');
    scale.addEventListener('input', () => this.setScale(Number(scale.value)));
    for (const button of document.querySelectorAll<HTMLButtonElement>('.scale-preset')) button.addEventListener('click', () => this.setScale(Number(button.dataset['scale'])));

    const bindOption = (id: string, key: 'showOnOpen' | 'idleOnOpen' | 'speechAudioOnOpen') => {
      const input = byId<HTMLInputElement>(id);
      input.checked = this.options[key];
      input.addEventListener('change', () => {
        this.options[key] = input.checked;
        saveOptions(this.options);
      });
    };
    bindOption('opt-show', 'showOnOpen');
    bindOption('opt-idle', 'idleOnOpen');
    bindOption('opt-speech', 'speechAudioOnOpen');
    const delay = byId<HTMLInputElement>('opt-idle-delay');
    delay.value = String(this.options.idleDelaySeconds);
    delay.addEventListener('change', () => {
      const v = Number(delay.value);
      if (Number.isFinite(v) && v >= 0 && v <= 600) {
        this.options.idleDelaySeconds = v;
        saveOptions(this.options);
      } else delay.value = String(this.options.idleDelaySeconds);
    });
  }

  private speak(interrupt: boolean): void {
    const text = this.speechTextValue();
    if (text.trim().length === 0) return;
    this.submit(this.selected, `speak(${js(text)}${interrupt ? ', { interrupt: true }' : ''})`, (a) => a.speak(text, { interrupt }));
  }

  private renderVoices(): void {
    const speech = this.host.speech;
    const voices: readonly SpeechVoice[] = speech?.getVoices() ?? [];
    const languageSelect = byId<HTMLSelectElement>('speech-language');
    const languages = [...new Set(voices.map((v) => v.language).filter(Boolean))].sort();
    setOptions(languageSelect, [['', `All languages (${voices.length} voices)`], ...languages.map((l) => [l, l] as const)], languageSelect.value);
    const language = languageSelect.value;
    const agent = this.selected?.agent;
    const current = agent?.voiceId ?? '';
    const shown = voices.filter((v) => !language || v.language === language || v.id === current);
    setOptions(byId<HTMLSelectElement>('speech-voice'), [['', 'Automatic (character language)'], ...shown.map((v) => [v.id, `${v.name} (${v.language || '?'})`] as const)], current);
  }

  private renderInspector(): void {
    const loaded = this.selected;
    const agent = loaded?.agent;
    const right = document.querySelector('.pane.right')!;
    for (const control of right.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement>('input, button, select, textarea')) {
      if (control.closest('#opt-show, #opt-idle, #opt-speech') || ['opt-show', 'opt-idle', 'opt-speech', 'opt-idle-delay', 'speech-text', 'speech-pitch', 'speech-volume'].includes(control.id)) continue;
      control.disabled = !agent;
    }
    const speechAvailable = !!this.host.speech?.available;
    byId<HTMLInputElement>('speech-pitch').disabled = !speechAvailable;
    byId<HTMLInputElement>('speech-volume').disabled = !speechAvailable;
    this.renderVoices();
    if (!agent) {
      byId('voice-decision').textContent = '';
      byId('info').replaceChildren();
      return;
    }
    byId<HTMLInputElement>('balloon-enabled').checked = agent.balloonEnabled;
    byId<HTMLInputElement>('idle-enabled').checked = agent.idleEnabled;
    byId<HTMLInputElement>('sound-effects').checked = agent.soundEffects;
    const hasTts = (agent.character.style & CharacterStyle.voiceTts) !== 0;
    const mode = byId<HTMLSelectElement>('speech-mode');
    mode.options[2]!.text = `Character's TTS setting (${hasTts ? 'on' : 'off'})`;
    mode.value = agent.speechEnabled === true ? 'on' : agent.speechEnabled === false ? 'off' : 'character';
    const rate = byId<HTMLInputElement>('speech-rate');
    rate.value = String(agent.speechRatePercent);
    byId('speech-rate-value').textContent = `${agent.speechRatePercent} %`;
    const scale = byId<HTMLInputElement>('scale');
    scale.value = String(agent.scale);
    byId('scale-value').textContent = `${agent.scale.toFixed(2)}×`;
    const decision = byId('voice-decision');
    decision.textContent = decision.title = agent.voiceDecision.reason;
    this.renderInfo(loaded!);
  }

  private renderInfo(loaded: Loaded): void {
    const a = loaded.agent, c = a.character, doc = a.source.document, meta = doc.metadata;
    const rows: [string, string, boolean?][] = [];
    const name = c.names[0];
    rows.push(['Name', a.name + (name?.description ? ` — ${name.description}` : '')]);
    rows.push(['File', loaded.fileName + (loaded.bytes !== null ? ` (${Math.round(loaded.bytes / 1024)} KiB)` : '')]);
    rows.push(['Format', `${formatName(a)}, ${c.width} × ${c.height} px`]);
    rows.push(['Content', `${c.animations.length} animations (${doc.unavailableAnimations.length} unavailable), ${c.states.size} states, ${c.imageCount} images, ${c.soundCount} sounds`]);
    rows.push(['GUID', c.guid]);
    rows.push(['Style', `0x${c.style.toString(16).padStart(8, '0')} — TTS ${(c.style & CharacterStyle.voiceTts) !== 0 ? 'on' : 'off'}, balloon ${(c.style & CharacterStyle.balloonOn) !== 0 ? 'on' : 'off'}`]);
    if (c.names.length > 1) rows.push(['Languages', c.names.map((n) => languageOfLangId(n.language) || `0x${n.language.toString(16)}`).join(', ')]);
    if (meta.tts) {
      const v = meta.tts.voice;
      rows.push(['TTS (ACS)', `speed ${meta.tts.speed}, pitch ${meta.tts.pitch}${v ? `, language ${languageOfLangId(v.language) || '0x' + v.language.toString(16)}, ${v.gender === 1 ? 'female' : v.gender === 2 ? 'male' : 'neutral'}` : ''}`]);
    } else if (meta.ttsMalformed) rows.push(['TTS (ACS)', 'malformed block', true]);
    if (meta.balloon) rows.push(['Balloon (ACS)', `${meta.balloon.lines} lines × ${meta.balloon.charsPerLine} characters, ${meta.balloon.fontName} ${Math.abs(meta.balloon.fontHeight)} px`]);
    else if (meta.balloonMalformed) rows.push(['Balloon (ACS)', 'malformed block', true]);
    for (const w of c.warnings) rows.push(['Warning', w, true]);
    for (const u of doc.unavailableAnimations) rows.push(['Unavailable', `${u.name} — ${u.message}`, true]);
    rows.push(['Seed', String(loaded.seed)]);
    rows.push(['Speech', `provider ${a.speechProvider?.name ?? 'none'}; audio output ${this.host.audio ? 'Web Audio' : 'none'}`]);
    rows.push(['Loaded in', `${Math.round(loaded.loadMs)} ms`]);
    byId('info').replaceChildren(...rows.flatMap(([k, v, problem]) => [h('dt', { text: k }), h('dd', { text: v, className: problem ? 'problem' : '' })]));
  }

  // ---- live state (polled from the runtime) ---------------------------------------------------------------------------------------

  private updateLive(): void {
    if (this.disposed) return;
    this.requests.refreshRunning();
    const loaded = this.selected;
    const set = (id: string, text: string) => {
      const el = byId(id);
      if (el.textContent !== text) {
        el.textContent = text;
        el.title = text;
      }
    };
    if (loaded) {
      const a = loaded.agent;
      const active = a.activeRequest, queued = a.queuedRequests;
      set('live-request', active ? `#${active.id} ${active.kind} ${active.name}` : 'none');
      set('live-queue', queued.length === 0 ? 'empty' : `${queued.length}: ${queued.slice(0, 3).map((r) => `#${r.id} ${r.name}`).join(', ')}${queued.length > 3 ? ', …' : ''}`);
      const f = a.currentFrame;
      const animation = f.animation >= 0 ? a.character.animations[f.animation] : undefined;
      set('live-frame', animation ? `${animation.name} ${f.frame + 1}/${animation.frames.length}${f.blank ? ' (blank)' : ''}${f.mouth !== null ? `, mouth ${f.mouth}` : ''}`
        : a.visibility === 'visible' ? 'none yet (no animation has played)' : 'none');
      set('live-visibility', `${a.visibility}${a.isPaused ? ', paused' : ''}`);
      set('live-position', `(${Math.round(a.position.x)}, ${Math.round(a.position.y)}), scale ${+a.scale.toFixed(2)}`);
      set('live-idle', a.idleEnabled ? `on, level ${a.idleLevel}` : 'off');
      const speak = active?.kind === 'speak' || active?.kind === 'think' ? active : queued.find((r) => r.kind === 'speak' || r.kind === 'think');
      const sp = a.speechState;
      set('live-speech', sp ? `#${sp.requestId} ${sp.voice ?? 'no voice'} · lip-sync ${sp.lipSync} · ${Math.round(sp.durationMs)} ms${sp.hasAudio ? ' · audio' : ''}`
        : speak ? `#${speak.id} ${speechText(speak) || speak.status}` : a.balloon.visible ? `${a.balloon.kind} balloon` : '—');
      set('live-speech-audio', a.speechAudioStatus);
      set('live-effects', a.soundEffects ? a.soundEffectStatus : 'off');
      const r = a.resources.statistics;
      const renderer = this.host.rendererOf(a)?.statistics;
      set('live-caches', `images ${Math.round(r.images.bytes / 1024)} KiB, frames ${Math.round(r.frames.bytes / 1024)} KiB${renderer ? `, bitmaps ${Math.round(renderer.cachedBytes / 1024)} KiB` : ''}`);
      const pause = byId('pause');
      pause.textContent = a.isPaused ? 'Resume' : 'Pause';
    } else {
      for (const id of ['live-request', 'live-queue', 'live-frame', 'live-visibility', 'live-position', 'live-idle', 'live-speech', 'live-speech-audio', 'live-effects', 'live-caches']) set(id, '—');
    }
    const audio = this.host.audio;
    const chip = byId('audio-state');
    const state = audio?.state ?? 'unavailable';
    chip.textContent = `Audio: ${state}`;
    chip.className = `chip ${state === 'running' ? 'on' : 'off'}`;
    byId('audio-enable').hidden = state === 'running' || !audio;
    const speech = this.host.speech;
    const s = speech?.statistics;
    set('speech-browser', s ? `Browser speech: ${s.voices} voice(s); ${s.submitted} submitted, ${s.started} started, ${s.ended} ended, ${s.errors} error(s), ${s.cancelled} cancelled. ${s.status}`
      : 'This browser has no speech synthesis: speech is paced with approximate lip-sync and no audio.');
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    set('runtime-status', `${this.list.length} character(s) · ${this.log.rows.length} event(s) kept${memory ? ` · JS heap ${Math.round(memory.usedJSHeapSize / 1048576)} MiB` : ''}`);
    if (this.requestsDirty) this.renderRequests();
    if (this.run) this.renderSequenceStatus();
    if (!byId('tab-script').hidden) this.scriptView.update();
    this.updateCommands();
  }

  private updateCommands(): void {
    const loaded = this.selected;
    const none = !loaded;
    const disable = (id: string, value: boolean) => {
      const el = byId<HTMLButtonElement>(id);
      if (el.disabled !== value) el.disabled = value;
    };
    disable('remove', none);
    for (const id of ['show', 'hide', 'stop-all', 'pause', 'reset']) disable(id, none);
    disable('play', none || !loaded.animation || loaded.agent.source.document.isUnavailable(loaded.animation));
    disable('interrupt', none || !loaded.animation || loaded.agent.source.document.isUnavailable(loaded.animation));
    disable('play-state', none || !loaded.state);
    disable('state-now', none || !loaded.state);
    disable('stop', none || !loaded.agent.activeRequest);
    disable('balloon-dismiss', none || !loaded.agent.balloon.visible);
    const row = this.selectedRequest ? this.requests.find(this.selectedRequest) : undefined;
    const open = !!row && !isTerminal(row.status) && !!row.handle;
    disable('request-cancel', !open);
    disable('request-interrupt', !row || row.status !== 'running' || !this.loadedOf(row.agent)?.animation);
    disable('request-wait', !open || none || row!.agent === loaded!.agent);
    const running = !!this.run && !this.run.finished;
    disable('sequence-run', running || this.steps.length === 0 || this.list.length === 0);
    disable('sequence-stop', !running);
    disable('sequence-replay', !this.run || this.steps.length === 0 || this.list.length === 0);
    disable('sequence-save', this.steps.length === 0);
    disable('sequence-clear', this.steps.length === 0);
    disable('sequence-export', this.steps.length === 0);
    disable('step-add', this.list.length === 0);
    byId('stage-hint').hidden = this.list.length > 0 || this.loading > 0;
  }

  // ---- requests tab ----------------------------------------------------------------------------------------------------------------

  private bindRequests(): void {
    byId('requests-selected-only').addEventListener('change', () => this.renderRequests());
    byId('requests-clear').addEventListener('click', () => {
      this.requests.clearFinished();
      this.renderRequests();
    });
    byId('request-cancel').addEventListener('click', () => {
      const row = this.selectedRequest ? this.requests.find(this.selectedRequest) : undefined;
      if (row?.handle) this.setStatus(`${row.character}: #${row.id}.cancel() → ${row.handle.cancel()}`);
    });
    byId('request-interrupt').addEventListener('click', () => {
      const row = this.selectedRequest ? this.requests.find(this.selectedRequest) : undefined;
      const owner = row ? this.loadedOf(row.agent) : undefined;
      const animation = owner?.animation;
      if (owner && animation) this.submit(owner, `play(${js(animation)}, { interrupt: true })`, (a) => a.play(animation, { interrupt: true }));
    });
    byId('request-wait').addEventListener('click', () => {
      const row = this.selectedRequest ? this.requests.find(this.selectedRequest) : undefined;
      const target = row?.handle;
      if (target) this.submit(this.selected, `wait(${row.character} #${row.id})`, (a) => a.wait(target));
    });
    byId('requests-table').querySelector('tbody')!.addEventListener('click', (e) => {
      const tr = (e.target as HTMLElement).closest('tr');
      if (!tr?.dataset['key']) return;
      this.selectedRequest = tr.dataset['key'];
      this.renderRequests();
      this.updateCommands();
    });
  }

  private renderRequests(): void {
    this.requestsDirty = false;
    if (byId('tab-requests').hidden) {
      this.requestsDirty = true;
      return;
    }
    const only = byId<HTMLInputElement>('requests-selected-only').checked;
    const rows = this.requests.rows.filter((r) => !only || r.agent === this.selected?.agent);
    const body = byId('requests-table').querySelector('tbody')!;
    const wrap = body.closest('.table-wrap')!;
    const atBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 4;
    body.replaceChildren(...rows.map((r) => requestRow(r, r.key === this.selectedRequest)));
    if (atBottom) wrap.scrollTop = wrap.scrollHeight;
  }

  // ---- sequence tab ----------------------------------------------------------------------------------------------------------------

  private bindSequence(): void {
    const action = byId<HTMLSelectElement>('step-action');
    setOptions(action, STEP_ACTIONS.map((a) => [a, ACTION_LABELS[a]] as const), 'play');
    action.addEventListener('change', () => this.renderStepForm(true));
    byId<HTMLSelectElement>('step-character').addEventListener('change', () => this.renderStepForm(true));
    byId<HTMLFormElement>('step-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.addStep();
    });
    byId('sequence-run').addEventListener('click', () => this.runSequence());
    byId('sequence-replay').addEventListener('click', () => {
      if (this.run && !this.run.finished) this.run.stop();
      this.runSequence();
    });
    byId('sequence-stop').addEventListener('click', () => {
      const count = this.run?.stop() ?? 0;
      this.setStatus(`Sequence stopped: ${count} request(s) cancelled.`);
    });
    byId('sequence-clear').addEventListener('click', () => {
      this.steps = [];
      this.renderSequence();
    });
    byId('sequence-export').addEventListener('click', () => this.exportSequence());
    byId('sequence-save').addEventListener('click',() => download('sequence.json', serializeProgram(this.steps), 'application/json'));
    byId('sequence-load').addEventListener('click', async () => {
      const file = await pickFile('.json,application/json');
      if (!file) return;
      try {
        this.steps = parseProgram(await file.text());
        const missing = [...new Set(this.steps.map((s) => s.character))].filter((n) => !this.byName(n));
        this.setStatus(`Loaded ${this.steps.length} step(s) from ${file.name}.${missing.length ? ` Not loaded: ${missing.join(', ')}; choose another character in those steps or open it.` : ''}`, missing.length > 0);
      } catch (e) {
        this.setStatus(`Cannot load ${file.name}: ${(e as Error).message}`, true);
      }
      this.renderSequence();
    });
    byId('sequence-table').querySelector('tbody')!.addEventListener('click', (e) => {
      const button = (e.target as HTMLElement).closest('button');
      const index = Number(button?.closest('tr')?.dataset['index']);
      if (!button || !Number.isInteger(index)) return;
      const op = button.dataset['op'];
      const steps = [...this.steps];
      if (op === 'up' && index > 0) [steps[index - 1], steps[index]] = [steps[index]!, steps[index - 1]!];
      else if (op === 'down' && index < steps.length - 1) [steps[index + 1], steps[index]] = [steps[index]!, steps[index + 1]!];
      else if (op === 'remove') steps.splice(index, 1);
      this.steps = steps;
      this.renderSequence();
    });
    byId('sequence-table').querySelector('tbody')!.addEventListener('change', (e) => {
      const select = e.target as HTMLSelectElement;
      const index = Number(select.closest('tr')?.dataset['index']);
      if (!Number.isInteger(index) || !this.steps[index]) return;
      this.steps = this.steps.map((s, i) => (i === index ? { ...s, character: select.value } : s));
      this.renderSequence();
    });
  }

  /**
   * Export as CharacterScript: the sequence becomes a validated program in the Script tab, whose host characters are bound to the loaded
   * characters the steps name. A sequence that cannot be represented faithfully is refused with the steps that prevent it.
   */
  private exportSequence(): void {
    const result = exportSequence(this.steps);
    if (!result.ok) {
      const text = `Not exported: ${result.problems.map((p) => (p.step > 0 ? `step ${p.step}: ${p.message}` : p.message)).join(' ')}`;
      this.setStatus(text, true);
      this.note('Script', text, true);
      return;
    }
    const script = this.script;
    script.loadText(result.source, 'file', 'sequence.charscript');
    script.validate();
    for (const row of script.rows) {
      if (row.kind !== 'host-character') continue;
      const loaded = this.list.find((c) => c.displayName === row.name && c.origin !== 'script');
      if (loaded) script.bind(row, loaded.agent);
    }
    script.validate();
    if (result.notes.length > 0) script.setMessage(result.notes.join(' '));
    this.scriptView.render();
    this.showTab('script');
    this.setStatus(`Exported ${this.steps.length} step(s) as CharacterScript${result.notes.length ? ` (${result.notes.length} note(s) on differences in the Script tab)` : ''}.`);
  }

  /** Shows the inputs the chosen action needs and suggests a value from the current selection. */
  private renderStepForm(suggest: boolean): void {
    const characterSelect = byId<HTMLSelectElement>('step-character');
    setOptions(characterSelect, this.list.map((c) => [c.displayName, c.displayName] as const), characterSelect.value || this.selected?.displayName || '');
    const action = byId<HTMLSelectElement>('step-action').value as StepAction;
    const loaded = this.list.find((c) => c.displayName === characterSelect.value);
    const text = byId<HTMLInputElement>('step-text');
    text.hidden = !needsText(action);
    byId('step-x').hidden = byId('step-y').hidden = !needsPoint(action);
    byId('step-fast-label').hidden = action !== 'show' && action !== 'hide';
    const names = action === 'play' ? loaded?.agent.animations ?? [] : action === 'state' ? loaded?.agent.states ?? [] : [];
    byId('step-names').replaceChildren(...names.map((n) => h('option', { value: n })));
    text.placeholder = action === 'play' ? 'Animation' : action === 'state' ? 'State' : 'Text';
    if (suggest) {
      text.value = action === 'play' ? loaded?.animation ?? '' : action === 'state' ? loaded?.state ?? '' : action === 'speak' || action === 'think' ? this.speechTextValue() : '';
      const { x, y } = this.target();
      byId<HTMLInputElement>('step-x').value = String(x);
      byId<HTMLInputElement>('step-y').value = String(y);
    }
  }

  private addStep(): void {
    const action = byId<HTMLSelectElement>('step-action').value as StepAction;
    const character = byId<HTMLSelectElement>('step-character').value;
    if (!character) return;
    const step: SequenceStep = {
      character, action,
      ...(needsText(action) ? { text: byId<HTMLInputElement>('step-text').value.trim() } : {}),
      ...(needsPoint(action) ? { x: Number(byId<HTMLInputElement>('step-x').value), y: Number(byId<HTMLInputElement>('step-y').value) } : {}),
      ...((action === 'show' || action === 'hide') && byId<HTMLInputElement>('step-fast').checked ? { fast: true } : {}),
    };
    if (needsText(action) && !step.text) {
      this.setStatus(`${ACTION_LABELS[action]} needs ${action === 'speak' || action === 'think' ? 'text' : 'a name'}.`, true);
      return;
    }
    if (needsPoint(action) && !(Number.isFinite(step.x) && Number.isFinite(step.y))) {
      this.setStatus(`${ACTION_LABELS[action]} needs x and y.`, true);
      return;
    }
    this.steps = [...this.steps, step];
    this.renderSequence();
  }

  private runSequence(): void {
    try {
      this.run = SequenceRun.start(this.steps, (name) => this.byName(name));
      this.runSteps = this.steps;
      for (const s of this.run.steps) {
        const owner = this.loadedOf(s.agent)!;
        if (s.wait) this.requests.track(s.wait, owner.displayName);
        this.requests.track(s.request, owner.displayName);
      }
      this.requestsDirty = true;
      this.log.note(this.now(), 'player', 0, `Sequence started: ${this.steps.length} step(s).`);
      this.setStatus(`Sequence running: ${this.steps.length} step(s) submitted.`);
      const run = this.run;
      void run.done.then((results) => {
        const count = (status: string) => results.filter((r) => r.status === status).length;
        const text = `Sequence finished: ${count('completed')} completed, ${count('cancelled')} cancelled, ${count('failed')} failed request(s).`;
        this.log.note(this.now(), 'player', 0, text);
        if (this.run === run) this.setStatus(text);
        this.renderSequenceStatus();
      });
    } catch (e) {
      this.setStatus(`Sequence not started: ${(e as Error).message}`, true);
    }
    this.renderSequence();
  }

  private renderSequence(): void {
    this.renderStepForm(false);
    const body = byId('sequence-table').querySelector('tbody')!;
    const names = this.list.map((c) => c.displayName);
    body.replaceChildren(...this.steps.map((step, i) => {
      const select = h('select', { 'aria-label': `Character of step ${i + 1}` });
      setOptions(select, [...new Set([...names, step.character])].map((n) => [n, this.byName(n) ? n : `${n} (not loaded)`] as const), step.character);
      return h('tr', { 'data-index': i },
        h('td', { className: 'num', text: String(i + 1) }),
        h('td', {}, select),
        h('td', { text: ACTION_LABELS[step.action] }),
        h('td', { className: 'wide', text: stepArgument(step), title: stepArgument(step) }),
        h('td', { className: 'req' }),
        h('td', { className: 'state' }),
        h('td', { className: 'actions' },
          h('button', { type: 'button', 'data-op': 'up', title: 'Move up', text: '↑', disabled: i === 0 }),
          h('button', { type: 'button', 'data-op': 'down', title: 'Move down', text: '↓', disabled: i === this.steps.length - 1 }),
          h('button', { type: 'button', 'data-op': 'remove', title: 'Remove the step', text: '✕' })));
    }));
    this.renderSequenceStatus();
    this.updateCommands();
  }

  /** Step progress from the run's request handles (only while the list still shows the steps that were run). */
  private renderSequenceStatus(): void {
    const run = this.run;
    const status = byId('sequence-status');
    if (!run) {
      status.textContent = this.steps.length ? `${this.steps.length} step(s)` : '';
      return;
    }
    const done = run.steps.filter((s) => s.request.isTerminal).length;
    status.textContent = run.finished ? `Last run: ${done}/${run.steps.length} step(s) ended` : `Running: ${done}/${run.steps.length} step(s) ended`;
    if (this.runSteps !== this.steps) return;
    const rows = byId('sequence-table').querySelectorAll('tbody tr');
    run.steps.forEach((s, i) => {
      const tr = rows[i];
      if (!tr) return;
      const r = s.request;
      const waiting = s.wait && !s.wait.isTerminal && r.status === 'queued';
      const text = waiting ? `waiting for step ${i}` : r.status + (r.reason !== 'none' && r.reason !== 'completed' ? ` (${r.reason})` : '') + (r.status === 'failed' ? `: ${r.detail}` : '');
      const cell = tr.querySelector<HTMLElement>('td.state')!;
      if (cell.textContent !== text) {
        cell.textContent = text;
        cell.title = text;
        cell.className = `state status-${r.status}`;
      }
      tr.querySelector<HTMLElement>('td.req')!.textContent = `#${r.id}${s.wait ? ` (wait #${s.wait.id})` : ''}`;
    });
  }

  // ---- events tab ------------------------------------------------------------------------------------------------------------------

  private bindEvents(): void {
    const categories = byId('events-categories');
    categories.replaceChildren(...CATEGORIES.map((c) => {
      const input = h('input', { type: 'checkbox', 'data-category': c, checked: this.shownCategories.has(c) });
      input.addEventListener('change', () => {
        if (input.checked) this.shownCategories.add(c);
        else this.shownCategories.delete(c);
        this.rebuildEvents();
        updateCount();
      });
      return h('label', { className: 'check' }, input, c);
    }));
    const updateCount = () => (byId('events-categories-count').textContent = `${this.shownCategories.size}/${CATEGORIES.length}`);
    updateCount();
    // The category menu closes on a click elsewhere.
    document.addEventListener('pointerdown', (e) => {
      const menu = byId<HTMLDetailsElement>('events-categories-menu');
      if (menu.open && !menu.contains(e.target as Node)) menu.open = false;
    });
    byId('events-character').addEventListener('change', () => this.rebuildEvents());
    byId('events-pause').addEventListener('change', (e) => {
      if (!(e.target as HTMLInputElement).checked) this.rebuildEvents();
    });
    byId('events-clear').addEventListener('click', () => this.log.clear());
    byId('events-copy').addEventListener('click', async () => {
      const text = this.shownRows().map((r) => `${seconds(r.timeMs)}  ${r.character.padEnd(14)} ${r.category.padEnd(12)} ${r.text}`).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        this.setStatus(`Copied ${this.shownRows().length} event(s).`);
      } catch (e) {
        this.setStatus(`Copy failed: ${(e as Error).message}`, true);
      }
    });
    byId('events-export').addEventListener('click', () => download('characterplayer-events.jsonl', this.log.toJsonLines(this.log.rows.filter((r) => this.passes(r))), 'application/x-ndjson'));
    this.log.onAppended((rows) => this.appendEvents(rows));
    this.log.onCleared(() => this.rebuildEvents());
  }

  private passes(r: LogRow): boolean {
    const character = byId<HTMLSelectElement>('events-character').value;
    return this.shownCategories.has(r.category) && (!character || r.character === character || r.agentId === 0);
  }

  private shownRows(): LogRow[] {
    return this.log.rows.filter((r) => this.passes(r)).slice(-SHOWN_EVENT_ROWS);
  }

  private appendEvents(rows: readonly LogRow[]): void {
    if (byId('tab-events').hidden || byId<HTMLInputElement>('events-pause').checked) {
      this.eventsDirty = true;
      return;
    }
    if (this.eventsDirty) {
      this.rebuildEvents();
      return;
    }
    const body = byId('events-table').querySelector('tbody')!;
    const shown = rows.filter((r) => this.passes(r));
    if (shown.length === 0) return;
    body.append(...shown.map(eventRow));
    while (body.childElementCount > SHOWN_EVENT_ROWS) body.firstElementChild!.remove();
    this.followEvents();
  }

  private rebuildEvents(): void {
    if (byId('tab-events').hidden) {
      this.eventsDirty = true;
      return;
    }
    this.eventsDirty = false;
    byId('events-table').querySelector('tbody')!.replaceChildren(...this.shownRows().map(eventRow));
    this.followEvents();
  }

  private followEvents(): void {
    if (!byId<HTMLInputElement>('events-follow').checked) return;
    const wrap = byId('events-wrap');
    wrap.scrollTop = wrap.scrollHeight;
  }

  private renderEventCharacters(): void {
    const select = byId<HTMLSelectElement>('events-character');
    setOptions(select, [['', 'All characters'], ...this.list.map((c) => [c.displayName, c.displayName] as const)], select.value);
  }

  // ---- keyboard, tabs, layout ------------------------------------------------------------------------------------------------------

  private bindKeyboard(): void {
    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement;
      const typing = target.matches('input:not([type=checkbox]):not([type=range]), textarea, select');
      if (e.key === 'Enter' && e.ctrlKey) {
        this.speak(false);
        e.preventDefault();
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'l') {
        this.log.clear();
        e.preventDefault();
        return;
      }
      if (typing || e.ctrlKey || e.altKey || e.metaKey) return;
      const keys: Record<string, () => void> = {
        F5: () => this.play(e.shiftKey),
        F6: () => this.playState(e.shiftKey),
        F7: () => byId('show').click(),
        F8: () => byId('hide').click(),
        Escape: () => byId(e.shiftKey ? 'stop-all' : 'stop').click(),
        Pause: () => byId('pause').click(),
      };
      const run = keys[e.key];
      if (run && this.selected) {
        run();
        e.preventDefault();
      }
    });
  }

  private bindLayout(): void {
    for (const tab of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      tab.addEventListener('click', () => this.showTab(tab.dataset['tab']!));
    }
    const layout = loadLayout();
    if (typeof layout['tab'] === 'string') this.showTab(layout['tab']);
    const center = document.querySelector<HTMLElement>('.center')!;
    if (typeof layout['bottomHeight'] === 'number') center.style.setProperty('--bottom-height', `${layout['bottomHeight']}px`);
    const splitter = byId('splitter');
    splitter.addEventListener('pointerdown', (e) => {
      splitter.setPointerCapture(e.pointerId);
      const startY = e.clientY, start = byId('bottom').getBoundingClientRect().height;
      const move = (m: PointerEvent) => {
        const height = Math.round(Math.min(center.clientHeight - 180, Math.max(90, start - (m.clientY - startY))));
        center.style.setProperty('--bottom-height', `${height}px`);
      };
      const up = () => {
        splitter.removeEventListener('pointermove', move);
        saveLayout({ bottomHeight: Math.round(byId('bottom').getBoundingClientRect().height) });
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up, { once: true });
      e.preventDefault();
    });
  }

  private showTab(name: string): void {
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('.tab')];
    if (!tabs.some((t) => t.dataset['tab'] === name)) return;
    for (const tab of tabs) {
      const on = tab.dataset['tab'] === name;
      tab.setAttribute('aria-selected', String(on));
      byId(`tab-${tab.dataset['tab']}`).hidden = !on;
    }
    saveLayout({ tab: name });
    if (name === 'requests') this.renderRequests();
    if (name === 'events') this.rebuildEvents();
    if (name === 'sequence') this.renderSequence();
    if (name === 'package') this.packageView.render();
    if (name === 'script') this.scriptView.render();
  }

  // ---- general -----------------------------------------------------------------------------------------------------------------------

  private renderAll(): void {
    this.renderCharacters();
    this.renderAnimations();
    this.renderStates();
    this.renderInspector();
    this.renderEventCharacters();
    this.renderSequence();
    this.scriptView.render();
    this.updateLive();
  }

  private setStatus(text: string, error = false): void {
    const status = byId('status');
    status.textContent = text;
    status.title = text;
    status.classList.toggle('error', error);
  }

  /** Stops the player: every character is removed (requests end, speech and sounds stop) and the host releases audio and speech. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.liveTimer);
    this.run?.stop();
    for (const dispose of this.disposers) dispose();
    // The script instance ends first (it unloads its characters and stops reading the package), then the package closes; the runtime
    // disposes the script host and then the browser host (every remaining character, audio and speech).
    try {
      this.script.end('player closed');
      this.packages.close('player closed');
    } finally {
      this.runtime.dispose();
      this.list.length = 0;
    }
  }
}

function formatName(agent: CharacterAgent): string {
  const c = agent.character;
  return c.format === 'acs15' ? 'ACS 1.5' : `ACS ${c.major}.${c.minor}`;
}

function animationSummary(agent: CharacterAgent, name: string): string {
  const a = agent.character.animations.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!a) return 'not in the character model';
  const duration = a.frames.reduce((sum, f) => sum + f.durationTicks * 10, 0);
  const ret = a.returnType === 0 ? `, returns via ${a.returnName}` : a.returnType === 1 ? ', exit branches' : '';
  const sounds = a.frames.filter((f) => f.sound >= 0).length;
  return `${a.frames.length} frames, ${(duration / 1000).toFixed(2)} s${ret}${sounds ? `, ${sounds} sound cue(s)` : ''}`;
}

const seconds = (timeMs: number) => (timeMs / 1000).toFixed(3).padStart(9);

function eventRow(r: LogRow): HTMLTableRowElement {
  return h('tr', { className: `cat-${r.category}`, title: new Date(r.wallTime).toLocaleTimeString() },
    h('td', { className: 'num', text: seconds(r.timeMs) }),
    h('td', { text: r.character }),
    h('td', { text: r.category }),
    h('td', { className: 'wide', text: r.text, title: r.text }));
}

function requestRow(r: RequestRow, selected: boolean): HTMLTableRowElement {
  return h('tr', { 'data-key': r.key, 'aria-selected': selected ? 'true' : 'false' },
    h('td', { className: 'num', text: String(r.id) }),
    h('td', { text: r.character }),
    h('td', { text: r.kind }),
    h('td', { text: r.name, title: r.name }),
    h('td', { className: 'num', text: ms(r.queuedAtMs) }),
    h('td', { className: 'num', text: ms(r.startedAtMs) }),
    h('td', { className: 'num', text: ms(r.endedAtMs) }),
    h('td', { className: `status-${r.status}`, text: r.status }),
    h('td', { text: r.reason }),
    h('td', { className: 'wide', text: r.detail, title: r.detail }));
}

function loadOptions(): NewCharacterOptions {
  const defaults: NewCharacterOptions = { showOnOpen: true, idleOnOpen: true, speechAudioOnOpen: true, idleDelaySeconds: 4 };
  try {
    const stored = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? '{}') as Partial<NewCharacterOptions>;
    return {
      showOnOpen: typeof stored.showOnOpen === 'boolean' ? stored.showOnOpen : defaults.showOnOpen,
      idleOnOpen: typeof stored.idleOnOpen === 'boolean' ? stored.idleOnOpen : defaults.idleOnOpen,
      speechAudioOnOpen: typeof stored.speechAudioOnOpen === 'boolean' ? stored.speechAudioOnOpen : defaults.speechAudioOnOpen,
      idleDelaySeconds: typeof stored.idleDelaySeconds === 'number' && stored.idleDelaySeconds >= 0 && stored.idleDelaySeconds <= 600 ? stored.idleDelaySeconds : defaults.idleDelaySeconds,
    };
  } catch {
    return defaults;
  }
}

function saveOptions(options: NewCharacterOptions): void {
  try {
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Storage may be unavailable (private browsing); the options then last for the session.
  }
}

function loadLayout(): Record<string, unknown> {
  try {
    return JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

function saveLayout(values: Record<string, unknown>): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...loadLayout(), ...values }));
  } catch {
    // See saveOptions.
  }
}
