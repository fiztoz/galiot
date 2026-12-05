/**
 * Minimal XML element reader, used by *both* the app and the Bun tooling.
 *
 * This started as a Bun-only shim because the browser had `DOMParser`. It is now
 * the only reader: `DOMParser` is not exposed to dedicated Web Workers in
 * Chrome (verified: `typeof DOMParser === 'undefined'` in a worker, `function`
 * on the main thread), and every S3 response is parsed inside the vault or
 * transfer worker. Using the DOM API there failed at runtime with
 * "DOMParser is not defined" — which the diagnostics then misreported as a CORS
 * block, making a working bucket look unreachable.
 *
 * This is intentionally *not* a general XML parser: it extracts element text by
 * tag name, which is all S3's machine-generated responses require. Namespaced
 * tags are normalised (`CORSRule`, `s3:CORSRule` → same key).
 */

const NAMED_ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

/**
 * One pass, so `&#38;amp;` stays `&amp;` (a chained replace decoded it twice).
 * Decimal and hex references use code points: keys may hold any Unicode
 * character, and S3 escapes control characters such as CR as `&#13;`.
 */
function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|amp));/gi, (whole, dec?: string, hex?: string, named?: string) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? whole;
    const code = dec !== undefined ? Number(dec) : parseInt(hex ?? '', 16);
    return Number.isInteger(code) && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
      ? String.fromCodePoint(code)
      : whole;
  });
}

const WORD = /\w/;
const SPACE = /\s/;

/** Index just past an optional `prefix:` (ASCII word characters and `-`) at `from`. */
function skipPrefix(xml: string, from: number): number {
  let end = from;
  while (end < xml.length) {
    const ch = xml.charAt(end);
    if (ch !== '-' && !WORD.test(ch)) break;
    end += 1;
  }
  return end > from && xml.charAt(end) === ':' ? end + 1 : from;
}

/**
 * Raw inner text of each `<tag>` element, in document order, optionally stopping
 * after `limit` matches.
 *
 * Uses `indexOf` and single-character tests only, so every position of the input
 * is examined a bounded number of times. Two early exits keep it linear: with no
 * `>` after an opening tag, no later opening tag can complete either; with no
 * matching closing tag after an opening tag, no later opening tag has one.
 *
 * Semantics: an optional namespace prefix on either tag; the name must be
 * followed by `>` or whitespace (anything up to the next `>` counts as
 * attributes, so `<Tag a="1"/>` opens an element); the first closing tag ends a
 * match; matching resumes after the closing tag.
 */
function scanElements(xml: string, tag: string, limit = Infinity): string[] {
  const found: string[] = [];
  let pos = 0;

  while (found.length < limit) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    pos = lt + 1;

    const nameStart = skipPrefix(xml, lt + 1);
    if (!xml.startsWith(tag, nameStart)) continue;
    const afterName = nameStart + tag.length;
    const next = xml.charAt(afterName);

    let innerStart: number;
    if (next === '>') {
      innerStart = afterName + 1;
    } else if (next !== '' && SPACE.test(next)) {
      const gt = xml.indexOf('>', afterName + 1);
      if (gt < 0) break;
      innerStart = gt + 1;
    } else {
      continue;
    }

    let scan = innerStart;
    let closeStart = -1;
    let closeEnd = -1;
    while (closeStart < 0) {
      const candidate = xml.indexOf('</', scan);
      if (candidate < 0) break;
      const closeNameStart = skipPrefix(xml, candidate + 2);
      if (xml.startsWith(tag, closeNameStart) && xml.charAt(closeNameStart + tag.length) === '>') {
        closeStart = candidate;
        closeEnd = closeNameStart + tag.length + 1;
      } else {
        scan = candidate + 1;
      }
    }
    if (closeStart < 0) break;

    found.push(xml.slice(innerStart, closeStart));
    pos = closeEnd;
  }
  return found;
}

/**
 * Returns the text content of every `<tag>` element, document order preserved.
 *
 * Values are returned verbatim — no trimming — because that is what
 * `DOMParser.textContent` did and S3 object keys may legitimately begin or end
 * with a space. Callers parsing numbers or booleans trim (or rely on
 * `parseInt`, which tolerates surrounding whitespace).
 */
export function xmlTextValues(xml: string, tag: string): string[] {
  return scanElements(xml, tag).map(decodeEntities);
}

/** Convenience for repeated-tag responses (ListParts `Part` blocks). */
export function xmlBlocks(xml: string, tag: string): string[] {
  return scanElements(xml, tag);
}

/** First matching element's text, or undefined. */
export function xmlFirst(xml: string, tag: string): string | undefined {
  const first = scanElements(xml, tag, 1)[0];
  return first === undefined ? undefined : decodeEntities(first);
}
