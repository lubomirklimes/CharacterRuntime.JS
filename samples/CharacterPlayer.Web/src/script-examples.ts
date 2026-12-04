import introduction from '../../../conformance/examples/script/01-introduction.charscript?raw';
import dialogue from '../../../conformance/examples/script/07-dialogue.charscript?raw';
import parallel from '../../../conformance/examples/script/08-parallel.charscript?raw';
import characterEvents from '../../../conformance/examples/script/10-character-events.charscript?raw';
import movementPath from '../../../conformance/examples/script/18-movement-path.charscript?raw';

/** The New template: one Entry that greets with the character bound as host character "Assistant". */
export const TEMPLATE = `Version 1.0
' Bind "Assistant" to a loaded character in Bindings, then Validate and Run.

Dim Assistant As Character

Public Sub Main()
    Set Assistant = HostCharacter("Assistant")
    Assistant.Show
    Assistant.Speak "Hello from CharacterScript!"
End Sub`;

/** The bundled examples (the conformance example files themselves, imported as text), by file name in order. */
export const EXAMPLES: ReadonlyMap<string, string> = new Map([
  ['01-introduction.charscript', introduction],
  ['07-dialogue.charscript', dialogue],
  ['08-parallel.charscript', parallel],
  ['10-character-events.charscript', characterEvents],
  ['18-movement-path.charscript', movementPath],
]);

/** The bundled example file names, in order. */
export const EXAMPLE_NAMES: readonly string[] = [...EXAMPLES.keys()];

/** The text of a bundled example, or null. */
export function readExample(name: string): string | null {
  return EXAMPLES.get(name) ?? null;
}
