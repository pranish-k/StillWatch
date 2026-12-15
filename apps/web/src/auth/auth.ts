/**
 * Sign-in state, kept outside React so the API client and the UI share it.
 *
 * `stillwatch open` adds a single-use `?login=` value to the dashboard URL.
 * `start` exchanges it for a bearer token exactly once per page load (also
 * under React StrictMode), stores the token, and then removes the value from
 * the address bar.
 *
 * A browser can load the same link twice, so a link that no longer works says
 * nothing about a token stored earlier: the collector decides whether that
 * token is still valid.
 */
import { LOGIN_QUERY_PARAM, type AuthExchangeResponse } from '@stillwatch/schema';
import { ApiError, UnreachableError } from '../api/errors';
import { readStorage, writeStorage } from '../lib/storage';

export const TOKEN_STORAGE_KEY = 'stillwatch.token';

export type SignedOutReason = 'none' | 'expired' | 'link_failed';

export type AuthState =
  | { kind: 'starting' }
  | { kind: 'signed_in' }
  | { kind: 'signed_out'; reason: SignedOutReason }
  | { kind: 'unreachable' };

export type SignInCalls = {
  exchange(login: string): Promise<AuthExchangeResponse>;
  /** Any authenticated request: rejects with a 401 `ApiError` when the stored token is refused. */
  checkToken(): Promise<unknown>;
};

export type AuthStore = {
  getState(): AuthState;
  subscribe(listener: () => void): () => void;
  token(): string | null;
  /** Consumes a login value in the URL, if any. Safe to call more than once. */
  start(calls: SignInCalls): Promise<void>;
  handleUnauthorized(): void;
  handleUnreachable(): void;
  /** Leaves the unreachable state so pages try again. */
  retry(): void;
};

export function createAuthStore(): AuthStore {
  let state: AuthState = { kind: 'starting' };
  let started: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function set(next: AuthState): void {
    state = next;
    for (const listener of listeners) listener();
  }

  function initialState(): AuthState {
    return readStorage(TOKEN_STORAGE_KEY) === null
      ? { kind: 'signed_out', reason: 'none' }
      : { kind: 'signed_in' };
  }

  /** The state after a login link failed: the stored token, if any, still counts. */
  async function stateWithoutLink(calls: SignInCalls): Promise<AuthState> {
    if (readStorage(TOKEN_STORAGE_KEY) !== null) {
      try {
        await calls.checkToken();
        return { kind: 'signed_in' };
      } catch (error) {
        if (error instanceof UnreachableError) return { kind: 'unreachable' };
        // Only a refusal ends the sign-in; pages show other errors themselves.
        if (!(error instanceof ApiError && error.status === 401)) return { kind: 'signed_in' };
        writeStorage(TOKEN_STORAGE_KEY, null);
      }
    }
    return { kind: 'signed_out', reason: 'link_failed' };
  }

  async function signIn(login: string, calls: SignInCalls): Promise<AuthState> {
    try {
      const response = await calls.exchange(login);
      writeStorage(TOKEN_STORAGE_KEY, response.token);
      return { kind: 'signed_in' };
    } catch (error) {
      if (error instanceof UnreachableError) return { kind: 'unreachable' };
      return stateWithoutLink(calls);
    }
  }

  async function run(calls: SignInCalls): Promise<void> {
    const login = new URL(window.location.href).searchParams.get(LOGIN_QUERY_PARAM);
    if (login === null) {
      set(initialState());
      return;
    }
    const next = await signIn(login, calls);
    // Only now remove the single-use value, so it does not stay in history.
    // Some browsers reload the original address when a page changes it right
    // after loading; by now the token is stored, so the reload stays signed in.
    const url = new URL(window.location.href);
    url.searchParams.delete(LOGIN_QUERY_PARAM);
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    set(next);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    token: () => readStorage(TOKEN_STORAGE_KEY),
    start(calls) {
      started ??= run(calls);
      return started;
    },
    handleUnauthorized() {
      writeStorage(TOKEN_STORAGE_KEY, null);
      if (state.kind !== 'signed_out') set({ kind: 'signed_out', reason: 'expired' });
    },
    handleUnreachable() {
      if (state.kind !== 'unreachable') set({ kind: 'unreachable' });
    },
    retry() {
      set(initialState());
    },
  };
}
