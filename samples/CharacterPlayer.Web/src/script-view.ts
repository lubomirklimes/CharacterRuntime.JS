import { ScriptLimits, type ScriptDiagnostic } from '@lubomirklimes/character-runtime/script';
import { download, h, pickFile } from './dom.js';
import { EXAMPLE_NAMES, readExample, TEMPLATE } from './script-examples.js';
import type { ScriptBindingRow, ScriptSession } from './script.js';

const TEMPLATE_KEY = '*template';

/** What the Script view tells the player. */
export interface ScriptViewCallbacks {
  /** An action changed the session (Run, End, Stop …): the player refreshes what depends on it (character list, Remove buttons). */
  onChanged?(): void;
}

const seconds = (ms: number) => (ms / 1000).toFixed(3);

/** The status class: the first word, lower case, without the ellipsis ("Paused at line 3" → `status-paused`). */
const statusClass = (status: string) => `chip script-status status-${status.split(' ')[0]!.replace('…', '').toLowerCase()}`;

/**
 * The Script tab: a plain `<textarea>` editor, New ▾ / Open… / Save, Validate / Entry / Run / Pause / Resume / Step / Stop / End, the
 * Bindings, the diagnostics and the script events. Every action is one call of the {@link ScriptSession}; the instance runs inside the
 * player's frame loop. {@link render} rebuilds the view; {@link update} (each live tick) refreshes only the status, time, buttons, info line
 * and events, and never touches the editor's text or caret while the user types.
 */
export class ScriptView {
  private editor: HTMLTextAreaElement | null = null;
  private caret = { line: 1, column: 1 };
  private shownRevision = -1;
  private shownEditorRevision = -1;
  private shownEvents: { first: number; last: number } = { first: 0, last: 0 };
  private refs: {
    entry: HTMLSelectElement; run: HTMLButtonElement; pause: HTMLButtonElement; resume: HTMLButtonElement; step: HTMLButtonElement;
    stop: HTMLButtonElement; end: HTMLButtonElement; status: HTMLElement; time: HTMLElement; caret: HTMLElement; info: HTMLElement;
    bindings: HTMLElement; bindingsCount: HTMLElement; diagnostics: HTMLElement; diagnosticsCount: HTMLElement; events: HTMLElement;
    eventsCount: HTMLElement;
  } | null = null;

  constructor(private readonly container: HTMLElement, private readonly session: ScriptSession, private readonly callbacks: ScriptViewCallbacks = {}) {}

  /** Builds the view (once) and refreshes every part from the session. */
  render(): void {
    if (!this.refs || !this.container.contains(this.refs.run)) this.build();
    this.shownRevision = -1;
    this.update();
  }

  /** Refreshes status, time, caret, buttons, the info line and the events; Entry, Bindings and Diagnostics when the session changed. */
  update(): void {
    const r = this.refs;
    if (!r) return;
    const s = this.session;
    const editor = this.editor!;
    // The editor text is replaced only when the buffer was replaced (New, Open, a package script); edits flow from the editor.
    if (this.shownEditorRevision !== s.revision && editor.value !== s.text) {
      editor.value = s.text;
      this.caret = { line: 1, column: 1 };
    }
    this.shownEditorRevision = s.revision;
    if (this.shownRevision !== s.revision) {
      this.shownRevision = s.revision;
      this.renderEntry();
      this.renderBindings();
      this.renderDiagnostics();
    }
    this.renderButtons();
    const status = s.status;
    r.status.className = statusClass(status);
    r.status.textContent = status;
    r.status.title = s.completion ?? status;
    r.time.textContent = `T ${seconds(s.processedTime)} s`;
    r.caret.textContent = `${this.caret.line}:${this.caret.column}`;
    this.renderInfo();
    this.renderEvents();
  }

  /** Opens a local script file into the buffer (Open… and dropped `.charscript` files). */
  async openFile(file: File): Promise<void> {
    try {
      if (file.size > ScriptLimits.default.maxScriptBytes) throw new Error(`larger than ${ScriptLimits.default.maxScriptBytes} bytes`);
      this.session.loadText(await file.text(), 'file', file.name);
    } catch (error) {
      this.session.setMessage(`Could not open ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.render();
  }

  /** Focuses the editor. */
  focusEditor(): void {
    this.editor?.focus();
  }

  private changed(): void {
    this.update();
    this.callbacks.onChanged?.();
  }

  private build(): void {
    const s = this.session;
    const newSelect = h('select', { id: 'script-new', className: 'script-new', 'aria-label': 'New script', title: 'New: a small template or a bundled example' },
      h('option', { value: '', disabled: true, selected: true, text: 'New ▾' }),
      h('option', { value: TEMPLATE_KEY, text: 'Template' }),
      ...EXAMPLE_NAMES.map((name) => h('option', { value: name, text: name })));
    newSelect.addEventListener('change', () => {
      const name = newSelect.value;
      newSelect.value = '';
      if (name === TEMPLATE_KEY) s.loadText(TEMPLATE, 'new', 'New script');
      else {
        const text = readExample(name);
        if (text === null) return;
        s.loadText(text, 'example', name);
      }
      this.render();
    });
    const entry = h('select', { id: 'script-entry', 'aria-label': 'Entry', title: 'Entry: the Public Sub Run starts' });
    entry.addEventListener('change', () => {
      s.entry = entry.value || null;
      this.update();
    });
    const button = (id: string, label: string, title: string, action: () => void, primary = false) =>
      h('button', { id, type: 'button', className: primary ? 'primary' : null, title, onclick: () => { action(); this.changed(); } }, label);
    const run = button('script-run', 'Run', '', () => s.run(), true);
    const pause = button('script-pause', 'Pause', 'Suspend before the next statement (logical time stops for every character)', () => s.pause());
    const resume = button('script-resume', 'Resume', 'Continue the paused script', () => s.resume());
    const step = button('script-step', 'Step', 'Run one statement (into procedures), then pause again', () => s.step());
    const stop = button('script-stop', 'Stop', 'Cancel the running executions; the instance and its script characters stay', () => s.stop());
    const end = button('script-end', 'End', 'End the instance: cancel everything, unload its script characters, remove its handlers', () => s.end());
    const status = h('span', { id: 'script-status', className: 'chip script-status' });
    const time = h('small', { id: 'script-time', className: 'muted script-time', title: 'Logical time (the script host\'s processed time)' });
    const caret = h('small', { id: 'script-caret', className: 'muted script-caret', title: 'Caret line:column' });
    const bar = h('div', { className: 'panel-bar script-bar' },
      newSelect,
      h('button', { id: 'script-open', type: 'button', title: 'Open a local script (.charscript)', onclick: () => void this.open() }, 'Open…'),
      h('button', {
        id: 'script-save', type: 'button', onclick: () => download(s.fileName, s.text, 'text/plain'),
        onmouseenter: (e: Event) => { (e.currentTarget as HTMLElement).title = `Save the text as ${s.fileName} (a download; a package is never rewritten)`; },
        title: 'Save the text (a download; a package is never rewritten)',
      }, 'Save'),
      h('span', { className: 'sep' }),
      h('button', {
        id: 'script-validate', type: 'button', title: 'Parse and validate the text against the Bindings a Run would use',
        onclick: () => { s.validate(); this.changed(); },
      }, 'Validate'),
      entry, run, pause, resume, step, stop, end,
      h('span', { className: 'sep' }),
      status, time, caret);
    const info = h('div', { id: 'script-info', className: 'script-info' });

    const editor = h('textarea', {
      id: 'script-editor', className: 'script-editor', spellcheck: 'false', wrap: 'off', autocomplete: 'off', autocapitalize: 'off',
      'aria-label': 'Script text',
    });
    editor.value = s.text;
    editor.addEventListener('input', () => {
      s.text = editor.value;
      this.trackCaret();
      this.update();
    });
    for (const type of ['keyup', 'click', 'select', 'focus']) editor.addEventListener(type, () => this.trackCaret());
    this.editor = editor;
    this.shownEditorRevision = s.revision;

    const bindingsCount = h('span', { className: 'count' });
    const diagnosticsCount = h('span', { className: 'count' });
    const eventsCount = h('span', { className: 'count' });
    const bindings = h('div', { id: 'script-bindings', className: 'script-bindings' });
    const diagnostics = h('ul', { id: 'script-diagnostics', className: 'list script-diagnostics' });
    const events = h('div', { id: 'script-events', className: 'script-events', role: 'log' });
    const side = h('div', { className: 'script-side' },
      h('div', { className: 'script-head' }, 'Bindings ', bindingsCount), bindings,
      h('div', { className: 'script-head' }, 'Diagnostics ', diagnosticsCount), diagnostics,
      h('div', { className: 'script-head' }, 'Script events ', eventsCount), events);
    const body = h('div', { className: 'script-body' }, h('div', { className: 'script-main' }, info, editor), side);
    this.container.replaceChildren(bar, body);
    this.container.classList.add('script-panel');
    this.refs = {
      entry, run, pause, resume, step, stop, end, status, time, caret, info, bindings, bindingsCount, diagnostics, diagnosticsCount, events,
      eventsCount,
    };
    this.shownEvents = { first: 0, last: 0 };
  }

  private async open(): Promise<void> {
    const file = await pickFile('.charscript');
    if (file) await this.openFile(file);
  }

  private trackCaret(): void {
    const editor = this.editor;
    if (!editor || !this.refs) return;
    this.caret = this.session.position(editor.selectionStart);
    this.refs.caret.textContent = `${this.caret.line}:${this.caret.column}`;
  }

  private renderButtons(): void {
    const r = this.refs!;
    const s = this.session;
    const alive = s.isAlive;
    const suspended = s.isSuspended;
    r.run.disabled = !s.canRun;
    r.run.title = this.runTitle();
    r.pause.disabled = !alive || suspended;
    r.resume.disabled = !suspended && !s.isPausePending;   // Resume also withdraws a pause that has not taken effect
    r.step.disabled = !suspended;
    r.stop.disabled = !alive || s.isIdle;
    r.end.disabled = !alive;
  }

  private runTitle(): string {
    const s = this.session;
    if (s.canRun) return `Run ${s.entry} in a new instance (ends the current one)`;
    if (!s.isValidated) return 'Validate the current text first';
    if (!s.check!.isValid) return 'The script has errors';
    return s.blockReason ?? 'Select an Entry';
  }

  private renderEntry(): void {
    const r = this.refs!;
    const s = this.session;
    const entries = s.entries;
    if (entries.length === 0) {
      r.entry.replaceChildren(h('option', { value: '', text: 'Entry ▾' }));
      r.entry.disabled = true;
      return;
    }
    r.entry.replaceChildren(...entries.map((name) => h('option', { value: name, text: name })));
    r.entry.value = s.entry !== null && entries.includes(s.entry) ? s.entry : entries[0]!;
    r.entry.disabled = false;
  }

  private renderInfo(): void {
    const s = this.session;
    const parts: HTMLElement[] = [h('span', { title: 'Where the text comes from', text: s.name + (s.isEditedCopy ? ' — edited copy' : '') })];
    if (s.isAlive) {
      const instance = s.instance!;
      const line = !instance.isIdle && !instance.isSuspended ? s.currentLine : null;
      parts.push(h('span', { text: ` · Entry ${s.runEntry ?? ''} (${s.runLabel ?? ''})${line !== null ? ` · line ${line}` : ''}` }));
    }
    if (s.editedSinceRun) parts.push(h('span', { className: 'warn', text: ' · changed — applies to next Run' }));
    const completion = s.completion;
    if (completion !== null) parts.push(h('span', { className: s.execution?.state === 'failed' ? 'bad' : null, text: ` · ${completion}` }));
    const message = s.message ?? (s.isValidated && s.check!.isValid ? s.blockReason : null);
    if (message !== null) parts.push(h('span', { className: 'warn', text: ` · ${message}` }));
    const r = this.refs!;
    const text = parts.map((p) => p.textContent).join('');
    if (r.info.textContent !== text || r.info.childElementCount !== parts.length) r.info.replaceChildren(...parts);
    r.info.title = text;
  }

  private renderBindings(): void {
    const r = this.refs!;
    const s = this.session;
    const rows = s.rows;
    r.bindingsCount.textContent = `(${rows.length})`;
    if (rows.length === 0) {
      r.bindings.replaceChildren(h('div', { className: 'hint', text: 'Validate to list what the script needs.' }));
      return;
    }
    const choices = s.choices;
    const present = new Set(s.missingBindings);
    const tbody = h('tbody', {}, ...rows.map((row) => {
      const missing = present.has(row);
      return h('tr', { title: row.note, className: missing ? 'missing' : null },
        h('td', { className: 'muted', text: row.kindText }),
        h('td', { text: row.name, title: row.name }),
        h('td', { className: 'wide' }, row.selectable ? this.bindingSelect(row, choices, missing) : h('span', { className: 'muted', text: row.note })));
    }));
    r.bindings.replaceChildren(h('table', { className: 'grid' }, tbody));
  }

  private bindingSelect(row: ScriptBindingRow, choices: ScriptSession['choices'], missing: boolean): HTMLSelectElement {
    const select = h('select', {
      'aria-label': `${row.kindText} ${row.name}`,
      title: missing ? `Not bound: choose a loaded character for ${row.kindText} "${row.name}"` : row.note,
    },
    h('option', { value: '', text: '— not bound —' }),
    ...choices.map((c, i) => h('option', { value: String(i), text: c.displayName })));
    const index = choices.findIndex((c) => c.agent === row.agent);
    select.value = index >= 0 ? String(index) : '';
    select.addEventListener('change', () => {
      const chosen = select.value === '' ? null : choices[Number(select.value)]?.agent ?? null;
      this.session.bind(row, chosen);
      this.changed();
    });
    return select;
  }

  private renderDiagnostics(): void {
    const r = this.refs!;
    const list = this.session.diagnostics;
    r.diagnosticsCount.textContent = `(${list.length})`;
    r.diagnostics.replaceChildren(...list.map((d) => h('li', {
      className: `severity-${d.severity}`, title: d.message, tabindex: 0,
      onclick: () => this.show(d),
      // preventDefault: the key would otherwise reach the editor, which has the focus now, and replace the selected range.
      onkeydown: (e: Event) => { if ((e as KeyboardEvent).key === 'Enter') { e.preventDefault(); this.show(d); } },
    }, `${d.span.startLine}:${d.span.startColumn} ${d.isError ? 'error' : 'warning'} `, h('span', { className: 'code', text: d.code }), ` — ${d.message}`)));
  }

  /** Selects a diagnostic's span in the editor and focuses it. */
  private show(diagnostic: ScriptDiagnostic): void {
    const span = this.session.spanOf(diagnostic);
    const editor = this.editor;
    if (!span || !editor) {
      this.update();
      return;
    }
    editor.focus();
    editor.setSelectionRange(span.start, span.end);
    const line = diagnostic.span.startLine;
    const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 16;
    const top = (line - 1) * lineHeight;
    if (top < editor.scrollTop || top > editor.scrollTop + editor.clientHeight - lineHeight) editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
    this.trackCaret();
  }

  /** Newest first; new rows are added at the top and rows the session dropped are removed at the bottom. */
  private renderEvents(): void {
    const r = this.refs!;
    const events = this.session.events;
    r.eventsCount.textContent = `(${events.length})`;
    const first = events[0]?.sequence ?? 0;
    const last = events[events.length - 1]?.sequence ?? 0;
    const shown = this.shownEvents;
    if (first === shown.first && last === shown.last) return;
    const row = (e: (typeof events)[number]) => h('div', { className: `row type-${e.type}` },
      h('span', { className: 'time', text: seconds(e.timeMs) }),
      h('span', { className: 'type', text: e.type }),
      e.line !== null ? h('span', { className: 'line', text: `[${e.line}]` }) : null,
      h('span', { className: 'detail', text: e.detail }));
    if (events.length === 0 || last < shown.last || first > shown.last || shown.last === 0) {
      r.events.replaceChildren(...[...events].reverse().map(row));
    } else {
      const added = events.filter((e) => e.sequence > shown.last).reverse().map(row);
      r.events.prepend(...added);
      while (r.events.childElementCount > events.length) r.events.lastElementChild!.remove();
    }
    this.shownEvents = { first, last };
  }
}
