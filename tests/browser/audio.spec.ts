import { expect, test } from '@playwright/test';
import { MP3_WAVE_BASE64 } from '../helpers/mp3.js';

// MPEG Layer-3 in WAVE through the production path: WaveAudio recognizes the stream, the browser decodes it (decodeAudioData) and the
// Web Audio adapter plays it. Decoding is verified on the decoded PCM, playback at an AnalyserNode inside the audio graph; physical
// output to a device is not observable here.

test('decodes MPEG Layer-3 in the browser and plays it through the Web Audio adapter', async ({ page }) => {
  await page.goto('/tests/browser/smoke.html');
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  const r = await page.evaluate(async (base64) => {
    const { WaveAudio, WebAudioEngine } = (window as any).runtime;
    const clip = WaveAudio.read(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
    const context = new AudioContext();
    await context.resume();
    // Browser decoding of the extracted stream, inspected as PCM.
    const decoded = await context.decodeAudioData(clip.mpegStream.slice().buffer);
    const pcm = decoded.getChannelData(0);
    // Frequency from rising zero crossings over the audible span (the encoder adds silent delay and padding).
    let first = -1, last = -1, sum = 0, crossings = 0;
    for (let i = 0; i < pcm.length; i++) if (Math.abs(pcm[i]!) > 0.05) { if (first < 0) first = i; last = i; }
    for (let i = first + 1; i <= last; i++) {
      sum += pcm[i]! * pcm[i]!;
      if (pcm[i - 1]! < 0 && pcm[i]! >= 0) crossings++;
    }
    const span = last - first;
    const decodedInfo = { duration: decoded.duration, channels: decoded.numberOfChannels, rms: Math.sqrt(sum / span), frequency: crossings / (span / decoded.sampleRate) };

    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    const mute = context.createGain();
    mute.gain.value = 0;
    analyser.connect(mute).connect(context.destination);
    const rms = () => {
      const b = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(b);
      return Math.sqrt(b.reduce((s, v) => s + v * v, 0) / b.length);
    };
    const engine = new WebAudioEngine({ context, destination: analyser, unlockTarget: null });
    const output = engine.createOutput();
    output.play(clip, 0); // decoded asynchronously by the platform, then started
    let playing = 0;
    for (let i = 0; i < 40 && playing < 0.05; i++) { await new Promise((res) => setTimeout(res, 10)); playing = Math.max(playing, rms()); }
    output.stop();
    await new Promise((res) => setTimeout(res, 100));
    const stopped = rms();
    // A stopped request does not start when the decoding finishes later.
    const late = engine.createOutput();
    const other = WaveAudio.read(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
    late.play(other, 0);
    late.stop();
    await new Promise((res) => setTimeout(res, 150));
    const notStarted = rms();
    engine.dispose();

    // A stream the platform cannot decode fails quietly: nothing plays and the output stays usable.
    const failing = new AudioContext();
    const proxy = new Proxy(failing, {
      get(target, key) {
        if (key === 'decodeAudioData') return () => Promise.reject(new DOMException('Unable to decode', 'EncodingError'));
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const failingAnalyser = failing.createAnalyser();
    failingAnalyser.connect(failing.destination);
    const failingEngine = new WebAudioEngine({ context: proxy, destination: failingAnalyser, unlockTarget: null });
    const failingOutput = failingEngine.createOutput();
    let threw = false;
    try {
      failingOutput.play(other, 0);
      await new Promise((res) => setTimeout(res, 150));
      failingOutput.stop();
    } catch {
      threw = true;
    }
    const b = new Float32Array(failingAnalyser.fftSize);
    failingAnalyser.getFloatTimeDomainData(b);
    failingEngine.dispose();
    await failing.close();
    const state = context.state;
    return { clip: { codec: clip.sourceCodec, format: clip.playableFormat, rate: clip.sampleRate, channels: clip.channels, duration: clip.durationMs }, decodedInfo, playing, stopped, notStarted, threw, failedSilent: b.every((v) => v === 0), state };
  }, MP3_WAVE_BASE64);
  expect(r.clip).toMatchObject({ codec: 0x55, format: 'mpeg-layer3', rate: 22050, channels: 1 });
  expect(r.decodedInfo.channels).toBe(1);
  expect(r.decodedInfo.duration).toBeGreaterThan(0.2);
  expect(r.decodedInfo.duration).toBeLessThan(0.35);
  expect(r.decodedInfo.rms).toBeGreaterThan(0.1);
  expect(Math.abs(r.decodedInfo.frequency - 440)).toBeLessThan(60); // the 440 Hz tone survives encoding and decoding
  expect(r.playing).toBeGreaterThan(0.05);
  expect(r.stopped).toBe(0);
  expect(r.notStarted).toBe(0);
  expect(r.threw).toBe(false);
  expect(r.failedSilent).toBe(true);
  expect(r.state).toBe('running'); // the engine does not close a context it did not create
});
