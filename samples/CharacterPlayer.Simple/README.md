# CharacterPlayer.Simple

The smallest way to put an animated ACS character on an ordinary web page: plain HTML, CSS and JavaScript and the standalone
CharacterRuntime.JS bundle, with no npm, TypeScript or bundler on the page's side. The character appears in the bottom-right corner,
greets the visitor, plays its own idle animations when it has nothing to do, and plays Happy (or Wave) when it is clicked.

For a full player with animation lists, scripts and diagnostics, see [CharacterPlayer.Web](../CharacterPlayer.Web).

## Files

| File | |
| --- | --- |
| `index.html` | The page. |
| `styles.css` | Page styles and the corner position of the character. |
| `main.js` | Loads, shows and animates the character (about 30 lines). |
| `PandaDemo.acs` | The demo character (see [CHARACTER.md](CHARACTER.md); not covered by the SDK's MIT License). |
| `distribution/README.md` | The README of the portable distribution (below). |
| `../../artifacts/standalone/character-runtime.min.js` | The standalone bundle: build output, not in the repository (below). |

## Run it

1. Build the standalone bundles once, in the repository root:

   ```
   npm install
   npm run bundle
   ```

   This writes four files to `artifacts/standalone/`: `character-runtime.js` and `character-runtime.min.js` (classic script, global
   `CharacterRuntime`) and `character-runtime.esm.js` and `character-runtime.esm.min.js` (ES module). npm is needed only to build them;
   the page itself uses just the built file.

2. Serve the repository root with any static HTTP server, for example:

   ```
   python -m http.server 8080
   ```

   and open http://localhost:8080/samples/CharacterPlayer.Simple/. Opening `index.html` from the file system does not work, because
   browsers do not let a page fetch the `.acs` file from a `file://` URL.

## Portable distribution

`npm run sample:dist` builds a self-contained copy of this sample in `artifacts/sample/CharacterPlayer.Simple/` and the ZIP
`artifacts/sample/CharacterPlayer.Simple-<version>.zip`: the page, `character-runtime.min.js` next to it, `PandaDemo.acs`, the SDK's
`LICENSE`, `CHARACTER.md` and a short README. It uses only relative paths within its folder, so the extracted folder runs from any
static HTTP server without npm or build tools. From version 1.1.0 every GitHub Release carries this ZIP.

## Another character

To show another character, put its ACS file in this folder and change `CHARACTER_URL` in `main.js` (other `.acs` files here are
ignored by Git).

## Integration on your own site

Copy one bundle and an ACS file to your site. `CharacterRuntime` holds the same API as the npm package's
`@lubomirklimes/character-runtime/browser` entry point. Idle animations need no code: the runtime plays them by itself. The box is
sized to the character so that the fixed position puts the character itself in the corner.

With a classic script tag (`character-runtime.min.js`, global `CharacterRuntime`):

```html
<div id="character" style="position: fixed; right: 24px; bottom: 24px;"></div>

<script src="character-runtime.min.js"></script>
<script>
  const box = document.getElementById('character');
  const host = new CharacterRuntime.BrowserCharacterHost(box);

  host.load('PandaDemo.acs', { scale: 0.5 }).then((agent) => {
    box.style.width = `${agent.character.width * 0.5}px`;
    box.style.height = `${agent.character.height * 0.5}px`;
    agent.show(); // plays the character's Showing animation
    if (!(agent.character.states.get('Showing') ?? []).includes('Greet')) agent.play('Greet');

    host.onPointer((event) => {
      if (event.type === 'click' && event.opaque) agent.play('Happy');
    });
  });
</script>
```

As an ES module (`character-runtime.esm.min.js`):

```html
<div id="character" style="position: fixed; right: 24px; bottom: 24px;"></div>

<script type="module">
  import { BrowserCharacterHost } from './character-runtime.esm.min.js';

  const box = document.getElementById('character');
  const host = new BrowserCharacterHost(box);
  const agent = await host.load('PandaDemo.acs', { scale: 0.5 });
  box.style.width = `${agent.character.width * 0.5}px`;
  box.style.height = `${agent.character.height * 0.5}px`;
  agent.show(); // plays the character's Showing animation
  if (!(agent.character.states.get('Showing') ?? []).includes('Greet')) agent.play('Greet');

  host.onPointer((event) => {
    if (event.type === 'click' && event.opaque) agent.play('Happy');
  });
</script>
```

Both examples greet only when the character's Showing animation is not already Greet: for the Panda Demo, `show()` itself is the
greeting, so a second `play('Greet')` would greet twice. `main.js` adds one more detail: it ignores clicks while the previous click
animation is still playing, so requests never pile up.

Browsers start sound only after the visitor's first click or key press; sounds before that are silent.
