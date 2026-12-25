import { describe, expect, it } from 'vitest';

import { buildCatalog } from '../../../core/catalog';
import { ProviderErrorCode } from '../../../core/errors';
import { createRegistry } from '../../../core/registry';
import { SecretString } from '../../../core/secret-string';
import type { ProviderCallContext } from '../../../core/types';
import { PROVIDERS } from '../..';
import { createCadenaxSyncClient } from '../client';
import { buildCadenaxSyncTools } from '../tools';
import { cadenaxSyncProvider, createCadenaxSyncProvider } from '../provider';
import changesEmpty from '../__fixtures__/changes-empty.json';
import changesLast from '../__fixtures__/changes-page-last.json';
import changesPage1 from '../__fixtures__/changes-page-1.json';
import forbidden from '../__fixtures__/error-forbidden-role.json';
import invalidCursor from '../__fixtures__/error-invalid-cursor.json';
import whoamiAgent from '../__fixtures__/whoami-agent-sales.json';
import whoami from '../__fixtures__/whoami-sync.json';

interface Captured {
  url: string;
  init: { method?: string; headers?: Record<string, string>; body?: string };
}

/** A fake `fetch` that records each request and answers with a canned JSON body and status. */
function fakeFetch(opts: { status?: number; body?: unknown; capture?: Captured[] }): typeof fetch {
  const status = opts.status ?? 200;
  return (async (url: string, init: Captured['init']) => {
    opts.capture?.push({ url, init });
    const text = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body ?? '');
    return new Response(text, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

/** A visibly fake key, in the shape Cadenax prints them. */
const KEY = 'cof_dev_FAKEFAKEFAKE';

const ctx: ProviderCallContext = {
  credential: { secret: new SecretString(KEY) },
  metadata: { office: 'USA' },
};

const BASE = 'https://api-cofinet.cadenax.com/api';
const PULL = 'mcp_cadenax-sync_pull_changes';
const WHOAMI = 'mcp_cadenax-sync_whoami';

const pull = (body: unknown, args: Record<string, unknown> = {}, status = 200) =>
  createCadenaxSyncProvider({ fetchImpl: fakeFetch({ status, body }) }).callTool(PULL, args, ctx);

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe('cadenax-sync provider — discovery', () => {
  it('is registered after cadenax, so the catalog lists it', () => {
    const slugs = PROVIDERS.map((p) => p.manifest.slug);
    expect(slugs).toContain('cadenax-sync');
    expect(slugs.indexOf('cadenax-sync')).toBe(slugs.indexOf('cadenax') + 1);
  });

  it('publishes a forwarded API key in the X-API-Key header, with no secret in the descriptor', () => {
    const [entry] = buildCatalog(createRegistry([cadenaxSyncProvider]));
    expect(entry?.authDescriptor).toEqual({
      type: 'api_key',
      credentialDelivery: 'forwarded',
      fields: [{ key: 'X-API-Key', label: 'API key', placement: 'header' }],
    });
  });

  it('declares polling and pagination, and the sync key as probe and context discovery', () => {
    const { manifest } = cadenaxSyncProvider;
    expect(manifest.slug).toBe('cadenax-sync');
    expect(manifest.category).toBe('trading');
    expect(manifest.capabilities).toEqual({ webhooks: false, polling: true, pagination: true });
    expect(manifest.connectionProbe).toEqual({ tool: WHOAMI });
    expect(manifest.contextDiscovery).toEqual({
      key: 'office',
      tool: WHOAMI,
      resultPath: 'assignedOffices.0.code',
    });
  });

  it('names the office by a required code in the call context', () => {
    const schema = cadenaxSyncProvider.contextSchema as
      | { properties?: Record<string, { type?: string }>; required?: readonly string[] }
      | undefined;
    expect(schema?.required).toEqual(['office']);
    expect(schema?.properties?.office?.type).toBe('string');
  });

  it('keeps both tools off an agent menu, routable by name, and read-only', () => {
    expect(cadenaxSyncProvider.listTools()).toEqual([]);
    expect(cadenaxSyncProvider.routableToolNames().slice().sort()).toEqual([PULL, WHOAMI]);
  });

  it("declares that the pull returns other people's records", () => {
    const tools = buildCadenaxSyncTools(createCadenaxSyncClient());
    const pullTool = tools.find((t) => t.name === PULL);
    expect(pullTool?.identityPolicy).toEqual({ mode: 'subject-scoped' });
    expect(pullTool?.controlPlane).toBe(true);
    expect(pullTool?.readOnly).toBe(true);
    // The probe returns the key's own profile: nobody's records.
    const probe = tools.find((t) => t.name === WHOAMI);
    expect(probe?.identityPolicy).toBeUndefined();
    expect(probe?.controlPlane).toBe(true);
    expect(probe?.readOnly).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// whoami — the entry's probe and context discovery
// ---------------------------------------------------------------------------

describe('cadenax-sync provider — whoami', () => {
  const call = (body: unknown, status = 200) =>
    createCadenaxSyncProvider({ fetchImpl: fakeFetch({ status, body }) }).callTool(
      WHOAMI,
      {},
      { credential: ctx.credential, metadata: {} },
    );

  it('reads GET /auth/me with the key in X-API-Key and needs no context', async () => {
    const capture: Captured[] = [];
    const provider = createCadenaxSyncProvider({ fetchImpl: fakeFetch({ body: whoami, capture }) });
    const r = await provider.callTool(WHOAMI, {}, { credential: ctx.credential, metadata: {} });
    expect(r).toMatchObject({ kind: 'success', data: whoami });
    expect(capture).toHaveLength(1);
    expect(capture[0]?.init.method).toBe('GET');
    expect(capture[0]?.url).toBe(`${BASE}/auth/me`);
    expect(capture[0]?.init.headers?.['X-API-Key']).toBe(KEY);
    expect(capture[0]?.url).not.toContain(KEY);
  });

  it('answers the office the manifest tells a consumer to read', async () => {
    const r = await call(whoami);
    expect((r as { data: typeof whoami }).data.assignedOffices[0]?.code).toBe('USA');
  });

  it('refuses a principal that is not an API key', async () => {
    const r = await call({ _id: 'x', email: 'someone@example.com', role: 'admin' });
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
  });

  it('refuses a key that does not reach exactly one office', async () => {
    const two = [...whoami.assignedOffices, { ...whoami.assignedOffices[0], code: 'EUROPE' }];
    const r = await call({ ...whoami, assignedOffices: two });
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
    expect((r as { message: string }).message).toContain('2 offices (USA, EUROPE)');
    const none = await call({ ...whoami, assignedOffices: [] });
    expect(none).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
  });

  it('refuses a key whose purpose is not sync, such as the agent key', async () => {
    const r = await call(whoamiAgent);
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
    expect((r as { message: string }).message).toContain('purpose "agent", not "sync"');
    const { purpose: _purpose, ...noPurpose } = whoami;
    expect(await call(noPurpose)).toMatchObject({ kind: 'error' });
  });

  it('refuses a sync key whose role is neither manager nor admin', async () => {
    const r = await call({ ...whoami, role: 'sales' });
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
    expect((r as { message: string }).message).toContain('role "sales"');
    expect(await call({ ...whoami, role: 'admin' })).toMatchObject({ kind: 'success' });
    expect(await call({ ...whoami, role: 'manager' })).toMatchObject({ kind: 'success' });
  });

  it('reports a dead key as reconnect-required', async () => {
    const r = await call({ error: 'Invalid or expired API key' }, 401);
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.AUTH_EXPIRED });
  });
});

// ---------------------------------------------------------------------------
// pull_changes
// ---------------------------------------------------------------------------

describe('cadenax-sync provider — pull_changes', () => {
  it('reads GET /sync/changes with the office from the context, and returns the body verbatim', async () => {
    const capture: Captured[] = [];
    const provider = createCadenaxSyncProvider({
      fetchImpl: fakeFetch({ body: changesPage1, capture }),
    });
    const r = await provider.callTool(PULL, {}, ctx);
    expect(r).toMatchObject({ kind: 'success', data: changesPage1 });
    expect(capture).toHaveLength(1);
    expect(capture[0]?.init.method).toBe('GET');
    expect(capture[0]?.url).toBe(`${BASE}/sync/changes?office=USA`);
    expect(capture[0]?.init.headers?.['X-API-Key']).toBe(KEY);
    expect(capture[0]?.url).not.toContain(KEY);
  });

  it('passes since untouched (trimmed only) and limit through, and never auto-paginates', async () => {
    const capture: Captured[] = [];
    const provider = createCadenaxSyncProvider({
      fetchImpl: fakeFetch({ body: changesPage1, capture }),
    });
    const since = 'eyJ2IjoxfQ.a-b_c=';
    await provider.callTool(PULL, { since: `  ${since}  `, limit: 500 }, ctx);
    expect(capture).toHaveLength(1);
    const url = new URL(capture[0]!.url);
    expect(url.pathname).toBe('/api/sync/changes');
    expect(url.searchParams.get('office')).toBe('USA');
    expect(url.searchParams.get('since')).toBe(since);
    expect(url.searchParams.get('limit')).toBe('500');
  });

  it('returns the last page and an empty page as ok', async () => {
    expect(await pull(changesLast)).toMatchObject({ kind: 'success', data: changesLast });
    expect(await pull(changesEmpty)).toMatchObject({ kind: 'success', data: changesEmpty });
  });

  it('takes the office from the context, never from an argument', async () => {
    const capture: Captured[] = [];
    const provider = createCadenaxSyncProvider({
      fetchImpl: fakeFetch({ body: changesPage1, capture }),
    });
    const r = await provider.callTool(PULL, { office: 'EUROPE' }, ctx);
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect(capture).toHaveLength(0);
  });

  it('refuses an input outside its bounds before any request', async () => {
    const capture: Captured[] = [];
    const provider = createCadenaxSyncProvider({ fetchImpl: fakeFetch({ body: {}, capture }) });
    for (const args of [
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { since: '' },
      { since: '   ' },
      { since: 'x'.repeat(2049) },
      { extra: 1 },
    ]) {
      const r = await provider.callTool(PULL, args, ctx);
      expect(r, JSON.stringify(args)).toMatchObject({
        kind: 'error',
        code: ProviderErrorCode.INVALID_INPUT,
      });
    }
    expect(capture).toHaveLength(0);
  });

  it('keeps INVALID_SYNC_CURSOR in the message so the consumer can start the feed again', async () => {
    const r = await pull(invalidCursor, { since: 'garbage' }, 400);
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect((r as { message: string }).message).toContain('INVALID_SYNC_CURSOR');
  });

  it('maps the feed errors: 401 reconnect, 403 provider error, 429, 5xx', async () => {
    expect(await pull({ error: 'Invalid or expired API key' }, {}, 401)).toMatchObject({
      code: ProviderErrorCode.AUTH_EXPIRED,
    });
    const refused = await pull(forbidden, {}, 403);
    expect(refused).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
    expect((refused as { message: string }).message).toContain('Insufficient permissions');
    expect(await pull({ error: 'slow down' }, {}, 429)).toMatchObject({
      code: ProviderErrorCode.RATE_LIMITED,
    });
    for (const status of [500, 503]) {
      expect(await pull({ error: 'down' }, {}, status)).toMatchObject({
        code: ProviderErrorCode.PROVIDER_UNAVAILABLE,
      });
    }
  });

  it('never puts the key, a URL, headers or a raw body in an error', async () => {
    const r = await pull(
      `<html>Cannot GET /api/sync/changes?since=SECRETCURSOR ${KEY}</html>`,
      { since: 'SECRETCURSOR' },
      404,
    );
    const message = (r as { message: string }).message;
    expect(message).toBe('Cadenax pull changes failed (HTTP 404)');
  });

  it('refuses a body that is not a page, so a consumer never loops on a malformed one', async () => {
    const { data: _data, ...noChanges } = changesPage1;
    const { hasMore: _hasMore, ...noHasMore } = changesPage1;
    const { cursor: _cursor, ...noCursor } = changesPage1;
    const bad = [
      noChanges,
      { ...changesPage1, data: { not: 'an array' } },
      noHasMore,
      { ...changesPage1, hasMore: 'true' },
      noCursor,
      { ...changesPage1, cursor: 42 },
      { ...changesPage1, cursor: '' },
      [],
    ];
    for (const body of bad) {
      const r = await pull(body);
      expect(r, JSON.stringify(body).slice(0, 60)).toMatchObject({
        kind: 'error',
        code: ProviderErrorCode.PROVIDER_ERROR,
      });
      expect((r as { message: string }).message).toContain('unrecognized response shape');
    }
  });

  it('accepts a last page whose cursor is a string and a page that omits nothing it needs', async () => {
    const { cursor: _cursor, ...lastNoCursor } = changesLast;
    // `hasMore: false` needs no cursor to loop on; the feed still sends one (Observed), but the
    // loop condition is `hasMore` alone.
    expect(await pull(lastNoCursor)).toMatchObject({ kind: 'success' });
  });
});
