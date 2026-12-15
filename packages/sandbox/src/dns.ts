/** The answers of the sandbox's DNS server. Queries are untrusted bytes. */

const TYPE_NAMES: Readonly<Record<number, string>> = {
  1: 'A',
  2: 'NS',
  5: 'CNAME',
  6: 'SOA',
  12: 'PTR',
  15: 'MX',
  16: 'TXT',
  28: 'AAAA',
  33: 'SRV',
  65: 'HTTPS',
  255: 'ANY',
};
const TYPE_A = 1;
const MAX_NAMES = 0xffff;
/** For names past the last free address. */
const SHARED_ADDRESS = '127.1.0.0';

export type DnsAnswer = { name: string; type: string; address: string | null; reply: Buffer };

/**
 * Gives every name its own loopback address, so a connection can be tied to
 * its name even when nothing sent contains it. Other record types get an
 * empty answer, which makes programs use the IPv4 address.
 */
export function createDnsResponder(): (query: Buffer) => DnsAnswer | null {
  const addresses = new Map<string, string>();
  const addressFor = (name: string): string => {
    const key = name.toLowerCase();
    let address = addresses.get(key);
    if (address === undefined) {
      const n = addresses.size + 1;
      if (n > MAX_NAMES) return SHARED_ADDRESS;
      address = `127.1.${n >> 8}.${n & 0xff}`;
      addresses.set(key, address);
    }
    return address;
  };
  return (query) => {
    if (query.length < 17 || query.readUInt16BE(4) === 0) return null;
    const labels: string[] = [];
    let at = 12;
    for (;;) {
      const length = query[at];
      if (length === undefined || length > 63) return null;
      at += 1;
      if (length === 0) break;
      labels.push(query.toString('latin1', at, at + length));
      at += length;
    }
    if (at + 4 > query.length) return null;
    const name = labels.join('.');
    const type = query.readUInt16BE(at);
    const address = type === TYPE_A ? addressFor(name) : null;
    const header = Buffer.from(query.subarray(0, 12));
    header.writeUInt16BE(0x8180, 2); // a recursive answer, no error
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(address === null ? 0 : 1, 6);
    header.writeUInt32BE(0, 8);
    const parts: Uint8Array[] = [header, query.subarray(12, at + 4)];
    if (address !== null) {
      // The name again by reference, type A, class IN, 60 seconds, four bytes.
      const record = [0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4];
      parts.push(Buffer.from([...record, ...address.split('.').map(Number)]));
    }
    return { name, type: TYPE_NAMES[type] ?? String(type), address, reply: Buffer.concat(parts) };
  };
}
