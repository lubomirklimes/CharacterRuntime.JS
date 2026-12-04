import { expect, test, type Page } from '@playwright/test';
import { buildAcs, pcm16Sound, type ImageSpec } from '../../../tests/helpers/acs-builder.js';
import { mp3Wave } from '../../../tests/helpers/mp3.js';
import { enc, TestPack } from '../../../tests/pack/kit.js';

// CharacterPlayer.Web in a real browser, served from its production build below a subdirectory by a plain static server (no development
// server). Characters are synthetic ACS files built by the tests; speech uses a scripted stand-in for the page's speechSynthesis
// (single page queue, utterances take 50 ms per character) so the tests do not depend on installed voices or an audio device. Web Audio is
// instrumented to observe what the player's audio adapter starts.

test.use({ viewport: { width: 1440, height: 900 } });

/** A 64 × 64 frame with a transparent 8-pixel border around an opaque body. */
function body(index: number): ImageSpec {
  const pixels: number[] = [];
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) pixels.push(x >= 8 && x < 56 && y >= 8 && y < 56 ? index : 0);
  return { width: 64, height: 64, pixels };
}

function character(name: string): Buffer {
  const mouths = [0, 1, 2, 3, 4, 5, 6].map((shape) => [shape, 0, 2, 24, 40] as const);
  return Buffer.from(buildAcs({
    name, width: 64, height: 64, transparent: 0,
    palette: [0x000000, 0x3070c0, 0xd08030, 0x202020],
    images: [body(1), body(2), { width: 16, height: 8, pixels: new Array(128).fill(3) }],
    sounds: [pcm16Sound(200), mp3Wave()],
    animations: [
      { name: 'RestPose', frames: [{ ms: 100, layers: [[0, 0, 0]] }] },
      { name: 'Greet', frames: [{ ms: 150, layers: [[0, 0, 0]], sound: 0 }, { ms: 150, layers: [[1, 0, 0]] }, { ms: 150, layers: [[0, 0, 0]] }] },
      { name: 'Wave', frames: [{ ms: 150, layers: [[1, 0, 0]] }, { ms: 150, layers: [[0, 0, 0]] }] },
      { name: 'Chime', frames: [{ ms: 300, layers: [[0, 0, 0]], sound: 1 }] },
      { name: 'Show', frames: [{ ms: 100, layers: [[0, 0, 0]] }] },
      { name: 'Hide', frames: [{ ms: 100, layers: [[1, 0, 0]] }] },
      { name: 'Speak', frames: [{ ms: 100, layers: [[0, 0, 0]], mouths }] },
      { name: 'Idle1', frames: [{ ms: 400, layers: [[0, 0, 0]] }] },
    ],
    states: {
      Showing: ['Show'], Hiding: ['Hide'], Speaking: ['Speak'], IdlingLevel1: ['Idle1'],
      GesturingLeft: ['Wave'], GesturingRight: ['Wave'], GesturingUp: ['Wave'], GesturingDown: ['Wave'],
    },
  }));
}

async function openPlayer(page: Page, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript(() => {
    // Deterministic page speech: one queue, cancel() empties it and reports `interrupted`, an utterance takes 50 ms per character.
    class ScriptedSynthesis extends EventTarget {
      spoken: string[] = [];
      cancels = 0;
      current: SpeechSynthesisUtterance | null = null;
      pending: SpeechSynthesisUtterance[] = [];
      timer = 0;
      getVoices() { return []; }
      speak(u: SpeechSynthesisUtterance) { this.pending.push(u); this.next(); }
      next() {
        if (this.current || this.pending.length === 0) return;
        const u = (this.current = this.pending.shift()!);
        this.spoken.push(u.text);
        setTimeout(() => u.onstart?.(new Event('start') as SpeechSynthesisEvent), 0);
        this.timer = window.setTimeout(() => { if (this.current === u) { this.current = null; u.onend?.(new Event('end') as SpeechSynthesisEvent); this.next(); } }, u.text.length * 50);
      }
      cancel() {
        this.cancels++;
        clearTimeout(this.timer);
        const all = [this.current, ...this.pending].filter((u): u is SpeechSynthesisUtterance => u !== null);
        this.current = null;
        this.pending = [];
        setTimeout(() => all.forEach((u) => u.onerror?.({ error: 'interrupted' } as SpeechSynthesisErrorEvent)), 0);
      }
    }
    const synthesis = new ScriptedSynthesis();
    Object.defineProperty(window, 'speechSynthesis', { value: synthesis, configurable: true });
    (window as any).scriptedSpeech = synthesis;
    // Web Audio instrumentation: buffers started by the player's audio adapter and MPEG decodes.
    const audio = { starts: [] as number[], decodes: 0, contexts: [] as AudioContext[] };
    (window as any).audioProbe = audio;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args: Parameters<typeof start>) {
      audio.starts.push(this.buffer?.duration ?? 0);
      return start.apply(this, args);
    };
    const decode = BaseAudioContext.prototype.decodeAudioData;
    BaseAudioContext.prototype.decodeAudioData = function (this: BaseAudioContext, ...args: any[]) {
      audio.decodes++;
      return (decode as any).apply(this, args);
    };
    const Native = window.AudioContext;
    window.AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) {
        super(options);
        audio.contexts.push(this);
      }
    };
  });
  await page.goto('./' + query);
  await expect(page.locator('#status')).toHaveText('Ready.');
  return errors;
}

async function load(page: Page, name: string, file = name): Promise<void> {
  const before = await page.locator('#character-list li[role=option]').count();
  await page.setInputFiles('#file-input', { name: `${file}.acs`, mimeType: 'application/octet-stream', buffer: character(name) });
  await expect(page.locator('#character-list li[role=option]')).toHaveCount(before + 1);
}

const requestRow = (page: Page, character: string, target: string | RegExp) =>
  page.locator('#requests-table tbody tr')
    .filter({ has: page.locator('td:nth-child(2)', { hasText: new RegExp(`^${character.replace(/[()]/g, '\\$&')}$`) }) })
    .filter({ has: page.locator('td:nth-child(4)', { hasText: target }) });

const status = (page: Page, character: string, target: string | RegExp) => requestRow(page, character, target).last().locator('td:nth-child(8)');
const now = (page: Page, field: string) => page.locator(`#live-${field}`);

async function pick(page: Page, list: 'animation' | 'state', name: string): Promise<void> {
  await page.locator(`#${list}-list li`).filter({ hasText: new RegExp(`^${name}$`) }).first().click();
}

async function selectCharacter(page: Page, name: string): Promise<void> {
  await page.locator('#character-list li').filter({ has: page.locator('.name', { hasText: new RegExp(`^${name.replace(/[()]/g, '\$&')}$`) }) }).click();
  await expect(page.locator('#character-list li[aria-selected=true] .name')).toHaveText(name);
}

/** Turns word balloons on for the selected character (a session setting; the synthetic characters have no balloon block). */
async function enableBalloon(page: Page): Promise<void> {
  await page.check('#balloon-enabled');
}

test('loads characters from the file picker, a URL and the page address, and selects them', async ({ page }) => {
  const remote = character('Remote');
  await page.route('**/remote/Remote.acs', (route) => route.fulfill({ body: remote, contentType: 'application/octet-stream' }));
  const errors = await openPlayer(page);
  await expect(page.locator('#stage-hint')).toBeVisible();
  await load(page, 'TestBot');
  await expect(page.locator('#stage-hint')).toBeHidden();
  await expect(page.locator('#status')).toContainText('TestBot: 8 animations, 8 states');
  await expect(now(page, 'visibility')).toHaveText('visible'); // shown on open
  await load(page, 'TestBot');
  await expect(page.locator('#character-list .name')).toHaveText(['TestBot', 'TestBot (2)']);
  await expect(page.locator('#character-list li[aria-selected=true] .name')).toHaveText('TestBot (2)');
  await selectCharacter(page, 'TestBot');
  await page.locator('summary', { hasText: 'Character information' }).click();
  await expect(page.locator('#info')).toContainText('ACS 2.1, 64 × 64 px');
  await expect(page.locator('#info')).toContainText('8 animations (0 unavailable), 8 states, 3 images, 2 sounds');

  await page.click('#url-toggle');
  await page.fill('#url-input', new URL('remote/Remote.acs', page.url()).href);
  await page.click('#url-bar button[type=submit]');
  await expect(page.locator('#character-list .name')).toHaveText(['TestBot', 'TestBot (2)', 'Remote']);
  await page.click('#url-toggle');
  await page.fill('#url-input', new URL('remote/Missing.acs', page.url()).href);
  await page.click('#url-bar button[type=submit]');
  await expect(page.locator('#status')).toHaveText(/Cannot open Missing\.acs: .*HTTP 404/);
  await expect(page.locator('#status')).toHaveClass(/error/);

  await page.goto('./?open=remote/Remote.acs');
  await expect(page.locator('#character-list .name')).toHaveText(['Remote']);
  expect(errors.filter((e) => !e.includes('404'))).toEqual([]); // the browser reports the missing URL itself
});

test('plays animations and states, shows and hides, and reports request status from the runtime', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await expect(now(page, 'visibility')).toHaveText('visible');
  await pick(page, 'animation', 'Greet');
  await page.click('#play');
  await expect(status(page, 'TestBot', 'Greet')).toHaveText('completed');
  await expect(page.locator('#status')).toContainText('TestBot.play("Greet") → #');

  // Interrupt: the running and queued requests end as interrupted; the new one completes.
  await page.click('#play');
  await page.click('#play');
  await pick(page, 'animation', 'Wave');
  await page.click('#interrupt');
  await expect(status(page, 'TestBot', 'Wave')).toHaveText('completed');
  await expect(requestRow(page, 'TestBot', 'Greet').locator('td:nth-child(9)', { hasText: 'interrupted' })).not.toHaveCount(0);

  await pick(page, 'state', 'IdlingLevel1');
  await page.click('#play-state');
  await expect(status(page, 'TestBot', 'IdlingLevel1')).toHaveText('completed');

  await page.click('#hide');
  await expect(page.locator('#character-list .sub')).toContainText('hidden');
  await expect(page.locator('#stage canvas')).toBeHidden();
  await page.check('#fast');
  await page.click('#show');
  await expect(page.locator('#character-list .sub')).toContainText('visible');
  await expect(status(page, 'TestBot', 'Show')).toHaveText('completed');

  // Pause holds the queue; Resume continues; Stop all cancels the queue gracefully.
  await page.click('#pause');
  await expect(now(page, 'visibility')).toHaveText('visible, paused');
  await expect(page.locator('#pause')).toHaveText('Resume');
  await pick(page, 'animation', 'Greet');
  await page.click('#play');
  await page.click('#play');
  await expect(now(page, 'queue')).toContainText('Greet');
  await page.click('#pause');
  await expect(now(page, 'visibility')).toHaveText('visible');
  await page.click('#stop-all');
  await expect(now(page, 'queue')).toHaveText('empty');
  await expect(now(page, 'request')).toHaveText(/none|idle/);
  expect(errors).toEqual([]);
});

test('drags characters, walks on a stage click, gestures on right-click and hit-tests transparent pixels', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await load(page, 'TestBot');
  await expect(now(page, 'visibility')).toHaveText('visible');
  const canvases = page.locator('#stage canvas');
  await expect(canvases).toHaveCount(2);

  // Clicking the first character's opaque body selects it; dragging places it (setPosition, not a request).
  const first = (await canvases.nth(0).boundingBox())!;
  const stage = (await page.locator('#stage').boundingBox())!;
  await page.mouse.move(first.x + 32, first.y + 32);
  await page.mouse.down();
  await page.mouse.move(first.x - 18, first.y + 52, { steps: 5 });
  await page.mouse.move(first.x - 68, first.y + 72, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('#character-list li[aria-selected=true] .name')).toHaveText('TestBot');
  const x = Math.round(first.x - stage.x - 100), y = Math.round(first.y - stage.y + 40);
  await expect(now(page, 'position')).toHaveText(`(${x}, ${y}), scale 1`);
  await expect(page.locator('#status')).toHaveText(`TestBot.setPosition(${x}, ${y})`);
  expect(await requestRow(page, 'TestBot', /MoveTo/).count()).toBe(0);

  // A transparent pixel of the character is stage: the click walks the selected character there (its centre to the point).
  const moved = (await canvases.nth(0).boundingBox())!;
  await page.mouse.click(moved.x + 2, moved.y + 2);
  const tx = Math.round(moved.x + 2 - stage.x - 32), ty = Math.round(moved.y + 2 - stage.y - 32);
  await expect(status(page, 'TestBot', `MoveTo ${tx},${ty}`)).toHaveText('completed');
  await expect(now(page, 'position')).toHaveText(`(${tx}, ${ty}), scale 1`);

  // Right-click gestures toward the point; the browser menu is suppressed on the stage only.
  await page.mouse.click(stage.x + 20, stage.y + 20, { button: 'right' });
  await expect(status(page, 'TestBot', 'GestureAt 20,20')).toHaveText('completed');
  const prevented = await page.evaluate(() => {
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    document.querySelector('.toolbar')!.dispatchEvent(e);
    return e.defaultPrevented;
  });
  expect(prevented).toBe(false);

  // Clicking the other character selects it.
  const second = (await canvases.nth(1).boundingBox())!;
  await page.mouse.click(second.x + 32, second.y + 32);
  await expect(page.locator('#character-list li[aria-selected=true] .name')).toHaveText('TestBot (2)');

  // Scale keeps the centre; the canvas follows at the new size.
  await page.click('.scale-preset[data-scale="2"]');
  await expect(now(page, 'position')).toContainText('scale 2');
  await expect.poll(async () => (await canvases.nth(1).boundingBox())!.width).toBe(128);
  expect(errors).toEqual([]);
});

test('edits, runs, stops, replays, saves and loads request sequences of two characters', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await load(page, 'TestBot');
  await page.click('.tab[data-tab=sequence]');
  const add = async (who: string, action: string, text?: string) => {
    await page.selectOption('#step-character', who);
    await page.selectOption('#step-action', action);
    if (text !== undefined) await page.fill('#step-text', text);
    await page.click('#step-add');
  };
  await add('TestBot', 'play', 'Greet');
  await add('TestBot (2)', 'speak', 'Hello there');
  await add('TestBot (2)', 'hide');
  await add('TestBot', 'play', 'Wave');
  await add('TestBot', 'think', 'Removed soon');
  const rows = page.locator('#sequence-table tbody tr');
  await expect(rows).toHaveCount(5);
  await rows.nth(4).locator('button[data-op=remove]').click();
  await rows.nth(3).locator('button[data-op=up]').click(); // Wave before Hide
  await expect(rows.locator('td:nth-child(4)')).toHaveText(['Greet', 'Hello there', 'Wave', '']);
  await expect(rows.nth(2).locator('select')).toHaveValue('TestBot');

  await page.click('#sequence-run');
  await expect(rows.locator('td.state')).toHaveText(['completed', 'completed', 'completed', 'completed'], { timeout: 20_000 });
  await expect(rows.nth(1).locator('td.req')).toContainText('wait #');
  await expect(page.locator('#sequence-status')).toHaveText('Last run: 4/4 step(s) ended');
  await page.click('.tab[data-tab=requests]');
  await expect(status(page, 'TestBot (2)', /^Wait #\d+ \(TestBot\)$/)).toHaveText('completed');
  await page.click('.tab[data-tab=sequence]');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#sequence-save')]);
  const saved = await (await download.createReadStream()).toArray();
  const program = JSON.parse(Buffer.concat(saved).toString('utf8'));
  expect(program).toEqual({
    format: 'CharacterPlayer.Web request sequence', version: 1,
    steps: [
      { character: 'TestBot', action: 'play', text: 'Greet' }, { character: 'TestBot (2)', action: 'speak', text: 'Hello there' },
      { character: 'TestBot', action: 'play', text: 'Wave' }, { character: 'TestBot (2)', action: 'hide' },
    ],
  });

  await page.click('#sequence-clear');
  await expect(rows).toHaveCount(0);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#sequence-load')]);
  await chooser.setFiles({ name: 'sequence.json', mimeType: 'application/json', buffer: Buffer.concat(saved) });
  await expect(rows).toHaveCount(4);
  await expect(page.locator('#status')).toHaveText('Loaded 4 step(s) from sequence.json.');

  // Replay, then stop while it runs: unfinished steps are cancelled by the runtime.
  await page.click('#sequence-replay');
  await expect(rows.nth(0).locator('td.state')).toHaveText(/running|completed/);
  await page.click('#sequence-stop');
  await expect(rows.nth(3).locator('td.state')).toHaveText(/cancelled/);
  await expect(page.locator('#sequence-run')).toBeEnabled();

  const [bad] = await Promise.all([page.waitForEvent('filechooser'), page.click('#sequence-load')]);
  await bad.setFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"x"}') });
  await expect(page.locator('#status')).toHaveText('Cannot load bad.json: The file is not a CharacterPlayer.Web request sequence.');
  await expect(rows).toHaveCount(4);
  expect(errors).toEqual([]);
});

test('speaks with lip-sync, a word balloon and the browser speech lifecycle, and cancels speech', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await expect(now(page, 'visibility')).toHaveText('visible');
  await enableBalloon(page);
  await page.fill('#speech-text', 'Hello from the player test, with several words to read.');
  await page.click('#speak');
  const balloon = page.locator('#stage > div[role=status]');
  await expect(balloon).toBeVisible();
  await expect(balloon).toContainText('Hello');
  await expect(now(page, 'frame')).toContainText(', mouth ');
  await expect(now(page, 'speech')).toContainText('lip-sync approximate');
  await expect(status(page, 'TestBot', /^Speak: Hello from the player/)).toHaveText('running');
  await expect(status(page, 'TestBot', /^Speak: Hello from the player/)).toHaveText('completed', { timeout: 20_000 });
  await expect(balloon).toBeHidden({ timeout: 10_000 });
  await page.click('.tab[data-tab=events]');
  const events = page.locator('#events-table');
  await expect(events).toContainText(/#2 speech started, \d+ ms, voice none, lip-sync approximate/);
  await expect(events).toContainText('#2 browser speech started');
  await expect(events).toContainText('#2 browser speech ended');
  await expect(events).toContainText('#2 speech ended');
  await page.click('.tab[data-tab=requests]');
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken)).toEqual(['Hello from the player test, with several words to read.']);
  await expect(page.locator('#speech-browser')).toContainText('1 submitted, 1 started, 1 ended, 0 error(s)');

  // Cancel speech: the request is cancelled by the runtime, the browser utterance is cancelled, the balloon closes.
  await page.fill('#speech-text', 'A long sentence that will be cancelled before the character finishes speaking it.');
  await page.click('#speak');
  await expect(balloon).toBeVisible();
  await page.click('#speech-cancel');
  await expect(status(page, 'TestBot', /^Speak: A long sentence/)).toHaveText('cancelled');
  await expect(balloon).toBeHidden();
  await page.click('.tab[data-tab=events]');
  await expect(page.locator('#events-table')).toContainText('#3 browser speech cancelled');
  await page.click('.tab[data-tab=requests]');
  await expect(now(page, 'frame')).not.toContainText('mouth');

  // Think shows a thought balloon without speech; the balloon can be dismissed.
  await page.fill('#speech-text', 'Thinking quietly');
  await page.click('#think');
  await expect(balloon).toContainText('Thinking quietly');
  await page.click('#balloon-dismiss');
  await expect(balloon).toBeHidden();
  await expect(status(page, 'TestBot', /^Think: Thinking quietly/)).toHaveText('completed', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken.length)).toBe(2);

  // Speech settings go to the runtime.
  await page.locator('#speech-rate').fill('150');
  await expect(page.locator('#status')).toHaveText('TestBot.speechRatePercent = 150');
  await page.selectOption('#speech-mode', 'off');
  await page.fill('#speech-text', 'Silent');
  await page.click('#speak');
  await expect(status(page, 'TestBot', /^Speak: Silent/)).toHaveText('completed', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken.length)).toBe(2);
  expect(errors).toEqual([]);
});

test('speaks two characters in turn and cancels only the removed character’s speech', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await enableBalloon(page);
  await load(page, 'TestBot');
  await enableBalloon(page);
  await page.fill('#speech-text', 'Second speaks first.');
  await page.click('#speak');
  await selectCharacter(page, 'TestBot');
  await page.fill('#speech-text', 'First answers.');
  await page.click('#speak');
  await expect(status(page, 'TestBot', /First answers/)).toHaveText('completed', { timeout: 20_000 });
  await expect(status(page, 'TestBot (2)', /Second speaks first/)).toHaveText('completed', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken)).toEqual(['Second speaks first.', 'First answers.']);

  // The first character is removed while it speaks; the other one keeps speaking afterwards.
  await page.fill('#speech-text', 'This speech ends with the character being removed from the stage.');
  await page.click('#speak');
  await expect(page.locator('#stage > div[role=status]:visible')).toHaveCount(1);
  await page.click('#remove');
  await expect(page.locator('#character-list .name')).toHaveText(['TestBot (2)']);
  await expect(page.locator('#stage canvas')).toHaveCount(1);
  await expect(page.locator('#stage > div[role=status]')).toHaveCount(1);
  await page.click('.tab[data-tab=events]');
  await expect(page.locator('#events-table')).toContainText('1 request(s) ended with reason disposed');
  await expect(page.locator('#events-table')).toContainText('browser speech cancelled');
  await page.fill('#speech-text', 'Still here.');
  await page.click('#speak');
  await page.click('.tab[data-tab=requests]');
  await expect(status(page, 'TestBot (2)', /Still here/)).toHaveText('completed', { timeout: 20_000 });
  expect(await requestRow(page, 'TestBot', /./).count()).toBe(0);
  expect(errors).toEqual([]);
});

test('plays PCM and MP3 sound effects and recorded MP3 speech through Web Audio', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await expect(now(page, 'visibility')).toHaveText('visible');
  await expect(page.locator('#audio-state')).toHaveText('Audio: suspended'); // no user interaction yet (a file choice is not one)
  await page.click('#audio-enable');
  await expect(page.locator('#audio-state')).toHaveText('Audio: running');
  await expect(page.locator('#audio-enable')).toBeHidden();
  const starts = () => page.evaluate(() => (window as any).audioProbe.starts.length as number);
  await pick(page, 'animation', 'Greet');
  await page.click('#play');
  await expect(status(page, 'TestBot', 'Greet')).toHaveText('completed');
  await expect(now(page, 'effects')).toHaveText(/Effect of request #\d+\./);
  expect(await starts()).toBe(1);
  await pick(page, 'animation', 'Chime');
  await page.click('#play');
  await expect(status(page, 'TestBot', 'Chime')).toHaveText('completed');
  await expect.poll(starts).toBe(2);
  expect(await page.evaluate(() => (window as any).audioProbe.decodes)).toBeGreaterThan(0);

  // Sound effects off: the animation still plays, nothing is started.
  await page.locator('summary', { hasText: 'Session settings' }).click();
  await page.uncheck('#sound-effects');
  await pick(page, 'animation', 'Greet');
  await page.click('#play');
  await expect(requestRow(page, 'TestBot', 'Greet').locator('td:nth-child(8)', { hasText: 'completed' })).toHaveCount(2);
  expect(await starts()).toBe(2);

  // Recorded speech: an MP3 WAVE file spoken with the text in the balloon.
  await page.fill('#speech-text', 'Recorded');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#speak-wave')]);
  await chooser.setFiles({ name: 'tone.wav', mimeType: 'audio/wav', buffer: Buffer.from(mp3Wave()) });
  await expect(status(page, 'TestBot', /^Speak: Recorded/)).toHaveText('completed', { timeout: 20_000 });
  await expect(now(page, 'speech-audio')).toHaveText(/Speech audio sent to the output/);
  await expect.poll(starts).toBe(3);
  expect(errors).toEqual([]);
});

test('keeps a bounded, filterable event history with times and character names', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await load(page, 'TestBot');
  await selectCharacter(page, 'TestBot');
  await page.click('.tab[data-tab=events]');
  await pick(page, 'animation', 'Greet');
  await page.click('#play');
  const table = page.locator('#events-table tbody');
  await expect(table).toContainText('play completed: Greet');
  await expect(table.locator('tr', { hasText: 'play completed: Greet' }).locator('td').nth(2)).toHaveText('Request');
  const first = table.locator('tr').filter({ hasText: 'Opened TestBot.acs' }).first();
  await expect(first.locator('td').nth(0)).toHaveText(/^\s*\d+\.\d{3}$/);
  await expect(first.locator('td').nth(1)).toHaveText('TestBot');
  await expect(table.locator('tr.cat-Frame')).toHaveCount(0);
  await page.click('#events-categories-menu summary');
  await page.check('#events-categories input[data-category=Frame]');
  await expect(page.locator('#events-categories-count')).toHaveText('11/14');
  await expect(table.locator('tr.cat-Frame')).not.toHaveCount(0);
  await page.selectOption('#events-character', 'TestBot');
  await expect(table.locator('tr td:nth-child(2)', { hasText: 'TestBot (2)' })).toHaveCount(0);
  await expect(table.locator('tr td:nth-child(2)', { hasText: /^TestBot$/ })).not.toHaveCount(0);

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#events-export')]);
  const lines = Buffer.concat(await (await download.createReadStream()).toArray()).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines.length).toBeGreaterThan(5);
  expect(lines.every((l) => l.character === 'TestBot' || l.agentId === 0)).toBe(true);

  // Many idle frames: the list shows at most the newest 600 rows.
  await pick(page, 'animation', 'Wave');
  for (let i = 0; i < 40; i++) await page.click('#play');
  await expect(now(page, 'queue')).toHaveText('empty', { timeout: 30_000 });
  expect(await table.locator('tr').count()).toBeLessThanOrEqual(600);

  await page.click('#events-clear');
  await expect(table.locator('tr')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('releases canvases, balloons, speech and audio when characters are removed and the page is left', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await load(page, 'TestBot');
  await load(page, 'TestBot');
  await expect(page.locator('#stage canvas')).toHaveCount(3);
  await expect(page.locator('#stage > div[role=status]')).toHaveCount(3);
  await page.click('#remove');
  await expect(page.locator('#stage canvas')).toHaveCount(2);
  await expect(page.locator('#stage > div[role=status]')).toHaveCount(2);
  await expect(page.locator('#character-list li[aria-selected=true] .name')).toHaveText('TestBot (2)');
  await enableBalloon(page);
  await page.fill('#speech-text', 'Speaking while the page is left.');
  await page.click('#speak');
  await expect(page.locator('#stage > div[role=status]:visible')).toHaveCount(1);

  const after = await page.evaluate(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    await new Promise((r) => setTimeout(r, 50));
    const probe = (window as any).audioProbe;
    return {
      canvases: document.querySelectorAll('#stage canvas').length,
      balloons: document.querySelectorAll('#stage > div[role=status]').length,
      contexts: probe.contexts.map((c: AudioContext) => c.state),
      cancels: (window as any).scriptedSpeech.cancels,
    };
  });
  expect(after.canvases).toBe(0);
  expect(after.balloons).toBe(0);
  expect(after.contexts.length).toBeGreaterThan(0);
  expect(after.contexts.every((s: string) => s === 'closed')).toBe(true);
  expect(after.cancels).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// Package and Script tabs. Packages are built here with the SDK's test kit (tests/pack/kit.ts) from synthetic characters; scripts run in
// the player's frame loop, where the script host is the only thing that moves the logical clock.

/** A synthetic character with the animations and states the conformance examples and the test scripts use. */
function actor(name: string): Buffer {
  const loop = (n: string) => ({ name: n, frames: [{ ms: 100, layers: [[0, 0, 0]] as const, exit: 1, branches: [[0, 100]] as const }, { ms: 100, layers: [[1, 0, 0]] as const }] });
  const simple = (n: string) => ({ name: n, frames: [{ ms: 100, layers: [[0, 0, 0]] as const }, { ms: 100, layers: [[1, 0, 0]] as const }] });
  const mouths = [0, 1, 2, 3, 4, 5, 6].map((shape) => [shape, 0, 2, 24, 40] as const);
  return Buffer.from(buildAcs({
    name, width: 64, height: 64, transparent: 0,
    palette: [0x000000, 0x3070c0, 0xd08030, 0x202020],
    images: [body(1), body(2), { width: 16, height: 8, pixels: new Array(128).fill(3) }],
    animations: [
      { name: 'RestPose', frames: [{ ms: 100, layers: [[0, 0, 0]] }] },
      ...['Greet', 'Wave', 'Explain', 'Congratulate', 'Listen', 'Laugh', 'Show', 'Hide', 'Idle1', 'PointLeft', 'PointRight', 'PointUp', 'PointDown'].map(simple),
      { name: 'Speak', frames: [{ ms: 100, layers: [[0, 0, 0]], mouths }] },
      ...['Dance', 'WalkLeft', 'WalkRight', 'WalkUp', 'WalkDown'].map(loop),
    ],
    states: {
      Showing: ['Show'], Hiding: ['Hide'], Speaking: ['Speak'], IdlingLevel1: ['Idle1'], MovingLeft: ['WalkLeft'], MovingRight: ['WalkRight'],
      MovingUp: ['WalkUp'], MovingDown: ['WalkDown'], GesturingLeft: ['PointLeft'], GesturingRight: ['PointRight'], GesturingUp: ['PointUp'],
      GesturingDown: ['PointDown'],
    },
  }));
}

const PACKED_SCRIPT = `Version 1.0
' A packed dialogue: two packed characters and a localized resource string.
Event Said(ByVal Text As String)
Dim A As Character
Dim B As Character

Public Sub Main()
    Set A = LoadCharacter("ada")
    Set B = LoadCharacter("bit")
    A.Show
    B.Show
    A.Play "Greet"
    RaiseEvent Said(LoadResString("greeting"))
    B.Speak LoadResString("greeting")
End Sub
`;

const FOREVER_PACKED = `Version 1.0
Dim B As Character

Public Sub Main()
    Set B = LoadCharacter("bit")
    B.Show
    Do
        B.Play "Wave"
    Loop
End Sub
`;

/** A package with two characters, a script in two languages, a looping script and a localized text resource. */
function samplePackage(): Buffer {
  const p = new TestPack(TestPack.baseManifest('en,cs'));
  Object.assign(p.manifest, { id: 'org.example.player-test', version: '3.2.1', name: { en: 'Player test', cs: 'Test přehrávače' }, description: { en: 'Two characters talking', cs: 'Dvě postavy' } });
  p.character('ada', actor('ada'));
  p.character('bit', actor('bit'));
  p.script('dialogue', PACKED_SCRIPT, { language: 'en', configure: (e) => (e['title'] = 'Dialogue') });
  p.script('dialogue', PACKED_SCRIPT.replace('two packed characters', 'dvě postavy'), { language: 'cs', configure: (e) => (e['title'] = 'Dialog') });
  p.script('forever', FOREVER_PACKED);
  p.resource('greeting', 'text/plain', enc('Hello'), { language: 'en' });
  p.resource('greeting', 'text/plain', enc('Ahoj'), { language: 'cs' });
  return Buffer.from(p.build());
}

async function openPackage(page: Page, bytes: Buffer, name = 'sample.charpack'): Promise<void> {
  await page.setInputFiles('#file-input', { name, mimeType: 'application/octet-stream', buffer: bytes });
  await expect(page.locator('#tab-package')).toBeVisible();
}

async function loadActor(page: Page, name: string): Promise<void> {
  const before = await page.locator('#character-list li[role=option]').count();
  await page.setInputFiles('#file-input', { name: `${name}.acs`, mimeType: 'application/octet-stream', buffer: actor(name) });
  await expect(page.locator('#character-list li[role=option]')).toHaveCount(before + 1);
}

async function scriptTab(page: Page): Promise<void> {
  await page.click('.tab[data-tab=script]');
  await expect(page.locator('#tab-script')).toBeVisible();
}

/** Replaces the editor text as typed input (the session follows the editor's input events). */
async function setScript(page: Page, text: string): Promise<void> {
  await page.fill('#script-editor', text);
  await expect(page.locator('#script-validate')).toBeEnabled();
}

/** Selects a listed character by its exact display name. */
async function selectListed(page: Page, name: string): Promise<void> {
  await page.locator('#character-list li').filter({ has: page.getByText(name, { exact: true }) }).click();
  await expect(page.locator('#character-list li[aria-selected=true] .name')).toHaveText(name);
}

const scriptTime = async (page: Page) => Number((await page.locator('#script-time').textContent())!.replace(/[^\d.]/g, ''));
const names = (page: Page) => page.locator('#character-list .name');
const scriptEvents = (page: Page) => page.locator('#script-events');

/** Waits until the page has drawn `count` more animation frames (the player's loop runs on them). */
const frames = (page: Page, count: number) => page.evaluate((n) => new Promise<void>((resolve) => {
  let left = n;
  const next = () => (--left <= 0 ? resolve() : requestAnimationFrame(next));
  requestAnimationFrame(next);
}), count);

test('opens a package, validates it at three levels and refuses an invalid one', async ({ page }) => {
  const errors = await openPlayer(page);
  await page.click('.tab[data-tab=package]');
  await expect(page.locator('#package-empty')).toBeVisible();
  await openPackage(page, samplePackage());
  await expect(page.locator('#package-status')).toHaveText('Opened (structure checked)');
  await expect(page.locator('#package-name')).toHaveText('Player test');
  const summary = page.locator('#package-summary');
  await expect(summary).toContainText('org.example.player-test');
  await expect(summary).toContainText('3.2.1');
  await expect(summary).toContainText('Two characters talking');
  await expect(summary).toContainText('en, cs');
  await expect(page.locator('#package-characters tbody tr')).toHaveCount(2);
  await expect(page.locator('#package-scripts tbody tr')).toHaveCount(3);
  await expect(page.locator('#package-resources tbody tr')).toHaveCount(2);
  await expect(page.locator('#package-diagnostics')).toHaveText('No diagnostics.');
  await expect(page.locator('#status')).toHaveText('Opened package org.example.player-test 3.2.1: 2 character(s), 3 script(s), 2 resource(s).');
  for (const level of ['structure', 'content', 'deep'] as const) {
    await page.selectOption('#package-level', level);
    await page.click('#package-validate');
    await expect(page.locator('#package-status')).toHaveText(`Valid (${level})`);
  }
  // The Resource language resolves localized texts.
  await page.selectOption('#package-language', 'cs');
  await expect(page.locator('#package-name')).toHaveText('Test přehrávače');
  await expect(summary).toContainText('Dvě postavy');
  await expect(page.locator('#package-scripts tbody')).toContainText('Dialog');

  // An invalid package replaces the open one and is refused with its diagnostics; Validate is disabled.
  const bad = TestPack.minimal();
  bad.manifestBytes = enc('{"characterpack": ');
  await openPackage(page, Buffer.from(bad.build()), 'bad.charpack');
  await expect(page.locator('#package-status')).toHaveText('Refused');
  await expect(page.locator('#package-status')).toHaveClass(/bad/);
  await expect(page.locator('#package-diagnostics')).toContainText('manifest-syntax (error)');
  await expect(page.locator('#package-validate')).toBeDisabled();
  await expect(page.locator('#package-characters')).toHaveCount(0);
  await expect(page.locator('#status')).toHaveText(/^Package bad\.charpack refused: manifest-syntax/);
  await page.click('#package-close');
  await expect(page.locator('#package-empty')).toBeVisible();
  expect(errors).toEqual([]);
});

test('loads two packed characters and runs a package script with a localized resource in the chosen Resource language', async ({ page }) => {
  const errors = await openPlayer(page);
  await openPackage(page, samplePackage());
  await page.click('button[data-load-character=ada]');
  await page.click('button[data-load-character=bit]');
  await expect(names(page)).toHaveText(['ada', 'bit']);
  await expect(page.locator('#stage canvas')).toHaveCount(2);

  await page.click('button[data-open-script=dialogue]');
  await expect(page.locator('#tab-script')).toBeVisible();
  await expect(page.locator('#script-info')).toContainText('org.example.player-test: dialogue (en)');
  await expect(page.locator('#script-editor')).toHaveValue(PACKED_SCRIPT);
  await expect(page.locator('#script-run')).toBeDisabled();
  await expect(page.locator('#script-run')).toHaveAttribute('title', 'Validate the current text first');
  await page.click('#script-validate');
  await expect(page.locator('#script-status')).toHaveText('Valid');
  await expect(page.locator('#script-bindings tr')).toHaveText([/LoadCharacter\s*ada\s*from the package/, /LoadCharacter\s*bit\s*from the package/, /Resource\s*greeting\s*from the package \(package default\)/]);
  await expect(page.locator('#script-entry')).toHaveValue('Main');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Completed', { timeout: 20_000 });
  await expect(scriptEvents(page)).toContainText('Said("Hello")');
  await expect(names(page)).toHaveText(['ada', 'bit', 'ada (script)', 'bit (script)']);
  await expect(page.locator('#stage canvas')).toHaveCount(4);
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken)).toEqual(['Hello']);

  // Czech: the unmodified package script follows the Resource language; the resource string too.
  await page.click('.tab[data-tab=package]');
  await page.selectOption('#package-language', 'cs');
  await scriptTab(page);
  await expect(page.locator('#script-info')).toContainText('org.example.player-test: dialogue (cs)');
  await expect(page.locator('#script-editor')).toHaveValue(/dvě postavy/);
  await page.click('#script-validate');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Completed', { timeout: 20_000 });
  await expect(scriptEvents(page)).toContainText('Said("Ahoj")');
  await expect(scriptEvents(page)).not.toContainText('Said("Hello")'); // a new Run starts a fresh events list
  // The previous instance was ended by the new Run: still two script characters only.
  await expect(names(page)).toHaveText(['ada', 'bit', 'ada (script)', 'bit (script)']);
  await page.click('#script-end');
  await expect(page.locator('#script-status')).toHaveText('Ended');
  await expect(names(page)).toHaveText(['ada', 'bit']);
  expect(errors).toEqual([]);
});

test('runs a New ▾ template and example with host and character bindings; Run waits for the binding', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await scriptTab(page);
  await page.selectOption('#script-new', '*template');
  await expect(page.locator('#script-editor')).toHaveValue(/HostCharacter\("Assistant"\)/);
  await expect(page.locator('#script-run')).toBeDisabled();
  await page.click('#script-validate');
  // "Assistant" matches no loaded character: the binding is missing and Run stays disabled.
  const binding = page.getByLabel('Host character Assistant');
  await expect(binding).toHaveValue('');
  await expect(page.locator('#script-bindings tr.missing')).toHaveCount(1);
  await expect(page.locator('#script-run')).toBeDisabled();
  await binding.selectOption({ label: 'TestBot' });
  await expect(page.locator('#script-status')).toHaveText('Valid');
  await expect(page.locator('#script-run')).toBeEnabled();
  await expect(page.locator('#script-run')).toHaveAttribute('title', 'Run Main in a new instance (ends the current one)');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Completed', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken)).toEqual(['Hello from CharacterScript!']);
  await page.click('.tab[data-tab=requests]');
  await expect(status(page, 'TestBot', /^Speak: Hello from CharacterScript/)).toHaveText('completed');
  await scriptTab(page);
  await page.click('#script-end');

  // Example 08: two script-controlled characters, loaded as copies of the loaded characters named like the ids.
  await loadActor(page, 'owl');
  await loadActor(page, 'fox');
  await scriptTab(page);
  await page.selectOption('#script-new', '08-parallel.charscript');
  await expect(page.locator('#script-info')).toContainText('08-parallel.charscript');
  await page.click('#script-validate');
  await expect(page.getByLabel('LoadCharacter owl')).toHaveValue(/\d/);
  await expect(page.getByLabel('LoadCharacter fox')).toHaveValue(/\d/);
  await page.click('#script-run');
  await expect(names(page)).toHaveText(['TestBot', 'owl', 'fox', 'owl (script)', 'fox (script)']);
  await expect(page.locator('#script-status')).toHaveText('Completed', { timeout: 30_000 });
  await expect(scriptEvents(page)).toContainText('script-ended');
  expect(errors).toEqual([]);
});

test('shows diagnostics of invalid text, selects their source range and keeps shortcuts out of the editor', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await scriptTab(page);
  const text = 'Version 1.0\nPublic Sub Main()\n    x = = 1\nEnd Sub\n';
  await setScript(page, text);
  await expect(page.locator('#script-status')).toHaveText('Not validated');
  await page.click('#script-validate');
  await expect(page.locator('#script-status')).toHaveText('Invalid');
  await expect(page.locator('#script-run')).toBeDisabled();
  await expect(page.locator('#script-run')).toHaveAttribute('title', 'The script has errors');
  const first = page.locator('#script-diagnostics li.severity-error').first();
  await expect(first).toHaveText(/^3:\d+ error /);
  await first.click();
  await expect(page.locator('#script-editor')).toBeFocused();
  const lineStart = text.indexOf('    x = = 1');
  const column = Number((await first.textContent())!.split(' ')[0]!.split(':')[1]);
  const selection = await page.locator('#script-editor').evaluate((e: HTMLTextAreaElement) => ({ start: e.selectionStart, end: e.selectionEnd }));
  expect(selection.start).toBe(lineStart + column - 1);
  expect(selection.end).toBeGreaterThanOrEqual(selection.start);
  expect(selection.end).toBeLessThanOrEqual(lineStart + '    x = = 1'.length);
  await expect(page.locator('#script-caret')).toHaveText(`3:${column}`);

  // Keyboard: Enter on a diagnostic selects too; Tab reaches the editor; F5/F8 typed in the editor do not drive the selected character.
  await page.locator('#script-editor').evaluate((e: HTMLTextAreaElement) => e.setSelectionRange(0, 0));
  await first.focus();
  await page.keyboard.press('Enter');
  expect(await page.locator('#script-editor').evaluate((e: HTMLTextAreaElement) => e.selectionStart)).toBe(lineStart + column - 1);
  await expect(page.locator('#script-editor')).toHaveValue(text); // the Enter does not reach the editor
  await expect(page.locator('#script-status')).toHaveText('Invalid');
  await page.locator('#script-validate').focus();
  let reached = false;
  for (let i = 0; i < 30 && !reached; i++) {
    await page.keyboard.press('Tab');
    reached = await page.locator('#script-editor').evaluate((e) => e === document.activeElement);
  }
  expect(reached).toBe(true);
  const requests = await page.locator('#requests-table tbody tr').count();
  await page.keyboard.press('F8');
  await page.keyboard.press('F5');
  await page.keyboard.type('x');
  await frames(page, 10);
  await expect(now(page, 'visibility')).toHaveText('visible');
  expect(await page.locator('#requests-table tbody tr').count()).toBe(requests);
  await expect(page.locator('#script-status')).toHaveText('Not validated');
  // Outside the editor the shortcut still works.
  await page.locator('#character-list li[aria-selected=true]').click();
  await page.keyboard.press('F8');
  await expect(now(page, 'visibility')).toHaveText('hidden');
  expect(errors).toEqual([]);
});

const LOOPING = `Version 1.0
Dim A As Character
Dim R As Character

Public Sub Main()
    Set A = HostCharacter("Ann")
    Set R = LoadCharacter("robot")
    R.Show
    Do
        A.Play "Wave"
        A.Play "Greet"
    Loop
End Sub
`;

test('pauses with frozen logical time, steps, resumes, stops, ends and runs again; host characters stay protected', async ({ page }) => {
  const errors = await openPlayer(page);
  await loadActor(page, 'Ann');
  await loadActor(page, 'robot');
  await scriptTab(page);
  await setScript(page, LOOPING);
  await page.click('#script-validate');
  await expect(page.getByLabel('Host character Ann')).toHaveValue(/\d/);
  await expect(page.locator('#script-pause')).toBeDisabled();
  await expect(page.locator('#script-end')).toBeDisabled();
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  await expect(names(page)).toHaveText(['Ann', 'robot', 'robot (script)']);
  await expect(page.locator('#script-resume')).toBeDisabled();
  await expect(page.locator('#script-step')).toBeDisabled();

  // Pause: suspended before a statement; logical time does not move while real time passes.
  await page.click('#script-pause');
  await expect(page.locator('#script-status')).toHaveText(/^Paused at line \d+$/);
  const paused = Number((await page.locator('#script-status').textContent())!.replace(/\D/g, ''));
  expect([9, 10, 11]).toContain(paused); // Do, or one of the two Play statements
  await expect(page.locator('#script-resume')).toBeEnabled();
  await expect(page.locator('#script-step')).toBeEnabled();
  await expect(page.locator('#script-pause')).toBeDisabled();
  const frozen = await page.locator('#script-time').textContent();
  await frames(page, 45); // about 0.75 s: several refreshes of the live view
  await expect(page.locator('#script-time')).toHaveText(frozen!);
  await expect(page.locator('#script-status')).toHaveText(`Paused at line ${paused}`);

  // Step runs one statement and pauses again on the next line.
  await page.click('#script-step');
  await expect(page.locator('#script-status')).toHaveText(/^Paused at line \d+$/);
  await expect(page.locator('#script-status')).not.toHaveText(`Paused at line ${paused}`);
  await page.click('#script-resume');
  await expect(page.locator('#script-status')).toHaveText('Running');
  const resumed = await scriptTime(page);
  await expect.poll(() => scriptTime(page)).toBeGreaterThan(resumed);

  // While the script runs: a manual Play on the host-bound character is a request like any other; Remove is refused with the reason.
  await selectCharacter(page, 'Ann');
  await pick(page, 'animation', 'Laugh');
  await page.click('#play');
  await expect(page.locator('#status')).toContainText('Ann.play("Laugh") → #');
  await page.click('.tab[data-tab=requests]');
  await expect(status(page, 'Ann', 'Laugh')).toHaveText(/queued|running|completed/);
  await expect(requestRow(page, 'robot (script)', 'Show')).not.toHaveCount(0); // script requests are listed with their character
  await page.click('#remove');
  await expect(page.locator('#status')).toHaveText('Ann cannot be removed: bound to the script as host character "Ann" — End the script first.');
  await expect(page.locator('#status')).toHaveClass(/error/);
  await selectListed(page, 'robot (script)');
  await page.click('#remove');
  await expect(page.locator('#status')).toHaveText('robot (script) cannot be removed: owned by the running script — use End in the Script tab.');
  await expect(names(page)).toHaveText(['Ann', 'robot', 'robot (script)']);

  // Stop cancels the executions; the instance and its script character stay until End.
  await scriptTab(page);
  await page.click('#script-stop');
  await expect(page.locator('#script-status')).toHaveText('Cancelled');
  await expect(names(page)).toHaveText(['Ann', 'robot', 'robot (script)']);
  await expect(page.locator('#script-info')).toContainText('Main: Cancelled');
  await expect(page.locator('#script-end')).toBeEnabled();
  await expect(page.locator('#script-stop')).toBeDisabled();
  await page.click('#script-end');
  await expect(page.locator('#script-status')).toHaveText('Ended');
  await expect(names(page)).toHaveText(['Ann', 'robot']);
  await expect(page.locator('#script-end')).toBeDisabled();

  // Run again, twice: each Run ends the previous instance; one script character at a time.
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  await expect(names(page)).toHaveText(['Ann', 'robot', 'robot (script)']);
  await expect(scriptEvents(page).locator('.row.type-script-started')).toHaveCount(1);
  await page.click('#script-end');
  await expect(names(page)).toHaveText(['Ann', 'robot']);
  // Once the instance is gone the host character can be removed.
  await selectCharacter(page, 'Ann');
  await page.click('#remove');
  await expect(names(page)).toHaveText(['robot']);
  expect(errors).toEqual([]);
});

test('closing the package ends its running script and keeps a manually loaded package character', async ({ page }) => {
  const errors = await openPlayer(page);
  await openPackage(page, samplePackage());
  await page.click('button[data-load-character=ada]');
  await expect(names(page)).toHaveText(['ada']);
  await page.click('button[data-open-script=forever]');
  await page.click('#script-validate');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  await expect(names(page)).toHaveText(['ada', 'bit (script)']);
  await page.click('.tab[data-tab=package]');
  await page.click('#package-close');
  await expect(page.locator('#package-empty')).toBeVisible();
  await expect(names(page)).toHaveText(['ada']);
  await expect(page.locator('#stage canvas')).toHaveCount(1);
  await scriptTab(page);
  await expect(page.locator('#script-status')).toHaveText('Ended');
  await expect(page.locator('#script-end')).toBeDisabled();
  // The packaged character keeps working after the package is gone.
  await pick(page, 'animation', 'Wave');
  await page.click('#play');
  await page.click('.tab[data-tab=requests]');
  await expect(status(page, 'ada', 'Wave')).toHaveText('completed');
  expect(errors).toEqual([]);
});

test('exports a request sequence as CharacterScript and runs it from the Script tab', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await load(page, 'TestBot');
  await page.click('.tab[data-tab=sequence]');
  const add = async (who: string, action: string, text?: string) => {
    await page.selectOption('#step-character', who);
    await page.selectOption('#step-action', action);
    if (text !== undefined) await page.fill('#step-text', text);
    await page.click('#step-add');
  };
  await add('TestBot', 'play', 'Greet');
  await add('TestBot (2)', 'speak', 'Exported line');
  await add('TestBot', 'play', 'Wave');
  await page.click('#sequence-export');
  await expect(page.locator('#tab-script')).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/^Exported 3 step\(s\) as CharacterScript/);
  await expect(page.locator('#script-status')).toHaveText('Valid');
  await expect(page.locator('#script-bindings select')).toHaveCount(2);
  for (const select of await page.locator('#script-bindings select').all()) await expect(select).not.toHaveValue('');
  await expect(page.locator('#script-run')).toBeEnabled();
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Completed', { timeout: 20_000 });
  await page.click('.tab[data-tab=requests]');
  await expect(status(page, 'TestBot (2)', /^Speak: Exported line/)).toHaveText('completed');
  await expect(status(page, 'TestBot', 'Wave')).toHaveText('completed');
  expect(await page.evaluate(() => (window as any).scriptedSpeech.spoken)).toEqual(['Exported line']);
  expect(errors).toEqual([]);
});

// String building in a tight loop. Every SLICE iterations a 1 ms Sleep lets logical time pass: one execution may run at most 100,000
// work units at one logical time (CharacterScript.md §17, error 1050).
const HEAVY = `Version 1.0
Public Sub Main()
    Dim i As Long
    Dim s As String
    For i = 1 To ITERATIONS
        s = s & Chr(65 + (i Mod 26))
        If Len(s) > 2000 Then s = Mid(s, 1000)
        If i Mod SLICE = 0 Then Sleep 1
    Next
End Sub
`;
const heavy = (iterations: number, slice: number) => HEAVY.replace('ITERATIONS', String(iterations)).replace('SLICE', String(slice));

test('keeps the page responsive while a CPU-heavy script runs, which completes, hits the work limit or can be stopped', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await scriptTab(page);
  await setScript(page, heavy(400_000, 10_000));
  await page.click('#script-validate');
  await expect(page.locator('#script-status')).toHaveText('Valid');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  // Animation frames keep coming while the script computes (the work is spread over frames by the advance budget).
  const measured = await page.evaluate(() => new Promise<{ count: number; maxGap: number }>((resolve) => {
    const start = performance.now();
    let last = start, maxGap = 0, count = 0;
    const tick = (t: number) => {
      maxGap = Math.max(maxGap, t - last);
      last = t;
      count++;
      if (t - start < 1000) requestAnimationFrame(tick);
      else resolve({ count, maxGap });
    };
    requestAnimationFrame(tick);
  }));
  await expect(page.locator('#script-status')).toHaveText('Running'); // the measurement happened during the computation
  expect(measured.count).toBeGreaterThan(20);
  expect(measured.maxGap).toBeLessThan(250);
  // A click is handled promptly while it computes: switching tabs and back.
  const clicked = Date.now();
  await page.click('.tab[data-tab=requests]');
  await expect(page.locator('#tab-requests')).toBeVisible();
  await scriptTab(page);
  expect(Date.now() - clicked).toBeLessThan(2000);
  await expect(page.locator('#script-status')).toHaveText('Running');
  await expect(page.locator('#script-status')).toHaveText('Completed', { timeout: 90_000 });

  // Without the Sleep the whole loop runs at one logical time: the work limit ends it as an error, the page stays usable.
  await setScript(page, heavy(400_000, 1_000_000));
  await expect(page.locator('#script-info')).toContainText('changed — applies to next Run'); // the completed instance stays shown
  await page.click('#script-validate');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Failed', { timeout: 30_000 });
  await expect(page.locator('#script-info')).toContainText('error 1050');

  // A computation far too long to wait for: Stop ends it.
  await setScript(page, heavy(100_000_000, 10_000));
  await page.click('#script-validate');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  await frames(page, 10);
  await page.click('#script-stop');
  await expect(page.locator('#script-status')).toHaveText('Cancelled');
  await page.click('#script-end');
  await expect(page.locator('#script-status')).toHaveText('Ended');
  expect(errors).toEqual([]);
});

test('advances the host once per frame: logical time follows real time and a manual request starts at its frame', async ({ page }) => {
  const errors = await openPlayer(page);
  await load(page, 'TestBot');
  await scriptTab(page);
  // Logical time (the script host's processed time) follows real time one to one with or without a script.
  const sample = () => page.evaluate(() => new Promise<{ real: number; logical: number }>((resolve) => requestAnimationFrame(() => resolve({
    real: performance.now(), logical: Number(document.querySelector('#script-time')!.textContent!.replace(/[^\d.]/g, '')) * 1000,
  }))));
  const a = await sample();
  await page.waitForFunction((t) => Number(document.querySelector('#script-time')!.textContent!.replace(/[^\d.]/g, '')) * 1000 > t, a.logical + 1500);
  const b = await sample();
  // The live view refreshes every 200 ms: allow that much on either side.
  expect(Math.abs((b.logical - a.logical) - (b.real - a.real))).toBeLessThan(450);

  // A manual Play made between frames is queued at the current logical time and started by the host's tick at that same time: the
  // host's tick never moves the clock on its own.
  await page.click('.tab[data-tab=requests]');
  await pick(page, 'animation', 'Wave');
  await page.click('#play');
  const row = requestRow(page, 'TestBot', 'Wave').last();
  await expect(row.locator('td:nth-child(8)')).toHaveText('completed');
  const queued = Number(await row.locator('td:nth-child(5)').textContent());
  const started = Number(await row.locator('td:nth-child(6)').textContent());
  const ended = Number(await row.locator('td:nth-child(7)').textContent());
  expect(started).toBe(queued);
  expect(ended - started).toBe(300); // two 150 ms frames in logical time
  expect(errors).toEqual([]);
});

test('opens drag-and-dropped characters and packages, and disposes a running script cleanly on reload', async ({ page }) => {
  const errors = await openPlayer(page);
  const acs = [...actor('Dropped')];
  const pack = [...samplePackage()];
  await page.evaluate(({ acs, pack }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(acs)], 'Dropped.acs'));
    transfer.items.add(new File([new Uint8Array(pack)], 'dropped.charpack'));
    for (const type of ['dragenter', 'dragover', 'drop']) window.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, { acs, pack });
  await expect(names(page)).toHaveText(['Dropped']);
  await expect(page.locator('#package-status')).toHaveText('Opened (structure checked)');
  await expect(page.locator('#drop-overlay')).toBeHidden();
  await page.click('button[data-open-script=forever]');
  await page.click('#script-validate');
  await page.click('#script-run');
  await expect(page.locator('#script-status')).toHaveText('Running');
  await expect(names(page)).toHaveText(['Dropped', 'bit (script)']);
  await page.reload();
  await expect(page.locator('#status')).toHaveText('Ready.');
  await expect(page.locator('#stage canvas')).toHaveCount(0);
  await expect(page.locator('#character-list li[role=option]')).toHaveCount(0);
  await page.click('.tab[data-tab=package]');
  await expect(page.locator('#package-empty')).toBeVisible();
  expect(errors).toEqual([]);
});
