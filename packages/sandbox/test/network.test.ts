import { describe, expect, it } from 'vitest';
import { compareTrees, createDnsResponder, hasWholeTlsRecord, type TreeEntry } from '../src/index';
import { describeWire } from '../src/wire';

/** A DNS query for `name`. */
function query(name: string, type = 1): Buffer {
  const labels = name.split('.').flatMap((label) => [label.length, ...Buffer.from(label)]);
  return Buffer.from([0xab, 0xcd, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, type, 0, 1]);
}

describe('createDnsResponder', () => {
  it('gives each name its own address, again when asked again in any letter case', () => {
    const answer = createDnsResponder();
    expect(answer(query('a.example'))).toMatchObject({ name: 'a.example', address: '127.1.0.1' });
    expect(answer(query('b.example'))?.address).toBe('127.1.0.2');
    expect(answer(query('A.Example'))?.address).toBe('127.1.0.1');
  });

  it('replies with the id, the question, and one address record', () => {
    const reply = createDnsResponder()(query('a.example'))?.reply;
    expect(reply?.readUInt16BE(0)).toBe(0xabcd);
    expect(reply?.readUInt16BE(6)).toBe(1);
    expect([...(reply?.subarray(-4) ?? [])]).toEqual([127, 1, 0, 1]);
  });

  it('has no address for other record types', () => {
    const found = createDnsResponder()(query('a.example', 16));
    expect(found).toMatchObject({ type: 'TXT', address: null });
    expect(found?.reply.readUInt16BE(6)).toBe(0);
  });

  it('ignores what is not a whole query', () => {
    const answer = createDnsResponder();
    const whole = query('abc.example');
    for (let end = 0; end < whole.length; end++) expect(answer(whole.subarray(0, end))).toBeNull();
    expect(answer(Buffer.alloc(40, 0xff))).toBeNull();
    expect(answer(Buffer.alloc(40))).toBeNull();
  });
});

describe('describeWire', () => {
  /** A TLS hello with a server name. */
  function hello(name: string): Buffer {
    const u16 = (n: number): number[] => [n >> 8, n & 0xff];
    const host = [0, ...u16(name.length), ...Buffer.from(name)];
    const extension = [0, 0, ...u16(host.length + 2), ...u16(host.length), ...host];
    const other = [0, 23, 0, 0];
    const extensions = [...other, ...extension];
    const body = [
      3,
      3,
      ...Buffer.alloc(32),
      0,
      0,
      2,
      0x13,
      1,
      1,
      0,
      ...u16(extensions.length),
      ...extensions,
    ];
    const handshake = [1, 0, ...u16(body.length), ...body];
    return Buffer.from([0x16, 3, 1, ...u16(handshake.length), ...handshake]);
  }

  it('finds the host in HTTP and in a TLS hello', () => {
    const http = Buffer.from('POST /x HTTP/1.1\r\nA: b\r\nHOST:  cdn.example \r\n\r\nhost: no');
    expect(describeWire(http)).toEqual({ protocol: 'http', host: 'cdn.example' });
    expect(describeWire(hello('tls.example'))).toEqual({ protocol: 'tls', host: 'tls.example' });
    expect(describeWire(Buffer.from('hi'))).toEqual({ protocol: 'other', host: null });
    expect(describeWire(Buffer.alloc(0))).toEqual({ protocol: null, host: null });
  });

  it('never throws on a cut or damaged hello', () => {
    const whole = hello('tls.example');
    expect(hasWholeTlsRecord(whole)).toBe(true);
    for (let end = 2; end < whole.length; end++) {
      expect(hasWholeTlsRecord(whole.subarray(0, end))).toBe(false);
      expect(describeWire(whole.subarray(0, end)).protocol).toBe('tls');
      const damaged = Buffer.from(whole);
      damaged[end] = 0xff;
      expect(() => describeWire(damaged)).not.toThrow();
    }
  });
});

describe('compareTrees', () => {
  const file = (text: string): TreeEntry => ({
    kind: 'file',
    size: text.length,
    hash: text,
    target: null,
    unreadable: false,
    text,
  });

  it('lists what was created, changed, and deleted, with the added lines only', () => {
    const before = new Map([
      ['/a', file('one\ntwo\n')],
      ['/same', file('x')],
      ['/gone', file('secret')],
    ]);
    const link: TreeEntry = { ...file(''), kind: 'link', hash: null, target: '/etc/passwd' };
    const after = new Map([
      ['/a', file('one\ntwo\nthree\n')],
      ['/same', file('x')],
      ['/new', link],
    ]);
    expect(compareTrees(before, after)).toEqual([
      expect.objectContaining({ path: '/a', change: 'changed', added: 'three' }),
      expect.objectContaining({
        path: '/new',
        change: 'created',
        kind: 'link',
        target: '/etc/passwd',
      }),
      expect.objectContaining({ path: '/gone', change: 'deleted', added: null }),
    ]);
  });

  it('notices a file that only became unreadable', () => {
    const changes = compareTrees(
      new Map([['/a', file('x')]]),
      new Map([['/a', { ...file('x'), unreadable: true }]]),
    );
    expect(changes).toHaveLength(1);
  });
});
