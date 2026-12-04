// Value syntaxes of the manifest (CharacterPack.md §5–§6, §16).

/** Character, script and resource ids: `[a-z][a-z0-9-]{0,63}` (§6.2). */
export function isPackId(s: string): boolean {
  return /^[a-z][a-z0-9-]{0,63}$/.test(s);
}

/** Package id: ids (§6.2) joined by `.`, at most 128 characters. */
export function isPackageId(s: string): boolean {
  return s.length > 0 && s.length <= 128 && s.split('.').every(isPackId);
}

/** A procedure or interface name of CharacterScript (CharacterScript.md §4.2): `[A-Za-z][A-Za-z0-9_]{0,254}`. */
export function isScriptName(s: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]{0,254}$/.test(s);
}

/** 64 lowercase hexadecimal digits (§11.1). */
export function isSha256Text(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

/** An ACS GUID in lowercase text form (8-4-4-4-12 hexadecimal digits, §5.3). */
export function isGuidText(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
}

/**
 * A SemVer 2.0.0 version (major.minor.patch with optional pre-release and build metadata; numeric identifiers without leading zeros;
 * no empty identifiers), at most 64 characters.
 */
export function isSemVer(s: string): boolean {
  if (s.length === 0 || s.length > 64) return false;
  let core = s, pre = '', build = '';
  const plus = s.indexOf('+');
  if (plus >= 0) {
    build = s.substring(plus + 1);
    core = s.substring(0, plus);
    if (build.length === 0) return false;
  }
  const dash = core.indexOf('-');
  if (dash >= 0) {
    pre = core.substring(dash + 1);
    core = core.substring(0, dash);
    if (pre.length === 0) return false;
  }
  const numeric = (id: string) => /^(0|[1-9][0-9]*)$/.test(id);
  const identifier = (id: string) => /^[0-9A-Za-z-]+$/.test(id);
  const numbers = core.split('.');
  if (numbers.length !== 3 || !numbers.every(numeric)) return false;
  if (pre.length > 0 && !pre.split('.').every((id) => identifier(id) && (!/^[0-9]+$/.test(id) || numeric(id)))) return false;
  if (build.length > 0 && !build.split('.').every(identifier)) return false;
  return true;
}

/** A URL of an author (§5.2; never fetched): `https://` followed by at least one character. */
export function isHttpsUrl(s: string): boolean {
  return s.startsWith('https://') && s.length > 8;
}

/** Number of Unicode scalar values (the unit of the length limits of §5 and §16); strings never hold unpaired surrogates here. */
export function scalarLength(s: string): number {
  let count = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { count--; i++; }
    }
  }
  return count;
}

/**
 * An SPDX license expression (SPDX 2.3 Annex D): license ids (`[A-Za-z0-9.-]+`, optionally followed by `+`), `LicenseRef-` and
 * `DocumentRef-…:LicenseRef-…` references, `WITH` exceptions, `AND`, `OR` (all upper or all lower case) and parentheses. Ids are not
 * checked against the SPDX list.
 */
export function isSpdxExpression(s: string): boolean {
  const tokens: string[] = [];
  let current = '';
  for (const c of s) {
    if (c === ' ' || c === '\t' || c === '(' || c === ')') {
      if (current.length > 0) { tokens.push(current); current = ''; }
      if (c === '(' || c === ')') tokens.push(c);
    } else current += c;
  }
  if (current.length > 0) tokens.push(current);
  const state = { p: 0, depth: 0 };
  return tokens.length > 0 && compound(tokens, state) && state.p === tokens.length;
}

interface SpdxState { p: number; depth: number }

function isOperator(t: string, name: string): boolean {
  return t === name || t === name.toLowerCase();
}
function isAnyOperator(t: string): boolean {
  return isOperator(t, 'AND') || isOperator(t, 'OR') || isOperator(t, 'WITH');
}

function compound(t: string[], s: SpdxState): boolean {
  if (!andExpression(t, s)) return false;
  while (s.p < t.length && isOperator(t[s.p]!, 'OR')) {
    s.p++;
    if (!andExpression(t, s)) return false;
  }
  return true;
}

function andExpression(t: string[], s: SpdxState): boolean {
  if (!primary(t, s)) return false;
  while (s.p < t.length && isOperator(t[s.p]!, 'AND')) {
    s.p++;
    if (!primary(t, s)) return false;
  }
  return true;
}

function primary(t: string[], s: SpdxState): boolean {
  if (s.p >= t.length) return false;
  if (t[s.p] === '(') {
    if (++s.depth > 32) return false;
    s.p++;
    if (!compound(t, s) || s.p >= t.length || t[s.p] !== ')') return false;
    s.p++;
    s.depth--;
    return true;
  }
  if (!license(t[s.p]!)) return false;
  s.p++;
  if (s.p < t.length && isOperator(t[s.p]!, 'WITH')) {
    s.p++;
    if (s.p >= t.length || !idString(t[s.p]!) || isAnyOperator(t[s.p]!)) return false;
    s.p++;
  }
  return true;
}

function license(token: string): boolean {
  if (isAnyOperator(token) || token === '(' || token === ')') return false;
  if (token.startsWith('DocumentRef-')) {
    const colon = token.indexOf(':');
    return colon > 'DocumentRef-'.length && idString(token.substring('DocumentRef-'.length, colon))
      && token.substring(colon + 1).startsWith('LicenseRef-') && idString(token.substring(colon + 1 + 'LicenseRef-'.length));
  }
  if (token.startsWith('LicenseRef-')) return idString(token.substring('LicenseRef-'.length));
  return idString(token.endsWith('+') ? token.substring(0, token.length - 1) : token);
}

function idString(s: string): boolean {
  return /^[A-Za-z0-9.-]+$/.test(s);
}
