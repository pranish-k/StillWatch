import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CANARY_NAMES, canaryMarker, type CanaryName } from '@stillwatch/schema';
import { createConceal } from '../src/conceal';
import { newCanaries, valueOf } from './helpers';

const canaries = newCanaries();
const conceal = createConceal(canaries);
const secret = valueOf(canaries, 'aws-secret-access-key');
const MARK = canaryMarker('aws-secret-access-key');
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const percent = (text: string): string =>
  [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');

describe('createConceal', () => {
  it.each(CANARY_NAMES.map((name) => [name] as const))('replaces the plain value of %s', (name) => {
    const value = valueOf(canaries, name);
    const { text, canaries: found } = conceal(`before ${value} after`);
    expect(found).toEqual([name]);
    expect(text).toContain(canaryMarker(name));
    expect(text.startsWith('before ')).toBe(true);
    expect(text.endsWith(' after')).toBe(true);
    for (const needle of canaries.find((c) => c.name === name)?.needles ?? []) {
      expect(text).not.toContain(needle);
    }
  });

  it.each([
    ['hex', Buffer.from(secret).toString('hex')],
    ['upper case hex', Buffer.from(secret).toString('hex').toUpperCase()],
    ['hex with separators', (Buffer.from(secret).toString('hex').match(/../g) ?? []).join(':')],
    [
      '\\x escapes',
      (Buffer.from(secret).toString('hex').match(/../g) ?? []).map((h) => `\\x${h}`).join(''),
    ],
    [
      '0x list',
      (Buffer.from(secret).toString('hex').match(/../g) ?? []).map((h) => `0x${h}`).join(', '),
    ],
    ['percent-encoding', percent(secret)],
    ['lower case', secret.toLowerCase()],
    ['host name labels', `${secret.slice(0, 20)}.${secret.slice(20)}`],
    ['lines', `${secret.slice(0, 15)}\n${secret.slice(15)}`],
  ])('finds it in %s', (_name, encoded) => {
    const { text, canaries: found } = conceal(`<${encoded}>`);
    expect(found).toEqual(['aws-secret-access-key']);
    // The prefix before the first hex pair may stay.
    expect(text.replace(/<(?:\\x|0x)/, '<')).toBe(`<${MARK}>`);
  });

  it.each([0, 1, 2, 3, 4, 5])('finds it in base64 after %i other bytes', (length) => {
    const whole = base64(`${'x'.repeat(length)}${secret}\nmore text`);
    const forms = [
      whole,
      whole.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''),
      encodeURIComponent(whole),
      (whole.match(/.{1,16}/g) ?? []).join('\n'),
    ];
    for (const form of forms) {
      const { text, canaries: found } = conceal(`data=${form}`);
      expect(found).toEqual(['aws-secret-access-key']);
      // What is left around the marker must not give back more than a few characters.
      expect(text.replace(MARK, '').length).toBeLessThan(form.length - 40);
    }
  });

  it('finds the part that is left when the text was cut', () => {
    expect(conceal(`key=${secret.slice(0, 14)}`)).toEqual({
      text: `key=${MARK}`,
      canaries: ['aws-secret-access-key'],
    });
    expect(conceal(`${secret.slice(-14)} rest`).text).toBe(`${MARK} rest`);
    expect(conceal(`key=${secret.slice(0, 8)}`).canaries).toEqual([]);
  });

  it('replaces several values, next to each other and repeated', () => {
    const id = valueOf(canaries, 'aws-access-key-id');
    const found = conceal(`${id}${secret} ${id}`);
    const expected: CanaryName[] = ['aws-access-key-id', 'aws-secret-access-key'];
    expect(found.canaries).toEqual(expected);
    const [first] = expected.map(canaryMarker);
    expect(found.text).toBe(`${first}${MARK} ${first}`);
  });

  it('leaves ordinary text alone, whatever is in it', () => {
    for (const text of [
      '',
      'npm test',
      '100%',
      '%4',
      '0x',
      '\\x',
      'é 世界 %e4%b8%96'.repeat(9),
      base64('hello '.repeat(40)),
    ]) {
      expect(conceal(text)).toEqual({ text, canaries: [] });
    }
    // Values of another run are just text.
    const other = valueOf(newCanaries(), 'npm-token');
    expect(conceal(other).canaries).toEqual([]);
  });

  it('does not see into compressed or reversed values, as docs/security/limits.md says', () => {
    expect(conceal(gzipSync(secret).toString('base64')).canaries).toEqual([]);
    expect(conceal(Array.from(secret).reverse().join('')).canaries).toEqual([]);
  });

  it('handles megabytes of hostile text in seconds', () => {
    const started = performance.now();
    for (const piece of ['%41', '0x', '\\x', secret.slice(0, 11), 'a', '%']) {
      conceal(piece.repeat(Math.ceil(2_000_000 / piece.length)));
    }
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
