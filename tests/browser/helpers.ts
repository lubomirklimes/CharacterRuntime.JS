import type { Page } from '@playwright/test';

/**
 * Opens the smoke-test page and installs `ScriptedSynthesis`: a deterministic stand-in for the page's `speechSynthesis` with the same
 * single-queue semantics (speak() queues; cancel() empties the whole queue and reports `interrupted` asynchronously). Tests drive it
 * with finish() and fail(code). It lets the mandatory tests verify speech behavior without system voices or audio devices.
 */
export async function open(page: Page, query = ''): Promise<void> {
  await page.goto('/tests/browser/smoke.html' + query);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  await page.evaluate(() => {
    class ScriptedSynthesis extends EventTarget {
      spoken: SpeechSynthesisUtterance[] = [];
      current: SpeechSynthesisUtterance | null = null;
      pending: SpeechSynthesisUtterance[] = [];
      cancels = 0;
      constructor(private readonly voices: SpeechSynthesisVoice[] = []) { super(); }
      getVoices() { return this.voices; }
      speak(u: SpeechSynthesisUtterance) { this.spoken.push(u); this.pending.push(u); this.next(); }
      next() {
        if (this.current || this.pending.length === 0) return;
        const u = (this.current = this.pending.shift()!);
        setTimeout(() => u.onstart?.(new Event('start') as SpeechSynthesisEvent), 0);
      }
      finish() { const u = this.current; this.current = null; u?.onend?.(new Event('end') as SpeechSynthesisEvent); this.next(); }
      fail(error: string) { const u = this.current; this.current = null; u?.onerror?.({ error } as SpeechSynthesisErrorEvent); this.next(); }
      cancel() {
        this.cancels++;
        const all = [this.current, ...this.pending].filter((u): u is SpeechSynthesisUtterance => u !== null);
        this.current = null;
        this.pending = [];
        setTimeout(() => all.forEach((u) => u.onerror?.({ error: 'interrupted' } as SpeechSynthesisErrorEvent)), 0);
      }
    }
    (window as any).ScriptedSynthesis = ScriptedSynthesis;
    (window as any).tick = () => new Promise((r) => setTimeout(r, 10));
  });
}

/** What the platform's own speech synthesis does with one short utterance, observed without the SDK. */
export interface NativeSpeechProbe {
  readonly voices: number;
  /** `ended`, `error:<code>`, or `no-end` when neither event arrived in time. */
  readonly outcome: string;
  readonly started: boolean;
  readonly ms: number;
}

/**
 * Probes whether the browser can actually synthesize speech here: waits for the voice list, then speaks one short utterance directly
 * through `speechSynthesis` and records its lifecycle. Installed voices do not guarantee working synthesis (for example without an
 * audio output device). The SDK is not involved, so the probe cannot hide a defect of the speech coordinator.
 */
export async function probeNativeSpeech(page: Page, timeoutMs = 15_000): Promise<NativeSpeechProbe> {
  return page.evaluate(async (timeout) => {
    const s = speechSynthesis;
    const voices = await new Promise<number>((resolve) => {
      if (s.getVoices().length > 0) return resolve(s.getVoices().length);
      s.addEventListener('voiceschanged', () => resolve(s.getVoices().length), { once: true });
      setTimeout(() => resolve(s.getVoices().length), 2000);
    });
    const begin = performance.now();
    let started = false;
    const outcome = await new Promise<string>((resolve) => {
      const u = new SpeechSynthesisUtterance('Probe.');
      u.volume = 0.2;
      u.onstart = () => (started = true);
      u.onend = () => resolve('ended');
      u.onerror = (e) => resolve('error:' + e.error);
      setTimeout(() => resolve('no-end'), timeout);
      s.speak(u);
    });
    if (outcome === 'no-end') s.cancel();
    return { voices, outcome, started, ms: Math.round(performance.now() - begin) };
  }, timeoutMs);
}
