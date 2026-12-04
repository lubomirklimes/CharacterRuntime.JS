import { expect, test } from '@playwright/test';
import { MP3_WAVE_BASE64 } from '../helpers/mp3.js';
import { installMeter, openEncoded, probeRunningAudio } from './helpers.js';

// Encoded speech audio on a real-time AudioContext. The first test needs no device: the autoplay policy is decided before any audio is
// rendered. The others need a context whose clock runs (an audio device or the browser's fallback output); they are skipped with the
// reason when it does not. Playback is observed by an AudioWorklet meter inside the audio graph (every rendered quantum), followed by a muted gain: what reaches the
// physical device (and whether it is audible) is not observed.

test('reports encoded audio started before any user activation as blocked by the autoplay policy', async ({ page }) => {
  // Runs while the page loads, before the test evaluates anything (evaluated code counts as a user gesture).
  await page.addInitScript((base64) => {
    window.addEventListener('DOMContentLoaded', () => {
      const runtime = (window as any).runtime;
      if (!runtime.WebAudioEngine.supported) return void ((window as any).autoplay = { supported: false });
      const engine = new runtime.WebAudioEngine({ unlockTarget: null });
      const voice = engine.createOutput();
      const problems: string[] = [];
      const tone = runtime.WaveAudio.read(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))).mpegStream;
      const activated = (navigator as any).userActivation?.hasBeenActive ?? null;
      const state = engine.ensureContext()?.state;
      voice.playEncoded(new runtime.EncodedAudio(tone, 'audio/mpeg', 300), 0, (m: string) => problems.push(m));
      (window as any).autoplay = { supported: true, activated, state, problems, status: voice.status };
      engine.dispose();
    });
  }, MP3_WAVE_BASE64);
  await page.goto('/tests/browser/smoke.html');
  const r = await page.evaluate(() => (window as any).autoplay);
  test.skip(!r.supported, 'Web Audio is not available in this browser.');
  expect(r.activated).toBe(false);
  expect(r.state).toBe('suspended');
  expect(r.problems).toEqual(['audio is waiting for a user gesture (browser autoplay policy)']);
});

test.describe('on a running audio device', () => {
  test.beforeEach(async ({ page }) => {
    await openEncoded(page, MP3_WAVE_BASE64);
    const probe = await probeRunningAudio(page);
    test.skip(probe !== '', probe);
    await installMeter(page);
  });

  test('plays, stops, waits for a suspended context and reports a context closed during playback', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const { WebAudioEngine } = (window as any).runtime;
      const kit = (window as any).kit;
      const context = new AudioContext();
      await context.resume();
      const meter = await (window as any).meter(context);
      // Rendered audio as it reaches the meter: the first quantum that meets the condition, or the latest one once the context's clock
      // has moved `seconds` on without one. It waits on rendered audio, not on timers or animation frames.
      const watch = async (until: (peak: number) => boolean, seconds = 1) => {
        const q = await meter.until((m: any) => until(m.peak), context.currentTime + seconds);
        return q ? q.peak : meter.last.peak;
      };
      // The time lost while waiting for the context is measured with this clock (covered by the offline tests); frozen here, so a slow
      // resume on a loaded machine cannot move the start past the 235 ms of decoded audio.
      const engine = new WebAudioEngine({ context, destination: meter.node, unlockTarget: null, now: () => 0 });
      const voice = engine.createOutput();
      const problems: string[] = [];
      const audio = kit.encoded(1000);

      voice.playEncoded(audio, 0, (m: string) => problems.push(m));
      await voice.settled();
      const playing = await watch((p) => p > 0.1);
      voice.stop();
      const stopped = await watch((p) => p === 0);

      // A context suspended by the page: the start waits for it to run and then starts at the offset of the time that passed.
      await context.suspend();
      voice.playEncoded(audio, 0, (m: string) => problems.push(m));
      // The voice itself asks the engine to resume the context, which may happen within a frame: observe the wait synchronously.
      const waiting = voice.status;
      let settled = false;
      const done = voice.settled().then(() => (settled = true));
      await Promise.resolve();
      const settledWhileSuspended = settled;
      await context.resume();
      await done;
      const resumed = await watch((p) => p > 0.1);

      // The context closes during playback: one problem.
      const closing: string[] = [];
      voice.playEncoded(audio, 0, (m: string) => closing.push(m));
      // The voice reports from its own `statechange` listener, registered before this one.
      const closed = new Promise((resolve) => context.addEventListener('statechange', () => context.state === 'closed' && resolve(null)));
      await context.close();
      await closed;
      engine.dispose();
      return { playing, stopped, waiting, settledWhileSuspended, resumed, problems, closing };
    });
    expect(r.playing).toBeGreaterThan(0.1);
    expect(r.stopped).toBe(0);
    expect(r.waiting).toContain('waits for the audio context to run');
    expect(r.settledWhileSuspended).toBe(false);
    expect(r.resumed).toBeGreaterThan(0.1);
    expect(r.problems).toEqual([]);
    expect(r.closing).toEqual(['the audio context was closed during playback']);
  });
});
