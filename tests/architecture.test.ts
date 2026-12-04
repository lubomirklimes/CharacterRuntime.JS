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

  it('keeps the CharacterScript language core independent of the runtime, ACS, packages and the browser', () => {
    for (const file of files('basic')) {
      expect(imports(file).filter((i) => /\/(core|acs|browser|script|pack|scriptpack)\//.test(i) || /^\.\.\/\.\.\/(index|core|acs)/.test(i) || i.startsWith('node:')), file).toEqual([]);
      expect(BROWSER_GLOBALS.test(code(file)), file).toBe(false);
    }
  });

  it('keeps CharacterPack free of the script layers and the browser', () => {
    for (const file of files('pack')) {
      expect(imports(file).filter((i) => /\/(basic|script|scriptpack|browser)\//.test(i) || i.startsWith('node:')), file).toEqual([]);
      expect(BROWSER_GLOBALS.test(code(file)), file).toBe(false);
    }
  });

  it('keeps script hosting and the pack bridge free of browser code, without cycles back from lower layers', () => {
    for (const file of files('script')) {
      expect(imports(file).filter((i) => /\/(pack|scriptpack|browser)\//.test(i) || i.startsWith('node:')), file).toEqual([]);
      expect(BROWSER_GLOBALS.test(code(file)), file).toBe(false);
    }
    for (const file of files('scriptpack')) {
      expect(imports(file).filter((i) => i.includes('/browser/') || i.startsWith('node:')), file).toEqual([]);
      expect(BROWSER_GLOBALS.test(code(file)), file).toBe(false);
    }
    for (const file of [...files('core'), ...files('acs')])
      expect(imports(file).filter((i) => /\/(basic|script|pack|scriptpack)\//.test(i)), file).toEqual([]);
    expect(imports('index.ts').filter((i) => /\/(basic|script|pack|scriptpack)\//.test(i))).toEqual([]);
  });

  it('keeps tests and tools out of the production sources', () => {
    for (const file of [...files('acs'), ...files('core'), ...files('browser'), ...files('basic'), ...files('script'), ...files('pack'), ...files('scriptpack')])
      expect(imports(file).filter((i) => i.includes('tests/') || i.includes('tools/') || i.includes('vitest')), file).toEqual([]);
  });
});
