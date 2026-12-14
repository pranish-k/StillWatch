/** The wire protocol, in both eras: `_meta` on every request, and the `initialize` handshake. */
import { openStore } from '@stillwatch/storage';
import { describe, expect, it } from 'vitest';
import { parseMessage } from '../src/protocol';
import { APP, Client, projectScope, record, tempDb, VERSION } from './helpers';

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

function client(): Client {
  const path = tempDb();
  const store = openStore({ path });
  record(store, { id: 'session-aaaa', act: (r) => r.prompt('hello').bash('ls') });
  store.close();
  return new Client(path, projectScope(APP));
}

describe('stateless requests', () => {
  it('describes itself through server/discover', async () => {
    expect(await client().ok('server/discover')).toMatchObject({
      resultType: 'complete',
      supportedVersions: [VERSION],
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: expect.stringContaining('read-only') as string,
      ttlMs: expect.any(Number) as number,
      cacheScope: 'public',
      _meta: { [META_SERVER]: { name: 'stillwatch', version: '1.2.3' } },
    });
  });

  it.each(['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'])(
    'completes %s with cache hints',
    async (method) => {
      const result = await client().ok(method);
      expect(result.resultType).toBe('complete');
      expect(result.ttlMs).toBeGreaterThanOrEqual(0);
      expect(['public', 'private']).toContain(result.cacheScope);
      expect(result._meta).toHaveProperty([META_SERVER]);
    },
  );

  it('never marks session data as shareable between users', async () => {
    const c = client();
    expect((await c.ok('resources/list')).cacheScope).toBe('private');
    const uri = 'stillwatch://session/session-aaaa/report';
    expect(await c.ok('resources/read', { uri })).toMatchObject({
      cacheScope: 'private',
      ttlMs: 0,
    });
  });

  it('rejects an unsupported version and names the supported ones', async () => {
    const { error } = await client().raw('tools/list', {
      _meta: { [META_VERSION]: '1900-01-01', [META_CAPABILITIES]: {} },
    });
    expect(error).toMatchObject({
      code: -32022,
      data: { supported: [VERSION], requested: '1900-01-01' },
    });
  });

  it.each([
    [{}],
    [{ _meta: {} }],
    [{ _meta: 'x' }],
    [{ _meta: { [META_VERSION]: 5, [META_CAPABILITIES]: {} } }],
    [{ _meta: { [META_VERSION]: VERSION } }],
    [{ _meta: { [META_VERSION]: VERSION, [META_CAPABILITIES]: [] } }],
  ])('rejects incomplete metadata %j', async (params) => {
    expect((await client().raw('tools/list', params)).error?.code).toBe(-32602);
  });

  it.each(['ping', 'logging/setLevel', 'resources/subscribe', 'nope', '__proto__', 'constructor'])(
    'has no method %s',
    async (method) => {
      expect((await client().send(method)).error?.code).toBe(-32601);
    },
  );
});

describe('the initialize handshake', () => {
  it.each(['2025-11-25', '2025-06-18'])('accepts %s', async (protocolVersion) => {
    const c = client();
    const { result } = await c.raw('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(result).toMatchObject({
      protocolVersion,
      serverInfo: { name: 'stillwatch', version: '1.2.3' },
      capabilities: { tools: {}, resources: {}, prompts: {} },
    });
    const tools = await c.raw('tools/list');
    expect(tools.result).toHaveProperty('tools');
    // Fields of the later revision stay out of the older one.
    for (const field of ['resultType', 'ttlMs', 'cacheScope', '_meta'])
      expect(tools.result).not.toHaveProperty(field);
    expect((await c.raw('ping')).result).toEqual({});
    expect((await c.raw('server/discover')).error?.code).toBe(-32601);
  });

  it('offers its newest handshake version to a client that asks for another', async () => {
    for (const protocolVersion of ['2024-11-05', VERSION, 'x']) {
      const { result } = await client().raw('initialize', { protocolVersion });
      expect(result?.protocolVersion).toBe('2025-11-25');
    }
    expect((await client().raw('initialize', {})).error?.code).toBe(-32602);
  });

  it('answers ping before the handshake and nothing else', async () => {
    const c = client();
    expect((await c.raw('ping')).result).toEqual({});
    const { error } = await c.raw('tools/list');
    expect(error?.code).toBe(-32602);
    expect(error?.message).toContain('initialize');
    expect(error?.message).toContain(VERSION);
  });

  it('still serves a stateless request afterwards', async () => {
    const c = client();
    await c.raw('initialize', { protocolVersion: '2025-11-25' });
    expect((await c.ok('tools/list')).resultType).toBe('complete');
  });
});

describe('parseMessage', () => {
  const code = (line: string): number | null => {
    const m = parseMessage(line);
    return m.kind === 'invalid' && 'error' in m.response ? m.response.error.code : null;
  };

  it.each([
    ['{', -32700],
    ['', -32700],
    ['[]', -32600],
    ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', -32600],
    ['null', -32600],
    ['"x"', -32600],
    ['{"id":1,"method":"ping"}', -32600],
    ['{"jsonrpc":"2.0","id":1}', -32600],
    ['{"jsonrpc":"2.0","id":null,"method":"ping"}', -32600],
    ['{"jsonrpc":"2.0","id":1.5,"method":"ping"}', -32600],
    ['{"jsonrpc":"2.0","id":{},"method":"ping"}', -32600],
    ['{"jsonrpc":"2.0","id":1,"method":"ping","params":[1]}', -32602],
  ])('rejects %s', (line, expected) => {
    expect(code(line)).toBe(expected);
  });

  it('keeps a readable id on an error and leaves out an unreadable one', () => {
    const known = parseMessage('{"jsonrpc":"1.0","id":"a","method":"x"}');
    expect(known).toMatchObject({ kind: 'invalid', response: { id: 'a' } });
    const unknown = parseMessage('{');
    expect(unknown.kind === 'invalid' && 'id' in unknown.response).toBe(false);
  });

  it('tells requests, notifications, and stray responses apart', () => {
    expect(parseMessage('{"jsonrpc":"2.0","id":0,"method":"ping"}')).toMatchObject({
      kind: 'request',
      request: { id: 0, params: {} },
    });
    expect(parseMessage('{"jsonrpc":"2.0","method":"notifications/initialized"}').kind).toBe(
      'notification',
    );
    expect(parseMessage('{"jsonrpc":"2.0","id":1,"result":{}}').kind).toBe('ignored');
  });

  it('survives deep nesting', () => {
    const deep = `${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}`;
    expect(parseMessage(`{"jsonrpc":"2.0","id":1,"method":"ping","params":${deep}}`).kind).toBe(
      'request',
    );
  });
});
