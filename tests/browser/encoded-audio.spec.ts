import { expect, test } from '@playwright/test';
import { MP3_WAVE_BASE64 } from '../helpers/mp3.js';
import { openEncoded } from './helpers.js';

// Encoded speech audio (Runtime.md §16.5) through the Web Audio voice, verified on rendered samples: every test renders into an
// OfflineAudioContext and compares the output with the browser's own decoding of the same MP3 bytes. No audio device is needed and no
// device clock is assumed to follow the logical clock: logical time moves only at the context's exact `suspend` points (or through the
// injected `now` of the engine). Real-device playback is tested separately (encoded-audio-device.spec.ts).

// Sample-exact comparisons: the voice plays the decoded buffer at the context's rate from a whole-sample offset.
const EXACT = 1e-6;

test('starts encoded audio at the playback offset and ends it at the declared duration', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async () => {
    const { WebAudioEngine } = (window as any).runtime;
    const kit = (window as any).kit;
    const reference: Float32Array = await kit.reference();
    const run = async (declared: number, offset: number, seconds = 0.6) => {
      const context = kit.offline(seconds);
      const engine = new WebAudioEngine({ context, unlockTarget: null, now: () => 0 });
      const voice = engine.createOutput();
      const problems: string[] = [];
      voice.playEncoded(kit.encoded(declared), offset, (m: string) => problems.push(m));
      await voice.settled();
      const status = voice.status;
      const rendered: Float32Array = (await context.startRendering()).getChannelData(0);
      engine.dispose();
      return { rendered, problems, status };
    };
    const at100 = await run(1000, 100);
    const cut = await run(200, 0);
    const lateCut = await run(200, 120);
    const short = await run(1000, 0, 1.2);
    const pastDecoded = await run(1000, 500);
    const end = reference.length;
    return {
      decodedSamples: end,
      at100: { tone: kit.difference(at100.rendered, reference, 0, kit.samples(100), end - kit.samples(100)), after: kit.peak(at100.rendered, end - kit.samples(100)), level: kit.peak(at100.rendered, 0), problems: at100.problems },
      cut: { tone: kit.difference(cut.rendered, reference, 0, 0, kit.samples(200)), after: kit.peak(cut.rendered, kit.samples(200)), problems: cut.problems },
      lateCut: { tone: kit.difference(lateCut.rendered, reference, 0, kit.samples(120), kit.samples(80)), after: kit.peak(lateCut.rendered, kit.samples(80)) },
      short: { tone: kit.difference(short.rendered, reference, 0, 0, end), after: kit.peak(short.rendered, end), problems: short.problems },
      pastDecoded: { peak: kit.peak(pastDecoded.rendered, 0), problems: pastDecoded.problems, status: pastDecoded.status },
    };
  });
  expect(r.decodedSamples).toBeGreaterThan(6400); // the decoded tone (about 235 ms here) is longer than the 200 ms segments below
  expect(r.at100.level).toBeGreaterThan(0.1);
  expect(r.at100.tone).toBeLessThan(EXACT); // sample n of the output is sample n + 100 ms of the decoded audio
  expect(r.at100.after).toBe(0);
  expect(r.at100.problems).toEqual([]);
  expect(r.cut.tone).toBeLessThan(EXACT);
  expect(r.cut.after).toBe(0); // longer audio is cut at the declared 200 ms
  expect(r.cut.problems).toEqual([]);
  expect(r.lateCut.tone).toBeLessThan(EXACT);
  expect(r.lateCut.after).toBe(0); // from 120 ms: 80 ms remain
  expect(r.short.tone).toBeLessThan(EXACT);
  expect(r.short.after).toBe(0); // decoded audio shorter than declared ends silently
  expect(r.short.problems).toEqual([]);
  expect(r.pastDecoded.peak).toBe(0); // an offset past the decoded audio plays nothing and is not a problem
  expect(r.pastDecoded.problems).toEqual([]);
  expect(r.pastDecoded.status).toContain('past the end of the decoded audio');
});

test('starts late-decoded audio at the offset of the time that passed while decoding', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async () => {
    const { WebAudioEngine } = (window as any).runtime;
    const kit = (window as any).kit;
    const reference: Float32Array = await kit.reference();
    let now = 1000;
    const context = kit.offline(0.5);
    const engine = new WebAudioEngine({ context, unlockTarget: null, now: () => now });
    const voice = engine.createOutput();
    const problems: string[] = [];
    voice.playEncoded(kit.encoded(1000), 100, (m: string) => problems.push(m));
    now += 60; // logical time that passes before the asynchronous decoding finishes
    await voice.settled();
    const rendered: Float32Array = (await context.startRendering()).getChannelData(0);

    // Decoded too late: the declared duration passed during the decoding, so nothing starts (and nothing is reported).
    now = 0;
    const late = kit.offline(0.5);
    const lateEngine = new WebAudioEngine({ context: late, unlockTarget: null, now: () => now });
    const lateVoice = lateEngine.createOutput();
    const lateProblems: string[] = [];
    lateVoice.playEncoded(kit.encoded(150), 100, (m: string) => lateProblems.push(m));
    now = 50;
    await lateVoice.settled();
    const lateRendered: Float32Array = (await late.startRendering()).getChannelData(0);
    engine.dispose();
    lateEngine.dispose();
    const from = kit.samples(160);
    return {
      tone: kit.difference(rendered, reference, 0, from, reference.length - from), after: kit.peak(rendered, reference.length - from), problems,
      late: { peak: kit.peak(lateRendered, 0), problems: lateProblems, status: lateVoice.status },
    };
  });
  expect(r.tone).toBeLessThan(EXACT); // 100 ms + 60 ms of decoding time
  expect(r.after).toBe(0);
  expect(r.problems).toEqual([]);
  expect(r.late.peak).toBe(0);
  expect(r.late.problems).toEqual([]);
  expect(r.late.status).toContain('after its declared end');
});

test('never sounds a stale decode and reports nothing for it', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async () => {
    const { WebAudioEngine } = (window as any).runtime;
    const kit = (window as any).kit;
    const reference: Float32Array = await kit.reference();
    const render = async (act: (voice: any, problems: string[], engine: any) => void) => {
      const context = kit.offline(0.5);
      const engine = new WebAudioEngine({ context, unlockTarget: null, now: () => 0 });
      const voice = engine.createOutput();
      const problems: string[] = [];
      act(voice, problems, engine);
      await voice.settled();
      const pending = (engine as any).decodingEncoded.size as number;
      const rendered: Float32Array = (await context.startRendering()).getChannelData(0);
      engine.dispose();
      return { rendered, problems, pending };
    };
    const report = (problems: string[], tag: string) => (m: string) => problems.push(tag + ': ' + m);
    // Stopped before its decoding finished.
    const stopped = await render((voice, problems) => {
      voice.playEncoded(kit.encoded(1000), 0, report(problems, 'stopped'));
      voice.stop();
    });
    // Superseded by a newer start of other audio (both decoding): only the newer one sounds, once.
    const superseded = await render((voice, problems) => {
      voice.playEncoded(kit.encoded(1000), 0, report(problems, 'first'));
      voice.playEncoded(kit.encoded(1000), 100, report(problems, 'second'));
    });
    // Superseded by a restart of the same audio (one shared decode).
    const restarted = await render((voice, problems) => {
      const audio = kit.encoded(1000);
      voice.playEncoded(audio, 0, report(problems, 'first'));
      voice.playEncoded(audio, 50, report(problems, 'second'));
    });
    // A failing decode superseded by a good one reports nothing.
    const staleFailure = await render((voice, problems) => {
      voice.playEncoded(kit.encoded(1000, new Uint8Array(64)), 0, report(problems, 'malformed'));
      voice.playEncoded(kit.encoded(1000), 0, report(problems, 'good'));
    });
    // Disposed while decoding; and a whole engine disposed while decoding.
    const disposed = await render((voice, problems) => {
      voice.playEncoded(kit.encoded(1000), 0, report(problems, 'voice'));
      voice.dispose();
    });
    const engineDisposed = await render((voice, problems, engine) => {
      voice.playEncoded(kit.encoded(1000, new Uint8Array(64)), 0, report(problems, 'engine'));
      engine.dispose();
    });
    const n = reference.length;
    return {
      stopped: { peak: kit.peak(stopped.rendered, 0), problems: stopped.problems },
      superseded: { tone: kit.difference(superseded.rendered, reference, 0, kit.samples(100), n - kit.samples(100)), after: kit.peak(superseded.rendered, n - kit.samples(100)), problems: superseded.problems },
      restarted: { tone: kit.difference(restarted.rendered, reference, 0, kit.samples(50), n - kit.samples(50)), problems: restarted.problems },
      staleFailure: { tone: kit.difference(staleFailure.rendered, reference, 0, 0, n), problems: staleFailure.problems },
      disposed: { peak: kit.peak(disposed.rendered, 0), problems: disposed.problems },
      engineDisposed: { peak: kit.peak(engineDisposed.rendered, 0), problems: engineDisposed.problems },
    };
  });
  expect(r.stopped).toEqual({ peak: 0, problems: [] });
  expect(r.superseded.tone).toBeLessThan(EXACT);
  expect(r.superseded.after).toBe(0);
  expect(r.superseded.problems).toEqual([]);
  expect(r.restarted.tone).toBeLessThan(EXACT);
  expect(r.restarted.problems).toEqual([]);
  expect(r.staleFailure.tone).toBeLessThan(EXACT);
  expect(r.staleFailure.problems).toEqual([]);
  expect(r.disposed).toEqual({ peak: 0, problems: [] });
  expect(r.engineDisposed).toEqual({ peak: 0, problems: [] });
});

test('reports undecodable or unplayable audio exactly once per start and stays silent', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async () => {
    const { WebAudioEngine } = (window as any).runtime;
    const kit = (window as any).kit;
    const context = kit.offline(0.5);
    const engine = new WebAudioEngine({ context, unlockTarget: null, now: () => 0 });
    const voice = engine.createOutput();
    const problems: string[] = [];
    const malformed = kit.encoded(1000, new TextEncoder().encode('This is not MPEG audio. '.repeat(20)));
    let threw = false;
    try {
      voice.playEncoded(malformed, 0, (m: string) => problems.push(m));
    } catch {
      threw = true;
    }
    const synchronous = problems.length;
    await voice.settled();
    const afterDecode = problems.length;
    // The failure is remembered for this audio: a restart (as after a resume) reports again, synchronously, once.
    voice.playEncoded(malformed, 100, (m: string) => problems.push('again: ' + m));
    const cachedSynchronous = problems.length;
    await voice.settled();
    voice.stop();
    const rendered: Float32Array = (await context.startRendering()).getChannelData(0);
    // A closed context (an offline context that finished rendering) and a disposed engine are reported synchronously.
    const closed: string[] = [];
    voice.playEncoded(kit.encoded(1000), 0, (m: string) => closed.push(m));
    const disposedProblems: string[] = [];
    engine.dispose();
    voice.playEncoded(kit.encoded(1000), 0, (m: string) => disposedProblems.push(m));
    // A callback that throws does not break the voice.
    const other = new WebAudioEngine({ context: kit.offline(0.1), unlockTarget: null });
    let callbackThrew = false;
    try {
      other.createOutput().playEncoded(kit.encoded(100, new Uint8Array(64)), 0, () => { throw new Error('host'); });
      await new Promise((resolve) => setTimeout(resolve, 0));
    } catch {
      callbackThrew = true;
    }
    other.dispose();
    return { threw, synchronous, afterDecode, cachedSynchronous, problems, peak: kit.peak(rendered, 0), closed, disposedProblems, callbackThrew, status: voice.status };
  });
  expect(r.threw).toBe(false);
  expect(r.synchronous).toBe(0); // decoding is asynchronous: the first report comes later, from the decoder
  expect(r.afterDecode).toBe(1);
  expect(r.cachedSynchronous).toBe(2);
  expect(r.problems).toHaveLength(2);
  expect(r.problems[0]).toMatch(/could not decode the audio\/mpeg audio/);
  expect(r.peak).toBe(0);
  expect(r.closed).toEqual(['the audio context is closed']);
  expect(r.disposedProblems).toEqual(['the Web Audio output was disposed']);
  expect(r.callbackThrew).toBe(false);
});

test('replaces playing audio with the next start, clip or encoded', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async () => {
    const { WebAudioEngine, WaveAudio } = (window as any).runtime;
    const kit = (window as any).kit;
    const reference: Float32Array = await kit.reference();
    const context: OfflineAudioContext = kit.offline(0.6);
    const engine = new WebAudioEngine({ context, unlockTarget: null, now: () => 0 });
    const voice = engine.createOutput();
    const problems: string[] = [];
    const audio = kit.encoded(1000);
    voice.playEncoded(audio, 0, (m: string) => problems.push(m));
    await voice.settled(); // decoded and cached: later starts are synchronous
    // A recorded (PCM WAVE) clip: 16-bit mono at the context rate, a constant level.
    const pcm = new Uint8Array(44 + 3200 * 2);
    const view = new DataView(pcm.buffer);
    const ascii = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    ascii(0, 'RIFF'); view.setUint32(4, 36 + 6400, true); ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, kit.rate, true); view.setUint32(28, kit.rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, 6400, true);
    for (let i = 0; i < 3200; i++) view.setInt16(44 + i * 2, 8192, true);
    const clip = WaveAudio.read(pcm);
    void context.suspend(0.1).then(() => {
      voice.playEncoded(audio, 40, (m: string) => problems.push(m)); // replaces the first start at 100 ms
      void context.resume();
    });
    void context.suspend(0.2).then(() => {
      voice.play(clip, 0); // a recorded clip replaces encoded audio
      void context.resume();
    });
    void context.suspend(0.3).then(() => {
      voice.playEncoded(audio, 0, (m: string) => problems.push(m)); // and encoded audio replaces the clip
      void context.resume();
    });
    const rendered: Float32Array = (await context.startRendering()).getChannelData(0);
    engine.dispose();
    const s = kit.samples;
    let clipError = 0;
    for (let i = s(200); i < s(300); i++) clipError = Math.max(clipError, Math.abs(rendered[i]! - 0.25));
    return {
      first: kit.difference(rendered, reference, 0, 0, s(100)),
      second: kit.difference(rendered, reference, s(100), s(40), s(200)),
      clipError,
      third: kit.difference(rendered, reference, s(300), 0, s(600)),
      problems,
    };
  });
  expect(r.first).toBeLessThan(EXACT);
  expect(r.second).toBeLessThan(EXACT);
  expect(r.clipError).toBeLessThan(EXACT);
  expect(r.third).toBeLessThan(EXACT);
  expect(r.problems).toEqual([]);
});

test('follows the runtime: offset start, pause and resume, cut at the logical end, one error per speech', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async () => {
    const { WebAudioEngine, AgentHost, ManualClock, CharacterSource } = (window as any).runtime;
    const kit = (window as any).kit;
    const reference: Float32Array = await kit.reference();
    const text = await (await fetch('/conformance/inputs/baseline.b64')).text();
    const source = CharacterSource.fromBytes(Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0)), 'baseline');
    const s = kit.samples;

    // One logical millisecond is one millisecond of the offline render: the manual clock moves only at suspend points.
    const session = async (seconds: number, script: Record<number, (agent: any, host: any) => void>, audio: any, prepare = true) => {
      const context: OfflineAudioContext = kit.offline(seconds);
      const clock = new ManualClock();
      const engine = new WebAudioEngine({ context, unlockTarget: null, now: () => clock.nowMs });
      const voice = engine.createOutput();
      const host = new AgentHost(clock);
      const agent = host.create(source, { speechAudio: () => voice, visibility: 'visible', idle: false });
      const events: any[] = [];
      if (prepare) {
        // Decode once beforehand, so the speech starts in the same render quantum as its logical start.
        voice.playEncoded(audio, 0, () => undefined);
        await voice.settled();
        voice.stop();
      }
      const request = agent.speak('Hello there', audio);
      events.push(...host.advance());
      // Without the decode beforehand, the decoder's answer arrives while the logical time is still 0, before the render starts.
      if (!prepare) await voice.settled();
      for (const [ms, step] of Object.entries(script)) {
        void context.suspend(Number(ms) / 1000).then(() => {
          clock.set(Number(ms));
          step(agent, host);
          events.push(...host.advance());
          void context.resume();
        });
      }
      const rendered: Float32Array = (await context.startRendering()).getChannelData(0);
      const result = { rendered, events: events.filter((e) => e.type === 'speech-started' || e.type === 'speech-ended' || e.type === 'runtime-error' || e.type === 'request-completed').map((e) => `${e.type}@${e.timeMs}${e.source ? ':' + e.source : ''}`), status: request.status, voice: voice.status };
      host.dispose();
      engine.dispose();
      return result;
    };
    const nothing = () => undefined;
    // Declared 200 ms: the runtime stops the voice at its logical end (and the voice ends there itself).
    const cut = await session(0.4, { 100: nothing, 200: nothing, 300: nothing }, kit.encoded(200));
    // Paused from 100 to 200 ms, resumed at the logical offset (100 ms), ending at 300 ms.
    const paused = await session(0.5, { 100: (a) => a.pause(), 200: (a) => a.resume(), 300: nothing, 400: nothing }, kit.encoded(200));
    // Cancelled at 120 ms (the request is stopped; the voice with it).
    const cancelled = await session(0.4, { 120: (a) => a.stopAll(), 200: nothing }, kit.encoded(1000));
    // Malformed audio: logical timing unchanged, one speech-audio error, also after a pause and resume.
    const malformed = await session(0.4, { 100: (a) => a.pause(), 200: (a) => a.resume(), 300: nothing, 352: nothing }, kit.encoded(250, new Uint8Array(64)), false);
    return {
      cut: { tone: kit.difference(cut.rendered, reference, 0, 0, s(200)), after: kit.peak(cut.rendered, s(200)), events: cut.events, voice: cut.voice },
      paused: {
        before: kit.difference(paused.rendered, reference, 0, 0, s(100)), gap: kit.peak(paused.rendered, s(100), s(200)),
        resumed: kit.difference(paused.rendered, reference, s(200), s(100), s(300)), after: kit.peak(paused.rendered, s(300)), events: paused.events,
      },
      cancelled: { tone: kit.difference(cancelled.rendered, reference, 0, 0, s(120)), after: kit.peak(cancelled.rendered, s(120)), events: cancelled.events },
      malformed: { peak: kit.peak(malformed.rendered, 0), events: malformed.events, status: malformed.status },
    };
  });
  expect(r.cut.tone).toBeLessThan(EXACT);
  expect(r.cut.after).toBe(0);
  expect(r.cut.events).toEqual(['speech-started@0', 'speech-ended@200', 'request-completed@200']);
  expect(r.paused.before).toBeLessThan(EXACT);
  expect(r.paused.gap).toBe(0);
  expect(r.paused.resumed).toBeLessThan(EXACT);
  expect(r.paused.after).toBe(0);
  expect(r.paused.events).toEqual(['speech-started@0', 'speech-ended@300', 'request-completed@300']);
  expect(r.cancelled.tone).toBeLessThan(EXACT);
  expect(r.cancelled.after).toBe(0);
  expect(r.malformed.peak).toBe(0);
  // The decoder's rejection arrives after the start call: queued at the processed time (0, before the first suspend point).
  expect(r.malformed.events.filter((e: string) => e.startsWith('runtime-error'))).toEqual(['runtime-error@0:speech-audio']);
  expect(r.malformed.events).toContain('speech-ended@350');
});
