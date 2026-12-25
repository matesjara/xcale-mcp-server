import { describe, expect, it } from 'vitest';

import { ProviderErrorCode } from '../../../core/errors';
import { SecretString } from '../../../core/secret-string';
import { runProviderConformance } from '../../../core/testing/provider-conformance';
import type { ProviderCallContext } from '../../../core/types';
import cancelAgain from '../__fixtures__/write-cancel-reservation-again.json';
import cancelled from '../__fixtures__/write-cancel-reservation.json';
import created from '../__fixtures__/write-create-reservation.json';
import replay from '../__fixtures__/write-create-reservation-replay.json';
import actingUserRequired from '../__fixtures__/write-error-acting-user-required.json';
import actingUserUnknown from '../__fixtures__/write-error-acting-user-unknown.json';
import insufficientStock from '../__fixtures__/write-error-insufficient-stock.json';
import keyReused from '../__fixtures__/write-error-key-reused.json';
import officeDenied from '../__fixtures__/write-error-office-denied.json';
import priceReview from '../__fixtures__/write-error-price-review.json';
import { cadenaxManifest } from '../manifest';
import { createCadenaxProvider } from '../provider';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Captured {
  url: string;
  init: { method?: string; headers?: Record<string, string>; body?: string };
}

/** A fake `fetch` that records each request and answers one canned JSON body, or throws. */
function fakeFetch(opts: {
  status?: number;
  body?: unknown;
  capture?: Captured[];
  throws?: boolean;
}): typeof fetch {
  return (async (url: string, init: Captured['init']) => {
    opts.capture?.push({ url, init });
    if (opts.throws) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(opts.body ?? {}), {
      status: opts.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

const KEY = 'cof_dev_FAKEFAKEFAKE';
const BASE = 'https://api-cofinet.cadenax.com/api';
const ctx = (office = 'USA'): ProviderCallContext => ({
  credential: { secret: new SecretString(KEY) },
  metadata: { office },
});

const ACTOR = '64f0000000000000000000b1';
const OTHER_ACTOR = '64f0000000000000000000b9';
const IDEM = 'xc1_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCde';
const ID = '64f0000000000000000000c1';
const ID2 = '64f0000000000000000000c2';
const ID3 = '64f0000000000000000000c3';

/** Each write tool: its arguments, the Cadenax call it makes, and its published declarations. */
interface Case {
  name: string;
  args: Record<string, unknown>;
  method: string;
  path: string;
  body: unknown;
  confirmation: 'write' | 'sensitive';
  keyed: boolean;
  /** The office is also in the body (Cadenax's company-create validator reads it there). */
  officeInBody?: true;
}

const CASES: Case[] = [
  {
    name: 'mcp_cadenax_create_reservation',
    args: {
      clientId: ID,
      lotAllocations: [{ lotId: ID2, allocatedPackages: 2, pricePerKg: 25, spot: true }],
      notes: 'for the March roast',
    },
    method: 'POST',
    path: '/api/reservations',
    body: {
      clientId: ID,
      lotAllocations: [{ lotId: ID2, allocatedPackages: 2, pricePerKg: 25, spot: true }],
      notes: 'for the March roast',
    },
    confirmation: 'write',
    keyed: true,
  },
  {
    name: 'mcp_cadenax_update_reservation',
    args: { reservationId: ID, expiryDate: '2027-03-01', notes: 'moved' },
    method: 'PATCH',
    path: `/api/reservations/${ID}`,
    body: { expiryDate: '2027-03-01', notes: 'moved' },
    confirmation: 'write',
    keyed: false,
  },
  {
    name: 'mcp_cadenax_cancel_reservation',
    args: { reservationId: ID, reason: 'client withdrew' },
    method: 'DELETE',
    path: `/api/reservations/${ID}`,
    body: { reason: 'client withdrew' },
    confirmation: 'sensitive',
    keyed: false,
  },
  {
    name: 'mcp_cadenax_create_contract',
    args: {
      clientId: ID,
      contactId: ID2,
      productId: ID3,
      packageTypeCode: 'BAG_70KG',
      totalPackages: 257,
      pricePerKg: 4.5,
      startDate: '2027-03-01',
      endDate: '2027-09-30',
      modality: 'allocated',
    },
    method: 'POST',
    path: '/api/contracts',
    body: {
      clientId: ID,
      contactId: ID2,
      productId: ID3,
      packageTypeCode: 'BAG_70KG',
      totalPackages: 257,
      pricePerKg: 4.5,
      startDate: '2027-03-01',
      endDate: '2027-09-30',
      modality: 'allocated',
    },
    confirmation: 'write',
    keyed: true,
  },
  {
    name: 'mcp_cadenax_close_contract',
    args: { contractId: ID },
    method: 'PUT',
    path: `/api/contracts/${ID}`,
    body: { status: 'completed' },
    confirmation: 'sensitive',
    keyed: false,
  },
  {
    name: 'mcp_cadenax_cancel_contract',
    args: { contractId: ID, reason: 'client backed out' },
    method: 'POST',
    path: `/api/contracts/${ID}/cancel`,
    body: { reason: 'client backed out', confirmAction: true },
    confirmation: 'sensitive',
    keyed: false,
  },
  {
    name: 'mcp_cadenax_create_delivery_order',
    args: {
      clientId: ID,
      warehouse: 'Miami',
      scheduledDate: '2027-03-05',
      items: [{ reservationId: ID2, allocationId: ID3, quantityKg: 120 }],
      notes: 'dock 4',
    },
    method: 'POST',
    path: '/api/deliveries',
    body: {
      clientId: ID,
      warehouse: 'Miami',
      scheduledDate: '2027-03-05',
      items: [{ type: 'allocation', reservationId: ID2, allocationId: ID3, quantityKg: 120 }],
      notes: 'dock 4',
    },
    confirmation: 'sensitive',
    keyed: true,
  },
  {
    name: 'mcp_cadenax_create_company',
    args: {
      name: 'Blue Mountain Roasters',
      type: 'roaster',
      country: 'USA',
      email: 'info@bluemountain.example',
    },
    method: 'POST',
    path: '/api/companies',
    body: {
      name: 'Blue Mountain Roasters',
      type: 'roaster',
      country: 'USA',
      email: 'info@bluemountain.example',
      office: 'USA',
    },
    confirmation: 'sensitive',
    keyed: true,
    officeInBody: true,
  },
  {
    name: 'mcp_cadenax_update_company',
    args: { companyId: ID, name: 'Blue Mountain Coffee', sector: 'specialty_coffee' },
    method: 'PUT',
    path: `/api/companies/${ID}`,
    body: { name: 'Blue Mountain Coffee', sector: 'specialty_coffee' },
    confirmation: 'write',
    keyed: false,
  },
  {
    name: 'mcp_cadenax_create_contact',
    args: { companyId: ID, name: 'Sarah Johnson', email: 'sarah@bluemountain.example' },
    method: 'POST',
    path: '/api/contacts',
    body: { companyId: ID, name: 'Sarah Johnson', email: 'sarah@bluemountain.example' },
    confirmation: 'write',
    keyed: true,
  },
  {
    name: 'mcp_cadenax_update_contact',
    args: { contactId: ID, phone: '+1-555-0123' },
    method: 'PUT',
    path: `/api/contacts/${ID}`,
    body: { phone: '+1-555-0123' },
    confirmation: 'write',
    keyed: false,
  },
];

const WRITE_NAMES = CASES.map((c) => c.name).sort();

/** The full arguments of a case: its own, the acting user and, for a create, the key. */
const argsOf = (c: Case, actor = ACTOR, key = IDEM) => ({
  ...c.args,
  actingUserId: actor,
  ...(c.keyed ? { idempotencyKey: key } : {}),
});

const callWith = (c: Case, fetchOpts: Parameters<typeof fakeFetch>[0], office = 'USA') =>
  createCadenaxProvider({ fetchImpl: fakeFetch(fetchOpts) }).callTool(
    c.name,
    argsOf(c),
    ctx(office),
  );

const RESERVATION_CREATE = CASES[0] as Case;
const RESERVATION_CANCEL = CASES[2] as Case;

// ---------------------------------------------------------------------------
// What the menu says
// ---------------------------------------------------------------------------

describe('cadenax writes — what is published', () => {
  const provider = createCadenaxProvider();
  const tools = provider.listTools().filter((t) => WRITE_NAMES.includes(t.name));

  it('still passes provider conformance with the writes in the list', async () => {
    await runProviderConformance(provider);
  });

  it('publishes the eleven write tools, to the operator audience, none of them read-only', () => {
    expect(tools.map((t) => t.name).sort()).toEqual(WRITE_NAMES);
    for (const t of tools) {
      expect(t.audience, t.name).toBe('operator');
      expect(t.readOnly, t.name).toBeUndefined();
    }
  });

  it('declares the acting-user field on every write, and the key field on the creates only', () => {
    for (const c of CASES) {
      const t = tools.find((x) => x.name === c.name);
      expect(t?.actingUserField, c.name).toBe('actingUserId');
      expect(t?.idempotencyKeyField, c.name).toBe(c.keyed ? 'idempotencyKey' : undefined);
    }
  });

  it('declares each tool its confirmation class', () => {
    for (const c of CASES) {
      expect(tools.find((x) => x.name === c.name)?.confirmation, c.name).toBe(c.confirmation);
    }
  });

  it('requires the acting user in every schema, and the key where the tool takes one', () => {
    for (const c of CASES) {
      const schema = tools.find((x) => x.name === c.name)?.inputSchema as {
        required?: string[];
        properties?: Record<string, unknown>;
      };
      expect(schema.required, c.name).toContain('actingUserId');
      if (c.keyed) expect(schema.required, c.name).toContain('idempotencyKey');
      else expect(schema.properties, c.name).not.toHaveProperty('idempotencyKey');
      // The office is the connection's, never an argument.
      expect(schema.properties, c.name).not.toHaveProperty('office');
    }
  });

  it('tells the model, in every create, that a repeat within 24 hours returns the same record', () => {
    for (const c of CASES.filter((x) => x.keyed)) {
      const description = tools.find((x) => x.name === c.name)?.description ?? '';
      expect(description, c.name).toMatch(/24 hours/);
      expect(description, c.name).toMatch(/not a second one|no second one/i);
    }
  });

  it('says that cancel and close are Cadenax soft actions, not deletions', () => {
    for (const name of [
      'mcp_cadenax_cancel_reservation',
      'mcp_cadenax_close_contract',
      'mcp_cadenax_cancel_contract',
    ]) {
      const description = tools.find((x) => x.name === name)?.description ?? '';
      expect(description, name).toMatch(/not (a )?(hard )?delet/i);
    }
  });

  it('bumps the schema version, because the menu grew', () => {
    expect(cadenaxManifest.schemaVersion).toBe('2026-12-25');
  });
});

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

describe('cadenax writes — the call each tool makes', () => {
  it.each(CASES)('$name calls $method $path with the office in the query', async (c) => {
    const capture: Captured[] = [];
    const r = await callWith(c, { status: 200, body: { success: true }, capture });

    expect(r).toMatchObject({ kind: 'success' });
    expect(capture).toHaveLength(1);
    const sent = capture[0] as Captured;
    const url = new URL(sent.url);
    expect(url.origin + url.pathname).toBe(`https://api-cofinet.cadenax.com${c.path}`);
    expect(url.searchParams.getAll('office')).toEqual(['USA']);
    expect(sent.init.method).toBe(c.method);
    expect(JSON.parse(sent.init.body ?? 'null')).toEqual(c.body);
    // The credential is in a header, never in the URL or the body.
    expect(sent.init.headers?.['X-API-Key']).toBe(KEY);
    expect(sent.url).not.toContain(KEY);
    expect(sent.init.body ?? '').not.toContain(KEY);
  });

  it.each(CASES)('$name sends the acting user as X-Acting-User, never in the body', async (c) => {
    const capture: Captured[] = [];
    await callWith(c, { body: { success: true }, capture });
    const sent = capture[0] as Captured;
    expect(sent.init.headers?.['X-Acting-User']).toBe(ACTOR);
    expect(sent.url).not.toContain(ACTOR);
    expect(sent.init.body ?? '').not.toContain(ACTOR);
  });

  it.each(CASES)(
    '$name sends Idempotency-Key only if it is a create, and never in the body',
    async (c) => {
      const capture: Captured[] = [];
      await callWith(c, { body: { success: true }, capture });
      const sent = capture[0] as Captured;
      expect(sent.init.headers?.['Idempotency-Key']).toBe(c.keyed ? IDEM : undefined);
      expect(sent.url).not.toContain(IDEM);
      expect(sent.init.body ?? '').not.toContain(IDEM);
    },
  );

  it.each(CASES)(
    '$name carries the office of the connection: another office is carried, not rewritten',
    async (c) => {
      const capture: Captured[] = [];
      const r = await callWith(
        c,
        { status: 403, body: officeDenied.response.body, capture },
        'CANADA',
      );
      expect(new URL((capture[0] as Captured).url).searchParams.getAll('office')).toEqual([
        'CANADA',
      ]);
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
      expect((r as { message: string }).message).toMatch(
        /^Cadenax .+ failed \(HTTP 403\): Access denied for this office$/,
      );
    },
  );

  it('puts the connection office in the company create body too, where Cadenax reads it', async () => {
    const c = CASES.find((x) => x.officeInBody) as Case;
    const capture: Captured[] = [];
    await callWith(c, { body: { success: true }, capture }, 'CANADA');
    expect(JSON.parse((capture[0] as Captured).init.body ?? '{}')).toMatchObject({
      office: 'CANADA',
    });
  });

  it.each(CASES)('$name refuses an office an agent names, before reaching Cadenax', async (c) => {
    const capture: Captured[] = [];
    const r = await createCadenaxProvider({
      fetchImpl: fakeFetch({ body: { success: true }, capture }),
    }).callTool(c.name, { ...argsOf(c), office: 'EUROPE' }, ctx());
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect(capture).toHaveLength(0);
  });

  it.each(CASES)('$name refuses a call that names no acting user', async (c) => {
    const capture: Captured[] = [];
    const { actingUserId: _drop, ...rest } = argsOf(c);
    const r = await createCadenaxProvider({
      fetchImpl: fakeFetch({ body: { success: true }, capture }),
    }).callTool(c.name, rest, ctx());
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect(capture).toHaveLength(0);
  });

  it.each(CASES.filter((x) => x.keyed))('$name refuses a create with no key', async (c) => {
    const capture: Captured[] = [];
    const { idempotencyKey: _drop, ...rest } = argsOf(c);
    const r = await createCadenaxProvider({
      fetchImpl: fakeFetch({ body: { success: true }, capture }),
    }).callTool(c.name, rest, ctx());
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect(capture).toHaveLength(0);
  });

  it.each(CASES.filter((x) => !x.keyed))('$name takes no key: one sent is refused', async (c) => {
    const capture: Captured[] = [];
    const r = await createCadenaxProvider({
      fetchImpl: fakeFetch({ body: { success: true }, capture }),
    }).callTool(c.name, { ...argsOf(c), idempotencyKey: IDEM }, ctx());
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect(capture).toHaveLength(0);
  });

  it('refuses an acting user or a key that could break out of a header', async () => {
    const c = RESERVATION_CREATE;
    for (const bad of [
      { actingUserId: 'not-an-id' },
      { actingUserId: `${ACTOR}\r\nX-Evil: 1` },
      { idempotencyKey: `${IDEM}\r\nX-Evil: 1` },
      { idempotencyKey: 'short' },
    ]) {
      const capture: Captured[] = [];
      const r = await createCadenaxProvider({
        fetchImpl: fakeFetch({ body: {}, capture }),
      }).callTool(c.name, { ...argsOf(c), ...bad }, ctx());
      expect(r, JSON.stringify(bad)).toMatchObject({
        kind: 'error',
        code: ProviderErrorCode.INVALID_INPUT,
      });
      expect(capture).toHaveLength(0);
    }
  });

  it('cancel sends no body when no reason is given, and update tools refuse an empty change', async () => {
    const capture: Captured[] = [];
    await createCadenaxProvider({ fetchImpl: fakeFetch({ body: {}, capture }) }).callTool(
      RESERVATION_CANCEL.name,
      { reservationId: ID, actingUserId: ACTOR },
      ctx(),
    );
    expect((capture[0] as Captured).init.method).toBe('DELETE');
    expect((capture[0] as Captured).init.body).toBeUndefined();

    for (const [name, args] of [
      ['mcp_cadenax_update_reservation', { reservationId: ID }],
      ['mcp_cadenax_update_company', { companyId: ID }],
      ['mcp_cadenax_update_contact', { contactId: ID }],
    ] as const) {
      const empty: Captured[] = [];
      const r = await createCadenaxProvider({
        fetchImpl: fakeFetch({ body: {}, capture: empty }),
      }).callTool(name, { ...args, actingUserId: ACTOR }, ctx());
      expect(r, name).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
      expect(empty).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Observed behaviour, from the recordings
// ---------------------------------------------------------------------------

describe('cadenax writes — the recorded answers', () => {
  it('returns the created reservation as Cadenax sent it, with the 24-hour note', async () => {
    const r = await callWith(RESERVATION_CREATE, {
      status: created.response.status,
      body: created.response.body,
    });
    expect(r).toMatchObject({ kind: 'success', data: created.response.body });
    expect((r as { message?: string }).message).toMatch(/24 hours/);
  });

  it('returns a replay exactly as it returns the first answer: Cadenax marks none', async () => {
    const first = await callWith(RESERVATION_CREATE, {
      status: created.response.status,
      body: created.response.body,
    });
    const again = await callWith(RESERVATION_CREATE, {
      status: replay.response.status,
      body: replay.response.body,
    });
    expect(again).toMatchObject({ kind: 'success', data: replay.response.body });
    // Same record, same envelope: nothing the adapter adds tells the two apart either.
    expect((again as { message?: string }).message).toBe((first as { message?: string }).message);
  });

  it('returns the cancel as Cadenax sent it, soft-cancelled', async () => {
    const r = await callWith(RESERVATION_CANCEL, {
      status: cancelled.response.status,
      body: cancelled.response.body,
    });
    expect(r).toMatchObject({ kind: 'success', data: cancelled.response.body });
  });

  it('reports a second cancel as Cadenax words it: an invalid operation', async () => {
    const r = await callWith(RESERVATION_CANCEL, {
      status: cancelAgain.response.status,
      body: cancelAgain.response.body,
    });
    expect(r).toEqual({
      kind: 'error',
      toolName: RESERVATION_CANCEL.name,
      providerSlug: 'cadenax',
      code: ProviderErrorCode.INVALID_INPUT,
      message:
        'Cadenax cancel reservation failed (HTTP 400): Invalid operation: ' +
        'Can only release active or partial reservations',
    });
  });
});

// ---------------------------------------------------------------------------
// Refusals, by code
// ---------------------------------------------------------------------------

describe('cadenax writes — every refusal keeps its status, code and sentence', () => {
  const refusal = (status: number, code: string, error = `Sentence for ${code}.`) => ({
    status,
    body: { error, details: { code } },
  });

  /** [label, status, body, expected tool error code] */
  const REFUSALS: ReadonlyArray<[string, number, unknown, ProviderErrorCode]> = [
    // Recorded on staging.
    [
      'ACTING_USER_REQUIRED',
      403,
      actingUserRequired.response.body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    ['ACTING_USER_UNKNOWN', 403, actingUserUnknown.response.body, ProviderErrorCode.PROVIDER_ERROR],
    ['IDEMPOTENCY_KEY_REUSED', 409, keyReused.response.body, ProviderErrorCode.PROVIDER_ERROR],
    [
      'INSUFFICIENT_LOT_STOCK',
      400,
      insufficientStock.response.body,
      ProviderErrorCode.INVALID_INPUT,
    ],
    ['PRICE_REVIEW_REQUIRED', 422, priceReview.response.body, ProviderErrorCode.INVALID_INPUT],
    // Documented from Cadenax's source, in the observed envelope.
    [
      'ACTING_USER_INACTIVE',
      403,
      refusal(403, 'ACTING_USER_INACTIVE').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'ACTING_USER_OFFICE_MISMATCH',
      403,
      refusal(403, 'ACTING_USER_OFFICE_MISMATCH').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'ACTING_USER_DIRECTORY_UNAVAILABLE',
      503,
      refusal(503, 'ACTING_USER_DIRECTORY_UNAVAILABLE').body,
      ProviderErrorCode.PROVIDER_UNAVAILABLE,
    ],
    [
      'IDEMPOTENCY_REQUEST_IN_PROGRESS',
      409,
      refusal(409, 'IDEMPOTENCY_REQUEST_IN_PROGRESS').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'IDEMPOTENCY_REPLAY_OFFICE_DENIED',
      403,
      refusal(403, 'IDEMPOTENCY_REPLAY_OFFICE_DENIED').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'IDEMPOTENCY_LEDGER_UNAVAILABLE',
      503,
      refusal(503, 'IDEMPOTENCY_LEDGER_UNAVAILABLE').body,
      ProviderErrorCode.PROVIDER_UNAVAILABLE,
    ],
    [
      'OFFICE_MIGRATION_MIRROR_READ_ONLY',
      423,
      refusal(423, 'OFFICE_MIGRATION_MIRROR_READ_ONLY').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'CLIENT_HAS_NO_PORTFOLIO_IN_OFFICE',
      403,
      refusal(403, 'CLIENT_HAS_NO_PORTFOLIO_IN_OFFICE').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'LEAD_REQUIRES_PREPARED_ORDER',
      403,
      refusal(403, 'LEAD_REQUIRES_PREPARED_ORDER').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'LOT_OUTSIDE_OFFICE',
      403,
      refusal(403, 'LOT_OUTSIDE_OFFICE').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'FLOORED_KEY_CANNOT_WRITE_CONTRACTS',
      403,
      refusal(403, 'FLOORED_KEY_CANNOT_WRITE_CONTRACTS').body,
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'CLIENT_OWNER_NOT_FOUND',
      400,
      refusal(400, 'CLIENT_OWNER_NOT_FOUND').body,
      ProviderErrorCode.INVALID_INPUT,
    ],
    [
      'CLIENT_OWNER_INACTIVE',
      400,
      refusal(400, 'CLIENT_OWNER_INACTIVE').body,
      ProviderErrorCode.INVALID_INPUT,
    ],
    [
      'CONTRACT_TIE_DECLARATION_REQUIRED',
      400,
      refusal(400, 'CONTRACT_TIE_DECLARATION_REQUIRED').body,
      ProviderErrorCode.INVALID_INPUT,
    ],
    // The two that Cadenax puts outside `details.code`.
    [
      'ORDERS_BLOCK_CANCELLATION',
      409,
      {
        success: false,
        error: 'An order that uses this reservation cannot be changed',
        code: 'ORDERS_BLOCK_CANCELLATION',
        message: 'Invoice with payment applied',
        details: { blocked: [{ deliveryId: ID, reason: 'PAYMENT_APPLIED' }] },
      },
      ProviderErrorCode.PROVIDER_ERROR,
    ],
    [
      'RESERVATION_BLOCKED',
      400,
      { error: 'RESERVATION_BLOCKED', code: 'RESERVATION_BLOCKED' },
      ProviderErrorCode.INVALID_INPUT,
    ],
  ];

  it.each(REFUSALS)('%s', async (label, status, body, expected) => {
    const r = await callWith(RESERVATION_CREATE, { status, body });
    expect(r).toMatchObject({ kind: 'error', code: expected });
    const message = (r as { message: string }).message;
    expect(message).toContain(`HTTP ${status}, ${label}`);
    const sentence = (body as { error?: string }).error;
    if (sentence && sentence !== label) expect(message).toContain(sentence);
    // Never the raw body, nor any value the call carried.
    expect(message).not.toContain('{');
    expect(message).not.toContain(KEY);
  });

  it('carries the price review refusal so the model can ask a person, not retry blindly', async () => {
    const r = await callWith(RESERVATION_CREATE, {
      status: priceReview.response.status,
      body: priceReview.response.body,
    });
    expect((r as { message: string }).message).toContain('priceGuard');
  });

  it('never marks a write refusal as a reconnect: only a 401 is', async () => {
    for (const [label, status, body] of REFUSALS) {
      const r = await callWith(RESERVATION_CREATE, { status, body });
      expect((r as { code: string }).code, label).not.toBe(ProviderErrorCode.AUTH_EXPIRED);
    }
    const dead = await callWith(RESERVATION_CREATE, {
      status: 401,
      body: { error: 'Invalid or expired API key' },
    });
    expect(dead).toMatchObject({ kind: 'error', code: ProviderErrorCode.AUTH_EXPIRED });
  });
});

// ---------------------------------------------------------------------------
// At most once, and nothing kept between calls
// ---------------------------------------------------------------------------

describe('cadenax writes — at most once, no state', () => {
  it.each([
    ['a timeout or a dropped connection', { throws: true }],
    ['a 500', { status: 500, body: { error: 'Failed to create reservation' } }],
    ['a 503', { status: 503, body: { error: 'down' } }],
  ] as const)('does not retry after %s', async (_label, fetchOpts) => {
    for (const c of CASES) {
      const capture: Captured[] = [];
      const r = await callWith(c, { ...fetchOpts, capture });
      expect(r, c.name).toMatchObject({
        kind: 'error',
        code: ProviderErrorCode.PROVIDER_UNAVAILABLE,
      });
      expect(capture, c.name).toHaveLength(1);
    }
  });

  it('keeps nothing of one call for the next: the acting user and the key are per call', async () => {
    const provider = createCadenaxProvider({
      fetchImpl: fakeFetch({ body: { success: true } }),
    });
    const seen: Captured[] = [];
    const watching = createCadenaxProvider({
      fetchImpl: ((url: string, init: Captured['init']) => {
        seen.push({ url, init });
        return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
      }) as unknown as typeof fetch,
    });
    void provider;

    await watching.callTool(
      RESERVATION_CREATE.name,
      argsOf(RESERVATION_CREATE, ACTOR, IDEM),
      ctx(),
    );
    await watching.callTool(
      RESERVATION_CREATE.name,
      argsOf(RESERVATION_CREATE, OTHER_ACTOR, `${IDEM}-second`),
      ctx(),
    );
    // A cancel after both names the person it was given, and carries no key at all.
    await watching.callTool(
      RESERVATION_CANCEL.name,
      { reservationId: ID, actingUserId: ACTOR },
      ctx(),
    );

    expect(seen.map((s) => s.init.headers?.['X-Acting-User'])).toEqual([ACTOR, OTHER_ACTOR, ACTOR]);
    expect(seen.map((s) => s.init.headers?.['Idempotency-Key'])).toEqual([
      IDEM,
      `${IDEM}-second`,
      undefined,
    ]);
  });

  it('never echoes the acting user or the key, in a result, an error or the 24-hour note', async () => {
    const echoing = [
      { status: 200, body: { success: true, message: 'ok' } },
      {
        status: 403,
        body: { error: `No such user ${ACTOR}`, details: { code: 'ACTING_USER_UNKNOWN' } },
      },
      {
        status: 409,
        body: { error: `Key ${IDEM} was reused`, details: { code: 'IDEMPOTENCY_KEY_REUSED' } },
      },
    ];
    for (const fetchOpts of echoing) {
      const r = await callWith(RESERVATION_CREATE, fetchOpts);
      const text = JSON.stringify({
        message: (r as { message?: string }).message ?? '',
        code: (r as { code?: string }).code ?? '',
      });
      expect(text).not.toContain(ACTOR);
      expect(text).not.toContain(IDEM);
    }
  });
});

// ---------------------------------------------------------------------------
// The two ways a contract ends
// ---------------------------------------------------------------------------

describe('cadenax writes — close and cancel a contract', () => {
  const tools = createCadenaxProvider().listTools();
  const describe_ = (name: string) => tools.find((t) => t.name === name)?.description ?? '';

  it('close sends exactly PUT /contracts/{id}?office= with { status: completed } for the acting user', async () => {
    const capture: Captured[] = [];
    await createCadenaxProvider({ fetchImpl: fakeFetch({ body: {}, capture }) }).callTool(
      'mcp_cadenax_close_contract',
      { contractId: ID, actingUserId: ACTOR },
      ctx(),
    );
    const sent = capture[0] as Captured;
    expect(sent.init.method).toBe('PUT');
    expect(sent.url).toBe(`${BASE}/contracts/${ID}?office=USA`);
    expect(JSON.parse(sent.init.body ?? 'null')).toEqual({ status: 'completed' });
    expect(sent.init.headers?.['X-Acting-User']).toBe(ACTOR);
    expect(sent.init.headers?.['Idempotency-Key']).toBeUndefined();
  });

  it('close says it marks the contract fulfilled, leaves its deliveries, and points to cancel', () => {
    const d = describe_('mcp_cadenax_close_contract');
    expect(d).toMatch(/fulfilled/i);
    expect(d).toMatch(/scheduled deliveries (are )?untouched|leaves .*scheduled deliveries/i);
    expect(d).toContain('mcp_cadenax_cancel_contract');
    expect(d).toMatch(/validator/i);
  });

  it('cancel says it is the soft cancel, cancels every scheduled delivery, and points to close', () => {
    const d = describe_('mcp_cadenax_cancel_contract');
    expect(d).toMatch(/not a hard delete/i);
    expect(d).toMatch(/every scheduled delivery/i);
    expect(d).toContain('mcp_cadenax_close_contract');
  });

  it('cancel requires a reason, and sends the confirmation Cadenax asks for itself', async () => {
    const capture: Captured[] = [];
    const provider = createCadenaxProvider({ fetchImpl: fakeFetch({ body: {}, capture }) });
    const r = await provider.callTool(
      'mcp_cadenax_cancel_contract',
      { contractId: ID, actingUserId: ACTOR },
      ctx(),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    expect(capture).toHaveLength(0);
    const refused = await provider.callTool(
      'mcp_cadenax_cancel_contract',
      { contractId: ID, actingUserId: ACTOR, reason: 'x', confirmAction: false },
      ctx(),
    );
    expect(refused).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
  });

  it('shares nothing between a close and a cancel by two people', async () => {
    const seen: Captured[] = [];
    const provider = createCadenaxProvider({ fetchImpl: fakeFetch({ body: {}, capture: seen }) });
    await provider.callTool(
      'mcp_cadenax_cancel_contract',
      { contractId: ID, actingUserId: ACTOR, reason: 'backed out' },
      ctx(),
    );
    await provider.callTool(
      'mcp_cadenax_close_contract',
      { contractId: ID, actingUserId: OTHER_ACTOR },
      ctx(),
    );
    expect(seen.map((s) => s.init.headers?.['X-Acting-User'])).toEqual([ACTOR, OTHER_ACTOR]);
    expect(seen.map((s) => s.init.method)).toEqual(['POST', 'PUT']);
  });

  const CANCEL = CASES.find((c) => c.name === 'mcp_cadenax_cancel_contract') as Case;
  const REFUSALS: ReadonlyArray<[number, unknown, ProviderErrorCode, string]> = [
    [400, { error: 'Cancellation reason is required' }, ProviderErrorCode.INVALID_INPUT, ''],
    [400, { error: 'Explicit confirmation is required' }, ProviderErrorCode.INVALID_INPUT, ''],
    [
      400,
      { error: 'Contract cannot be cancelled: it has delivered orders' },
      ProviderErrorCode.INVALID_INPUT,
      '',
    ],
    [403, { error: 'Access denied for this office' }, ProviderErrorCode.PROVIDER_ERROR, ''],
    [
      403,
      { error: 'Contract does not belong to the specified office' },
      ProviderErrorCode.PROVIDER_ERROR,
      '',
    ],
    [404, { error: 'Contract not found' }, ProviderErrorCode.PROVIDER_ERROR, ''],
    [
      403,
      { error: 'Sentence.', details: { code: 'FLOORED_KEY_CANNOT_WRITE_CONTRACTS' } },
      ProviderErrorCode.PROVIDER_ERROR,
      'FLOORED_KEY_CANNOT_WRITE_CONTRACTS',
    ],
    [
      403,
      { error: 'Sentence.', details: { code: 'ACTING_USER_REQUIRED' } },
      ProviderErrorCode.PROVIDER_ERROR,
      'ACTING_USER_REQUIRED',
    ],
    [
      403,
      { error: 'Sentence.', details: { code: 'ACTING_USER_OFFICE_MISMATCH' } },
      ProviderErrorCode.PROVIDER_ERROR,
      'ACTING_USER_OFFICE_MISMATCH',
    ],
    [
      423,
      { error: 'Sentence.', details: { code: 'OFFICE_MIGRATION_MIRROR_READ_ONLY' } },
      ProviderErrorCode.PROVIDER_ERROR,
      'OFFICE_MIGRATION_MIRROR_READ_ONLY',
    ],
  ];

  it.each(REFUSALS)(
    'cancel refusal %s keeps its status, sentence and code',
    async (status, body, expected, code) => {
      const r = await callWith(CANCEL, { status, body });
      expect(r).toMatchObject({ kind: 'error', code: expected });
      const message = (r as { message: string }).message;
      expect(message).toContain(`HTTP ${status}${code ? `, ${code}` : ''}`);
      expect(message).toContain(
        (body as { error: string }).error === 'Sentence.' ? '' : (body as { error: string }).error,
      );
    },
  );
});
