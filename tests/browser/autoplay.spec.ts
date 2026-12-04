import { expect, test } from '@playwright/test';

// Web Audio under the browser's autoplay policy: a context the page creates without user activation stays suspended until the first
// gesture, which the engine's listener uses to resume it. (Test code itself is evaluated with user activation, so the page creates the
// engine on load.)
//
// That the gesture listener asks the context to resume is observed synchronously and needs no device. That the context then runs needs
// one: it is awaited through the context's `statechange` event (no timer polling), and the test is skipped with the reason when a probe
// context cannot run here either.
test('keeps Web Audio suspended until the first gesture and then resumes it', async ({ page }) => {
  await page.goto('/tests/browser/smoke.html?audio');
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  const before = await page.evaluate(() => {
    const engine = (window as any).pageEngine;
    const context: AudioContext = engine.ensureContext();
    const resume = context.resume.bind(context);
    (window as any).resumeCalls = 0;
    context.resume = () => ((window as any).resumeCalls++, resume());
    return engine.state as string;
  });
  await page.mouse.click(5, 5);
  const after = await page.evaluate(async () => {
    const engine = (window as any).pageEngine;
    const context: AudioContext = engine.ensureContext();
    const resumeCalls = (window as any).resumeCalls as number; // the gesture listener ran during the click
    const running = new Promise<string>((resolve) => {
      if (context.state === 'running') return resolve('');
      context.addEventListener('statechange', () => context.state === 'running' && resolve(''));
    });
    // Whether a real-time context can run here at all (an audio device or the browser's fallback output); the deadline only decides the
    // capability, and the page's own context is still awaited by its event.
    const probe = (async () => {
      const other = new AudioContext();
      try {
        await other.resume();
        const oscillator = other.createOscillator();
        const mute = other.createGain();
        mute.gain.value = 0;
        oscillator.connect(mute).connect(other.destination);
        const ended = new Promise<boolean>((resolve) => (oscillator.onended = () => resolve(true)));
        oscillator.start();
        oscillator.stop(other.currentTime + 0.05);
        const ran = await Promise.race([ended, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]);
        return other.state !== 'running' ? `The AudioContext is ${other.state}, not running.` : ran ? '' : 'The AudioContext clock does not advance (no audio output).';
      } finally {
        await other.close();
      }
    })();
    const reason = await Promise.race([running, probe.then((r) => (r === '' ? running : r))]);
    const state = engine.state;
    engine.dispose();
    return { resumeCalls, reason, state, disposed: engine.state };
  });
  expect(before).toBe('suspended');
  expect(after.resumeCalls).toBeGreaterThan(0);
  test.skip(after.reason !== '', after.reason);
  expect(after).toMatchObject({ state: 'running', disposed: 'closed' });
});
