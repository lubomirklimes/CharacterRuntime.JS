// Consumer of the runtime entry ('.'): a character from ACS bytes on an AgentHost with a manual clock, Show, Play, Speak and a timed
// Wait advanced to completion; the exports map refuses deep imports.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AgentHost, CharacterSource, ManualClock } from '@lubomirklimes/character-runtime';

const pkg = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('@lubomirklimes/character-runtime/package.json')), 'utf8'));
assert.equal(pkg.name, '@lubomirklimes/character-runtime');

const clock = new ManualClock();
const host = new AgentHost(clock);
const source = CharacterSource.fromBytes(readFileSync('inputs/runtime.acs'), 'runtime.acs');
const agent = host.create(source, { name: 'runtime', idle: false });
assert.ok(agent.animations.includes('Greet'), 'the character lists its animations');
assert.ok(agent.states.includes('SHOWING'), 'the character lists its states');

const events = [];
agent.on((e) => events.push(e));
const show = agent.show();
const play = agent.play('Greet');
const speak = agent.speak('Hello from the package.');
const wait = agent.wait(250);
for (let t = 0; t <= 10_000 && wait.status !== 'completed'; t += 50) {
  clock.set(t);
  host.advance();
}

const completed = events.filter((e) => e.type === 'request-completed').map((e) => `${e.kind}@${e.timeMs}`);
console.log('completed', completed.join(' '));
assert.deepEqual(completed, ['show@200', 'play@500', 'speak@1980', 'wait@2230']);
assert.ok(events.some((e) => e.type === 'visibility' && e.visibility === 'visible'), 'Show makes the character visible');
assert.ok(events.some((e) => e.type === 'animation-started' && e.animationName === 'Greet'), 'Play starts Greet');
assert.ok(events.some((e) => e.type === 'speech-started' && e.text === 'Hello from the package.'), 'Speak starts speech');
assert.equal(agent.visibility, 'visible');
for (const request of [show, play, speak, wait]) assert.equal(request.status, 'completed');
assert.ok(agent.composeFrame() !== null, 'a visible character composes a frame');

await assert.rejects(import('@lubomirklimes/character-runtime/dist/core/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
host.dispose();
console.log('runtime consumer ok');
