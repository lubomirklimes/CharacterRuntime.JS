# CharacterRuntime.Browser

The standalone browser bundles of CharacterRuntime.JS {{version}}: ACS characters on an ordinary web page without npm, TypeScript or a
bundler. Every bundle contains the API of the npm package's `@lubomirklimes/character-runtime/browser` entry point.

| File | |
| --- | --- |
| `character-runtime.js` | Classic script; defines the global `CharacterRuntime`. |
| `character-runtime.min.js` | The same, minified. |
| `character-runtime.esm.js` | ES module for `<script type="module">`. |
| `character-runtime.esm.min.js` | The same, minified. |
| `LICENSE` | The MIT License of CharacterRuntime.JS. |

No character is included: use your own `.acs` file. Serve the page, the bundle and the character from an HTTP server; browsers do not
let a page opened from a `file://` URL load the character.

## Classic script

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

## ES module

```html
<div id="character" style="position: fixed; right: 24px; bottom: 24px;"></div>

<script type="module">
  import { BrowserCharacterHost } from './character-runtime.esm.min.js';

  const box = document.getElementById('character');
  const host = new BrowserCharacterHost(box);
  const agent = await host.load('character.acs', { scale: 0.5 });
  box.style.width = `${agent.character.width * 0.5}px`;
  box.style.height = `${agent.character.height * 0.5}px`;
  agent.show();
  host.onPointer((event) => {
    if (event.type === 'click' && event.opaque) agent.play('Happy');
  });
</script>
```

The character plays its own idle animations when it has nothing to do. Browsers start sound only after the visitor's first click or
key press. Documentation and the complete API: {{homepage}}.
