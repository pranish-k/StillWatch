/**
 * Model Context Protocol wire types: versions, error codes, and parsing of
 * JSON-RPC messages. Written against revision 2026-07-28, in which every
 * request describes itself in `_meta`, and the earlier revisions that open
 * with an `initialize` handshake.
 */
import { isRecord, toJsonValue, type JsonObject, type JsonValue } from '@stillwatch/schema';

/** Revisions where each request carries its own version and capabilities. Newest first. */
export const STATELESS_VERSIONS: readonly string[] = ['2026-07-28'];
/** Revisions that open a session with `initialize`. Newest first. */
export const HANDSHAKE_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18'];

export const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
} as const;

export const ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
} as const;

export type RequestId = string | number;

export type RpcRequest = { id: RequestId; method: string; params: JsonObject };
export type RpcNotification = { method: string; params: JsonObject };
export type RpcResponse =
  | { jsonrpc: '2.0'; id: RequestId; result: JsonObject }
  | { jsonrpc: '2.0'; id?: RequestId; error: RpcErrorBody };
export type RpcErrorBody = { code: number; message: string; data?: JsonValue };

/** An error the client receives as a JSON-RPC error. Its message must hold no session data. */
export class RpcError extends Error {
  override name = 'RpcError';
  readonly code: number;
  readonly data: JsonValue | null;

  constructor(code: number, message: string, data: JsonValue | null = null) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** The response for a failed request. Without a readable id, the id is left out. */
export function errorResponse(id: RequestId | null, error: RpcError): RpcResponse {
  const body: RpcErrorBody = { code: error.code, message: error.message };
  if (error.data !== null) body.data = error.data;
  return id === null ? { jsonrpc: '2.0', error: body } : { jsonrpc: '2.0', id, error: body };
}

export type Incoming =
  | { kind: 'request'; request: RpcRequest }
  | { kind: 'notification'; notification: RpcNotification }
  /** A response, which this server never asked for. */
  | { kind: 'ignored' }
  | { kind: 'invalid'; response: RpcResponse };

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

/** Reads one line from the client. Never throws. */
export function parseMessage(line: string): Incoming {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return invalid(null, ERROR.parse, 'Parse error: the message is not valid JSON');
  }
  if (!isRecord(raw)) {
    return invalid(null, ERROR.invalidRequest, 'Invalid request: expected one JSON-RPC object');
  }
  const id = isRequestId(raw.id) ? raw.id : null;
  if (raw.jsonrpc !== '2.0') {
    return invalid(id, ERROR.invalidRequest, 'Invalid request: "jsonrpc" must be "2.0"');
  }
  if (raw.method === undefined && ('result' in raw || 'error' in raw)) return { kind: 'ignored' };
  if (typeof raw.method !== 'string') {
    return invalid(id, ERROR.invalidRequest, 'Invalid request: "method" must be a string');
  }
  if (raw.params !== undefined && !isRecord(raw.params)) {
    return invalid(id, ERROR.invalidParams, 'Invalid params: "params" must be an object');
  }
  const params = toJsonValue(raw.params ?? {}) as JsonObject;
  if (!('id' in raw)) {
    return { kind: 'notification', notification: { method: raw.method, params } };
  }
  if (id === null) {
    return invalid(null, ERROR.invalidRequest, 'Invalid request: "id" must be a string or integer');
  }
  return { kind: 'request', request: { id, method: raw.method, params } };
}

function invalid(id: RequestId | null, code: number, message: string): Incoming {
  return { kind: 'invalid', response: errorResponse(id, new RpcError(code, message)) };
}
