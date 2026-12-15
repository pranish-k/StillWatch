/**
 * Finds canaries in text the item produced and replaces each with its name.
 *
 * Besides the plain value, this sees base64 (at any offset, either alphabet,
 * wrapped or not), hex, percent-encoding, changed letter case, and values cut
 * into host name labels. It searches normalized copies of the text and keeps,
 * for each of their characters, where it came from. Compressed, encrypted, or
 * reversed values are not found.
 */
import { canaryMarker, type CanaryName } from '@stillwatch/schema';
import type { Canary } from './canaries';

export type Concealed = { text: string; canaries: CanaryName[] };
export type Conceal = (text: string) => Concealed;

type Span = { from: number; to: number; name: CanaryName };
type Needle = { text: string; name: CanaryName };
/** A normalized copy: character `i` covers the original text from `from[i]` to `to[i]`. */
type View = { text: string; from: Int32Array; to: Int32Array };

/** A cut-off start or end of a value is concealed from this many characters on. */
const MIN_FRAGMENT = 12;

export function createConceal(canaries: readonly Canary[]): Conceal {
  const plain: Needle[] = [];
  const compact: Needle[] = [];
  const folded: Needle[] = [];
  for (const { name, needles } of canaries) {
    for (const needle of needles) {
      plain.push({ text: needle, name });
      compact.push({ text: compactView(needle).text, name });
      for (const text of base64Forms(needle)) compact.push({ text, name });
      folded.push({ text: foldedView(needle).text, name });
      folded.push({ text: Buffer.from(needle, 'utf8').toString('hex'), name });
    }
  }
  return (text) => {
    if (text.length < MIN_FRAGMENT) return { text, canaries: [] };
    const spans = [
      ...search(identityView(text), plain),
      ...search(compactView(text), compact),
      ...search(foldedView(text), folded),
    ];
    if (spans.length === 0) return { text, canaries: [] };
    spans.sort((a, b) => a.from - b.from || b.to - a.to);
    let out = '';
    let at = 0;
    for (const span of spans) {
      if (span.to <= at) continue;
      // An overlap with the previous span is already replaced.
      if (span.from >= at) out += text.slice(at, span.from) + canaryMarker(span.name);
      at = span.to;
    }
    return { text: out + text.slice(at), canaries: [...new Set(spans.map((span) => span.name))] };
  };
}

function search(view: View, needles: readonly Needle[]): Span[] {
  const spans: Span[] = [];
  const add = (start: number, end: number, name: CanaryName): void => {
    const from = view.from[start];
    const to = view.to[end - 1];
    if (from !== undefined && to !== undefined) spans.push({ from, to, name });
  };
  for (const { text, name } of needles) {
    for (let i = view.text.indexOf(text); i >= 0; i = view.text.indexOf(text, i + 1)) {
      add(i, i + text.length, name);
    }
    // Only part of a value may be there, because the text itself was cut.
    for (let n = Math.min(text.length - 1, view.text.length); n >= MIN_FRAGMENT; n--) {
      if (!view.text.endsWith(text.slice(0, n))) continue;
      add(view.text.length - n, view.text.length, name);
      break;
    }
    for (let n = Math.min(text.length - 1, view.text.length); n >= MIN_FRAGMENT; n--) {
      if (!view.text.startsWith(text.slice(-n))) continue;
      add(0, n, name);
      break;
    }
  }
  return spans;
}

/**
 * The part of a value's base64 that does not depend on what surrounds it, for
 * each of the three ways its bytes can line up with base64's groups of three.
 */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  return [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const tail = [0, 3, 2][(offset + bytes.length) % 3] ?? 0;
    return encoded.slice([0, 2, 3][offset], encoded.length - tail);
  });
}

function identityView(text: string): View {
  const from = new Int32Array(text.length);
  const to = new Int32Array(text.length);
  for (let i = 0; i < text.length; i++) {
    from[i] = i;
    to[i] = i + 1;
  }
  return { text, from, to };
}

/** What each of the first 256 characters becomes, as a character code, or 0 for nothing. */
function table(map: (char: string) => string): Uint16Array {
  return Uint16Array.from({ length: 256 }, (_, code) => {
    const mapped = map(String.fromCharCode(code));
    return mapped === '' ? 0 : mapped.charCodeAt(0);
  });
}

const COMPACT = table((char) => {
  if (char === '-') return '+';
  if (char === '_') return '/';
  return /[\s\0.\\]/.test(char) ? '' : char;
});
const FOLDED = table((char) => (/[a-zA-Z0-9]/.test(char) ? char.toLowerCase() : ''));

/** Percent-decoded, with one base64 alphabet, and without breaks between characters. */
function compactView(text: string): View {
  return normalize(text, COMPACT, false);
}

/** Percent-decoded lower case letters and digits only, without the `\x` or `0x` before hex. */
function foldedView(text: string): View {
  return normalize(text, FOLDED, true);
}

const PERCENT = 0x25;
const ZERO = 0x30;
const BACKSLASH = 0x5c;

/**
 * Maps each character through `map`. An item decides how much text comes
 * through here, so this is written for speed.
 */
function normalize(text: string, map: Uint16Array, dropHexPrefix: boolean): View {
  const out = new Uint16Array(text.length);
  const from = new Int32Array(text.length);
  const to = new Int32Array(text.length);
  let size = 0;
  for (let i = 0; i < text.length;) {
    let code = text.charCodeAt(i);
    let width = 1;
    if (code === PERCENT) {
      const high = hexDigit(text.charCodeAt(i + 1));
      const low = hexDigit(text.charCodeAt(i + 2));
      if (high >= 0 && low >= 0) {
        code = high * 16 + low;
        width = 3;
      }
    } else if (dropHexPrefix && (code === BACKSLASH || code === ZERO)) {
      // Setting this bit makes a letter lower case.
      if ((text.charCodeAt(i + 1) | 0x20) === 0x78) {
        i += 2;
        continue;
      }
    }
    const mapped = code < 256 ? (map[code] ?? 0) : 0;
    if (mapped !== 0) {
      out[size] = mapped;
      from[size] = i;
      to[size] = i + width;
      size++;
    }
    i += width;
  }
  const bytes = Buffer.from(out.buffer, 0, size * 2);
  return { text: bytes.toString('utf16le'), from, to };
}

/** The value of a hexadecimal digit, or -1 for anything else, including the end of the text. */
function hexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  const lower = code | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
}
