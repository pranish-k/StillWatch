import { PassThrough, Writable } from 'node:stream';
import type { JsonObject } from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { createMcpServer, serveStdio, type McpServer } from '../src/index';
import type { RpcRequest, RpcResponse } from '../src/protocol';
import { MAX_LINE_BYTES } from '../src/stdio';
import { HOME, T0 } from './helpers';

const PING = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
const ping = (id: number): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });

function realServer(): McpServer {
  return createMcpServer({
    version: '1.2.3',
    scope: { kind: 'all' },
    home: HOME,
    now: () => T0,
    openStore: () => Promise.resolve(null),
    onError: () => undefined,
  });
}

/** Sends chunks, closes the input, and returns every line the server wrote. */
async function talk(
  chunks: (string | Buffer)[],
  server: McpServer = realServer(),
): Promise<JsonObject[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const written: Buffer[] = [];
  output.on('data', (chunk: Buffer) => written.push(chunk));
  const done = serveStdio({ input, output, server });
  for (const chunk of chunks) {
    input.write(chunk);
    await new Promise((tick) => setImmediate(tick));
  }
  input.end();
  await done;
  const text = Buffer.concat(written).toString('utf8');
  expect(text === '' || text.endsWith('\n')).toBe(true);
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as JsonObject);
}

const codes = (replies: JsonObject[]): unknown[] =>
  replies.map((r) => (r.error as JsonObject | undefined)?.code ?? 'ok');

describe('serveStdio', () => {
  it('answers one line per request, in order, and stops at the end of input', async () => {
    const replies = await talk([`${ping(1)}\n${ping(2)}\n`, `${ping(3)}\n`]);
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
  });

  it('puts messages split at any byte back together', async () => {
    const line = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: 'é🙂', method: 'ping' })}\r\n`,
    );
    for (let cut = 1; cut < line.length; cut += 1) {
      const replies = await talk([line.subarray(0, cut), line.subarray(cut)]);
      expect(replies).toEqual([{ jsonrpc: '2.0', id: 'é🙂', result: {} }]);
    }
  });

  it('stays silent for notifications, blank lines, and stray responses', async () => {
    const replies = await talk([
      '\n  \n{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      '{"jsonrpc":"2.0","method":"no/such/notification"}\n{"jsonrpc":"2.0","id":9,"result":{}}\n',
    ]);
    expect(replies).toEqual([]);
  });

  it('reports a bad line and goes on', async () => {
    const replies = await talk([
      'not json\n',
      Buffer.from([0xff, 0xfe, 0x0a]),
      '[]\n',
      `${PING}\n`,
    ]);
    expect(codes(replies)).toEqual([-32700, -32700, -32600, 'ok']);
  });

  it('drops an oversized line without holding it in memory', async () => {
    const big = Buffer.alloc(MAX_LINE_BYTES, 0x61);
    expect(codes(await talk([big, big, big, 'a\n', `${PING}\n`]))).toEqual([-32600, 'ok']);
    expect(codes(await talk([Buffer.concat([big, Buffer.from(`a\n${PING}\n`)])]))).toEqual([
      -32600,
      'ok',
    ]);
  });

  it('survives random bytes', async () => {
    let seed = 7;
    const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648);
    const noise = Buffer.from(Array.from({ length: 20_000 }, () => next() % 256));
    const replies = await talk([noise, `\n${PING}\n`]);
    expect(replies.at(-1)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('never answers a request that was cancelled while it waited', async () => {
    const handled: unknown[] = [];
    let release = (): void => undefined;
    const first = new Promise<void>((resolve) => (release = resolve));
    const server: McpServer = {
      async handle(request: RpcRequest): Promise<RpcResponse> {
        handled.push(request.id);
        if (request.id === 1) await first;
        return { jsonrpc: '2.0', id: request.id, result: {} };
      },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on('data', (chunk: Buffer) => written.push(chunk.toString()));
    const done = serveStdio({ input, output, server });
    input.write(`${ping(1)}\n${ping(2)}\n${ping(3)}\n`);
    const cancel = { method: 'notifications/cancelled', params: { requestId: 2 } };
    input.write(`${JSON.stringify({ jsonrpc: '2.0', ...cancel })}\n`);
    await new Promise((tick) => setTimeout(tick, 20));
    release();
    input.end();
    await done;
    expect(handled).toEqual([1, 3]);
    expect(written.join('')).not.toContain('"id":2');
  });

  it('answers a flood of requests without losing any', async () => {
    const count = 1_000;
    const lines = Array.from({ length: count }, (_, i) => `${ping(i)}\n`).join('');
    expect(await talk([lines, lines])).toHaveLength(count * 2);
  });

  it('stops when the client goes away while it writes', async () => {
    const input = new PassThrough();
    const output = new Writable({
      write(_chunk, _encoding, done) {
        done(new Error('write EPIPE'));
      },
    });
    const done = serveStdio({ input, output, server: realServer() });
    input.write(`${PING}\n${ping(2)}\n`);
    await done;
    expect(input.listenerCount('data')).toBe(0);
  });
});
