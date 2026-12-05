import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { BROWSER_NAME, browserArchive, readZip } from '../../tools/release/release-assets.mjs';
import { simpleCharacter } from '../helpers/simple-character.js';

// The release's CharacterRuntime.Browser-<version>.zip (packed from `npm run bundle` output) as a visitor's browser uses it once
// extracted: both README examples verbatim, each on a page next to the distributed bundles, served from the archive's own files on a
// separate origin with a small synthetic character as `character.acs`. Nothing comes from the repository or another host.
const version = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
const ORIGIN = 'http://browser-distribution.test/';
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.acs': 'application/octet-stream' };

function extracted(): Map<string, Uint8Array> {
  const entries = readZip(browserArchive(process.cwd(), version));
  return new Map([...entries].map(([name, bytes]) => [name.slice(BROWSER_NAME.length + 1), bytes]));
}

const files = extracted();
const readme = Buffer.from(files.get('README.md')!).toString('utf8');
const snippets = [...readme.matchAll(/```html\n([\s\S]*?)```/g)].map((m) => m[1]!);

async function serve(page: Page, content: Map<string, Uint8Array>) {
  const problems: string[] = [], requested: string[] = [];
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && !m.text().includes('willReadFrequently') && problems.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', (r) => requested.push(r.url()));
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (!url.startsWith(ORIGIN)) return route.abort();
    const body = content.get(new URL(url).pathname.slice(1));
    return body ? route.fulfill({ contentType: TYPES[extname(url)] ?? 'application/octet-stream', body: Buffer.from(body) }) : route.fulfill({ status: 404, body: '' });
  });
  await page.setViewportSize({ width: 1000, height: 700 });
  return { problems, requested };
}

test('the browser distribution has exactly the bundles, LICENSE and a README with a classic-script and an ES module example', () => {
  expect([...files.keys()]).toEqual(['LICENSE', 'README.md', 'character-runtime.js', 'character-runtime.min.js', 'character-runtime.esm.js', 'character-runtime.esm.min.js']);
  expect(readme).toContain(`CharacterRuntime.JS ${version}`);
  expect(snippets).toHaveLength(2);
  expect(snippets[0]).toContain('<script src="character-runtime.min.js"></script>');
  expect(snippets[1]).toContain("import { BrowserCharacterHost } from './character-runtime.esm.min.js';");
});

// The repository README's example is the browser distribution's classic-script example.
const repositoryExample = [...readFileSync('README.md', 'utf8').matchAll(/```html\n([\s\S]*?)```/g)].map((m) => m[1]!);
test('the repository README shows the classic-script example of the browser distribution', () => {
  expect(repositoryExample).toEqual([snippets[0]]);
});

for (const [index, name, bundle] of [[0, 'classic script', 'character-runtime.min.js'], [1, 'ES module', 'character-runtime.esm.min.js']] as const) {
  test(`the README ${name} example runs with the distributed ${bundle}`, async ({ page }) => {
    const content = new Map(files);
    content.set('character.acs', simpleCharacter());
    content.set('index.html', Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body>${snippets[index]}</body></html>`));
    const { problems, requested } = await serve(page, content);
    await page.goto(ORIGIN + 'index.html');
    await page.waitForFunction(() => (document.querySelector('#character canvas')?.getBoundingClientRect().width ?? 0) > 0);
    const at = await page.evaluate(() => {
      const r = document.querySelector('#character canvas')!.getBoundingClientRect();
      return { left: r.left, top: r.top, size: [r.width, r.height], inset: [innerWidth - r.right, innerHeight - r.bottom] };
    });
    expect(at).toMatchObject({ size: [32, 32], inset: [24, 24] });
    const opaque = () => page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('#character canvas')!;
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let n = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) n++;
      return n / (canvas.width * canvas.height);
    });
    // Shown: the synthetic character's opaque square on a transparent canvas; a click on it plays Happy (opaque everywhere).
    await expect.poll(opaque).toBe(0.25);
    await page.mouse.click(at.left + 16, at.top + 16);
    await expect.poll(opaque, { timeout: 10_000 }).toBe(1);
    expect(await page.evaluate(() => typeof (window as any).CharacterRuntime)).toBe(index === 0 ? 'object' : 'undefined');
    expect(requested.filter((u) => !u.startsWith('data:')).map((u) => u.replace(ORIGIN, '')).sort()).toEqual(['character.acs', bundle, 'index.html'].sort());
    expect(problems).toEqual([]);
  });
}
