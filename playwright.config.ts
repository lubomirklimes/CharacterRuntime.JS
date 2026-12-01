import { defineConfig } from '@playwright/test';

// Browser tests run in an installed Chrome (or another channel through PLAYWRIGHT_CHANNEL, for example msedge). The SDK tests load the
// built package from the repository root; the CharacterPlayer.Web tests load the player's production build from a plain static server,
// below a subdirectory (run `npm run build` and `npm run player:build` first).
export default defineConfig({
  timeout: 120_000,
  retries: 0,
  reporter: [['list']],
  use: {
    channel: process.env['PLAYWRIGHT_CHANNEL'] ?? 'chrome',
    headless: !process.env['PLAYWRIGHT_HEADED'],
    trace: 'off',
  },
  projects: [
    { name: 'sdk', testDir: 'tests/browser', use: { baseURL: 'http://127.0.0.1:4173' } },
    { name: 'player', testDir: 'samples/CharacterPlayer.Web/tests', testMatch: '*.spec.ts', use: { baseURL: 'http://127.0.0.1:4174/apps/character-player/' } },
  ],
  webServer: [
    {
      command: 'node tests/browser/server.mjs',
      url: 'http://127.0.0.1:4173/tests/browser/smoke.html',
      reuseExistingServer: !process.env['CI'],
    },
    {
      command: 'node samples/CharacterPlayer.Web/tests/static-server.mjs',
      url: 'http://127.0.0.1:4174/apps/character-player/',
      reuseExistingServer: !process.env['CI'],
    },
  ],
});
