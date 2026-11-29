import { defineConfig } from '@playwright/test';

// Browser tests run in an installed Chrome (or another channel through PLAYWRIGHT_CHANNEL, for example msedge).
export default defineConfig({
  testDir: 'tests/browser',
  timeout: 120_000,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    channel: process.env['PLAYWRIGHT_CHANNEL'] ?? 'chrome',
    headless: !process.env['PLAYWRIGHT_HEADED'],
    trace: 'off',
  },
  webServer: {
    command: 'node tests/browser/server.mjs',
    url: 'http://127.0.0.1:4173/tests/browser/smoke.html',
    reuseExistingServer: !process.env['CI'],
  },
});
