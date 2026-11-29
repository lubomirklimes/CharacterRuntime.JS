import { expect, test, type Page } from '@playwright/test';

// Browser speech coordination. The deterministic tests use a scripted SpeechSynthesis that behaves like the browser's single page
// queue (cancel() empties the whole queue and reports `interrupted` asynchronously); they always run. The last test uses the browser's
// installed voices and runs only where the platform has some.

async function open(page: Page): Promise<void> {
  await page.goto('/tests/browser/smoke.html');
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  await page.evaluate(() => {
    class ScriptedSynthesis extends EventTarget {
      spoken: SpeechSynthesisUtterance[] = [];
      current: SpeechSynthesisUtterance | null = null;
      pending: SpeechSynthesisUtterance[] = [];
      cancels = 0;
      getVoices() { return []; }
      speak(u: SpeechSynthesisUtterance) { this.spoken.push(u); this.pending.push(u); this.next(); }
      next() {
        if (this.current || this.pending.length === 0) return;
        const u = (this.current = this.pending.shift()!);
        setTimeout(() => u.onstart?.(new Event('start') as SpeechSynthesisEvent), 0);
      }
      finish() { const u = this.current; this.current = null; u?.onend?.(new Event('end') as SpeechSynthesisEvent); this.next(); }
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

test('serializes speech of two characters and reports each outcome to its owner', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(async () => {
    const { WebSpeechProvider } = (window as any).runtime;
    const synthesis = new (window as any).ScriptedSynthesis();
    const tick = (window as any).tick;
    const provider = new WebSpeechProvider({ synthesis, timing: 'paced' });
    const outcomes: string[] = [];
    provider.onUtterance((o: any) => outcomes.push(`${o.agentId}/${o.requestId}:${o.outcome}`));
    const speech = (agentId: number, requestId: number, text: string) => {
      const audio = provider.synthesize({ text, voice: null, ratePercent: 100 });
      provider.process([{ type: 'speech-started', agentId, requestId, timeMs: 0, text, voice: null, lipSync: 'approximate', durationMs: audio.durationMs, note: audio.note }]);
    };
    const ended = (agentId: number, requestId: number, completed: boolean) => provider.process([{ type: 'speech-ended', agentId, requestId, timeMs: 0, completed }]);
    const steps: Record<string, unknown> = {};

    speech(1, 1, 'first');
    speech(2, 1, 'second');
    await tick();
    steps['twoStarted'] = { spoken: synthesis.spoken.length, queued: provider.statistics.queued };
    synthesis.finish(); // the first character's utterance ends naturally
    await tick();
    steps['afterFirstEnded'] = { spoken: synthesis.spoken.map((u: any) => u.text), cancels: synthesis.cancels };

    speech(1, 2, 'third');
    ended(1, 2, false); // cancelled while queued behind the second character
    steps['queuedCancel'] = { cancels: synthesis.cancels, queued: provider.statistics.queued };

    speech(1, 3, 'fourth');
    provider.cancelAgent(1); // removing the first character does not touch the second one's active speech
    steps['otherRemoved'] = { cancels: synthesis.cancels, activeText: synthesis.current?.text };

    speech(1, 4, 'fifth');
    ended(2, 1, false); // explicit interruption of the second character's request only
    const stale = synthesis.spoken[1];
    await tick();
    stale.onend?.(new Event('end')); // a late callback of the cancelled utterance
    await tick();
    steps['interrupted'] = { cancels: synthesis.cancels, spoken: synthesis.spoken.map((u: any) => u.text) };
    synthesis.finish();
    await tick();

    speech(2, 2, 'sixth');
    ended(2, 2, true); // the runtime speech completed... but it was started, so the browser finishes it
    speech(1, 5, 'seventh');
    ended(1, 5, true); // over in the runtime before the browser was free: skipped, never spoken late
    await tick();
    synthesis.finish();
    await tick();
    steps['final'] = { spoken: synthesis.spoken.map((u: any) => u.text), stats: provider.statistics };
    provider.dispose();
    return { steps, outcomes, handlers: synthesis.spoken.map((u: any) => u.onend === null && u.onerror === null && u.onstart === null) };
  });
  expect(r.steps['twoStarted']).toEqual({ spoken: 1, queued: 1 });
  expect(r.steps['afterFirstEnded']).toEqual({ spoken: ['first', 'second'], cancels: 0 });
  expect(r.steps['queuedCancel']).toEqual({ cancels: 0, queued: 0 });
  expect(r.steps['otherRemoved']).toEqual({ cancels: 0, activeText: 'second' });
  expect(r.steps['interrupted']).toEqual({ cancels: 1, spoken: ['first', 'second', 'fifth'] });
  expect((r.steps['final'] as any).spoken).toEqual(['first', 'second', 'fifth', 'sixth']);
  expect(r.outcomes).toEqual([
    '1/1:started', '1/1:ended', '2/1:started', '1/2:cancelled', '1/3:cancelled', '2/1:cancelled', '1/4:started', '1/4:ended',
    '1/5:skipped', '2/2:started', '2/2:ended',
  ]);
  expect(r.handlers.every(Boolean)).toBe(true); // every utterance's handlers were released
});

test('hosts two characters whose speech completes in the runtime independently of the shared browser queue', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, ManualClock, WebSpeechProvider } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/runtime.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const synthesis = new (window as any).ScriptedSynthesis();
    const speech = new WebSpeechProvider({ synthesis, timing: 'paced' });
    const outcomes: string[] = [];
    speech.onUtterance((o: any) => outcomes.push(`${o.agentId}:${o.outcome}`));
    const clock = new ManualClock();
    const host = new BrowserCharacterHost(document.getElementById('stage'), { clock, speech, audio: false, autoStart: false });
    const source = CharacterSource.fromBytes(bytes);
    const a = host.add(source, { visibility: 'visible', idle: false, speechEnabled: true });
    const b = host.add(source, { visibility: 'visible', idle: false, speechEnabled: true });
    const sa = a.speak('Hello from A'), sb = b.speak('Hello from B');
    for (let i = 0; i < 20; i++) { clock.advance(10); host.tick(); }
    await (window as any).tick();
    const first = { spoken: synthesis.spoken.map((u: any) => u.text), queued: speech.statistics.queued };
    host.remove(b); // disposing B cancels only B's queued speech
    const afterRemove = { cancels: synthesis.cancels, current: synthesis.current?.text };
    for (let i = 0; i < 400 && sa.status !== 'completed'; i++) { clock.advance(10); host.tick(); }
    synthesis.finish();
    await (window as any).tick();
    const c = a.speak('Again');
    clock.advance(10);
    host.tick();
    const later = synthesis.spoken.map((u: any) => u.text);
    host.dispose();
    speech.dispose();
    return { first, afterRemove, statuses: [sa.status, sb.status, sb.reason], later, outcomes, ids: [a.id, b.id], cStatus: c.status };
  });
  expect(r.first).toEqual({ spoken: ['Hello from A'], queued: 1 });
  expect(r.afterRemove).toEqual({ cancels: 0, current: 'Hello from A' });
  expect(r.statuses).toEqual(['completed', 'cancelled', 'disposed']);
  expect(r.later).toEqual(['Hello from A', 'Again']);
  const [a, b] = r.ids;
  expect(r.outcomes.slice(0, 3)).toEqual([`${a}:started`, `${b}:cancelled`, `${a}:ended`]);
});

test('speaks two characters in turn with installed voices (environment-dependent)', async ({ page }) => {
  await open(page);
  const voices = await page.evaluate(() => new Promise<number>((resolve) => {
    const s = speechSynthesis;
    if (s.getVoices().length > 0) return resolve(s.getVoices().length);
    s.addEventListener('voiceschanged', () => resolve(s.getVoices().length), { once: true });
    setTimeout(() => resolve(s.getVoices().length), 2000);
  }));
  test.skip(voices === 0, 'The browser has no installed speech voices.');
  const r = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, WebSpeechProvider } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/runtime.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const speech = new WebSpeechProvider({ timing: 'paced' });
    const log: { agent: number; outcome: string; at: number }[] = [];
    speech.onUtterance((o: any) => log.push({ agent: o.agentId, outcome: o.outcome, at: performance.now() }));
    const host = new BrowserCharacterHost(document.getElementById('stage'), { speech, audio: false });
    const source = CharacterSource.fromBytes(bytes);
    const a = host.add(source, { visibility: 'visible', idle: false, speechEnabled: true, balloonEnabled: true });
    const b = host.add(source, { visibility: 'visible', idle: false, speechEnabled: true, balloonEnabled: true, position: { x: 300, y: 0 } });
    const mouths: number[] = [];
    host.onEvents((events: any[]) => { for (const e of events) if (e.type === 'mouth' && e.shape !== null) mouths.push(e.shape); });
    const ra = a.speak('One two three.'), rb = b.speak('Four.');
    for (let i = 0; i < 300 && (log.filter((l) => l.outcome === 'ended' || l.outcome === 'error' || l.outcome === 'skipped').length < 2); i++) await new Promise((res) => setTimeout(res, 50));
    for (let i = 0; i < 100 && (ra.status !== 'completed' || rb.status !== 'completed'); i++) await new Promise((res) => setTimeout(res, 50));
    const stats = speech.statistics;
    host.dispose();
    speech.dispose();
    return { log, stats, statuses: [ra.status, rb.status], ids: [a.id, b.id], mouths: mouths.length };
  });
  expect(r.statuses).toEqual(['completed', 'completed']);
  const [aId] = r.ids;
  const aEnded = r.log.find((l) => l.agent === aId && l.outcome === 'ended');
  const bStarted = r.log.find((l) => l.agent !== aId && l.outcome === 'started');
  expect(aEnded).toBeTruthy();
  // The second character's utterance is spoken after the first one ended (or skipped if its runtime speech ended first).
  if (bStarted) expect(bStarted.at).toBeGreaterThanOrEqual(aEnded!.at);
  expect(r.stats.errors).toBe(0);
  expect(r.mouths).toBeGreaterThan(0);
  test.info().annotations.push({ type: 'speech', description: `voices ${voices}; spoken ${r.stats.spoken}, started ${r.stats.started}, ended ${r.stats.ended}, skipped ${r.stats.skipped}, boundaries ${r.stats.boundaries}` });
});
