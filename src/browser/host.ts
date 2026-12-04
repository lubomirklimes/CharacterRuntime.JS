import type { AgentOptions, CharacterAgent } from '../core/agent.js';
import type { BalloonState } from '../core/balloon.js';
import type { Clock } from '../core/clock.js';
import type { AgentEvent } from '../core/events.js';
import { AgentHost } from '../core/host.js';
import { CharacterSource, type CharacterInput } from '../core/source.js';
import { AnimationFrameClock } from './animation-frame-clock.js';
import { CanvasRenderer } from './canvas-renderer.js';
import { WebAudioEngine } from './web-audio.js';
import { WebSpeechProvider } from './web-speech.js';

/** A pointer event on a hosted character. */
export interface CharacterPointerEvent {
  readonly agent: CharacterAgent;
  readonly type: 'pointerdown' | 'pointerup' | 'pointermove' | 'click' | 'dblclick' | 'contextmenu';
  /** Position in character pixels (top-left of the frame is 0, 0). */
  readonly x: number;
  readonly y: number;
  /** True when the character's presented frame is opaque at that point. */
  readonly opaque: boolean;
  readonly originalEvent: MouseEvent;
}

/** Options of a {@link BrowserCharacterHost}. */
export interface BrowserHostOptions {
  /** The clock of every agent (default: an {@link AnimationFrameClock}). */
  readonly clock?: Clock;
  /** Sound output (default: a new {@link WebAudioEngine}; false: effects are timed but silent). */
  readonly audio?: WebAudioEngine | false;
  /** Speech (default: a new {@link WebSpeechProvider} when the browser has speech synthesis; false: none). */
  readonly speech?: WebSpeechProvider | false;
  /** Draw word balloons as HTML elements (default true). */
  readonly balloons?: boolean;
  /** Device pixels per CSS pixel (default `devicePixelRatio`). */
  readonly pixelRatio?: number;
  /** Smooth scaling (default false). */
  readonly smoothing?: boolean;
  /** Start the animation-frame loop at once (default true). */
  readonly autoStart?: boolean;
}

const POINTER_TYPES = ['pointerdown', 'pointerup', 'pointermove', 'click', 'dblclick', 'contextmenu'] as const;

interface View {
  readonly agent: CharacterAgent;
  readonly element: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly renderer: CanvasRenderer;
  readonly balloon: HTMLDivElement | null;
  readonly listeners: [string, EventListener][];
  placed: string;
  balloonShown: string;
}

const colorRef = (c: number) => `rgb(${c & 0xff}, ${(c >>> 8) & 0xff}, ${(c >>> 16) & 0xff})`;

/**
 * Embeds animated characters in a web page: one canvas per agent inside `container` (which becomes a positioning context), Web Audio
 * effects and speech output, Web Speech synthesis, HTML word balloons, pointer events and disposal. Logical time comes from the clock;
 * `requestAnimationFrame` only samples it, so behavior does not depend on the display refresh rate, and unchanged frames are not redrawn.
 */
export class BrowserCharacterHost {
  readonly host: AgentHost;
  readonly audio: WebAudioEngine | null;
  readonly speech: WebSpeechProvider | null;
  private readonly views = new Map<CharacterAgent, View>();
  private readonly pointerListeners = new Set<(event: CharacterPointerEvent) => void>();
  private readonly eventListeners = new Set<(events: readonly AgentEvent[]) => void>();
  private readonly ownsAudio: boolean;
  private readonly ownsSpeech: boolean;
  private readonly frames: AnimationFrameClock;
  private stopFrames: (() => void) | null = null;
  private disposed = false;

  constructor(readonly container: HTMLElement, private readonly options: BrowserHostOptions = {}) {
    this.frames = options.clock instanceof AnimationFrameClock ? options.clock : new AnimationFrameClock();
    this.host = new AgentHost(options.clock ?? this.frames);
    this.ownsAudio = options.audio === undefined;
    this.audio = options.audio === false ? null : options.audio ?? (WebAudioEngine.supported ? new WebAudioEngine() : null);
    this.ownsSpeech = options.speech === undefined;
    this.speech = options.speech === false ? null : options.speech ?? (typeof speechSynthesis !== 'undefined' ? new WebSpeechProvider() : null);
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    if (options.autoStart ?? true) this.start();
  }

  get agents(): readonly CharacterAgent[] {
    return this.host.agents;
  }

  /** Loads a character (URL, File/Blob, ArrayBuffer or typed array) and hosts an agent for it. */
  async load(input: CharacterInput, options: Omit<AgentOptions, 'clock'> = {}): Promise<CharacterAgent> {
    return this.add(await CharacterSource.load(input), options);
  }

  /** Hosts an agent for an opened source (several agents may share one source). */
  add(source: CharacterSource, options: Omit<AgentOptions, 'clock'> = {}): CharacterAgent {
    if (this.disposed) throw new Error('The host has been disposed.');
    const audio = this.audio;
    const agent = this.host.create(source, {
      ...(audio ? { audio: () => audio.createOutput(), speechAudio: () => audio.createOutput() } : {}),
      ...(this.speech?.available ? { speech: this.speech } : {}),
      ...options,
    });
    this.present(this.createView(agent));
    return agent;
  }

  /**
   * Presents an agent that is already on this host's {@link AgentHost} but was not created through {@link add} — for example a character
   * a `ScriptHost` loaded with `LoadCharacter` (reported by its `onCharacterLoaded`). The agent gets a canvas, a balloon and pointer events
   * like any other; {@link remove} takes them away again (also after the agent was already unloaded from the agent host). Attaching an agent
   * twice is harmless.
   * @throws Error when the host is disposed or the agent is not on this host's agent host.
   */
  attach(agent: CharacterAgent): CharacterAgent {
    if (this.disposed) throw new Error('The host has been disposed.');
    if (!this.host.agents.includes(agent)) throw new Error('The agent is not on this host\'s agent host.');
    if (!this.views.has(agent)) this.present(this.createView(agent));
    return agent;
  }

  private createView(agent: CharacterAgent): View {
    const element = document.createElement('div');
    element.style.cssText = 'position:absolute;left:0;top:0;will-change:transform;line-height:0;';
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;touch-action:none;';
    element.appendChild(canvas);
    let balloon: HTMLDivElement | null = null;
    if (this.options.balloons ?? true) {
      balloon = document.createElement('div');
      balloon.setAttribute('role', 'status');
      balloon.style.cssText = 'position:absolute;display:none;box-sizing:border-box;padding:6px 9px;border:1px solid;border-radius:8px;white-space:pre;line-height:1.25;pointer-events:none;';
      this.container.appendChild(balloon);
    }
    this.container.appendChild(element);
    const renderer = new CanvasRenderer(agent, canvas, { ...(this.options.pixelRatio ? { pixelRatio: this.options.pixelRatio } : {}), smoothing: this.options.smoothing ?? false });
    const listeners: [string, EventListener][] = POINTER_TYPES.map((type) => [type, (event: Event) => this.pointer(agent, renderer, type, event as MouseEvent)]);
    for (const [type, listener] of listeners) canvas.addEventListener(type, listener);
    const view: View = { agent, element, canvas, renderer, balloon, listeners, placed: '', balloonShown: '' };
    this.views.set(agent, view);
    return view;
  }

  private pointer(agent: CharacterAgent, renderer: CanvasRenderer, type: CharacterPointerEvent['type'], event: MouseEvent): void {
    const rect = renderer.canvas.getBoundingClientRect();
    const scale = agent.scale;
    const cssX = event.clientX - rect.left, cssY = event.clientY - rect.top;
    const e: CharacterPointerEvent = { agent, type, x: cssX / scale, y: cssY / scale, opaque: renderer.hitTest(cssX, cssY), originalEvent: event };
    for (const listener of [...this.pointerListeners]) listener(e);
  }

  /** Subscribes to pointer events on the hosted characters. Returns the unsubscribe function. */
  onPointer(listener: (event: CharacterPointerEvent) => void): () => void {
    this.pointerListeners.add(listener);
    return () => this.pointerListeners.delete(listener);
  }

  /** Subscribes to the events of every advance (all agents, in host order). Returns the unsubscribe function. */
  onEvents(listener: (events: readonly AgentEvent[]) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** The canvas of an agent (for example to style it), or null. */
  canvasOf(agent: CharacterAgent): HTMLCanvasElement | null {
    return this.views.get(agent)?.canvas ?? null;
  }

  /** The renderer of an agent (diagnostics), or null. */
  rendererOf(agent: CharacterAgent): CanvasRenderer | null {
    return this.views.get(agent)?.renderer ?? null;
  }

  /** Starts the animation-frame loop. */
  start(): void {
    if (this.disposed || this.stopFrames) return;
    this.stopFrames = this.frames.onFrame(() => this.tick());
  }

  /** Stops the animation-frame loop (logical time continues with the clock; the next tick catches up). */
  stop(): void {
    this.stopFrames?.();
    this.stopFrames = null;
  }

  /** Advances every agent to the clock's time and presents them (the loop calls this once per animation frame). */
  tick(): readonly AgentEvent[] {
    if (this.disposed) return [];
    const events = this.host.advance();
    if (this.speech) this.speech.process(events);
    for (const view of this.views.values()) this.present(view);
    if (events.length > 0) for (const listener of [...this.eventListeners]) listener(events);
    return events;
  }

  private present(view: View): void {
    const frame = view.agent.currentFrame;
    view.renderer.render();
    const placed = `${frame.position.x},${frame.position.y},${frame.visible}`;
    if (placed !== view.placed) {
      view.placed = placed;
      view.element.style.transform = `translate(${frame.position.x}px, ${frame.position.y}px)`;
      view.element.style.display = frame.visible ? 'block' : 'none';
    }
    if (view.balloon) this.presentBalloon(view, view.agent.balloon);
  }

  private presentBalloon(view: View, state: BalloonState): void {
    const element = view.balloon!;
    const key = state.visible ? `${state.requestId}|${state.visibleLines.join('\n')}|${state.anchor.x},${state.anchor.y}` : '';
    if (key === view.balloonShown) return;
    view.balloonShown = key;
    if (!state.visible) {
      element.style.display = 'none';
      return;
    }
    const s = state.style;
    element.textContent = state.visibleLines.join('\n');
    element.style.color = colorRef(s.foreColor);
    element.style.background = colorRef(s.backColor);
    element.style.borderColor = colorRef(s.borderColor);
    element.style.fontFamily = `"${s.fontName}", sans-serif`;
    element.style.fontSize = `${Math.abs(s.fontHeight)}px`;
    element.style.fontWeight = String(s.fontWeight);
    element.style.borderRadius = state.kind === 'thought' ? '16px' : '8px';
    element.style.display = 'block';
    // Above the character, centred on the anchor, kept inside the container horizontally; below it when there is no room.
    const width = element.offsetWidth, height = element.offsetHeight;
    const left = Math.min(Math.max(0, state.anchor.x - width / 2), Math.max(0, this.container.clientWidth - width));
    const above = state.anchor.y - height - 8;
    const frame = view.agent.currentFrame;
    const top = above >= 0 ? above : state.anchor.y + frame.height * frame.scale + 8;
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }

  /** Removes and disposes one agent: its canvas, balloon, listeners and resources. */
  remove(agent: CharacterAgent): boolean {
    const view = this.views.get(agent);
    if (!view) return false;
    this.views.delete(agent);
    this.speech?.cancelAgent(agent.id);
    for (const [type, listener] of view.listeners) view.canvas.removeEventListener(type, listener);
    view.renderer.dispose();
    view.element.remove();
    view.balloon?.remove();
    this.host.unload(agent);
    return true;
  }

  /** Stops the loop and disposes every agent, the audio engine and the speech provider the host created. */
  dispose(): void {
    if (this.disposed) return;
    this.stop();
    for (const agent of [...this.views.keys()]) this.remove(agent);
    this.host.dispose();
    this.disposed = true;
    this.pointerListeners.clear();
    this.eventListeners.clear();
    if (this.ownsAudio) this.audio?.dispose();
    if (this.ownsSpeech) this.speech?.dispose();
  }
}

