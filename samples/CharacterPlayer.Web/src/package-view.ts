import type { LocalizedText, PackValidationLevel } from '@lubomirklimes/character-runtime/pack';
import { h, setOptions } from './dom.js';
import { VALIDATION_LEVELS, type PackageSession } from './package.js';

/** What the Package view asks the player to do. After each, the player updates its state and calls {@link PackageView.render}. */
export interface PackageViewCallbacks {
  /** Load character `id` of the package into the player. */
  onLoadCharacter(id: string): void;
  /** Open script `id` (the variant for the Resource language) in the Script panel. */
  onOpenScript(id: string): void;
  /** Close the package. */
  onClose(): void;
  /** The Resource language changed (`session.language` is already set; the view has re-rendered). */
  onLanguageChanged(): void;
}

const LEVEL_LABELS: Record<PackValidationLevel, string> = { structure: 'Structure', content: 'Content', deep: 'Deep' };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusClass(status: string): string {
  if (status.startsWith('Valid,')) return 'chip off';
  if (status.startsWith('Valid')) return 'chip on';
  if (status === 'Refused' || status.startsWith('Invalid')) return 'chip bad';
  return 'chip';
}

/** The Package tab: manifest summary, Characters (Load), Scripts (Open), Resources, validation and diagnostics. Everything shown comes
 * from the SDK through the {@link PackageSession}. */
export class PackageView {
  /** The validation level the Validate button uses. */
  level: PackValidationLevel = 'deep';

  constructor(
    private readonly container: HTMLElement,
    private readonly session: PackageSession,
    private readonly callbacks: PackageViewCallbacks,
  ) {}

  /** Rebuilds the view from the session. */
  render(): void {
    const s = this.session;
    const opened = s.opened;
    if (!opened) {
      this.container.replaceChildren(h('div', { className: 'hint package-empty', id: 'package-empty', text: 'No package. Open a .charpack with Open… or drop it on the page.' }));
      return;
    }
    const body = h('div', { className: 'package-body' });
    const pack = s.pack;
    if (pack) body.append(this.summary(), this.lists());
    body.append(this.diagnostics());
    this.container.replaceChildren(this.bar(), body);
  }

  private bar(): HTMLElement {
    const s = this.session;
    const pack = s.pack;
    const level = h('select', { id: 'package-level', 'aria-label': 'Validation level', title: 'Validation level (Deep also checks the scripts with CharacterScript)' });
    setOptions(level, VALIDATION_LEVELS.map((l) => [l, LEVEL_LABELS[l]] as const), this.level);
    level.addEventListener('change', () => { this.level = level.value as PackValidationLevel; });
    const validate = h('button', {
      id: 'package-validate', type: 'button', disabled: !pack, title: 'Validate the package at the selected level',
      onclick: () => { s.validate(this.level); this.render(); },
    }, 'Validate');
    const language = h('select', { id: 'package-language', 'aria-label': 'Resource language', disabled: !pack });
    setOptions(language, [['', 'Package default'], ...(pack?.manifest.languages ?? []).map((l) => [l, l] as const)], s.language ?? '');
    language.addEventListener('change', () => {
      s.language = language.value === '' ? null : language.value;
      this.render();
      this.callbacks.onLanguageChanged();
    });
    const status = s.status;
    return h('div', { className: 'panel-bar' },
      h('strong', { id: 'package-name', className: 'package-name', title: `${s.fileName ?? ''} · ${formatBytes(s.bytes)}`, text: s.name }),
      h('span', { id: 'package-status', className: statusClass(status), title: 'Open checks the structure; Validate checks more on request', text: status }),
      h('span', { className: 'sep' }),
      level, validate,
      h('span', { className: 'sep' }),
      h('label', { className: 'inline', title: 'Resource language: which variant of localized scripts, resources and texts is used (the SDK selects the fallback)' }, 'Resource language', language),
      h('span', { className: 'grow' }),
      h('button', {
        id: 'package-close', type: 'button', title: 'Close the package (loaded characters stay; a script running from it is ended)',
        onclick: () => this.callbacks.onClose(),
      }, 'Close'));
  }

  private text(value: LocalizedText | null): string {
    return value?.resolve(this.session.languages ?? undefined) ?? '';
  }

  private summary(): HTMLElement {
    const m = this.session.pack!.manifest;
    const items: [string, string][] = [
      ['Id', m.id],
      ['Version', m.version],
      ['Format version', `${m.formatVersion.major}.${m.formatVersion.minor}`],
    ];
    if (m.description) items.push(['Description', this.text(m.description)]);
    items.push(['Languages', m.languages.join(', ')]);
    return h('dl', { className: 'props package-summary', id: 'package-summary' },
      ...items.flatMap(([term, value]) => [h('dt', { text: term, title: term === 'Version' ? 'Content version of the package' : null }), h('dd', { text: value })]));
  }

  private section(id: string, title: string, count: number, head: readonly string[], rows: HTMLTableRowElement[]): HTMLElement {
    const table = h('table', { className: 'grid' },
      h('thead', {}, h('tr', {}, ...head.map((label) => h('th', { text: label })))),
      h('tbody', {}, ...(rows.length > 0 ? rows : [h('tr', {}, h('td', { className: 'muted', colspan: head.length, text: 'None' }))])));
    return h('div', { className: 'package-list', id },
      h('div', { className: 'subhead' }, title, ' ', h('span', { className: 'count', text: `(${count})` })), table);
  }

  private lists(): HTMLElement {
    const pack = this.session.pack!;
    const characters = pack.characters.map((c) => h('tr', {},
      h('td', { text: c.id, title: c.id }),
      h('td', { className: 'wide', text: this.text(c.name), title: this.text(c.name) }),
      h('td', { className: 'actions' }, h('button', {
        type: 'button', 'data-load-character': c.id, title: 'Load this character into the player',
        onclick: () => this.callbacks.onLoadCharacter(c.id),
      }, 'Load'))));
    const scripts = pack.scripts.map((sc) => h('tr', {},
      h('td', { text: sc.id, title: sc.id }),
      h('td', { className: 'wide', text: this.text(sc.title), title: this.text(sc.title) }),
      h('td', { className: 'muted', text: sc.language ?? 'neutral' }),
      h('td', { className: 'muted', title: 'Entries', text: sc.entries.join(', ') }),
      h('td', { className: 'actions' }, h('button', {
        type: 'button', 'data-open-script': sc.id, title: 'Open the variant for the Resource language in the Script panel (the package is not changed)',
        onclick: () => this.callbacks.onOpenScript(sc.id),
      }, 'Open'))));
    const resources = pack.resources.map((r) => h('tr', {},
      h('td', { className: 'wide', text: r.id, title: r.id }),
      h('td', { className: 'muted', text: r.type }),
      h('td', { className: 'muted', text: r.language ?? 'neutral' })));
    return h('div', { className: 'package-lists' },
      this.section('package-characters', 'Characters', pack.characters.length, ['Id', 'Name', ''], characters),
      this.section('package-scripts', 'Scripts', pack.scripts.length, ['Id', 'Title', 'Language', 'Entries', ''], scripts),
      this.section('package-resources', 'Resources', pack.resources.length, ['Id', 'Type', 'Language'], resources));
  }

  private diagnostics(): HTMLElement {
    const rows = this.session.diagnostics;
    const truncation = this.session.truncation;
    const items = rows.map((r) => {
      const d = r.diagnostic;
      const where = [d.path, r.position].filter((x) => x !== '').join(' ');
      return h('li', { className: `severity-${d.severity}`, title: d.detail ?? null },
        h('span', { className: 'muted', text: `${r.source} · ` }),
        h('span', { className: 'code', text: `${d.code} (${d.severity})` }),
        where ? ` ${where}` : '', ` — ${d.message}`);
    });
    if (rows.length === 0) items.push(h('li', { className: 'empty', text: 'No diagnostics.' }));
    if (truncation) items.push(h('li', { className: 'empty', text: `${truncation.total} diagnostics in all; the first ${truncation.shown} are shown.` }));
    return h('div', { className: 'package-list' },
      h('div', { className: 'subhead' }, 'Diagnostics ', h('span', { className: 'count', text: `(${rows.length})` })),
      h('ul', { className: 'list package-diagnostics', id: 'package-diagnostics' }, ...items));
  }
}
