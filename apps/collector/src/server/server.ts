/**
 * Creates the HTTP server, binds it to 127.0.0.1, and runs every request
 * through the guards: security headers, method, Host, Origin, target
 * parsing, then either the API (auth, rate limit, body, handler) or static
 * files. Logs carry route names and status codes only, never paths with
 * query strings, bodies, or tokens.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Authenticator, decodeAuthSecret } from './auth';
import { GUARD_HOOK_PATH } from '@stillwatch/schema';
import { NO_DECISION, type GuardHookResponse } from '../guard-endpoint';
import { readJsonBody, readRawBody } from './body';
import { badRequest, HttpError, internalError, methodNotAllowed, unauthorized } from './errors';
import { applySecurityHeaders, NO_STORE, securityHeaderLines } from './headers';
import type { HandlerContext } from './handlers';
import { MAX_HEADER_BYTES, type ServerLimits } from './limits';
import { SlidingWindowLimiter } from './rate-limit';
import {
  checkHost,
  checkOrigin,
  declaresBody,
  parseMethod,
  parseTarget,
  type Method,
  type Target,
} from './request';
import { sendBody, sendError, sendJson } from './respond';
import { isPublicApiPath, matchRoute } from './router';
import { createStaticSite, type StaticSite } from './static';
import type { HttpServerHandle, ServerDeps } from './types';

const LOOPBACK = '127.0.0.1';

type ServerState = {
  deps: ServerDeps;
  limits: ServerLimits;
  auth: Authenticator;
  exchangeLimiter: SlidingWindowLimiter;
  site: StaticSite;
  port: number;
};

async function handleApi(
  state: ServerState,
  method: Method,
  target: Target,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<string> {
  res.setHeader('Cache-Control', NO_STORE);
  if (
    !isPublicApiPath(target.segments) &&
    !state.auth.verifyAuthorization(req.headers.authorization)
  ) {
    throw unauthorized();
  }
  const { route, id } = matchRoute(method, target.segments);
  if (route.rateLimited) {
    const retryAfter = state.exchangeLimiter.take();
    if (retryAfter > 0) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts', {
        'Retry-After': String(retryAfter),
      });
    }
  }
  if (route.body === 'none' && declaresBody(req)) throw badRequest('Request body not allowed');
  const body =
    route.body === 'none'
      ? null
      : await readJsonBody(req, {
          maxBytes: state.limits.maxBodyBytes,
          timeoutMs: state.limits.bodyTimeoutMs,
        });
  if (route.body === 'required' && body === null) throw badRequest('Request body required');
  const ctx: HandlerContext = { deps: state.deps, auth: state.auth, id, query: target.query, body };
  const result = await route.handle(ctx);
  if (result.kind === 'json') sendJson(res, result.status, result.body);
  else sendBody(res, result.status, result.contentType, result.body, result.headers);
  return route.name;
}

/**
 * `POST /hook/pre-tool-use`, called by Claude Code's guard hook. It takes no
 * token, because it reveals nothing and changes nothing but its own decision
 * record. It refuses anything a browser could send (any `Origin`) and any
 * `Host` other than the exact loopback address and port the hook entry names.
 * Every problem with the request itself answers "no decision" (`{}`).
 */
async function handleGuardHook(
  state: ServerState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<string> {
  res.setHeader('Cache-Control', NO_STORE);
  if (req.method !== 'POST') throw methodNotAllowed(['POST']);
  if (req.headers.host !== `${LOOPBACK}:${String(state.port)}`) {
    throw new HttpError(421, 'misdirected_request', 'Unexpected Host header');
  }
  if (req.headers.origin !== undefined) throw new HttpError(403, 'forbidden', 'Origin not allowed');
  sendJson(res, 200, await guardAnswer(state, req));
  return 'guard';
}

async function guardAnswer(state: ServerState, req: IncomingMessage): Promise<GuardHookResponse> {
  const answer = state.deps.answerGuard;
  const declared = Number(req.headers['content-length'] ?? '0');
  if (answer === null || !(declared <= state.limits.maxGuardBodyBytes)) {
    req.resume();
    if (answer !== null) state.deps.logger.warn('guard request too large; answered no decision');
    return NO_DECISION;
  }
  let text: string;
  try {
    const raw = await readRawBody(req, {
      maxBytes: state.limits.maxGuardBodyBytes,
      timeoutMs: state.limits.guardBodyTimeoutMs,
    });
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch (error) {
    state.deps.logger.warn('guard request could not be read; answered no decision', {
      status: error instanceof HttpError ? error.status : 0,
    });
    return NO_DECISION;
  }
  try {
    return await answer(text);
  } catch {
    return NO_DECISION;
  }
}

/** The guard endpoint's path, with or without a query string. */
function isGuardHook(url: string | undefined): boolean {
  if (url === undefined) return false;
  const path = url.split('?', 1)[0];
  return path === GUARD_HOOK_PATH;
}

async function handle(
  state: ServerState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<string> {
  if (isGuardHook(req.url)) return handleGuardHook(state, req, res);
  const method = parseMethod(req.method);
  checkHost(req.headers.host, state.port);
  checkOrigin(method, req.headers.origin, state.port);
  const target = parseTarget(req.url);
  if (target.isApi) return handleApi(state, method, target, req, res);
  if (method !== 'POST' && declaresBody(req)) throw badRequest('Request body not allowed');
  await state.site.serve({ method, target, req }, res);
  return 'static';
}

async function onRequest(
  state: ServerState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const started = performance.now();
  applySecurityHeaders(res);
  let name = 'unrouted';
  try {
    name = await handle(state, req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      sendError(req, res, error);
    } else {
      state.deps.logger.error('request failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      sendError(req, res, internalError());
    }
  }
  state.deps.logger.debug('request', {
    route: name,
    status: res.statusCode,
    ms: Math.round(performance.now() - started),
  });
}

/** Answers malformed requests with a bare response that still carries the security headers. */
function onClientError(error: Error & { code?: string }, socket: Socket): void {
  if (error.code === 'ECONNRESET' || !socket.writable) {
    socket.destroy();
    return;
  }
  const status =
    error.code === 'HPE_HEADER_OVERFLOW'
      ? '431 Request Header Fields Too Large'
      : error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
        ? '408 Request Timeout'
        : '400 Bad Request';
  socket.end(
    `HTTP/1.1 ${status}\r\n${securityHeaderLines()}Cache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
  );
}

/** Starts the server with explicit limits. `startHttpServer` uses `DEFAULT_LIMITS`. */
export async function startServer(
  deps: ServerDeps,
  limits: ServerLimits,
): Promise<HttpServerHandle> {
  const key = decodeAuthSecret(deps.config.authSecret);
  const state: ServerState = {
    deps,
    limits,
    auth: new Authenticator(key, deps.now),
    exchangeLimiter: new SlidingWindowLimiter(
      limits.exchangeLimit,
      limits.exchangeWindowMs,
      deps.now,
    ),
    site: await createStaticSite(deps.webRoot, deps.logger),
    port: deps.port,
  };
  const server = createServer({
    maxHeaderSize: MAX_HEADER_BYTES,
    requireHostHeader: true,
    headersTimeout: limits.headersTimeoutMs,
    requestTimeout: limits.requestTimeoutMs,
    keepAliveTimeout: limits.keepAliveTimeoutMs,
    connectionsCheckingInterval: 1_000,
  });
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    void onRequest(state, req, res);
  });
  server.on('clientError', onClientError);
  server.maxRequestsPerSocket = 1_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: deps.port, host: LOOPBACK, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('server has no TCP address');
  }
  state.port = address.port;
  server.on('error', (error) => {
    deps.logger.error('http server error', { error: error.name });
  });
  deps.logger.info('http server listening', { port: state.port });

  return {
    port: state.port,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections();
      }),
  };
}
