// Consumer of the CharacterPack entry ('./pack'): opens a valid package (the conformance archive pack-basic), reads the manifest, a
// localized text resource, a script and a character, validates at the structure and content levels, and checks that damaged archives
// produce controlled diagnostics instead of exceptions.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CharacterPack, formatPackDiagnostic, PackCodes } from '@lubomirklimes/character-runtime/pack';

const bytes = new Uint8Array(readFileSync('inputs/pack-basic.charpack'));
const opened = CharacterPack.open(bytes);
assert.equal(opened.succeeded, true, JSON.stringify(opened.error));
const pack = opened.pack;
const manifest = pack.manifest;
assert.equal(manifest.id, 'org.example.conformance-basic');
assert.equal(manifest.version, '1.2.0-beta.1+build.7');
assert.deepEqual(manifest.languages, ['en', 'cs']);
assert.equal(manifest.name.resolve(['cs']), 'Balíček pro shodu');
assert.deepEqual(manifest.characters.map((c) => c.id), ['guide']);
assert.deepEqual(manifest.scripts.map((s) => `${s.id}/${s.language}`), ['intro/en', 'intro/cs']);

const notes = pack.readResource('notes', ['en']);
assert.equal(notes.succeeded, true, JSON.stringify(notes.error));
assert.match(new TextDecoder().decode(notes.bytes), /^Hello! Welcome to the conformance pack\. Příliš žluťoučký kůň\./);
const script = pack.readScript('intro', ['cs-CZ']);
assert.equal(script.succeeded, true);
assert.equal(script.language, 'cs');
assert.match(script.text, /^Version 1\.0/);
const character = pack.openCharacter('guide');
assert.equal(character.succeeded, true, JSON.stringify(character.error));
assert.equal(pack.readResource('missing').error.code, PackCodes.unknownId);

const structure = pack.validate('structure');
assert.equal(structure.result, 'valid', structure.diagnostics.map(formatPackDiagnostic).join('; '));
// Without a script checker the content and deep levels cannot check the scripts (CharacterPack.md §12.1).
for (const level of ['content', 'deep']) {
  const report = pack.validate(level);
  assert.equal(report.result, 'valid-unchecked', `${level}: ${report.diagnostics.map(formatPackDiagnostic).join('; ')}`);
  assert.deepEqual(report.diagnostics.map((d) => `${d.code} ${d.path}`).sort(),
    ['script-unchecked scripts/cs/intro.charscript', 'script-unchecked scripts/en/intro.charscript']);
}
pack.close();

// Damaged archives: a truncated file, a lone local header, arbitrary bytes.
for (const damaged of [bytes.slice(0, bytes.length - 30), Uint8Array.of(0x50, 0x4b, 3, 4, 1, 2, 3), new TextEncoder().encode('not a zip')]) {
  const result = CharacterPack.open(damaged);
  assert.equal(result.succeeded, false);
  assert.equal(result.pack, null);
  assert.equal(result.error.code, PackCodes.archiveStructure, formatPackDiagnostic(result.error));
  assert.equal(result.validate('structure').result, 'invalid');
}
console.log('pack consumer ok');
