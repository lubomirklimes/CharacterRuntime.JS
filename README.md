# CharacterRuntime.JS

A native TypeScript runtime for animated characters in the Microsoft Agent ACS format. It reads, decodes, composes and plays
characters as specified by [CharacterRuntime.Conformance](https://github.com/lubomirklimes/CharacterRuntime.Conformance) and passes
its shared conformance suite. Source code: [github.com/lubomirklimes/CharacterRuntime.JS](https://github.com/lubomirklimes/CharacterRuntime.JS).

## Environments and formats

- ACS 2.x characters and ACS 1.5 compound-file characters (read-only); sounds in PCM, ADPCM, G.711, IEEE float and MPEG Layer-3.
- `@lubomirklimes/character-runtime`: the portable runtime. It uses no browser API and runs in Node.js 22 or later.
- `@lubomirklimes/character-runtime/browser`: Canvas 2D rendering, Web Audio, Web Speech and page hosting for current browsers.
- Browsers keep audio suspended until the first user gesture on the page; the Web Audio adapter resumes it then.
- Web Speech speaks without audio data or visemes, so lip-sync is approximate, and a page has one speech queue: speech of several
  characters is spoken one utterance at a time.

## Installation

```
npm install @lubomirklimes/character-runtime@preview
```

Preview versions are published with the `preview` tag, stable versions with `latest`. The package is ES modules with TypeScript
declarations and has no dependencies.

## Example

```js
import { BrowserCharacterHost } from '@lubomirklimes/character-runtime/browser';

const host = new BrowserCharacterHost(document.getElementById('stage'));
const agent = await host.load('characters/merlin.acs', { position: { x: 100, y: 80 }, speechEnabled: true });
agent.on((event) => console.log(event.type));
agent.show();
agent.play('Greet');
const speech = agent.speak('Hello!');
agent.moveTo(300, 80);
console.log((await speech.completion).status);
agent.hide();
host.remove(agent); // host.dispose() removes every character
```

Characters load from a URL, a `File`, an `ArrayBuffer` or a `Uint8Array`. In Node.js, `AgentHost`, `ManualClock` and
`CharacterSource.fromBytes` run the same runtime deterministically.

## Build and test

```
npm ci
npm run typecheck
npm test              # unit tests and the conformance suite
npm run build         # ES modules and declarations in dist/
npm run test:browser  # Playwright tests in an installed Google Chrome (PLAYWRIGHT_CHANNEL=msedge for Edge)
npm run pack:check    # packs the package and checks its contents
```

`CHARACTER_RUNTIME_CORPUS=<directories>` adds an optional test over local character files.

## CharacterPlayer.Web

[`samples/CharacterPlayer.Web/`](https://github.com/lubomirklimes/CharacterRuntime.JS/tree/main/samples/CharacterPlayer.Web) is a
reference player built on the public browser API: load ACS characters from files, drag and drop or
a URL, play animations, states, speech and movement on a shared stage, inspect requests and events, and run, save and load request
sequences. It is not part of the npm package and needs no server code.

```
npm run player            # development server (Vite) with the runtime sources
npm run player:build      # static site in samples/CharacterPlayer.Web/dist (relative paths, deployable to any subdirectory)
npm run player:preview    # serves that build at http://127.0.0.1:4174/apps/character-player/
```

`npm test` includes the player's unit tests; `npm run test:browser` builds the player and runs its browser tests against the static
build. Characters are not bundled: open local `.acs` files, or load a URL from a server that allows cross-origin requests.

## Conformance

```
git submodule update --init
npm run conformance
```

## Releases

Pushing a version tag such as `v0.1.0-preview.1` or `v1.0.0` runs the release workflow: the tag is the version, applied to the build
workspace only, and after the type check, tests, conformance suite and browser tests a GitHub Release receives the npm package,
`CharacterPlayer.Web-<version>-web.zip` (the static player) and `SHA256SUMS.txt`. The workflow **Publish npm**, started manually with
the tag of a published release, verifies that release's package and publishes exactly that archive to npm through Trusted Publishing.

## License

MIT, see [LICENSE](https://github.com/lubomirklimes/CharacterRuntime.JS/blob/main/LICENSE). The `conformance/` submodule is a separate repository with its own MIT license.
