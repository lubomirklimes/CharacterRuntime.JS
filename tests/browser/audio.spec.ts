import { expect, test } from '@playwright/test';
import { MP3_WAVE_BASE64 } from '../helpers/mp3.js';
import { installMeter, openEncoded, probeRunningAudio } from './helpers.js';

// MPEG Layer-3 in WAVE through the production path: WaveAudio recognizes the stream, the browser decodes it (decodeAudioData) and the
// Web Audio adapter plays it.
//
// The first test is the mandatory behavioural one: it renders into OfflineAudioContexts and compares the output sample by sample with
// the browser's own decoding of the same bytes. It needs no audio device and assumes nothing about a device clock: the offline context
// only advances while it renders, logical time moves only at its exact `suspend` points, and every asynchronous decode is awaited
// (`settled()`) before rendering. The second test plays on a real-time AudioContext and is skipped with the reason when the context does
// not run or its clock does not advance; it waits on events and on rendered audio (an AudioWorklet meter), never on timer cadence.
// Physical output to a device is not observable in either.

// Sample-exact comparisons: the voice plays the decoded buffer at the context's rate from a whole-sample offset.
const EXACT = 1e-6;

test('decodes MPEG Layer-3 in the browser and plays, stops and skips it through the Web Audio adapter (offline, sample-exact)', async ({ page }) => {
  await openEncoded(page, MP3_WAVE_BASE64);
  const r = await page.evaluate(async (base64) => {
    const { WaveAudio, WebAudioEngine } = (window as any).runtime;
    const kit = (window as any).kit;
    const read = () => WaveAudio.read(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
    const clip = read();

    // Browser decoding of the extracted stream, inspected as PCM: the sample reference of everything below.
    const decoded = await new OfflineAudioContext(1, kit.rate, kit.rate).decodeAudioData(clip.mpegStream.slice().buffer);
    const reference = decoded.getChannelData(0);
    // Frequency from rising zero crossings over the audible span (the encoder adds silent delay and padding).
    let first = -1, last = -1, sum = 0, crossings = 0;
    for (let i = 0; i < reference.length; i++) if (Math.abs(reference[i]!) > 0.05) { if (first < 0) first = i; last = i; }
    for (let i = first + 1; i <= last; i++) {
      sum += reference[i]! * reference[i]!;
      if (reference[i - 1]! < 0 && reference[i]! >= 0) crossings++;
    }
    const span = last - first;
    const decodedInfo = { duration: decoded.duration, channels: decoded.numberOfChannels, rms: Math.sqrt(sum / span), frequency: crossings / (span / decoded.sampleRate) };
    const rms = (x: Float32Array, from: number, to: number) => {
      let s = 0;
      for (let i = from; i < to; i++) s += x[i]! * x[i]!;
      return Math.sqrt(s / (to - from));
    };

    // Play, decoded asynchronously by the platform, then started; stopped at exactly 100 ms of the context's clock.
    const stopAt = kit.samples(100);
    const context = kit.offline(0.5);
    const engine = new WebAudioEngine({ context, unlockTarget: null });
    const output = engine.createOutput();
    void context.suspend(0.1).then(() => {
      output.stop();
      return context.resume();
    });
    output.play(clip, 0);
    let decodeDone = false;
    const settled = output.settled().then(() => (decodeDone = true));
    await Promise.resolve();
    const pendingAfterPlay = !decodeDone; // the platform decodes asynchronously: play() returns before it is decoded
    await settled;
    const rendered: Float32Array = (await context.startRendering()).getChannelData(0);
    const playing = {
      tone: kit.difference(rendered, reference, 0, 0, stopAt), // sample n of the output is sample n of the decoded audio
      rms: rms(rendered, Math.max(first, 0), stopAt),
      stopped: kit.peak(rendered, stopAt), // stop() cuts the audio at the context time it is called
    };
    engine.dispose();

    // A stopped request does not start when the decoding finishes later (a new clip, so it is not decoded yet).
    const lateContext = kit.offline(0.5);
    const lateEngine = new WebAudioEngine({ context: lateContext, unlockTarget: null });
    const late = lateEngine.createOutput();
    const other = read();
    late.play(other, 0);
    const decodedBeforeStop = lateEngine.buffer(other) instanceof AudioBuffer;
    late.stop();
    await late.settled();
    const decodedLater = lateEngine.buffer(other) instanceof AudioBuffer; // the decode did finish, after the stop
    const notStarted = kit.peak((await lateContext.startRendering()).getChannelData(0), 0);
    lateEngine.dispose();

    // A stream the platform cannot decode fails quietly: nothing plays, nothing throws, and the output stays usable.
    const failing = kit.offline(0.5);
    let rejections = 0;
    const proxy = new Proxy(failing, {
      get(target, key) {
        if (key === 'decodeAudioData' && rejections === 0) return () => (rejections++, Promise.reject(new DOMException('Unable to decode', 'EncodingError')));
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const failingEngine = new WebAudioEngine({ context: proxy, unlockTarget: null });
    const failingOutput = failingEngine.createOutput();
    const usableAt = kit.samples(100);
    let threw = false;
    let usable: Promise<void> = Promise.resolve();
    try {
      failingOutput.play(read(), 0);
      await failingOutput.settled();
      // Later, the same output plays a stream that decodes.
      usable = failing.suspend(0.1).then(async () => {
        failingOutput.play(read(), 0);
        await failingOutput.settled();
        await failing.resume();
      });
    } catch {
      threw = true;
    }
    const renderedFailing: Promise<AudioBuffer> = failing.startRendering();
    await usable;
    const failingSamples = (await renderedFailing).getChannelData(0);
    const failed = {
      rejections,
      silent: kit.peak(failingSamples, 0, usableAt),
      usable: kit.difference(failingSamples, reference, usableAt, 0, failingSamples.length),
      usableLevel: kit.peak(failingSamples, usableAt),
    };
    failingEngine.dispose();

    // The engine does not close a context it did not create (it closes one it created). Constructing an AudioContext needs no device.
    const spyClose = (c: AudioContext) => {
      const calls = { n: 0 };
      const close = c.close.bind(c);
      c.close = () => (calls.n++, close());
      return calls;
    };
    const given = new AudioContext();
    const givenCalls = spyClose(given);
    const givenEngine = new WebAudioEngine({ context: given, unlockTarget: null });
    givenEngine.createOutput().play(read(), 0);
    givenEngine.dispose();
    const ownEngine = new WebAudioEngine({ unlockTarget: null });
    const ownCalls = spyClose(ownEngine.ensureContext());
    ownEngine.dispose();
    const ownership = { givenClosed: givenCalls.n, givenState: given.state, ownClosed: ownCalls.n };
    await given.close();

    return {
      clip: { codec: clip.sourceCodec, format: clip.playableFormat, rate: clip.sampleRate, channels: clip.channels, duration: clip.durationMs },
      decodedInfo, pendingAfterPlay, playing, decodedBeforeStop, decodedLater, notStarted, threw, failed, ownership,
    };
  }, MP3_WAVE_BASE64);
  expect(r.clip).toMatchObject({ codec: 0x55, format: 'mpeg-layer3', rate: 22050, channels: 1 });
  expect(r.decodedInfo.channels).toBe(1);
  expect(r.decodedInfo.duration).toBeGreaterThan(0.2);
  expect(r.decodedInfo.duration).toBeLessThan(0.35);
  expect(r.decodedInfo.rms).toBeGreaterThan(0.1);
  expect(Math.abs(r.decodedInfo.frequency - 440)).toBeLessThan(60); // the 440 Hz tone survives encoding and decoding
  expect(r.pendingAfterPlay).toBe(true);
  expect(r.playing.tone).toBeLessThan(EXACT);
  expect(r.playing.rms).toBeGreaterThan(0.05);
  expect(r.playing.stopped).toBe(0);
  expect(r.decodedBeforeStop).toBe(false);
  expect(r.decodedLater).toBe(true);
  expect(r.notStarted).toBe(0);
  expect(r.threw).toBe(false);
  expect(r.failed.rejections).toBe(1);
  expect(r.failed.silent).toBe(0);
  expect(r.failed.usable).toBeLessThan(EXACT);
  expect(r.failed.usableLevel).toBeGreaterThan(0.1);
  expect(r.ownership.givenClosed).toBe(0); // the engine does not close a context it did not create
  expect(r.ownership.givenState).not.toBe('closed');
  expect(r.ownership.ownClosed).toBe(1);
});

test.describe('on a running audio device', () => {
  test.beforeEach(async ({ page }) => {
    await openEncoded(page, MP3_WAVE_BASE64);
    const probe = await probeRunningAudio(page);
    test.skip(probe !== '', probe);
    await installMeter(page);
  });

  test('plays a decoded MPEG Layer-3 clip on a real-time AudioContext and stops it', async ({ page }) => {
    const r = await page.evaluate(async (base64) => {
      const { WaveAudio, WebAudioEngine } = (window as any).runtime;
      const read = () => WaveAudio.read(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
      const context = new AudioContext();
      await context.resume();
      const meter = await (window as any).meter(context);
      const engine = new WebAudioEngine({ context, destination: meter.node, unlockTarget: null });
      const output = engine.createOutput();
      // The decode takes wall-clock time that a loaded machine stretches; a running clock would move the start past the 300 ms clip
      // (the adapter catches up with the elapsed time, verified offline). The clip is therefore decoded and started while the context
      // is suspended, so it sounds from its first sample once the context runs.
      await context.suspend();
      output.play(read(), 0);
      await output.settled();
      await context.resume();
      const from = context.currentTime;
      const playing = await meter.until((q: any) => q.rms > 0.05, from + 1);
      const playingRms = playing ? playing.rms : meter.max.rms;
      output.stop();
      const silent = await meter.until((q: any) => q.peak === 0, context.currentTime + 1);
      const stopped = silent ? silent.peak : meter.last.peak;

      // A stopped request does not start when its decoding finishes later: nothing reaches the graph for longer than the clip.
      const late = engine.createOutput();
      late.play(read(), 0);
      late.stop();
      await late.settled();
      meter.reset();
      await meter.until(() => false, context.currentTime + 0.5);
      const notStarted = meter.max.peak;
      engine.dispose();
      const state = context.state;
      await context.close();
      return { playing: playingRms, stopped, notStarted, state };
    }, MP3_WAVE_BASE64);
    expect(r.playing).toBeGreaterThan(0.05);
    expect(r.stopped).toBe(0);
    expect(r.notStarted).toBe(0);
    expect(r.state).toBe('running'); // the engine does not close a context it did not create
  });
});
