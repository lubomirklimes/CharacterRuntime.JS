import { expect, test, type Page } from '@playwright/test';
import { buildAcs, pcm16Sound, type ImageSpec } from '../../../tests/helpers/acs-builder.js';
import { mp3Wave } from '../../../tests/helpers/mp3.js';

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
  await expect(page.locator('#events-categories-count')).toHaveText('9/12');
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
