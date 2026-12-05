import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { simpleCharacter } from '../helpers/simple-character.js';

// The standalone bundles as a visitor's browser runs them, from the static build output (`npm run bundle`): the CharacterPlayer.Simple
// sample (classic script tag) and both integration snippets of its README (classic script and ES module), verbatim. Every `.acs` request
// is answered with a small synthetic character, so the tests do not depend on the sample's demo character.
const SAMPLE = '/samples/CharacterPlayer.Simple/';
/** The page's top-level `const host` (a global binding of the page, not a property of `window`). */
declare const host: any;

async function prepare(page: Page): Promise<{ problems: string[]; requested: string[] }> {
  const problems: string[] = [], requested: string[] = [];
  // Chrome's hint about repeated getImageData calls comes from the tests' own pixel reads, not from the page.
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && !m.text().includes('willReadFrequently') && problems.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requested.push(new URL(r.url()).pathname));
  const bytes = Buffer.from(simpleCharacter());
  await page.route('**/*.acs', (route) => route.fulfill({ contentType: 'application/octet-stream', body: bytes }));
  await page.setViewportSize({ width: 1000, height: 700 });
  return { problems, requested };
}

/** Where the character's canvas is, relative to the bottom-right corner of the viewport, and whether it has transparent pixels. */
async function layout(page: Page) {
  return page.evaluate(() => {
    const agent = host.agents[0], canvas: HTMLCanvasElement = host.canvasOf(agent);
    const r = canvas.getBoundingClientRect();
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let transparent = 0, opaque = 0;
    for (let i = 3; i < data.length; i += 4) data[i] === 0 ? transparent++ : opaque++;
    return { left: r.left, top: r.top, size: [r.width, r.height], inset: [innerWidth - r.right, innerHeight - r.bottom], transparent, opaque, background: getComputedStyle(canvas).backgroundColor };
  });
}

test('the simple sample embeds, greets, idles and reacts to clicks without piling up requests', async ({ page }) => {
  const { problems, requested } = await prepare(page);
  await page.goto(SAMPLE + 'index.html');
  await expect(page.locator('h1')).toHaveText('Welcome to our website');
  await page.waitForFunction(() => typeof (window as any).CharacterRuntime === 'object' && typeof host === 'object' && host.agents.length === 1);
  await page.evaluate(() => {
    const w = window as any;
    w.started = [];
    host.agents[0].on((e: any) => e.type === 'animation-started' && w.started.push(e.animationName));
  });
  await page.waitForFunction(() => host.agents[0].visibility === 'visible');

  // Bottom-right corner, at the sample's scale, transparent around the opaque square.
  const at = await layout(page);
  expect(at).toMatchObject({ size: [32, 32], inset: [24, 24], background: 'rgba(0, 0, 0, 0)' });
  expect(at.transparent).toBeGreaterThan(0);
  expect(at.opaque).toBeGreaterThan(0);

  // The greeting after showing (the synthetic Showing animation is not Greet), then the runtime's own idle animation.
  await page.waitForFunction(() => (window as any).started.includes('Idle'), null, { timeout: 30_000 });
  const started: string[] = await page.evaluate(() => (window as any).started);
  expect(started).toContain('Greet');
  expect(started.indexOf('Greet')).toBeLessThan(started.indexOf('Idle'));

  // A click on a transparent pixel does nothing; five quick clicks on the character start one Happy and queue nothing.
  await page.waitForFunction(() => host.agents[0].activeRequest === null);
  await page.evaluate(() => ((window as any).started = []));
  await page.mouse.click(at.left + 2, at.top + 2);
  for (let i = 0; i < 5; i++) await page.mouse.click(at.left + 16, at.top + 16);
  expect(await page.evaluate(() => ({ active: host.agents[0].activeRequest?.name ?? null, queued: host.agents[0].queuedRequests.map((r: any) => r.name) })))
    .toEqual({ active: 'Happy', queued: [] });
  await page.waitForFunction(() => host.agents[0].activeRequest === null);
  expect(await page.evaluate(() => (window as any).started)).toEqual(['Happy']);

  // Only static files: the page, its stylesheet and script, the built bundle and the character.
  expect(requested.filter((p) => p.endsWith('.js') || p.endsWith('.css') || p.endsWith('.acs') || p.endsWith('.html')).sort())
    .toEqual(['/artifacts/standalone/character-runtime.min.js', `${SAMPLE}PandaDemo.acs`, `${SAMPLE}index.html`, `${SAMPLE}main.js`, `${SAMPLE}styles.css`]);
  expect(problems).toEqual([]);
});

// The README's integration snippets, verbatim, with the bundle path pointing to the build output.
const readme = readFileSync('samples/CharacterPlayer.Simple/README.md', 'utf8');
const snippets = [...readme.matchAll(/```html\n([\s\S]*?)```/g)].map((m) => m[1]!);
test('the README has a classic-script and an ES module snippet', () => {
  expect(snippets).toHaveLength(2);
  expect(snippets[0]).toContain('<script src="character-runtime.min.js"></script>');
  expect(snippets[1]).toContain("import { BrowserCharacterHost } from './character-runtime.esm.min.js';");
});

for (const [index, name] of [[0, 'classic script'], [1, 'ES module']] as const) {
  test(`the README ${name} snippet shows the character and plays Happy on a click`, async ({ page }) => {
    const { problems } = await prepare(page);
    const body = snippets[index]!.replace(/(["'])(?:\.\/)?(character-runtime[\w.]*\.js)\1/, '$1/artifacts/standalone/$2$1');
    const url = `${SAMPLE}readme-snippet-${index}.html`;
    await page.route('**' + url, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body>${body}</body></html>` }));
    await page.goto(url);
    // The ES module snippet's `host` is module-scoped: the test reaches it through the canvas the host created.
    await page.waitForFunction(() => (document.querySelector('#character canvas')?.getBoundingClientRect().width ?? 0) > 0);
    const at = await page.evaluate(() => {
      const r = document.querySelector('#character canvas')!.getBoundingClientRect();
      return { left: r.left, top: r.top, size: [r.width, r.height], inset: [innerWidth - r.right, innerHeight - r.bottom] };
    });
    expect(at).toMatchObject({ size: [32, 32], inset: [24, 24] });
    // Shown: the opaque square; after a click on it, Happy (the synthetic Happy frame is opaque everywhere).
    const opaque = () => page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('#character canvas')!;
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let n = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) n++;
      return n / (canvas.width * canvas.height);
    });
    await expect.poll(opaque).toBe(0.25);
    await page.mouse.click(at.left + 16, at.top + 16);
    await expect.poll(opaque, { timeout: 10_000 }).toBe(1);
    if (index === 1) expect(await page.evaluate(() => typeof (window as any).CharacterRuntime)).toBe('undefined');
    expect(problems).toEqual([]);
  });
}
