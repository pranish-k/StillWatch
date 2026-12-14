/**
 * The stdio transport: one JSON-RPC message per line on standard input, one
 * response per line on standard output, and nothing else on standard output.
 * Requests are answered one at a time in order, so a cancelled request that
 * is still waiting is dropped without an answer.
 */
import type { Readable, Writable } from 'node:stream';
import {
  ERROR,
  errorResponse,
  parseMessage,
  RpcError,
  type RpcRequest,
  type RpcResponse,
} from './protocol';
import type { McpServer } from './server';

/** No request comes near this; a longer line is dropped while it is read. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** Reading stops while this many requests wait, so a flood cannot fill memory. */
const MAX_WAITING = 100;
const NEWLINE = 0x0a;

export type StdioOptions = { input: Readable; output: Writable; server: McpServer };

type Waiting = { request: RpcRequest } | { response: RpcResponse };

/** Serves until the client closes standard input or stops reading standard output. */
export function serveStdio({ input, output, server }: StdioOptions): Promise<void> {
  return new Promise((resolve) => {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const waiting: Waiting[] = [];
    let chunks: Buffer[] = [];
    let buffered = 0;
    let oversized = false;
    let working = false;
    let ended = false;
    let closed = false;

    const close = (): void => {
      if (closed) return;
      closed = true;
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', close);
      input.pause();
      output.off('close', close);
      // The client may be gone while a write is still failing.
      output.off('error', close);
      output.on('error', () => undefined);
      resolve();
    };

    const write = (response: RpcResponse): Promise<void> =>
      new Promise((done) => {
        if (closed) done();
        // JSON.stringify escapes newlines, so a message is always one line.
        else output.write(`${JSON.stringify(response)}\n`, () => done());
      });

    const work = async (): Promise<void> => {
      if (working) return;
      working = true;
      for (let next = waiting.shift(); next !== undefined && !closed; next = waiting.shift()) {
        await write('response' in next ? next.response : await server.handle(next.request));
        if (waiting.length < MAX_WAITING && !ended) input.resume();
        // Lets a cancellation that has already arrived take effect.
        await new Promise((tick) => setImmediate(tick));
      }
      working = false;
      if (ended) close();
    };

    const onLine = (bytes: Buffer): void => {
      let line: string;
      try {
        line = decoder.decode(bytes).trim();
      } catch {
        waiting.push({ response: failure(ERROR.parse, 'Parse error: the message is not UTF-8') });
        return;
      }
      if (line === '') return;
      const message = parseMessage(line);
      if (message.kind === 'request') waiting.push({ request: message.request });
      else if (message.kind === 'invalid') waiting.push({ response: message.response });
      else if (
        message.kind === 'notification' &&
        message.notification.method === 'notifications/cancelled'
      ) {
        cancel(waiting, message.notification.params.requestId);
      }
    };

    const onData = (chunk: Buffer | string): void => {
      let rest = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      for (let end = rest.indexOf(NEWLINE); end !== -1; end = rest.indexOf(NEWLINE)) {
        const tail = rest.subarray(0, end);
        rest = rest.subarray(end + 1);
        if (oversized || buffered + tail.length > MAX_LINE_BYTES) {
          waiting.push({
            response: failure(
              ERROR.invalidRequest,
              `Invalid request: a message is at most ${MAX_LINE_BYTES} bytes`,
            ),
          });
        } else {
          onLine(Buffer.concat([...chunks, tail]));
        }
        chunks = [];
        buffered = 0;
        oversized = false;
      }
      if (!oversized && rest.length > 0) {
        chunks.push(rest);
        buffered += rest.length;
        if (buffered > MAX_LINE_BYTES) {
          oversized = true;
          chunks = [];
          buffered = 0;
        }
      }
      if (waiting.length >= MAX_WAITING) input.pause();
      void work();
    };

    const onEnd = (): void => {
      ended = true;
      if (!working) close();
    };

    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', close);
    output.on('close', close);
    output.on('error', close);
  });
}

function failure(code: number, message: string): RpcResponse {
  return errorResponse(null, new RpcError(code, message));
}

/** Drops a waiting request. `initialize` cannot be cancelled. */
function cancel(waiting: Waiting[], requestId: unknown): void {
  const at = waiting.findIndex(
    (w) => 'request' in w && w.request.id === requestId && w.request.method !== 'initialize',
  );
  if (at !== -1) waiting.splice(at, 1);
}
