import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RequestSpec } from '../../../core/auth/http-request';
import { ProviderErrorCode } from '../../../core/errors';
import type { RequestResult } from '../../../core/http';
import { SecretString } from '../../../core/secret-string';
import { createCloudbedsClient } from '../client';
import { readFolio } from '../folio';
import { createCloudbedsProvider } from '../provider';
import page1 from '../__fixtures__/folioTransactions.page1.json';
import page2 from '../__fixtures__/folioTransactions.page2.json';

/**
 * The folio reader (`readFolio`): paging, page validation, shaping and error mapping, driven with an
 * injected `AuthedRequest` that answers queued `RequestResult`s.
 */
const PROPERTY = '20064';
const RES_ID = '4Q7K2M9XTA';
const TOTALS = {
  count: 5,
  totalDebit: 700000,
  totalCredit: 700000,
  currency: 'COP',
  currencyScale: 2,
};

const okPage = (data: unknown): RequestResult => ({ ok: true, status: 200, data });
const fail = (status: number, body = '', errorCode?: ProviderErrorCode): RequestResult => ({
  ok: false,
  status,
  errorCode:
    errorCode ??
    (status === 401 || status === 403
      ? ProviderErrorCode.AUTH_EXPIRED
      : status === 429
        ? ProviderErrorCode.RATE_LIMITED
        : status >= 500 || status === 0
          ? ProviderErrorCode.PROVIDER_UNAVAILABLE
          : status === 400
            ? ProviderErrorCode.INVALID_INPUT
            : ProviderErrorCode.PROVIDER_ERROR),
  body,
});

function scripted(
  responses: Array<RequestResult | ((spec: RequestSpec) => Promise<RequestResult>)>,
) {
  const seen: RequestSpec[] = [];
  const queue = [...responses];
  const request = async (spec: RequestSpec): Promise<RequestResult> => {
    seen.push(spec);
    const next = queue.shift();
    if (next === undefined) throw new Error('unexpected extra request');
    return typeof next === 'function' ? next(spec) : next;
  };
  return { seen, request };
}

const bodyOf = (spec: RequestSpec) => JSON.parse(spec.body as string) as Record<string, unknown>;
const client = createCloudbedsClient({});

const mkPage = (rows: unknown[], token: string | null | undefined, totals: unknown = TOTALS) => ({
  groups: { default: { transactions: rows, totals: { totalDebit: -1 } } },
  ...(token === undefined ? {} : { nextPageToken: token }),
  totals,
  foreignCurrencyTotals: null,
});

const read = (request: (s: RequestSpec) => Promise<RequestResult>, opts?: { pageLimit?: number }) =>
  readFolio(client, request, PROPERTY, RES_ID, opts);

type Folio = {
  reservationID: string;
  transactions: Array<Record<string, unknown>>;
  totals: Record<string, unknown>;
  foreignCurrencyTotals: unknown;
  pagesRead: number;
};
const dataOf = (o: Awaited<ReturnType<typeof read>>): Folio => {
  if (!o.ok) throw new Error(`expected ok, got ${o.code}: ${o.message}`);
  return o.data as Folio;
};

describe('readFolio — wire and isolation', () => {
  it('one page with no token: rows tagged, totals, pagesRead 1', async () => {
    const { seen, request } = scripted([
      okPage(mkPage([{ id: '1', amount: 10, state: null }], undefined)),
    ]);
    const out = dataOf(await read(request));
    expect(out.reservationID).toBe(RES_ID);
    expect(out.pagesRead).toBe(1);
    expect(out.totals).toEqual(TOTALS);
    expect(out.foreignCurrencyTotals).toBeNull();
    expect(out.transactions).toEqual([
      { id: '1', amount: 10, state: null, group: 'default', voided: false },
    ]);
    expect(seen).toHaveLength(1);
  });

  it('every page is a POST to the Accounting host with X-Property-ID and the contract body', async () => {
    const { seen, request } = scripted([okPage(page1), okPage(page2)]);
    await read(request);
    expect(seen).toHaveLength(2);
    for (const spec of seen) {
      expect(spec.method).toBe('POST');
      expect(spec.url).toBe('https://api.cloudbeds.com/accounting/v1.0/folios/transactions');
      expect(spec.headers?.['X-Property-ID']).toBe(PROPERTY);
      expect(spec.headers?.['content-type']).toBe('application/json');
      const body = bodyOf(spec);
      for (const banned of ['sourceId', 'includeVoided', 'nextPageToken', 'propertyID']) {
        expect(body).not.toHaveProperty(banned);
      }
    }
    expect(bodyOf(seen[0]!)).toEqual({
      sourceIdentifier: RES_ID,
      sourceKind: 'RESERVATION',
      includeTotal: true,
      limit: 100,
    });
    expect(bodyOf(seen[1]!)).toEqual({
      sourceIdentifier: RES_ID,
      sourceKind: 'RESERVATION',
      includeTotal: true,
      limit: 100,
      pageToken: 'tok-2',
    });
  });

  it('pageLimit overrides limit (a readFolio parameter only)', async () => {
    const { seen, request } = scripted([okPage(mkPage([], undefined))]);
    await read(request, { pageLimit: 3 });
    expect(bodyOf(seen[0]!).limit).toBe(3);
  });
});

describe('readFolio — multi-page folio', () => {
  it('the two fixtures: five rows in received order, totals of the last page, no per-page totals', async () => {
    const { request } = scripted([okPage(page1), okPage(page2)]);
    const out = dataOf(await read(request));
    expect(out.transactions.map((t) => t.id)).toEqual(['9001', '9002', '9003', '9004', '9005']);
    expect(out.pagesRead).toBe(2);
    expect(out.totals).toEqual(TOTALS);
    expect(out.foreignCurrencyTotals).toBeNull();
    expect(out).not.toHaveProperty('groups');
    expect(JSON.stringify(out)).not.toContain('-140000');
  });

  it('seven generated pages: all rows, pagesRead 7, the last page totals win', async () => {
    const pages = Array.from({ length: 7 }, (_, i) =>
      okPage(
        mkPage([{ id: String(i * 2 + 1) }, { id: String(i * 2 + 2) }], i < 6 ? `t${i + 2}` : null, {
          ...TOTALS,
          count: i + 1,
        }),
      ),
    );
    const { request } = scripted(pages);
    const out = dataOf(await read(request));
    expect(out.pagesRead).toBe(7);
    expect(out.transactions.map((t) => t.id)).toEqual(
      Array.from({ length: 14 }, (_, i) => String(i + 1)),
    );
    expect(out.totals.count).toBe(7);
  });

  it('a 403 on page 2 returns the code and no rows', async () => {
    const { request } = scripted([okPage(page1), fail(403, '{"message":"ACCESS_DENIED"}')]);
    const out = await read(request);
    expect(out).toMatchObject({ ok: false, code: ProviderErrorCode.SCOPE_DENIED });
    expect(out).not.toHaveProperty('data');
  });
});

describe('readFolio — the page cap', () => {
  it('a token after page 50 is an error; exactly 50 requests; no data', async () => {
    const responses = Array.from({ length: 50 }, (_, i) =>
      okPage(mkPage([{ id: String(i) }], `t${i + 1}`)),
    );
    const { seen, request } = scripted(responses);
    const out = await read(request);
    expect(out).toEqual({
      ok: false,
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: 'Cloudbeds folio exceeds 50 pages; not read',
    });
    expect(seen).toHaveLength(50);
  });

  it('50 pages whose 50th token is null is ok', async () => {
    const responses = Array.from({ length: 50 }, (_, i) =>
      okPage(mkPage([{ id: String(i) }], i < 49 ? `t${i + 1}` : null)),
    );
    const { request } = scripted(responses);
    const out = dataOf(await read(request));
    expect(out.pagesRead).toBe(50);
    expect(out.transactions).toHaveLength(50);
  });
});

describe('readFolio — repeated token', () => {
  it('page 2 answering the token page 1 sent is an error', async () => {
    const { request } = scripted([
      okPage(mkPage([{ id: '1' }], 'same')),
      okPage(mkPage([{ id: '2' }], 'same')),
    ]);
    const out = await read(request);
    expect(out).toEqual({
      ok: false,
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: 'Cloudbeds folio returned the same page token twice; not read',
    });
  });
});

describe('readFolio — rows', () => {
  it('VOIDED rows are tagged; null and unknown states are not voided; nothing is summed', async () => {
    const rows = [
      { id: '1', amount: 5, state: 'VOIDED' },
      { id: '2', amount: -5, state: null },
      { id: '3', amount: 7, state: 'ADJUSTED' },
    ];
    const { request } = scripted([
      okPage(mkPage(rows, undefined, { ...TOTALS, count: 999, totalDebit: 1 })),
    ]);
    const out = dataOf(await read(request));
    expect(out.transactions.map((t) => [t.voided, t.state])).toEqual([
      [true, 'VOIDED'],
      [false, null],
      [false, 'ADJUSTED'],
    ]);
    expect(out.totals).toMatchObject({ count: 999, totalDebit: 1 });
  });

  it('forwards every field verbatim, extras included; an absent field stays absent', async () => {
    const { request } = scripted([okPage(page1), okPage(page2)]);
    const out = dataOf(await read(request));
    const fixtureRows = [
      ...page1.groups.default.transactions,
      ...page2.groups.default.transactions,
    ] as Array<Record<string, unknown>>;
    out.transactions.forEach((row, i) => {
      const { group, voided, ...rest } = row;
      expect(group).toBe('default');
      expect(voided).toBe(fixtureRows[i]!.state === 'VOIDED');
      expect(rest).toEqual(fixtureRows[i]);
    });
    expect(out.transactions[4]).toHaveProperty('guestName');

    const { request: r2 } = scripted([okPage(mkPage([{ id: '1' }], undefined))]);
    const sparse = dataOf(await read(r2));
    expect(sparse.transactions[0]).not.toHaveProperty('amount');
    expect(sparse.transactions[0]).not.toHaveProperty('state');
  });

  it('what is not an error is returned as it is', async () => {
    const page = {
      groups: {
        default: {
          transactions: [{ id: '1', amount: 1, routingContext: { x: 1 }, currency: 'USD' }],
          totals: {},
        },
        extra: { transactions: [{ id: '2', amount: -9 }], totals: {} },
      },
      nextPageToken: null,
      totals: { count: 7, totalDebit: 1, totalCredit: 9, currency: 'USD', currencyScale: 2 },
      foreignCurrencyTotals: { EUR: { totalDebit: 1 } },
    };
    const { request } = scripted([okPage(page)]);
    const out = dataOf(await read(request));
    expect(out.transactions.map((t) => t.group)).toEqual(['default', 'extra']);
    expect(out.foreignCurrencyTotals).toEqual({ EUR: { totalDebit: 1 } });
    expect(out.transactions[0]).toMatchObject({ routingContext: { x: 1 }, currency: 'USD' });
    expect(out.totals.totalCredit).toBe(9);
  });
});

describe('readFolio — shape guards', () => {
  const group = { transactions: [{ id: '1' }], totals: {} };
  const cases: Array<[string, unknown]> = [
    ['groups missing', { totals: TOTALS }],
    ['groups an array', { groups: [], totals: TOTALS }],
    ['a group without transactions', { groups: { default: { totals: {} } }, totals: TOTALS }],
    ['totals null', { groups: { default: group }, totals: null }],
    [
      'totals missing totalDebit',
      {
        groups: { default: group },
        totals: { count: 1, totalCredit: 0, currency: 'COP', currencyScale: 2 },
      },
    ],
    ['nextPageToken empty', { groups: { default: group }, totals: TOTALS, nextPageToken: '' }],
    ['nextPageToken a number', { groups: { default: group }, totals: TOTALS, nextPageToken: 42 }],
    ['a non-object body', 'oops'],
    ['a null body', null],
  ];

  it.each(cases)('page 1: %s → PROVIDER_ERROR', async (_name, data) => {
    const { request } = scripted([okPage(data)]);
    const out = await read(request);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.code).toBe(ProviderErrorCode.PROVIDER_ERROR);
    expect(out.message).toMatch(/^Cloudbeds folio returned an unexpected page \(page 1\): .+/);
  });

  it.each(cases)('page 2: %s → PROVIDER_ERROR, no partial rows', async (_name, data) => {
    const { request } = scripted([okPage(mkPage([{ id: '1' }], 'tok')), okPage(data)]);
    const out = await read(request);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.code).toBe(ProviderErrorCode.PROVIDER_ERROR);
    expect(out.message).toMatch(/\(page 2\)/);
    expect(out).not.toHaveProperty('data');
  });
});

describe('readFolio — HTTP failures', () => {
  it('403 → PROVIDER_SCOPE_DENIED with the sentence and Cloudbeds detail', async () => {
    const { request } = scripted([fail(403, '{"message":"ACCESS_DENIED"}')]);
    expect(await read(request)).toEqual({
      ok: false,
      code: ProviderErrorCode.SCOPE_DENIED,
      message:
        'This connection cannot read the folio (Cloudbeds answered 403): the credential lacks the payments and accounting permission (read:payment), or does not belong to this property. ACCESS_DENIED',
    });
  });

  it.each([['<html>no</html>'], ['']])(
    '403 with a non-JSON body (%j) → the sentence alone',
    async (body) => {
      const { request } = scripted([fail(403, body)]);
      const out = await read(request);
      expect(out).toEqual({
        ok: false,
        code: ProviderErrorCode.SCOPE_DENIED,
        message:
          'This connection cannot read the folio (Cloudbeds answered 403): the credential lacks the payments and accounting permission (read:payment), or does not belong to this property.',
      });
    },
  );

  it('403 carrying the partner-only phrase is still PROVIDER_SCOPE_DENIED (status only)', async () => {
    const { request } = scripted([
      fail(403, '{"message":"This call is restricted to third-party integrations."}'),
    ]);
    const out = await read(request);
    expect(out).toMatchObject({ ok: false, code: ProviderErrorCode.SCOPE_DENIED });
  });

  it('401 → PROVIDER_AUTH_EXPIRED', async () => {
    const { request } = scripted([fail(401, '{"message":"token expired"}')]);
    const out = await read(request);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.code).toBe(ProviderErrorCode.AUTH_EXPIRED);
    expect(out.message).toContain('Cloudbeds folio failed (HTTP 401)');
  });

  it("400 → PROVIDER_INVALID_INPUT carrying Cloudbeds' message", async () => {
    const { request } = scripted([
      fail(400, '{"message":"Provide either sourceId or sourceIdentifier"}'),
    ]);
    const out = await read(request);
    expect(out).toMatchObject({ ok: false, code: ProviderErrorCode.INVALID_INPUT });
    if (!out.ok) expect(out.message).toContain('Provide either sourceId or sourceIdentifier');
  });

  it('429 → PROVIDER_RATE_LIMITED; 503 and a network failure (status 0) → PROVIDER_UNAVAILABLE', async () => {
    expect(await read(scripted([fail(429)]).request)).toMatchObject({
      code: ProviderErrorCode.RATE_LIMITED,
    });
    expect(await read(scripted([fail(503)]).request)).toMatchObject({
      code: ProviderErrorCode.PROVIDER_UNAVAILABLE,
    });
    expect(await read(scripted([fail(0)]).request)).toMatchObject({
      code: ProviderErrorCode.PROVIDER_UNAVAILABLE,
    });
  });

  it('error text never carries a body that is not a parsed message/error string', async () => {
    const { request } = scripted([
      fail(400, '{"echo":{"email":"guest@example.com"},"message":["x"]}'),
    ]);
    const out = await read(request);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.message).not.toContain('guest@example.com');
      expect(out.message).toBe('Cloudbeds folio failed (HTTP 400)');
    }
  });
});

describe('readFolio — the 18 s budget', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const UNAVAILABLE = {
    ok: false,
    code: ProviderErrorCode.PROVIDER_UNAVAILABLE,
    message: 'Cloudbeds folio did not finish within 18 s; not read',
  };
  const after = (ms: number, result: RequestResult) => () =>
    new Promise<RequestResult>((resolve) => setTimeout(() => resolve(result), ms));

  it('a first page that never answers → PROVIDER_UNAVAILABLE at 18 s, no data', async () => {
    const { request } = scripted([() => new Promise<RequestResult>(() => {})]);
    const pending = read(request);
    await vi.advanceTimersByTimeAsync(17_999);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const out = await pending;
    expect(out).toEqual(UNAVAILABLE);
    expect(out).not.toHaveProperty('data');
  });

  it('three pages answering after 7 s each: page 3 is cut at 18 s and no rows escape', async () => {
    const { seen, request } = scripted([
      after(7_000, okPage(mkPage([{ id: '1' }], 't2'))),
      after(7_000, okPage(mkPage([{ id: '2' }], 't3'))),
      after(7_000, okPage(mkPage([{ id: '3' }], null))),
    ]);
    const pending = read(request);
    await vi.advanceTimersByTimeAsync(18_000);
    const out = await pending;
    expect(out).toEqual(UNAVAILABLE);
    expect(seen).toHaveLength(3);
  });

  it('no request is made once the budget is spent', async () => {
    const { seen, request } = scripted([
      after(18_000, okPage(mkPage([{ id: '1' }], 't2'))),
      after(1, okPage(mkPage([{ id: '2' }], null))),
    ]);
    const pending = read(request);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(await pending).toEqual(UNAVAILABLE);
    expect(seen).toHaveLength(1);
  });

  it('a two-page read that finishes in 17 s is ok', async () => {
    const { request } = scripted([
      after(8_500, okPage(mkPage([{ id: '1' }], 't2'))),
      after(8_500, okPage(mkPage([{ id: '2' }], null))),
    ]);
    const pending = read(request);
    await vi.advanceTimersByTimeAsync(17_000);
    expect(dataOf(await pending).pagesRead).toBe(2);
  });

  it('leaves no timer pending once pages win the race', async () => {
    const { request } = scripted([
      after(10, okPage(mkPage([{ id: '1' }], 't2'))),
      after(10, okPage(mkPage([{ id: '2' }], null))),
    ]);
    const pending = read(request);
    await vi.advanceTimersByTimeAsync(20);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** The tool, through the real provider and the core's materializer. */
describe('mcp_cloudbeds_get_reservation_folio — the tool', () => {
  const TOOL = 'mcp_cloudbeds_get_reservation_folio';
  const KEY = 'cbat_test0000000000000000000000000';
  const ctx = {
    credential: { secret: new SecretString(KEY) },
    metadata: { propertyID: PROPERTY },
    request: {},
  } as never;

  type Call = { url: string; init: RequestInit };
  function provider(answer: (n: number) => Response) {
    const calls: Call[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return answer(calls.length);
    });
    return { calls, provider: createCloudbedsProvider({ fetchImpl: fetchImpl as never }) };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const call = (p: ReturnType<typeof provider>['provider'], args: Record<string, unknown>) =>
    p.callTool(TOOL, args, ctx) as Promise<{
      kind: string;
      code?: string;
      data?: unknown;
      message?: string;
    }>;

  it('reads a two-page folio end to end: Bearer, property header, limit 100 and the token', async () => {
    const { calls, provider: p } = provider((n) => json(n === 1 ? page1 : page2));
    const res = await call(p, { reservationID: RES_ID });
    expect(res.kind).toBe('success');
    expect((res.data as Folio).pagesRead).toBe(2);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      const headers = c.init.headers as Record<string, string>;
      expect(c.url).toBe('https://api.cloudbeds.com/accounting/v1.0/folios/transactions');
      expect(headers['Authorization'] ?? headers['authorization']).toBe(`Bearer ${KEY}`);
      expect(headers['X-Property-ID']).toBe(PROPERTY);
      expect(JSON.parse(c.init.body as string).limit).toBe(100);
    }
    expect(JSON.parse(calls[1]!.init.body as string).pageToken).toBe('tok-2');
  });

  it.each([[{}], [{ reservationID: '' }], [{ reservationID: '   ' }]])(
    'refuses %j as PROVIDER_INVALID_INPUT with no HTTP call',
    async (args) => {
      const { calls, provider: p } = provider(() => json(page2));
      const res = await call(p, args);
      expect(res).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
      expect(calls).toHaveLength(0);
    },
  );

  it('sends a padded reservationID trimmed', async () => {
    const { calls, provider: p } = provider(() => json(page2));
    await call(p, { reservationID: ` ${RES_ID} ` });
    expect(JSON.parse(calls[0]!.init.body as string).sourceIdentifier).toBe(RES_ID);
  });

  it('refuses propertyID and pageLimit in the arguments (strict); the property comes from metadata only', async () => {
    const { calls, provider: p } = provider(() => json(page2));
    for (const extra of [{ propertyID: '999' }, { pageLimit: 3 }]) {
      const res = await call(p, { reservationID: RES_ID, ...extra });
      expect(res).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    }
    expect(calls).toHaveLength(0);
  });

  it('publishes exactly one input property, no pageLimit, readOnly, operator, subject-bound', () => {
    const published = createCloudbedsProvider()
      .listTools()
      .find((t) => t.name === TOOL)!;
    const schema = published.inputSchema as {
      properties: Record<string, unknown>;
      additionalProperties?: boolean;
    };
    expect(Object.keys(schema.properties)).toEqual(['reservationID']);
    expect(schema.additionalProperties).toBe(false);
    expect(published.readOnly).toBe(true);
    expect(published.audience).toBe('operator');
    expect(published.identityPolicy).toEqual({
      mode: 'subject-bound',
      identityFields: [],
      recordOwnershipField: 'reservationID',
      recordOwnershipKind: 'cloudbeds:reservation',
      recordAction: 'read',
    });
  });

  it('a 403 on the folio is PROVIDER_SCOPE_DENIED; on get_reservation it stays PROVIDER_AUTH_EXPIRED', async () => {
    const { provider: p } = provider(() => json({ message: 'ACCESS_DENIED' }, 403));
    expect(await call(p, { reservationID: RES_ID })).toMatchObject({
      kind: 'error',
      code: ProviderErrorCode.SCOPE_DENIED,
    });
    const other = (await p.callTool(
      'mcp_cloudbeds_get_reservation',
      { reservationID: RES_ID },
      ctx,
    )) as {
      code?: string;
    };
    expect(other.code).toBe(ProviderErrorCode.AUTH_EXPIRED);
  });

  it('the two reservation tools say where dateModifiedUTC lives', () => {
    const tools = createCloudbedsProvider().listTools();
    const list = tools.find((t) => t.name === 'mcp_cloudbeds_list_reservations')!;
    const rate = tools.find((t) => t.name === 'mcp_cloudbeds_get_reservation_rate_details')!;
    expect(list.description).toContain('dateModified is the property');
    expect(list.description).toContain('carries no dateModifiedUTC');
    expect(list.description).toContain('get_reservation_rate_details returns it');
    expect(rate.description).toContain(
      'dateModified (property-local) and dateModifiedUTC (the same moment in UTC)',
    );
  });
});
