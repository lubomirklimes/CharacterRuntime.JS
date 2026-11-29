import { expect, test } from '@playwright/test';

// Web Audio under the browser's autoplay policy: a context the page creates without user activation stays suspended until the first
// gesture, which the engine's listener uses to resume it. (Test code itself is evaluated with user activation, so the page creates the
// engine on load.)
test('keeps Web Audio suspended until the first gesture and then resumes it', async ({ page }) => {
  await page.goto('/tests/browser/smoke.html?audio');
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  const before = await page.evaluate(() => (window as any).pageEngine.state as string);
  await page.mouse.click(5, 5);
  const after = await page.evaluate(async () => {
    const engine = (window as any).pageEngine;
    for (let i = 0; i < 50 && engine.state !== 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    const state = engine.state;
    engine.dispose();
    return { state, disposed: engine.state };
  });
  expect(before).toBe('suspended');
  expect(after).toEqual({ state: 'running', disposed: 'closed' });
});
