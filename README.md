# CharacterRuntime.JS

A native TypeScript runtime for animated characters in the Microsoft Agent ACS format. It reads, decodes, composes and plays
characters as specified by [CharacterRuntime.Conformance](https://github.com/lubomirklimes/CharacterRuntime.Conformance) and passes
its shared conformance suite. Source code: [github.com/lubomirklimes/CharacterRuntime.JS](https://github.com/lubomirklimes/CharacterRuntime.JS).

<img src="docs/images/demo.gif" width="640" alt="CharacterPlayer.Web running a CharacterScript program from a CharacterPack: the Panda Demo character greets, waves, celebrates and says goodbye">

## Environments and formats

- ACS 2.x characters and ACS 1.5 compound-file characters (read-only); sounds in PCM, ADPCM, G.711, IEEE float and MPEG Layer-3.
- `@lubomirklimes/character-runtime`: the portable runtime. It uses no browser API and runs in Node.js 22 or later.
- `@lubomirklimes/character-runtime/browser`: Canvas 2D rendering, Web Audio (including recorded speech from MP3), Web Speech and
  page hosting for current browsers.
- `@lubomirklimes/character-runtime/script`: CharacterScript 1.0, the statically typed BASIC that scripts characters: parsing,
  validation, the deterministic interpreter and `ScriptHost`, which runs scripts on the runtime's characters.
- `@lubomirklimes/character-runtime/pack`: CharacterPack 1.0 packages (`.charpack`): strict archive reading, the manifest, lazy
  content access and structure, content and deep validation.
- `@lubomirklimes/character-runtime/scriptpack`: running the scripts of a CharacterPack with its characters and resources, and the
  script checker for pack validation.
- The runtime entry point loads none of the script, pack or browser modules; script and pack are portable like the runtime.
- Browsers keep audio suspended until the first user gesture on the page; the Web Audio adapter resumes it then.
- Web Speech speaks without audio data or visemes, so lip-sync is approximate, and a page has one speech queue: speech of several
  characters is spoken one utterance at a time.

## Distributions

| | For |
| --- | --- |
| npm package `@lubomirklimes/character-runtime` | Modern JavaScript and TypeScript applications with a bundler or Node.js. |
| `character-runtime.min.js` (IIFE, global `CharacterRuntime`) | Ordinary HTML pages with a classic `<script>` tag. |
| `character-runtime.esm.min.js` (ES module) | Browser modules: `<script type="module">` and `import`. |
| CharacterPlayer.Simple | A minimal, self-contained page that shows a character in the corner of a website. |
| CharacterPlayer.Web | The comprehensive reference player: characters, packages, scripts and diagnostics. |

The standalone bundles (readable and minified) are in `CharacterRuntime.Browser-<version>.zip` of each
[GitHub Release](https://github.com/lubomirklimes/CharacterRuntime.JS/releases) from 1.1.0; they contain the API of the
`./browser` entry point and need no npm, bundler or CDN. The release also has `CharacterPlayer.Simple-<version>.zip`, which runs
from any static HTTP server, and `CharacterPlayer.Web-<version>-web.zip`.

```html
<div id="character" style="position: fixed; right: 24px; bottom: 24px;"></div>

<script src="character-runtime.min.js"></script>
<script>
  const box = document.getElementById('character');
  const host = new CharacterRuntime.BrowserCharacterHost(box);

  host.load('character.acs', { scale: 0.5 }).then((agent) => {
    box.style.width = `${agent.character.width * 0.5}px`;
    box.style.height = `${agent.character.height * 0.5}px`;
    agent.show();
    host.onPointer((event) => {
      if (event.type === 'click' && event.opaque) agent.play('Happy');
    });
  });
</script>
```

## Installation

```
npm install @lubomirklimes/character-runtime
```

The package is ES modules with TypeScript declarations and has no dependencies. Stable versions are published with the `latest`
tag, prereleases with `preview`.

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

A CharacterPack bundles characters, CharacterScript programs and their resources. A script runs on a `ScriptHost`, which the
application advances instead of the agent host:

```js
import { AgentHost, ManualClock } from '@lubomirklimes/character-runtime';
import { CharacterPack, formatPackDiagnostic } from '@lubomirklimes/character-runtime/pack';
import { ScriptHost } from '@lubomirklimes/character-runtime/script';
import { PackScripts, ScriptPackChecker } from '@lubomirklimes/character-runtime/scriptpack';

const opened = CharacterPack.open(bytes);                       // a Uint8Array with the .charpack file
if (!opened.succeeded) throw new Error(formatPackDiagnostic(opened.error));
const pack = opened.pack;
const report = pack.validate('deep', new ScriptPackChecker());  // 'structure', 'content' or 'deep'
console.log(report.result, report.diagnostics.map(formatPackDiagnostic));

const clock = new ManualClock();
const agents = new AgentHost(clock);
const scripts = new ScriptHost(agents, clock);
const loaded = PackScripts.loadScript(pack, pack.manifest.defaultScript, ['en']);
if (!loaded.succeeded) throw new Error(formatPackDiagnostic(loaded.error));
const created = loaded.createInstance(scripts);
if (!created.succeeded) throw new Error(created.refusals.join(', '));
const execution = created.instance.run().get();                 // the script's Main procedure
for (let t = 50; execution.state === 'running'; t += 50) scripts.advance(t);
console.log(execution.state);
scripts.dispose();
agents.dispose();
pack.close();
```

`CharacterScript.parse` and `CharacterScript.validate` (in `./script`) check standalone scripts with diagnostics and source spans;
script executions can be paused, stepped and inspected (call stacks, execution contexts, variables and arrays), and the semantic
model describes declarations and references for editors.

See the [CharacterScript](https://github.com/lubomirklimes/CharacterRuntime.Conformance/blob/main/specifications/CharacterScript.md)
and [CharacterPack](https://github.com/lubomirklimes/CharacterRuntime.Conformance/blob/main/specifications/CharacterPack.md)
specifications and the examples in the conformance repository.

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
reference player built on the public browser, script, pack and scriptpack APIs: load ACS characters from files, drag and drop or
a URL, play animations, states, speech and movement on a shared stage, inspect requests and events, and run, save and load request
sequences. It opens and validates CharacterPacks, loads their characters, and edits, validates and runs CharacterScript programs
(standalone, from a package, or exported from a request sequence) with Pause, Step, Stop and End. It is not part of the npm package
and needs no server code.

```
npm run player            # development server (Vite) with the runtime sources
npm run player:build      # static site in samples/CharacterPlayer.Web/dist (relative paths, deployable to any subdirectory)
npm run player:preview    # serves that build at http://127.0.0.1:4174/apps/character-player/
```

`npm test` includes the player's unit tests; `npm run test:browser` builds the player and runs its browser tests against the static
build. Characters are not bundled: open local `.acs` files, or load a URL from a server that allows cross-origin requests.

## CharacterPlayer.Simple

[`samples/CharacterPlayer.Simple/`](https://github.com/lubomirklimes/CharacterRuntime.JS/tree/main/samples/CharacterPlayer.Simple)
is a plain HTML page with the minified standalone bundle and the Panda Demo character, which greets, idles and reacts to clicks.

```
npm run bundle        # standalone bundles in artifacts/standalone
npm run sample:dist   # the portable sample in artifacts/sample (folder and ZIP)
```

The Panda Demo character is not covered by the MIT License; see its
[CHARACTER.md](https://github.com/lubomirklimes/CharacterRuntime.JS/blob/main/samples/CharacterPlayer.Simple/CHARACTER.md).

## Conformance

```
git submodule update --init
npm run conformance    # runtime (with the runtime-1.0 baseline), CharacterScript and CharacterPack suites
```

`node build/tools/conformance/cli.js --suite runtime|runtime-1.0|script|pack` runs one suite; `--granularity` selects how the clock
advances (`due`, `step10`, `step70`, `oracle` or `all`).

## Releases

Pushing a version tag such as `v1.0.0` (or a prerelease such as `v1.1.0-preview.1`) runs the release workflow: the tag is the
version, applied to the build workspace only, and after the type check, tests, conformance suite and browser tests a GitHub Release
receives the npm package, `CharacterRuntime.Browser-<version>.zip` (the standalone bundles), `CharacterPlayer.Simple-<version>.zip`,
`CharacterPlayer.Web-<version>-web.zip` (the static player) and `SHA256SUMS.txt`, all checked by `tools/release/release-assets.mjs`
(releases before 1.1.0 have only the npm package, the player and the checksums). The workflow **Publish npm**, started manually with the tag of a published release, verifies that
release's assets and publishes exactly its npm archive through Trusted Publishing: stable versions as `latest`, prereleases as
`preview`.

## License

MIT, see [LICENSE](https://github.com/lubomirklimes/CharacterRuntime.JS/blob/main/LICENSE). The CharacterScript mathematical
functions are translated from fdlibm and the case mappings come from the Unicode Character Database; their notices are in
[THIRD-PARTY-NOTICES.md](https://github.com/lubomirklimes/CharacterRuntime.JS/blob/main/THIRD-PARTY-NOTICES.md). The `conformance/` submodule is a separate repository with its own MIT license.
