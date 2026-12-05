# CharacterPlayer.Simple

A minimal web page with an animated character in the bottom-right corner, built with CharacterRuntime.JS {{version}}. It uses plain
HTML, CSS and JavaScript and needs no npm, build tools or internet access.

## Run it

Serve this folder with any static HTTP server and open the page, for example:

```
python -m http.server 8080
```

then http://localhost:8080/. Opening `index.html` directly from the file system does not work, because browsers do not let a page
load the `.acs` file from a `file://` URL.

The character greets you, plays its idle animations by itself, and plays Happy when you click it.

## Files

| File | |
| --- | --- |
| `index.html` | The page. |
| `styles.css` | Page styles and the character's corner position. |
| `main.js` | Loads, shows and animates the character. |
| `character-runtime.min.js` | CharacterRuntime.JS {{version}}, standalone browser bundle (defines the global `CharacterRuntime`). |
| `PandaDemo.acs` | The demo character. |
| `LICENSE` | MIT License of CharacterRuntime.JS (`character-runtime.min.js`, `index.html`, `styles.css`, `main.js`). |
| `CHARACTER.md` | About the demo character, which the MIT License does not cover. |

To show another character, put its ACS file here and change `CHARACTER_URL` in `main.js`.

CharacterRuntime.JS, other bundle formats and documentation: {{homepage}}
