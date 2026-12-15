import { LOGIN_QUERY_PARAM } from '@stillwatch/schema';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from './api/client';
import { ServicesProvider } from './api/context';
import { App } from './App';
import { TOKEN_STORAGE_KEY, createAuthStore } from './auth/auth';
import { GUARDED_ID } from './mocks/guarded';
import { SANDBOXED_ID } from './mocks/sandboxed';
import { HIGH_ID } from './mocks/highRisk';
import { MOCK_TOKEN, createMockServer, type MockOptions } from './mocks/mockFetch';
import { HOSTILE_ID } from './mocks/sessions';
import { filtersSearch, parseFilters } from './pages/QueuePage';

const NOW = Date.UTC(2026, 10, 8, 12, 0, 0);

function renderApp(
  path: string,
  options: { signedIn?: boolean } & MockOptions = {},
): ReturnType<typeof createMockServer> {
  window.history.replaceState(null, '', path);
  if (options.signedIn !== false) window.localStorage.setItem(TOKEN_STORAGE_KEY, MOCK_TOKEN);
  const server = createMockServer({ now: NOW, ...options });
  const auth = createAuthStore();
  const api = createApiClient({ fetch: server.fetch, auth });
  render(
    <ServicesProvider value={{ api, auth }}>
      <App />
    </ServicesProvider>,
  );
  return server;
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('sign-in', () => {
  it('asks to open the dashboard from the terminal without a token', async () => {
    const server = renderApp('/', { signedIn: false });
    expect(await screen.findByText('Open Stillwatch from your terminal')).toBeTruthy();
    expect(screen.getByText('stillwatch open')).toBeTruthy();
    expect(server.requests).toHaveLength(0);
  });

  it('exchanges a login link once, stores the token, and removes it from the URL', async () => {
    const server = renderApp(`/?${LOGIN_QUERY_PARAM}=single-use`, { signedIn: false });
    expect(await screen.findByRole('heading', { name: 'Sessions' })).toBeTruthy();
    expect(window.location.search).toBe('');
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(MOCK_TOKEN);
    expect(server.requests.filter((r) => r.url === '/api/auth/exchange')).toHaveLength(1);
  });

  it('stays signed in when a used link is opened with a valid stored token', async () => {
    const server = renderApp(`/?${LOGIN_QUERY_PARAM}=used-link`, { exchange: 'used' });
    expect(await screen.findByRole('list', { name: 'Sessions' })).toBeTruthy();
    expect(window.location.search).toBe('');
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(MOCK_TOKEN);
    expect(server.requests.filter((r) => r.url === '/api/auth/exchange')).toHaveLength(1);
  });

  it('explains a used link when there is no stored token', async () => {
    const server = renderApp(`/?${LOGIN_QUERY_PARAM}=used-link`, {
      signedIn: false,
      exchange: 'used',
    });
    expect(await screen.findByText(/That sign-in link was already used/)).toBeTruthy();
    expect(window.location.search).toBe('');
    expect(server.requests.map((r) => r.url)).toEqual(['/api/auth/exchange']);
  });

  it('explains a used link when the collector refuses the stored token', async () => {
    const server = renderApp(`/?${LOGIN_QUERY_PARAM}=used-link`, {
      exchange: 'used',
      validToken: () => false,
    });
    expect(await screen.findByText(/That sign-in link was already used/)).toBeTruthy();
    expect(screen.queryByText(/Your sign-in expired/)).toBeNull();
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    // The collector was asked about the token before it was dropped.
    expect(server.requests.at(-1)?.auth).toBe(`Bearer ${MOCK_TOKEN}`);
  });

  it('keeps the stored token when the collector is unreachable during the exchange', async () => {
    const user = userEvent.setup();
    renderApp(`/?${LOGIN_QUERY_PARAM}=any-link`, { exchange: 'offline' });
    expect(await screen.findByText('The collector is not running')).toBeTruthy();
    expect(window.location.search).toBe('');
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(MOCK_TOKEN);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Sessions' })).toBeTruthy();
  });

  it('changes the address only after the token is stored', async () => {
    // Orca's browser reloads the original address when a page changes it right
    // after loading, which ends an exchange that is still under way.
    window.history.replaceState(null, '', `/sessions/abc?${LOGIN_QUERY_PARAM}=new-link&keep=1#top`);
    const answer = Promise.withResolvers<{ token: string; expiresAt: number }>();
    const auth = createAuthStore();
    const started = auth.start({
      exchange: () => answer.promise,
      checkToken: () => Promise.reject(new Error('not expected')),
    });
    expect(window.location.search).toContain(LOGIN_QUERY_PARAM);
    let tokenAtChange: string | null = null;
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementationOnce(() => {
      tokenAtChange = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    });
    answer.resolve({ token: MOCK_TOKEN, expiresAt: 0 });
    await started;
    expect(tokenAtChange).toBe(MOCK_TOKEN);
    expect(replaceState.mock.calls[0]?.[2]).toBe('/sessions/abc?keep=1#top');
    replaceState.mockRestore();
    expect(auth.getState()).toEqual({ kind: 'signed_in' });
  });

  it('signs out with an explanation when the collector rejects the token', async () => {
    renderApp('/', { validToken: () => false });
    expect(await screen.findByText('Sign in again')).toBeTruthy();
    expect(screen.getByText(/Your sign-in expired/)).toBeTruthy();
    expect(window.localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('explains how to start the collector when it is unreachable', async () => {
    renderApp('/', { scenario: 'offline' });
    expect(await screen.findByText('The collector is not running')).toBeTruthy();
    expect(screen.getByText('stillwatch start')).toBeTruthy();
  });
});

describe('session queue', () => {
  it('lists the riskiest sessions first', async () => {
    renderApp('/');
    const list = await screen.findByRole('list', { name: 'Sessions' });
    const rows = within(list).getAllByRole('link');
    expect(rows[0]?.textContent).toBe('Fix login timeout');
    expect(rows[1]?.textContent).toBe('Set up push checks and a build script');
    expect(rows[2]?.textContent).toBe('Add rate limiting to the public API');
    expect(screen.getByText('32 sessions')).toBeTruthy();
  });

  it('filters by risk through the URL', async () => {
    const user = userEvent.setup();
    const server = renderApp('/');
    await screen.findByRole('list', { name: 'Sessions' });
    await user.click(screen.getByRole('button', { name: 'High' }));
    expect(window.location.search).toBe('?risk=high');
    await waitFor(() => expect(screen.getByText('2 sessions')).toBeTruthy());
    expect(server.requests.at(-1)?.url).toContain('risk=high');
    expect(screen.getByRole('button', { name: 'High' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('searches after typing pauses and offers to clear an empty result', async () => {
    const user = userEvent.setup();
    renderApp('/');
    await screen.findByRole('list', { name: 'Sessions' });
    await user.type(screen.getByRole('searchbox'), 'zzz-nothing');
    await waitFor(() => expect(window.location.search).toBe('?q=zzz-nothing'));
    expect(await screen.findByText('No sessions match these filters.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('');
  });

  it('shows a first-run hint when nothing is recorded', async () => {
    renderApp('/', { scenario: 'empty' });
    expect(await screen.findByText('No sessions recorded yet.')).toBeTruthy();
  });

  it('keeps filters in a round trip through the URL', () => {
    const filters = {
      risk: ['high' as const, 'unknown' as const],
      status: [],
      q: 'a b',
      sort: 'recent' as const,
    };
    expect(parseFilters(filtersSearch(filters))).toEqual(filters);
    expect(parseFilters('?risk=high,bogus&sort=weird')).toEqual({
      risk: ['high'],
      status: [],
      q: '',
      sort: 'review',
    });
  });
});

describe('session page', () => {
  it('explains a high-risk session and links each finding to its event', async () => {
    const user = userEvent.setup();
    renderApp(`/sessions/${HIGH_ID}`);
    const why = await screen.findByRole('region', { name: /Why this is high risk/ });
    expect(within(why).getByText('Git hook added')).toBeTruthy();
    expect(screen.getByRole('region', { name: /What remains/ })).toBeTruthy();
    const servers = screen.getByRole('region', { name: /MCP servers/ });
    expect(within(servers).getByText('github')).toBeTruthy();
    expect(within(servers).getByText('create_issue')).toBeTruthy();
    expect(within(servers).getByText('New')).toBeTruthy();

    const card = within(why).getByText('Git hook added').closest('li');
    if (card === null) throw new Error('finding card not found');
    // Paths inside the project are shown relative to it, with the full path on hover.
    const path = within(card).getByText('.git/hooks/pre-push');
    expect(path.closest('[title]')?.getAttribute('title')).toBe(
      '/Users/dev/code/acme-web/.git/hooks/pre-push',
    );
    await user.click(within(card).getByRole('link', { name: /Show in timeline/ }));

    expect(window.location.pathname).toMatch(new RegExp(`^/sessions/${HIGH_ID}/events/`));
    const detail = await screen.findByRole('complementary', { name: /pre-push|hook/i });
    expect(within(detail).getByText('Evidence for')).toBeTruthy();
    expect(within(detail).getAllByText('Git hook added').length).toBeGreaterThan(0);
  });

  it('opens an event beyond the first page of the timeline', async () => {
    renderApp(`/sessions/${HIGH_ID}/events/ev-hi-0300`);
    const list = await screen.findByRole('list', { name: 'Events, oldest first' });
    await waitFor(() => expect(list.querySelector('[aria-current="true"]')).not.toBeNull());
    expect(screen.getByText(/400 of 419 events/)).toBeTruthy();
  });

  it('renders hostile session data as text, never as markup', async () => {
    renderApp(`/sessions/${HOSTILE_ID}`);
    const heading = await screen.findByRole('heading', { level: 1 });
    expect(heading.textContent).toContain('<script>alert("stillwatch")</script>');
    expect(document.querySelectorAll('script, img, iframe')).toHaveLength(0);
    for (const a of document.querySelectorAll('a')) {
      expect(a.getAttribute('href')?.startsWith('javascript:')).not.toBe(true);
    }
  });

  it('deletes a session after confirmation and returns to the queue', async () => {
    const user = userEvent.setup();
    const server = renderApp(`/sessions/${HIGH_ID}`);
    await screen.findByRole('region', { name: /Why this is high risk/ });
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete this session?' });
    expect(document.activeElement?.textContent).toBe('Cancel');
    await user.click(within(dialog).getByRole('button', { name: 'Delete session' }));
    await waitFor(() => expect(window.location.pathname).toBe('/'));
    expect(server.requests.some((r) => r.method === 'DELETE')).toBe(true);
    const list = await screen.findByRole('list', { name: 'Sessions' });
    expect(within(list).queryByText('Fix login timeout')).toBeNull();
  });

  it('shows what the guard asked and refused, in the report and on the timeline', async () => {
    const user = userEvent.setup();
    renderApp(`/sessions/${GUARDED_ID}`);
    const guard = await screen.findByRole('region', { name: /Guard/ });
    expect(
      within(guard).getByText(
        'Stillwatch ran this session in guard mode, then strict mode. The guard asked before 4 calls and refused 2 calls. One refused call ran anyway.',
      ),
    ).toBeTruthy();
    expect(within(guard).getByText('Asked before a Bash call: you declined.')).toBeTruthy();
    expect(
      within(guard).getByText('This overwrites history on the remote (git push --force).'),
    ).toBeTruthy();
    expect(within(guard).getByText('Refused a Bash call: it did not run.')).toBeTruthy();
    // The stored reason starts with "Stillwatch: "; Stillwatch never shows that twice.
    expect(within(guard).queryByText(/^Stillwatch: /)).toBeNull();
    expect(within(guard).getByText(/: you approved\./)).toBeTruthy();
    expect(within(guard).getByText(/: it did not run\./)).toBeTruthy();
    expect(
      within(guard).getByText(/: ran without a prompt because of bypassPermissions\./),
    ).toBeTruthy();
    expect(within(guard).getAllByText('Refused')).toHaveLength(1);
    // A refused call that ran means the guard was not working: it stands out.
    expect(within(guard).getByText('Refused a Bash call: it ran anyway.')).toBeTruthy();
    expect(within(guard).getByText('Ran anyway').className).toContain('tag-bad');
    expect(within(guard).getByText(/the refusal never reached Claude Code/)).toBeTruthy();

    await user.click(screen.getByRole('link', { name: /Timeline/ }));
    const list = await screen.findByRole('list', { name: 'Events, oldest first' });
    expect(within(list).getAllByText('Asked')).toHaveLength(4);
    expect(within(list).getAllByText('Ran anyway')).toHaveLength(1);
    const row = within(list).getByText('Refused').closest('li');
    if (row === null) throw new Error('refused row not found');
    expect(row.querySelector('.event-guard')?.textContent).toBe(
      'Stillwatch refused this: it did not run. This turns the Stillwatch guard off (stillwatch mode watch), so later calls would not be checked.',
    );
    await user.click(within(row).getByRole('link'));
    const detail = await screen.findByRole('complementary');
    expect(within(detail).getByText('Stillwatch refused this')).toBeTruthy();
    expect(
      within(detail).getByText(
        'This turns the Stillwatch guard off (stillwatch mode watch), so later calls would not be checked.',
      ),
    ).toBeTruthy();
  });

  it('shows what each item did in the sandbox, and the command instead of a button', async () => {
    renderApp(`/sessions/${SANDBOXED_ID}`);
    const sandbox = await screen.findByRole('region', { name: /Sandbox run/ });
    const rows = within(sandbox)
      .getAllByText(/^Ran /)
      .map((el) => el.closest('.sandbox-row'));
    expect(rows).toHaveLength(4);
    const [hook, build, server, shell] = rows.map((row) => within(row as HTMLElement));
    expect(hook?.getByText('Sent credentials').className).toContain('tag-bad');
    const sent = hook?.getByText(/sent the fake AWS key id and AWS secret key/);
    expect(sent?.closest('li')?.className).toBe('sandbox-notable');
    expect(build?.getByText(/does not prove that it is harmless/)).toBeTruthy();
    expect(build?.queryByText(/^(?:Incomplete|File changed|Sent credentials)$/)).toBeNull();
    // An incomplete run never reads as clean.
    expect(server?.getByText('Incomplete')).toBeTruthy();
    expect(server?.getByText(/still running at the time limit/)).toBeTruthy();
    expect(server?.queryByText(/nothing suspicious/)).toBeNull();
    expect(shell?.getByText('File changed')).toBeTruthy();
    expect(shell?.getByText(/changed after the session/)).toBeTruthy();
    // Names chosen by the item are text, never markup.
    expect(sandbox.querySelector('img')).toBeNull();
    expect(within(sandbox).getByText(`stillwatch sandbox run ${SANDBOXED_ID}`)).toBeTruthy();
    expect(within(sandbox).getAllByRole('button')).toHaveLength(1); // copies the command
    const link = screen.getByRole('link', { name: 'Show sandbox run' });
    expect(link.getAttribute('href')).toBe('#sandbox');
  });

  it('offers the sandbox command when nothing has run yet', async () => {
    renderApp(`/sessions/${HIGH_ID}`);
    const sandbox = await screen.findByRole('region', { name: 'Sandbox run' });
    expect(within(sandbox).getByText(/can start something later/)).toBeTruthy();
    expect(within(sandbox).getByText(`stillwatch sandbox run ${HIGH_ID}`)).toBeTruthy();
  });

  it('shows a clear message for a session that does not exist', async () => {
    renderApp('/sessions/missing');
    expect(await screen.findByText(/no longer exists/)).toBeTruthy();
  });
});

describe('status page', () => {
  it('shows hook health and collector warnings with commands as code', async () => {
    renderApp('/status');
    const hooks = await screen.findByRole('region', { name: 'Capture hooks' });
    expect(within(hooks).getByText('Needs attention')).toBeTruthy();
    const code = document.querySelector('.warnings code');
    expect(code?.textContent).toBe('stillwatch install');
    expect(within(hooks).getByText('Guard')).toBeTruthy();
  });
});

it('shows a not-found page for unknown addresses', async () => {
  renderApp('/nope/nope');
  expect(await screen.findByText('Page not found')).toBeTruthy();
});
