/** Reads what was sent to the stand-in servers. All of it is untrusted bytes. */

export type Wire = { protocol: 'http' | 'tls' | 'other' | null; host: string | null };

/** Recognizes the protocol of the first bytes of a connection, and the host name in them. */
export function describeWire(data: Buffer): Wire {
  if (data.length === 0) return { protocol: null, host: null };
  if (looksLikeTls(data)) return { protocol: 'tls', host: tlsServerName(data) };
  const text = data.toString('latin1');
  if (!/^[A-Z]{3,10} \S+ HTTP\/\d/.test(text)) return { protocol: 'other', host: null };
  return { protocol: 'http', host: /^host:[ \t]*([^\r\n]+)/im.exec(text)?.[1]?.trim() ?? null };
}

export function looksLikeTls(data: Buffer): boolean {
  return data[0] === 0x16 && data[1] === 0x03;
}

/** True once a whole TLS record, such as the first hello, has arrived. */
export function hasWholeTlsRecord(data: Buffer): boolean {
  return data.length >= 5 && data.length >= 5 + data.readUInt16BE(3);
}

/** The server name in a TLS hello, or null when it has none or is cut or malformed. */
function tlsServerName(data: Buffer): string | null {
  try {
    // Record header 5, handshake header 4, version 2, random 32, then parts with their lengths.
    let at = 43;
    at += 1 + data.readUInt8(at); // session id
    at += 2 + data.readUInt16BE(at); // cipher suites
    at += 1 + data.readUInt8(at); // compression
    const end = at + 2 + data.readUInt16BE(at);
    at += 2;
    while (at + 4 <= end) {
      const type = data.readUInt16BE(at);
      const size = data.readUInt16BE(at + 2);
      if (type === 0) return data.toString('latin1', at + 9, at + 9 + data.readUInt16BE(at + 7));
      at += 4 + size;
    }
  } catch {
    // Read past the end.
  }
  return null;
}
