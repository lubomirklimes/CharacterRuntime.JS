// Language tags (RFC 5646 well-formedness, CharacterPack.md §5.1) and language selection (§9, RFC 4647 lookup).
import { describe, expect, it } from 'vitest';
import { isUndeterminedLanguage, isWellFormedLanguageTag, languageTagsEqual, lookupLanguage } from '../../src/pack/language-tags.js';
import { enc, TestPack } from './kit.js';

describe('language tags', () => {
  it.each(['en', 'EN', 'cs-CZ', 'zh-Hant-TW', 'sr-Latn-RS', 'es-419', 'de-CH-1996', 'sl-rozaj-biske', 'zh-yue-HK', 'ar-aao-bbb-ccc',
    'en-a-bbb-x-a-ccc', 'en-x-private', 'und', 'qaa', 'abcd', 'abcdefgh', 'en-US-u-ca-gregory', 'hy-Latn-IT-arevela'])('accepts %s', (tag) => {
    expect(isWellFormedLanguageTag(tag)).toBe(true);
  });

  it.each([null, '', 'e', 'en-', '-en', 'en--US', 'en_US', 'en US', '123', 'e1', 'abcdefghi', 'en-US-US', 'de-1996-1996', 'de-CH-1996-1996',
    'en-a-bbb-a-ccc', 'en-a', 'en-a-x-y', 'x-private', 'i-klingon', 'art-lojban', 'cel-gaulish', 'no-bok', 'no-nyn', 'zh-guoyu', 'zh-hakka',
    'zh-min', 'zh-min-nan', 'zh-xiang', 'ZH-Min-Nan', 'en-x', 'ar-aao-bbb-ccc-ddd', 'en-ü', 'en-Latn-Latn', 'en-123456789'])('refuses %s', (tag) => {
    expect(isWellFormedLanguageTag(tag)).toBe(false);
  });

  it('allows at most 35 characters', () => {
    const tag = 'en-x-' + new Array(4).fill('abcdefg').join('-') + '-a';
    expect(tag).toHaveLength(38);
    expect(isWellFormedLanguageTag(tag)).toBe(false);
    expect(isWellFormedLanguageTag(tag.substring(0, 35).replace(/-+$/, ''))).toBe(true);
  });

  it('compares ignoring ASCII case', () => {
    expect(languageTagsEqual('zh-hant-tw', 'ZH-Hant-TW')).toBe(true);
    expect(languageTagsEqual('en', 'en-US')).toBe(false);
    expect(languageTagsEqual(null, null)).toBe(true);
    expect(languageTagsEqual('en', null)).toBe(false);
    expect(isUndeterminedLanguage('UND')).toBe(true);
    expect(isUndeterminedLanguage('und-x-a')).toBe(false);
  });

  it.each([
    ['de-CH-1996', 'fr|de', 1], ['de-CH', 'de-CH|de', 0], ['DE-ch', 'de-CH|de', 0], ['zh-Hant-CN-x-private1-private2', 'zh-Hant-CN|zh', 0],
    ['zh-Hant-CN-x-private1', 'zh-Hant|zh-Hant-CN-x-private1', 1], ['en-a-bbb-x', 'en', 0], ['en', 'en-US', -1], ['fr', 'en|de', -1],
    ['*', 'en|*', -1], ['sr-Latn-RS', 'sr-Cyrl|sr-Latn', 1],
  ])('looks up %s in %s', (preferred, available, expected) => {
    expect(lookupLanguage(preferred, available.split('|'))).toBe(expected);
  });
});

function variants() {
  const p = TestPack.minimal();
  p.manifest['languages'] = ['cs', 'en', 'de-AT'];
  p.resource('hi', 'text/plain', enc('en'), { language: 'en' });
  p.resource('hi', 'text/plain', enc('cs'), { language: 'cs' });
  p.resource('hi', 'text/plain', enc('neutral'));
  p.resource('only', 'text/plain', enc('de'), { language: 'de-AT' });
  p.resource('only', 'text/plain', enc('en'), { language: 'EN' });
  p.script('s', 'Public Sub Main()\nEnd Sub', { language: 'en' });
  p.script('s', 'Public Sub Main()\nEnd Sub', { language: 'cs' });
  return p.openValid();
}

describe('language selection', () => {
  it('follows the preferred languages in order', () => {
    const pack = variants();
    expect(pack.selectResource('hi', ['en-GB', 'cs'])!.language).toBe('en');
    expect(pack.selectResource('hi', ['fr', 'cs-CZ', 'en'])!.language).toBe('cs');
    expect(pack.selectResource('hi', ['CS'])!.language).toBe('cs');
    expect(pack.selectResource('only', ['de-AT-1901'])!.language).toBe('de-AT');
    expect(pack.selectScript('s', ['cs'])!.language).toBe('cs');
  });

  it('falls back to the neutral variant, then to the package languages', () => {
    const pack = variants();
    expect(pack.selectResource('hi', ['fr'])!.language).toBeNull();
    expect(pack.selectResource('hi', [])!.language).toBeNull();
    expect(pack.selectResource('hi', ['*'])!.language).toBeNull();
    expect(pack.selectResource('only', ['fr'])!.language).toBe('EN');
    expect(pack.selectScript('s', ['ja'])!.language).toBe('cs');
    expect(pack.selectResource('hi')!.language).toBe('cs');
    expect(pack.selectResource('only')!.language).toBe('EN');
    expect(pack.selectResource('missing')).toBeNull();
    expect(pack.selectScript('missing')).toBeNull();
  });

  it('never matches the neutral variant with a malformed preferred tag', () => {
    expect(lookupLanguage('-', ['', 'cs'])).toBe(-1);
    expect(lookupLanguage('-cs', ['', 'cs'])).toBe(-1);
    expect(lookupLanguage('cs-CZ', ['', 'cs'])).toBe(1);
    // CharacterPack.md §9: preferred tags are looked up as given; a range left empty matches nothing; only ASCII letters fold.
    for (const malformed of ['', '--', '-x-cs', '-c-s', 'cs_CZ', 'c', 'čs', 'CŠ', 'én'])
      expect(lookupLanguage(malformed, ['', 'cs', 'en'])).toBe(-1);
    expect(lookupLanguage('cs-', ['', 'cs'])).toBe(1);
    expect(lookupLanguage('cs--', ['', 'cs'])).toBe(1);
    expect(lookupLanguage('cs-abcdefghijklmnopqrstuvwxyz', ['', 'cs'])).toBe(1);
    expect(languageTagsEqual('én', 'ÉN')).toBe(false);
    expect(languageTagsEqual('én', 'éN')).toBe(true);
    const p = TestPack.minimal();
    p.manifest['languages'] = ['en', 'cs'];
    p.resource('r', 'text/plain', enc('neutral'));
    p.resource('r', 'text/plain', enc('cs'), { language: 'cs' });
    const pack = p.openValid();
    expect(pack.readResource('r', ['-', 'cs']).language).toBe('cs');
    expect(pack.readResource('r', ['-cs', 'cs']).language).toBe('cs');
    expect(pack.readResource('r', ['-']).language).toBeNull();
    expect(pack.readResource('r', ['--', '-x-cs', '', 'cs']).language).toBe('cs');
    expect(pack.readResource('r', ['cs_CZ', 'c', 'čs']).language).toBeNull();
  });

  it('reads the selected variant', () => {
    const pack = variants();
    expect(pack.readResource('hi', ['cs']).bytes).toEqual(enc('cs'));
    expect(pack.readResource('hi', ['ja']).bytes).toEqual(enc('neutral'));
    const script = pack.readScript('s', ['en-US']);
    expect(script.language).toBe('en');
    expect(script.entry!.path).toBe('scripts/en/s.charscript');
  });

  it('resolves localized text', () => {
    const p = TestPack.minimal();
    p.manifest['languages'] = ['cs', 'en'];
    p.manifest['name'] = { en: 'Robot', cs: 'Robot CZ', 'de-AT': 'Roboter' };
    const name = p.openValid().manifest.name;
    expect(name.resolve()).toBe('Robot CZ');
    expect(name.resolve(['fr', 'en-US'])).toBe('Robot');
    expect(name.resolve(['de-AT-1996'])).toBe('Roboter');
    expect(name.resolve(['de'])).toBe('Robot CZ');
    expect(String(name)).toBe('Robot CZ');
    expect(name.translations.map((t) => t.language)).toEqual(['en', 'cs', 'de-AT']);
  });
});
