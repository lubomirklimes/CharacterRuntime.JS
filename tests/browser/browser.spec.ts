import { expect, test, type Page } from '@playwright/test';
import { open } from './helpers.js';

// Real-browser verification of the SDK: the same portable runtime in the browser's JavaScript engine (conformance), Canvas 2D rendering,
// Web Audio output, pointer events, Web Speech and disposal. The page loads the built package from /dist.

// The conformance runner of tools/conformance (built by tsconfig.tools.json into /build) runs against the BUILT PACKAGE: an import map
// redirects its imports of /build/src/ to /dist/, and the test checks that no module was loaded from /build/src/.
const CONFORMANCE_PAGE = '/tests/browser/conformance-dist.html';
const CONFORMANCE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>conformance</title>
<script type="importmap">{"imports": {"/build/src/": "/dist/"}}</script></head><body>
<script type="module">window.ready = true;</script></body></html>`;

interface BrowserOutcome {
  label: string; ran: boolean; total: number; passed: number; suiteSha256: string | null; problems: string[]; failures: string[];
  checkerFailures: string[];
}

async function runConformanceInBrowser(page: Page, suites: string[]): Promise<{ outcomes: BrowserOutcome[]; fromBuildSrc: string[]; fromDist: number }> {
  await page.route('**' + CONFORMANCE_PAGE, (route) => route.fulfill({ contentType: 'text/html', body: CONFORMANCE_HTML }));
  await page.goto(CONFORMANCE_PAGE);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
  return page.evaluate(async (names: string[]) => {
    const { runSuites } = await import('/build/tools/conformance/suites.js' as string);
    const files = new Map<string, Uint8Array>();
    const fetchBytes = async (path: string) => {
      const response = await fetch('/conformance/' + path);
      if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    };
    for (const manifestPath of ['manifest.json', 'pack/manifest.json', 'script/manifest.json']) {
      const bytes = await fetchBytes(manifestPath);
      files.set(manifestPath, bytes);
      const manifest = JSON.parse(new TextDecoder().decode(bytes)) as { fixtures: { file: string }[]; inputs: { file: string }[] };
      await Promise.all([...manifest.fixtures, ...manifest.inputs].map(async (f) => files.set(f.file, await fetchBytes(f.file))));
    }
    const outcomes = await runSuites((path: string) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error('Missing file ' + path);
      return bytes;
    }, names);
    const loaded = performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname);
    return {
      outcomes: outcomes.map((o: any) => ({
        label: o.label, ran: o.ran, total: o.total, passed: o.passed, suiteSha256: o.suiteSha256, problems: o.problems,
        failures: o.failures.map((f: { id: string }) => f.id),
        checkerFailures: o.fixtures.filter((f: any) => !f.pass && JSON.stringify(f.actual) === '{"runnerError":"script-checker"}').map((f: any) => f.id),
      })),
      fromBuildSrc: loaded.filter((p) => p.startsWith('/build/src/')),
      fromDist: loaded.filter((p) => p.startsWith('/dist/')).length,
    };
  }, suites);
}

test('runs the shared runtime conformance suite in the browser through the built package with the published digests', async ({ page }) => {
  const { outcomes, fromBuildSrc, fromDist } = await runConformanceInBrowser(page, ['runtime', 'runtime-1.0']);
  expect(fromBuildSrc).toEqual([]);
  expect(fromDist).toBeGreaterThan(20);
  const runtime = outcomes.find((o) => o.label === 'runtime')!;
  expect(runtime.failures).toEqual([]);
  expect(runtime.problems).toEqual([]);
  expect([runtime.total, runtime.passed, runtime.suiteSha256]).toEqual([430, 430, '1ad305cb5a4676cfa3b58072afb8309862804fb7e0681cfb0e23b1b3816e8680']);
  const baseline = outcomes.find((o) => o.label === 'runtime-1.0')!;
  expect(baseline.problems).toEqual([]);
  expect([baseline.total, baseline.passed, baseline.suiteSha256]).toEqual([371, 371, '9c0f5d4dda9b8fb821fe5c079517816471fc1d15201810abf4230e733b6cb320']);
});

test('steps the runtime suite to the reported due times in the browser exactly as in 1 ms steps (Runtime.md §4.7)', async ({ page }) => {
  await runConformanceInBrowser(page, []);
  const result = await page.evaluate(async () => {
    const { checkSuiteGranularity } = await import('/build/tools/conformance/runner.js' as string);
    const files = new Map<string, Uint8Array>();
    const fetchBytes = async (path: string) => new Uint8Array(await (await fetch('/conformance/' + path)).arrayBuffer());
    const manifestBytes = await fetchBytes('manifest.json');
    files.set('manifest.json', manifestBytes);
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as { fixtures: { file: string }[]; inputs: { file: string }[] };
    await Promise.all([...manifest.fixtures, ...manifest.inputs].map(async (f) => files.set(f.file, await fetchBytes(f.file))));
    const checks = await checkSuiteGranularity((path: string) => files.get(path)!, undefined, ['due']);
    return { total: checks.length, different: checks.filter((c: { differences: Record<string, string | null> }) => c.differences['due'] !== null).map((c: { id: string }) => c.id) };
  });
  expect(result.total).toBe(235);
  expect(result.different).toEqual([]);
});

test('runs the CharacterPack conformance suite in the browser through the built package (synchronous and asynchronous API)', async ({ page }) => {
  const { outcomes, fromBuildSrc } = await runConformanceInBrowser(page, ['pack']);
  expect(fromBuildSrc).toEqual([]);
  expect(outcomes.map((o) => o.label)).toEqual(['pack (sync)', 'pack (async)']);
  for (const o of outcomes) {
    // The pack bridge hooks (tools/conformance/suites.ts: the CharacterScript checker and pack-script-resources) are set: the run is complete.
    expect(o.total).toBe(272);
    expect(o.checkerFailures).toEqual([]);
    expect(o.failures).toEqual([]);
    expect(o.problems).toEqual([]);
    expect(o.suiteSha256).toBe('fbe20260e3599d9030d6d2d4cd5ae4da1ad0ea688b562350cafe4be90dfe4079');
  }
});

test('runs the CharacterScript conformance suite in the browser, including the four-granularity rule', async ({ page }) => {
  const { outcomes, fromBuildSrc } = await runConformanceInBrowser(page, ['script']);
  expect(fromBuildSrc).toEqual([]);
  const script = outcomes[0]!;
  expect(script.ran).toBe(true);
  expect(script.failures).toEqual([]);
  expect(script.problems).toEqual([]);
  expect([script.total, script.suiteSha256]).toEqual([354, 'a19f5c23ab5c0b37e5a44a42d84011953084d51ef01ea2a76202eab50c9b32c8']);
});

test('renders composed frames into a canvas with transparency, scale and high-DPI backing', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, ManualClock } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/baseline.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const clock = new ManualClock();
    const host = new BrowserCharacterHost(document.getElementById('stage'), { clock, audio: false, speech: false, autoStart: false, pixelRatio: 1 });
    const source = CharacterSource.fromBytes(bytes, 'baseline');
    const agent = host.add(source, { visibility: 'visible', idle: false, position: { x: 30, y: 40 } });
    agent.play(agent.animations[0]);
    host.tick();
    const canvas = host.canvasOf(agent) as HTMLCanvasElement;
    const frame = agent.currentFrame;
    const expected = agent.composeFrame();
    const drawn = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let differences = 0, opaque = 0, transparent = 0;
    for (let i = 0; i < drawn.length; i += 4) {
      if (drawn[i + 3] !== expected.pixels[i + 3] || (drawn[i + 3] === 255 && (drawn[i] !== expected.pixels[i] || drawn[i + 1] !== expected.pixels[i + 1] || drawn[i + 2] !== expected.pixels[i + 2]))) differences++;
      if (drawn[i + 3] === 255) opaque++;
      if (drawn[i + 3] === 0) transparent++;
    }
    const redraws = host.rendererOf(agent).statistics.redraws;
    host.tick();
    host.tick();
    const redrawsAfterIdleTicks = host.rendererOf(agent).statistics.redraws;
    const transform = (canvas.parentElement as HTMLElement).style.transform;
    const initial = [canvas.width, canvas.height];
    agent.scale = 2;
    const hiDpi = new BrowserCharacterHost(document.createElement('div'), { clock, audio: false, speech: false, autoStart: false, pixelRatio: 2 });
    const second = hiDpi.add(source, { visibility: 'visible', idle: false, scale: 1.5 });
    second.play(second.animations[0]);
    hiDpi.tick();
    host.tick();
    const secondCanvas = hiDpi.canvasOf(second) as HTMLCanvasElement;
    const out = {
      width: frame.width, height: frame.height, canvas: initial, differences, opaque, transparent, redraws, redrawsAfterIdleTicks, transform,
      scaled: [canvas.width, canvas.height, canvas.style.width], hiDpi: [secondCanvas.width, secondCanvas.height, secondCanvas.style.width],
    };
    host.dispose();
    hiDpi.dispose();
    return out;
  });
  expect(result.canvas).toEqual([result.width, result.height]);
  expect(result.differences).toBe(0);
  expect(result.opaque).toBeGreaterThan(0);
  expect(result.transparent).toBeGreaterThan(0);
  expect(result.redrawsAfterIdleTicks).toBe(result.redraws);
  expect(result.transform).toBe('translate(30px, 40px)');
  expect(result.scaled).toEqual([result.width * 2, result.height * 2, `${result.width * 2}px`]);
  expect(result.hiDpi).toEqual([result.width * 3, result.height * 3, `${result.width * 1.5}px`]);
});

test('delivers pointer events with character coordinates and an opacity hit test', async ({ page }) => {
  await open(page);
  const setup = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, ManualClock } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/baseline.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const host = new BrowserCharacterHost(document.getElementById('stage'), { clock: new ManualClock(), audio: false, speech: false, autoStart: false, pixelRatio: 1 });
    const agent = host.add(CharacterSource.fromBytes(bytes), { visibility: 'visible', idle: false, position: { x: 100, y: 50 } });
    agent.play(agent.animations[0]);
    host.tick();
    const events: { type: string; x: number; y: number; opaque: boolean }[] = [];
    host.onPointer((e: any) => events.push({ type: e.type, x: e.x, y: e.y, opaque: e.opaque }));
    (window as any).pointerEvents = events;
    (window as any).pointerHost = host;
    const pixels = agent.composeFrame().pixels as Uint8ClampedArray;
    const width = agent.currentFrame.width;
    let opaque = -1, clear = -1;
    for (let i = 0; i < pixels.length / 4; i++) {
      if (opaque < 0 && pixels[i * 4 + 3] === 255) opaque = i;
      if (clear < 0 && pixels[i * 4 + 3] === 0) clear = i;
    }
    const rect = host.canvasOf(agent).getBoundingClientRect();
    return { left: rect.left, top: rect.top, opaque: [opaque % width, Math.floor(opaque / width)], clear: [clear % width, Math.floor(clear / width)] };
  });
  await page.mouse.click(setup.left + setup.opaque[0]! + 0.5, setup.top + setup.opaque[1]! + 0.5);
  await page.mouse.click(setup.left + setup.clear[0]! + 0.5, setup.top + setup.clear[1]! + 0.5);
  const events = await page.evaluate(() => (window as any).pointerEvents.filter((e: { type: string }) => e.type === 'click'));
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ opaque: true });
  expect([Math.floor(events[0].x), Math.floor(events[0].y)]).toEqual(setup.opaque);
  expect(events[1]).toMatchObject({ opaque: false });
  const after = await page.evaluate(() => {
    const host = (window as any).pointerHost;
    const canvas = host.canvasOf(host.agents[0]);
    host.dispose();
    const before = (window as any).pointerEvents.length;
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return { children: document.getElementById('stage')!.children.length, delivered: (window as any).pointerEvents.length - before, agents: host.agents.length };
  });
  expect(after).toEqual({ children: 0, delivered: 0, agents: 0 });
});

test('presents the characters a script loads and removes them when the script unloads them', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, ManualClock, AgentHost } = (window as any).runtime;
    const { CharacterScript, ScriptBindings, ScriptHost } = await import('/dist/script/index.js' as string);
    const text = await (await fetch('/conformance/inputs/baseline.b64')).text();
    const source = CharacterSource.fromBytes(Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0)));
    const stage = document.getElementById('stage')!;
    const clock = new ManualClock();
    const host = new BrowserCharacterHost(stage, { clock, audio: false, speech: false, autoStart: false, pixelRatio: 1 });
    const scripts = new ScriptHost(host.host, clock);
    scripts.onCharacterLoaded = (e: any) => host.attach(e.agent);
    scripts.onCharacterUnloaded = (e: any) => host.remove(e.agent);
    const tree = CharacterScript.parse('Version 1.0\nDim C As Character\nPublic Sub Main()\n    Set C = LoadCharacter("c")\n    C.Left = 40\n    C.Show\nEnd Sub\n').tree;
    const instance = scripts.createInstance(tree, new ScriptBindings({ resolver: { characters: (id: string) => (id === 'c' ? source : null) } })).get();
    instance.run('Main').get();
    scripts.advance(2000);
    host.tick();
    const agent = host.agents[0];
    const canvas = host.canvasOf(agent);
    const shown = { agents: host.agents.length, canvas: canvas !== null, display: (canvas?.parentElement as HTMLElement | null)?.style.display, children: stage.children.length };
    host.attach(agent); // twice: harmless
    const twice = stage.children.length;
    const foreign = new AgentHost(clock).create(source);
    let refused = '';
    try {
      host.attach(foreign);
    } catch (e) {
      refused = (e as Error).message;
    }
    instance.dispose();
    const after = { agents: host.agents.length, children: stage.children.length, canvas: host.canvasOf(agent) };
    scripts.dispose();
    host.dispose();
    return { shown, twice, refused, after };
  });
  expect(result.shown).toEqual({ agents: 1, canvas: true, display: 'block', children: 2 });
  expect(result.twice).toBe(2);
  expect(result.refused).toMatch(/not on this host/);
  expect(result.after).toEqual({ agents: 0, children: 0, canvas: null });
});

test('plays sound effects through Web Audio voices, concurrently, and closes the context on disposal', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const { WebAudioEngine } = (window as any).runtime;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    const mute = context.createGain();
    mute.gain.value = 0;
    analyser.connect(mute).connect(context.destination);
    (window as any).audioTest = { context, analyser, engine: new WebAudioEngine({ context, destination: analyser }), initial: context.state };
  });
  await page.mouse.click(10, 10);
  const result = await page.evaluate(async () => {
    const { WaveAudio } = (window as any).runtime;
    const { context, analyser, engine, initial } = (window as any).audioTest;
    for (let i = 0; i < 50 && context.state !== 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    const rate = 8000, n = rate; // one second of a 440 Hz square wave
    const data = new Uint8Array(44 + n * 2);
    const view = new DataView(data.buffer);
    const ascii = (at: number, s: string) => { for (let i = 0; i < 4; i++) data[at + i] = s.charCodeAt(i); };
    ascii(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) view.setInt16(44 + i * 2, Math.floor((i * 440) / rate) % 2 ? 12000 : -12000, true);
    const clip = WaveAudio.read(data);
    const rms = () => {
      const buffer = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(buffer);
      return Math.sqrt(buffer.reduce((s, v) => s + v * v, 0) / buffer.length);
    };
    const silentBefore = rms();
    const output = engine.createOutput();
    output.play(clip, 0);
    // Peak levels over short windows (single analyser reads depend on scheduling under load).
    const peak = async (ms: number) => { let m = 0; for (const end = performance.now() + ms; performance.now() < end;) { m = Math.max(m, rms()); await new Promise((r) => setTimeout(r, 10)); } return m; };
    await new Promise((r) => setTimeout(r, 100));
    const playing = await peak(150);
    output.stop();
    await new Promise((r) => setTimeout(r, 250));
    const stopped = rms();
    const second = engine.createOutput(), third = engine.createOutput();
    second.play(clip, 500);
    third.play(clip, 0);
    await new Promise((r) => setTimeout(r, 60));
    const concurrent = await peak(150);
    engine.dispose();
    const stateAfterDispose = engine.state;
    return { initial, running: context.state, silentBefore, playing, stopped, concurrent, stateAfterDispose };
  });
  expect(result.running).toBe('running');
  expect(result.silentBefore).toBe(0);
  expect(result.playing).toBeGreaterThan(0.1);
  expect(result.stopped).toBe(0);
  expect(result.concurrent).toBeGreaterThan(result.playing);
  expect(result.stateAfterDispose).toBe('closed');
  test.info().annotations.push({ type: 'audio', description: `AudioContext initially ${result.initial}; signal RMS ${result.playing.toFixed(3)} measured at an AnalyserNode (device output is not observable).` });
});

test('hosts agents end to end: speech request lifecycle, balloon, mouth cleanup and disposal over a deterministic speech backend', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { BrowserCharacterHost, CharacterSource, WebSpeechProvider } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/runtime.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    // No system voices or audio device are needed: the scripted backend has the browser's queue semantics and lists no voices.
    const synthesis = new (window as any).ScriptedSynthesis();
    const speech = new WebSpeechProvider({ synthesis, timing: 'paced' });
    const host = new BrowserCharacterHost(document.getElementById('stage'), { speech, audio: false });
    const agent = host.add(CharacterSource.fromBytes(bytes), { visibility: 'visible', idle: false, speechEnabled: true, balloonEnabled: true });
    const events: any[] = [];
    host.onEvents((batch: any[]) => events.push(...batch));
    const request = agent.speak('Hello from the browser.');
    let balloonText = '';
    for (let i = 0; i < 200 && request.status !== 'completed'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const balloon = document.querySelector('#stage [role=status]') as HTMLElement | null;
      if (balloon && balloon.style.display === 'block') balloonText = balloon.textContent ?? '';
    }
    const whileSpeaking = speech.statistics;
    synthesis.finish(); // the browser reports the end of the utterance
    for (let i = 0; i < 60 && agent.balloon.visible; i++) await new Promise((r) => setTimeout(r, 50)); // auto-hide after 1.5 s
    const balloonDisplay = (document.querySelector('#stage [role=status]') as HTMLElement).style.display;
    const stats = speech.statistics;
    const mouths = events.filter((e) => e.type === 'mouth');
    host.dispose();
    speech.dispose(); // the host disposes only a provider it created
    return {
      status: request.status, balloonText, balloonDisplay, whileSpeaking, stats, lastMouth: mouths.at(-1)?.shape, mouths: mouths.length,
      ended: events.find((e) => e.type === 'speech-ended')?.completed, frameMouth: agent.currentFrame.mouth, children: document.getElementById('stage')!.children.length,
      available: speech.available, handlersReleased: synthesis.spoken.every((u: any) => u.onend === null && u.onerror === null),
    };
  });
  expect(result.status).toBe('completed');
  expect(result.balloonText).toContain('Hello');
  expect(result.balloonDisplay).toBe('none');
  expect(result.whileSpeaking).toMatchObject({ voices: 0, submitted: 1, started: 1, ended: 0 });
  expect(result.stats).toMatchObject({ submitted: 1, started: 1, ended: 1, errors: 0, cancelled: 0 });
  expect(result.ended).toBe(true);
  expect(result.mouths).toBeGreaterThan(0);
  expect(result.lastMouth).toBeNull();
  expect(result.frameMouth).toBeNull();
  expect(result.children).toBe(0);
  expect(result.available).toBe(false);
  expect(result.handlersReleased).toBe(true);
});

test('drives agents from animation frames in real time, uploads each distinct frame once and stops the loop on disposal', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { AnimationFrameClock, BrowserCharacterHost, CharacterSource } = (window as any).runtime;
    const text = await (await fetch('/conformance/inputs/baseline.b64')).text();
    const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const clock = new AnimationFrameClock();
    const host = new BrowserCharacterHost(document.getElementById('stage'), { clock, audio: false, speech: false });
    const source = CharacterSource.fromBytes(bytes);
    const agents = [host.add(source, { visibility: 'visible', idle: false }), host.add(source, { visibility: 'visible', idle: false, position: { x: 200, y: 0 } })];
    const name = agents[0].animations.reduce((a: string, b: string) => (source.character.animations.find((x: any) => x.name === b).frames.length > source.character.animations.find((x: any) => x.name === a).frames.length ? b : a));
    const requests = agents.map((a: any) => { for (let i = 0; i < 3; i++) a.play(name); return a.play(name); });
    const started = performance.now();
    while (requests.some((r: any) => r.status !== 'completed') && performance.now() - started < 20_000) await new Promise((r) => setTimeout(r, 50));
    const distinct = new Set(source.character.animations.find((x: any) => x.name === name).frames.map((f: any) => JSON.stringify(f.layers))).size;
    const stats = agents.map((a: any) => host.rendererOf(a).statistics);
    const runningBefore = clock.running;
    host.dispose();
    return { statuses: requests.map((r: any) => r.status), elapsed: performance.now() - started, endedAt: requests[0].endedAtMs, distinct, stats, runningBefore, runningAfter: clock.running };
  });
  expect(result.statuses).toEqual(['completed', 'completed']);
  expect(result.runningBefore).toBe(true);
  expect(result.runningAfter).toBe(false);
  for (const s of result.stats) expect(s.uploads).toBeLessThanOrEqual(result.distinct);
  for (const s of result.stats) expect(s.redraws).toBeGreaterThanOrEqual(s.uploads);
});
