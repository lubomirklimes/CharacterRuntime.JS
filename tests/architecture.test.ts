import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(join(src, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
}

// Source text without comments and string literals (module paths and messages are not code).
const code = (file: string) => readFileSync(join(src, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').replace(/'[^'\n]*'|`[^`]*`/g, "''");
const imports = (file: string) => [...readFileSync(join(src, file), 'utf8').matchAll(/^(?:import|export)[^;]*? from '([^']+)'/gm)].map((m) => m[1]!);
const BROWSER_GLOBALS = /(?<![.\w])(window|document|navigator|requestAnimationFrame|cancelAnimationFrame|setTimeout|setInterval|HTMLElement|HTMLCanvasElement|AudioContext|speechSynthesis|localStorage)\b(?!\s*[:?])/;

describe('dependency boundaries', () => {
  it('keeps the ACS layer free of runtime and browser code', () => {
    for (const file of files('acs')) {
      expect(imports(file).filter((i) => i.includes('/core/') || i.includes('/browser/') || i.startsWith('../')), file).toEqual([]);
      expect(BROWSER_GLOBALS.test(code(file)), file).toBe(false);
    }
  });

  it('keeps the portable runtime free of browser adapters, browser globals and timers', () => {
    for (const file of files('core')) {
      expect(imports(file).filter((i) => i.includes('browser')), file).toEqual([]);
      expect(BROWSER_GLOBALS.test(code(file)), file).toBe(false);
    }
    expect(imports('index.ts').some((i) => i.includes('browser'))).toBe(false);
  });

  it('keeps tests and tools out of the production sources', () => {
    for (const file of [...files('acs'), ...files('core'), ...files('browser')])
      expect(imports(file).filter((i) => i.includes('tests/') || i.includes('tools/') || i.includes('vitest')), file).toEqual([]);
  });
});
