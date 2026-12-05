import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { readZip } from '../../tools/release/release-assets.mjs';

// The portable CharacterPlayer.Simple distribution (`npm run sample:dist`) as a visitor's browser runs it once extracted: every request
// of the page is answered from the ZIP's own files on a separate origin, nothing from the repository. It uses the distributed Panda Demo
// character. The character file is held back until the test listens to the runtime's events, so the greeting is observed from the start.
// The classic-script README snippet is checked with the same character: Panda's Showing animation is Greet, so it must greet once.
const version = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
const ORIGIN = 'http://simple-sample.test/';
const TYPES: Record<string, string> = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.md': 'text/markdown', '.acs': 'application/octet-stream', '': 'text/plain' };
/** The page's top-level `const host` (a global binding of the page, not a property of `window`). */
declare const host: any;

function extracted(): Map<string, Uint8Array> {
  const entries = readZip(readFileSync(`artifacts/sample/CharacterPlayer.Simple-${version}.zip`));
  return new Map([...entries].map(([name, bytes]) => [name.replace(/^CharacterPlayer\.Simple\//, ''), bytes]));
}

/** Serves `files` on ORIGIN; the character file waits for the returned release(). Collects console problems and request URLs. */
async function serve(page: Page, files: Map<string, Uint8Array>) {
  const problems: string[] = [], requested: string[] = [];
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && !m.text().includes('willReadFrequently') && problems.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requested.push(r.url()));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (!url.startsWith(ORIGIN)) return route.abort();
    const name = new URL(url).pathname.slice(1) || 'index.html';
    const body = files.get(name);
    if (!body) return route.fulfill({ status: 404, body: '' });
    if (name.endsWith('.acs')) await released;
    return route.fulfill({ contentType: TYPES[extname(name)] ?? 'application/octet-stream', body: Buffer.from(body) });
  });
  await page.setViewportSize({ width: 1200, height: 800 });
  return { problems, requested, release };
}

/** Waits for the page's host, records every animation start, then lets the character load. */
async function listen(page: Page, release: () => void): Promise<void> {
  await page.waitForFunction(() => typeof host === 'object');
  await page.evaluate(() => {
    const w = window as any;
    w.started = [];
    host.onEvents((events: any[]) => { for (const e of events) if (e.type === 'animation-started') w.started.push(e.animationName); });
  });
  release();
  await page.waitForFunction(() => host.agents.length === 1 && host.agents[0].visibility === 'visible', null, { timeout: 30_000 });
}

test('the extracted distribution shows Panda in the corner, greets once, idles and reacts to clicks', async ({ page }) => {
  const files = extracted();
  expect([...files.keys()].sort()).toEqual(['CHARACTER.md', 'LICENSE', 'PandaDemo.acs', 'README.md', 'character-runtime.min.js', 'index.html', 'main.js', 'styles.css']);
  const { problems, requested, release } = await serve(page, files);
  await page.goto(ORIGIN);
  await expect(page.locator('h1')).toHaveText('Welcome to our website');
  await listen(page, release);

  const at = await page.evaluate(() => {
    const canvas: HTMLCanvasElement = host.canvasOf(host.agents[0]);
    const r = canvas.getBoundingClientRect();
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let transparent = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] === 0) transparent++;
    return { left: r.left, top: r.top, size: [r.width, r.height], inset: [innerWidth - r.right, innerHeight - r.bottom], corner: data[3], transparent, background: getComputedStyle(canvas).backgroundColor };
  });
  expect(at).toMatchObject({ size: [256, 256], inset: [24, 24], corner: 0, background: 'rgba(0, 0, 0, 0)' });
  expect(at.transparent).toBeGreaterThan(0);

  // Showing is Panda's Greet: exactly one greeting, then the idle animations of IdlingLevel1.
  await page.waitForFunction(() => (window as any).started.some((n: string) => n === 'Idle' || n === 'Blink'), null, { timeout: 30_000 });
  const started: string[] = await page.evaluate(() => (window as any).started);
  expect(started.filter((n) => n === 'Greet')).toEqual(['Greet']);
  expect(started[0]).toBe('Greet');

  // Five quick clicks on the panda: one Happy, nothing queued.
  const point = await page.evaluate(() => {
    const renderer = host.rendererOf(host.agents[0]);
    for (let y = 128; y < 256; y += 4) for (let x = 128; x < 256; x += 4) if (renderer.hitTest(x, y)) return { x, y };
    return null;
  });
  expect(point).not.toBeNull();
  await page.evaluate(() => ((window as any).started = []));
  for (let i = 0; i < 5; i++) await page.mouse.click(at.left + point!.x, at.top + point!.y);
  expect(await page.evaluate(() => ({ active: host.agents[0].activeRequest?.name, queued: host.agents[0].queuedRequests.length }))).toEqual({ active: 'Happy', queued: 0 });
  await page.waitForFunction(() => (window as any).started.includes('Happy'), null, { timeout: 10_000 });

  expect(requested.map((u) => u.slice(ORIGIN.length)).sort()).toEqual(['', 'PandaDemo.acs', 'character-runtime.min.js', 'main.js', 'styles.css']);
  expect(problems).toEqual([]);
});

test('the README classic-script snippet greets Panda once', async ({ page }) => {
  const readme = readFileSync('samples/CharacterPlayer.Simple/README.md', 'utf8');
  const snippet = [...readme.matchAll(/```html\n([\s\S]*?)```/g)][0]![1]!;
  const files = extracted();
  files.set('index.html', Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body>${snippet}</body></html>`));
  const { problems, release } = await serve(page, files);
  await page.goto(ORIGIN);
  await listen(page, release);
  await page.waitForFunction(() => host.agents[0].activeRequest === null && host.agents[0].queuedRequests.length === 0, null, { timeout: 30_000 });
  expect(await page.evaluate(() => (window as any).started.filter((n: string) => n === 'Greet'))).toEqual(['Greet']);
  expect(problems).toEqual([]);
});
