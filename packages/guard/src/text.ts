/**
 * Reason text. Every value placed in a reason comes from redacted facts, but
 * it is still untrusted: it is shown in an approval prompt and, for a deny,
 * to the agent itself. So each value is flattened to one short line with no
 * control, invisible, or direction-changing characters.
 */
import { displayPath } from '@stillwatch/schema';

/** Longest value placed in a reason. */
const MAX_VALUE = 80;
/** Longest reason, so a prompt never fills the screen. */
export const MAX_REASON = 600;

// C0 and C1 controls, line and paragraph separators, zero-width and bidi controls, BOM, tags.
/* eslint-disable no-control-regex -- removing control characters is the point. */
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|\udb40[\udc00-\udc7f]/g;
/* eslint-enable no-control-regex */

/** One untrusted value, made safe and short for a reason. */
export function value(text: string, max = MAX_VALUE): string {
  const flat = text.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/** A path as a person reads it: relative to the working directory, or with `~`. */
export function pathText(path: string, cwd: string | null, home: string): string {
  return value(displayPath(path, cwd, home === '' ? null : home));
}

/** "a", "a and b", or "a, b, and 2 more". */
export function list(items: readonly string[], shown = 3): string {
  const safe = items.map((i) => value(i));
  if (safe.length <= 1) return safe[0] ?? '';
  if (safe.length === 2) return `${safe[0] ?? ''} and ${safe[1] ?? ''}`;
  const head = safe.slice(0, shown);
  const rest = safe.length - head.length;
  return rest > 0
    ? `${head.join(', ')}, and ${rest} more`
    : `${head.slice(0, -1).join(', ')}, and ${head.at(-1) ?? ''}`;
}

/**
 * Joins the reasons of the matched rules: the first line starts with
 * "Stillwatch: ", each further reason is a sentence on its own line.
 */
export function joinReasons(reasons: readonly string[]): string {
  const lines = reasons.map((r, i) => (i === 0 ? `Stillwatch: ${r}` : capitalize(r)));
  const text = lines.join('\n');
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 3)}...` : text;
}

function capitalize(text: string): string {
  return text.length === 0 ? text : `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}`;
}
