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

/**
 * Opens the smoke-test page and installs `window.kit` for the encoded speech audio tests: the synthetic MP3 tone of tests/helpers/mp3.ts
 * (a 300 ms 440 Hz sine, MPEG Layer III extracted from its WAVE envelope), offline contexts whose render quantum is 4 ms (32 kHz, so
 * every multiple of 4 ms is an exact `suspend` point and every millisecond a whole number of samples), the browser's own decoding of
 * the tone as the sample reference, and sample comparisons.
 */
export async function openEncoded(page: Page, mp3WaveBase64: string): Promise<void> {
  await open(page);
  await page.evaluate((base64) => {
    const { WaveAudio, EncodedAudio } = (window as any).runtime;
    const tone: Uint8Array = WaveAudio.read(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))).mpegStream.slice();
    const rate = 32_000;
    (window as any).kit = {
      rate,
      tone,
      samples: (ms: number) => Math.round((ms * rate) / 1000),
      encoded: (durationMs: number, bytes: Uint8Array = tone) => new EncodedAudio(bytes, 'audio/mpeg', durationMs),
      offline: (seconds: number) => new OfflineAudioContext(1, Math.round(seconds * rate), rate),
      reference: async () => (await new OfflineAudioContext(1, rate, rate).decodeAudioData(tone.slice().buffer)).getChannelData(0),
      /** Largest |rendered[i] − reference[i − at + from]| for i in [at, to): the reference played from `from` samples, starting at `at`. */
      difference: (rendered: Float32Array, reference: Float32Array, at: number, from: number, to: number) => {
        let max = 0;
        for (let i = at; i < to; i++) max = Math.max(max, Math.abs(rendered[i]! - (reference[i - at + from] ?? 0)));
        return max;
      },
      peak: (rendered: Float32Array, from: number, to = rendered.length) => {
        let max = 0;
        for (let i = from; i < to; i++) max = Math.max(max, Math.abs(rendered[i]!));
        return max;
      },
    };
  }, mp3WaveBase64);
}

/**
 * Installs `window.meter(context)` on the open page: an AudioWorklet that measures every render quantum of what reaches it (its time on
 * the context's clock, peak and RMS) and reports it to the page. Unlike an AnalyserNode polled from timers or animation frames, it sees
 * every rendered sample however the page's event loop is throttled or the machine is loaded. `until(condition, deadline)` resolves with
 * the first measured quantum that meets the condition, or null once the context's clock reaches `deadline` (seconds) without one; it
 * waits on rendered audio only, never on wall-clock time. `max` is the largest peak and RMS measured since the meter was made or reset.
 */
export async function installMeter(page: Page): Promise<void> {
  await page.evaluate(() => {
    const source = `registerProcessor('quantum-meter', class extends AudioWorkletProcessor {
      process(inputs) {
        const channel = inputs[0] && inputs[0][0];
        let peak = 0, sum = 0;
        if (channel) for (let i = 0; i < channel.length; i++) { const v = channel[i]; sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); }
        this.port.postMessage({ time: currentTime, peak, rms: channel ? Math.sqrt(sum / channel.length) : 0 });
        return true;
      }
    });`;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    (window as any).meter = async (context: AudioContext) => {
      await context.audioWorklet.addModule(url);
      const node = new AudioWorkletNode(context, 'quantum-meter', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const mute = context.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(context.destination);
      type Quantum = { time: number; peak: number; rms: number };
      const waiters = new Set<(q: Quantum) => void>();
      const meter = {
        node,
        max: { peak: 0, rms: 0 },
        last: null as Quantum | null,
        reset() { meter.max = { peak: 0, rms: 0 }; },
        until(condition: (q: Quantum) => boolean, deadline: number) {
          return new Promise<Quantum | null>((resolve) => {
            const waiter = (q: Quantum) => {
              if (condition(q)) { waiters.delete(waiter); resolve(q); }
              else if (q.time >= deadline) { waiters.delete(waiter); resolve(null); }
            };
            waiters.add(waiter);
          });
        },
      };
      node.port.onmessage = (e: MessageEvent<Quantum>) => {
        const q = e.data;
        meter.last = q;
        meter.max = { peak: Math.max(meter.max.peak, q.peak), rms: Math.max(meter.max.rms, q.rms) };
        for (const waiter of [...waiters]) waiter(q);
      };
      return meter;
    };
  });
}

/**
 * Whether a real-time AudioContext runs here: '' when it does, otherwise the reason to skip a test that needs it. It resumes a fresh
 * context and waits for a scheduled node's `ended` event (the context's clock advanced); the deadline only decides the capability.
 */
export async function probeRunningAudio(page: Page): Promise<string> {
  return page.evaluate(async () => {
    if (typeof AudioContext !== 'function') return 'Web Audio is not available.';
    const context = new AudioContext();
    try {
      await context.resume();
      const oscillator = context.createOscillator();
      const mute = context.createGain();
      mute.gain.value = 0;
      oscillator.connect(mute).connect(context.destination);
      const ended = new Promise<boolean>((resolve) => (oscillator.onended = () => resolve(true)));
      oscillator.start();
      oscillator.stop(context.currentTime + 0.05);
      const ran = await Promise.race([ended, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]);
      return context.state !== 'running' ? `The AudioContext is ${context.state}, not running.` : ran ? '' : 'The AudioContext clock does not advance (no audio output).';
    } finally {
      await context.close();
    }
  });
}
