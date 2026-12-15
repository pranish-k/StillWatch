/**
 * `POST /hook/pre-tool-use` at the HTTP layer: who may call it, and that
 * every problem with a request answers "no decision" (`{}`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuardHookResponse } from '../guard-endpoint';
import { DEFAULT_LIMITS, type ServerLimits } from './limits';
import { startServer } from './server';
import { fakeDeps, json, send, type RawRequest } from './test-support';
import type { HttpServerHandle, ServerDeps } from './types';

const handles: HttpServerHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
});

const ASK: GuardHookResponse = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'ask',
    permissionDecisionReason: 'Stillwatch: this force-pushes.',
  },
};

async function start(
  answerGuard: ServerDeps['answerGuard'],
  limits: Partial<ServerLimits> = {},
): Promise<{ port: number; call: (o: Partial<RawRequest>) => ReturnType<typeof send> }> {
  const handle = await startServer(fakeDeps({ answerGuard }), { ...DEFAULT_LIMITS, ...limits });
  handles.push(handle);
  return {
    port: handle.port,
    call: (o) =>
      send(handle.port, {
        method: 'POST',
        path: '/hook/pre-tool-use',
        headers: { 'Content-Type': 'application/json' },
        body: '{"hook_event_name":"PreToolUse"}',
        ...o,
      }),
  };
}

describe('POST /hook/pre-tool-use', () => {
  it('passes the body to the guard and returns its answer, with no token and no caching', async () => {
    const answer = vi.fn(() => Promise.resolve(ASK));
    const h = await start(answer);
    const res = await h.call({});
    expect(res.status).toBe(200);
    expect(json(res)).toEqual(ASK);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(answer).toHaveBeenCalledWith('{"hook_event_name":"PreToolUse"}');
  });

  it('accepts any content type, as Claude Code sends JSON', async () => {
    const answer = vi.fn(() => Promise.resolve(ASK));
    const h = await start(answer);
    const res = await h.call({ headers: { 'Content-Type': 'text/plain' } });
    expect(json(res)).toEqual(ASK);
  });

  it('refuses any request with an Origin header, so a web page cannot call it', async () => {
    const answer = vi.fn(() => Promise.resolve(ASK));
    const h = await start(answer);
    for (const origin of ['http://evil.example', `http://127.0.0.1:${h.port}`, 'null']) {
      const res = await h.call({ headers: { 'Content-Type': 'application/json', Origin: origin } });
      expect(res.status).toBe(403);
    }
    expect(answer).not.toHaveBeenCalled();
  });

  it('refuses a Host other than the exact loopback address and port', async () => {
    const answer = vi.fn(() => Promise.resolve(ASK));
    const h = await start(answer);
    for (const host of [
      `localhost:${h.port}`,
      'evil.example',
      `127.0.0.1:${h.port + 1}`,
      '127.0.0.1',
    ]) {
      expect((await h.call({ host })).status).toBe(421);
    }
    expect(answer).not.toHaveBeenCalled();
  });

  it('allows only POST', async () => {
    const h = await start(() => Promise.resolve(ASK));
    expect((await send(h.port, { method: 'GET', path: '/hook/pre-tool-use' })).status).toBe(405);
  });

  it('answers no decision for an oversized payload, declared or streamed, without reading it into the guard', async () => {
    const answer = vi.fn(() => Promise.resolve(ASK));
    const h = await start(answer, { maxGuardBodyBytes: 64 });
    const big = JSON.stringify({ tool_input: { content: 'x'.repeat(500) } });
    expect(json(await h.call({ body: big }))).toEqual({});
    expect(json(await h.call({ body: big, chunked: true }))).toEqual({});
    expect(answer).not.toHaveBeenCalled();
  });

  it('answers no decision for a body that is not UTF-8', async () => {
    const answer = vi.fn(() => Promise.resolve(ASK));
    const h = await start(answer);
    expect(json(await h.call({ body: Buffer.from([0xff, 0xfe, 0x7b]) }))).toEqual({});
    expect(answer).not.toHaveBeenCalled();
  });

  it('answers no decision when the guard throws, or when no guard is wired', async () => {
    const thrown = await start(() => Promise.reject(new Error('boom')));
    expect(json(await thrown.call({}))).toEqual({});
    const none = await start(null);
    expect(json(await none.call({}))).toEqual({});
  });

  it('does not open the API: other paths still need the token', async () => {
    const h = await start(() => Promise.resolve(ASK));
    expect((await h.call({ path: '/hook/pre-tool-use/x' })).status).not.toBe(200);
    expect((await send(h.port, { method: 'GET', path: '/api/sessions' })).status).toBe(401);
  });
});
