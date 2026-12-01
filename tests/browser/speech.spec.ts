import { expect, test } from '@playwright/test';
import { open, probeNativeSpeech } from './helpers.js';

// Browser speech coordination. The deterministic tests use the scripted SpeechSynthesis of ./helpers (the browser's single page queue
// semantics); they are mandatory everywhere. The last test uses the platform's own synthesis and runs only where a probe shows that
// it actually produces speech events.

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

test('reports a browser speech failure to its owner and continues with the next character', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(async () => {
    const { WebSpeechProvider } = (window as any).runtime;
    const synthesis = new (window as any).ScriptedSynthesis(); // lists no voices, like a Linux browser without speech engines
    const tick = (window as any).tick;
    const provider = new WebSpeechProvider({ synthesis, timing: 'paced' });
    const outcomes: string[] = [];
    provider.onUtterance((o: any) => outcomes.push(`${o.agentId}:${o.outcome}${o.error ? ':' + o.error : ''}`));
    for (const agentId of [1, 2]) {
      const audio = provider.synthesize({ text: 'Hello', voice: null, ratePercent: 100 });
      provider.process([{ type: 'speech-started', agentId, requestId: 1, timeMs: 0, text: 'Hello', voice: null, lipSync: 'approximate', durationMs: audio.durationMs, note: audio.note }]);
    }
    await tick();
    synthesis.fail('synthesis-unavailable');
    await tick();
    synthesis.finish();
    await tick();
    const stats = provider.statistics;
    provider.dispose();
    return { outcomes, stats, voices: stats.voices };
  });
  // An empty voice list does not prevent submission; the browser's error is what reports that no speech was produced.
  expect(r.voices).toBe(0);
  expect(r.outcomes).toEqual(['1:started', '1:error:synthesis-unavailable', '2:started', '2:ended']);
  expect(r.stats).toMatchObject({ submitted: 2, started: 2, ended: 1, errors: 1, cancelled: 0 });
});

test('applies changed pitch and volume to utterances the browser starts afterwards', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(async () => {
    const { WebSpeechProvider } = (window as any).runtime;
    const synthesis = new (window as any).ScriptedSynthesis();
    const provider = new WebSpeechProvider({ synthesis, timing: 'paced', pitch: 1.5, volume: 0.5 });
    const speak = (requestId: number) => {
      const audio = provider.synthesize({ text: 'Hello', voice: null, ratePercent: 100 });
      provider.process([{ type: 'speech-started', agentId: 1, requestId, timeMs: 0, text: 'Hello', voice: null, lipSync: 'approximate', durationMs: audio.durationMs, note: audio.note }]);
    };
    speak(1);
    synthesis.finish();
    provider.pitch = 0.5;
    provider.volume = 0.25;
    speak(2);
    const errors: string[] = [];
    for (const set of [() => (provider.pitch = 3), () => (provider.volume = -1), () => (provider.volume = Number.NaN)]) {
      try { set(); } catch (e) { errors.push((e as Error).name); }
    }
    const result = { utterances: synthesis.spoken.map((u: SpeechSynthesisUtterance) => [u.pitch, u.volume]), values: [provider.pitch, provider.volume], errors };
    provider.dispose();
    return result;
  });
  expect(r.utterances).toEqual([[1.5, 0.5], [0.5, 0.25]]);
  expect(r.values).toEqual([0.5, 0.25]);
  expect(r.errors).toEqual(['InvalidArgumentError', 'InvalidArgumentError', 'InvalidArgumentError']);
});

test('speaks two characters in turn with the platform speech synthesis (environment-dependent)', async ({ page }) => {
  await open(page);
  const probe = await probeNativeSpeech(page);
  test.info().annotations.push({ type: 'native speech probe', description: JSON.stringify(probe) });
  console.log(`native speech probe: ${JSON.stringify(probe)}`);
  // Installed voices do not guarantee working synthesis (headless CI machines without an audio device); the probe speaks directly
  // through the platform API, without the SDK, and only its success makes this test applicable.
  test.skip(probe.outcome !== 'ended', `The platform cannot synthesize speech here (${probe.voices} voices, outcome ${probe.outcome}).`);
  const r = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, WebSpeechProvider } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/runtime.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const speech = new WebSpeechProvider({ timing: 'paced' });
    const log: { agent: number; outcome: string; error?: string; at: number }[] = [];
    speech.onUtterance((o: any) => log.push({ agent: o.agentId, outcome: o.outcome, error: o.error, at: performance.now() }));
    const host = new BrowserCharacterHost(document.getElementById('stage'), { speech, audio: false });
    const source = CharacterSource.fromBytes(bytes);
    const a = host.add(source, { visibility: 'visible', idle: false, speechEnabled: true, balloonEnabled: true });
    const b = host.add(source, { visibility: 'visible', idle: false, speechEnabled: true, balloonEnabled: true, position: { x: 300, y: 0 } });
    const mouths: number[] = [];
    host.onEvents((events: any[]) => { for (const e of events) if (e.type === 'mouth' && e.shape !== null) mouths.push(e.shape); });
    // The second character's runtime speech outlasts the first one's browser utterance, so it waits in the queue and is spoken after it.
    const ra = a.speak('One.'), rb = b.speak('Two three four five six seven eight nine ten eleven.');
    const settled = (agent: number) => log.some((l) => l.agent === agent && l.outcome !== 'started');
    for (let i = 0; i < 600 && !(settled(a.id) && settled(b.id)); i++) await new Promise((res) => setTimeout(res, 50));
    for (let i = 0; i < 100 && (ra.status !== 'completed' || rb.status !== 'completed'); i++) await new Promise((res) => setTimeout(res, 50));
    const stats = speech.statistics;
    host.dispose();
    speech.dispose();
    return { log, stats, statuses: [ra.status, rb.status], ids: [a.id, b.id], mouths: mouths.length };
  });
  const lifecycle = r.log.map((l) => `${l.agent}:${l.outcome}${l.error ? ':' + l.error : ''}`).join(' ');
  test.info().annotations.push({ type: 'speech lifecycle', description: lifecycle });
  console.log(`speech lifecycle: ${lifecycle}`);
  expect(r.statuses).toEqual(['completed', 'completed']);
  const [aId, bId] = r.ids;
  const aOutcomes = r.log.filter((l) => l.agent === aId).map((l) => l.outcome);
  expect(aOutcomes, JSON.stringify(r.log)).toEqual(['started', 'ended']);
  const aEnded = r.log.find((l) => l.agent === aId && l.outcome === 'ended')!;
  // The second character is spoken only after the first one's utterance ended, never alongside it.
  const bOutcomes = r.log.filter((l) => l.agent === bId);
  expect(bOutcomes.map((l) => l.outcome), JSON.stringify(r.log)).toEqual(['started', 'ended']);
  expect(bOutcomes[0]!.at).toBeGreaterThanOrEqual(aEnded.at);
  expect(r.stats.errors).toBe(0);
  expect(r.mouths).toBeGreaterThan(0);
});
