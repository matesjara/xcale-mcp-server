import { describe, expect, it } from 'vitest';

import { ProviderErrorCode } from '../../../core/errors';
import type { FetchLike } from '../../../core/http';
import { SecretString } from '../../../core/secret-string';
import { runProviderConformance } from '../../../core/testing/provider-conformance';
import reservation from '../__fixtures__/getReservation.json';
import reservations from '../__fixtures__/getReservations.json';
import { createCloudbedsProvider } from '../provider';

function fakeFetch(routes: Record<string, { status?: number; body: unknown }>): FetchLike {
  return (async (url: string | URL) => {
    const method = new URL(url.toString()).pathname.split('/').pop() ?? '';
    const route = routes[method];
    if (!route) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  }) as FetchLike;
}

const ctx = (metadata: Record<string, unknown>) => ({
  credential: { secret: new SecretString('tok') },
  metadata,
});

describe('cloudbeds provider', () => {
  it('passes the generic provider conformance suite', async () => {
    await runProviderConformance(createCloudbedsProvider({ fetchImpl: fakeFetch({}) }));
  });

  it('publishes oauth2 auth + a propertyID contextSchema for discovery', () => {
    const provider = createCloudbedsProvider();
    expect(provider.auth.type).toBe('oauth2');
    expect(provider.contextSchema).toMatchObject({ type: 'object' });
  });

  // Settled against the live sandbox with 27 reservations (api-contract §7-C): Cloudbeds respects
  // `pageSize` and silently IGNORES `resultsPerPage` — `resultsPerPage=2` returned all 27 rows,
  // `pageSize=2` returned 2. Sending the wrong name made every list return the whole set.
  it('translates the uniform page/pageSize contract to Cloudbeds param names + sends propertyID', async () => {
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify(reservations), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      { page: 2, pageSize: 10 },
      ctx({ propertyID: 'PROP1' }),
    );
    const qs = new URL(calledUrl).searchParams;
    expect(qs.get('propertyID')).toBe('PROP1');
    expect(qs.get('pageNumber')).toBe('2');
    expect(qs.get('pageSize')).toBe('10'); // the name Cloudbeds actually honours
    expect(qs.get('resultsPerPage')).toBeNull(); // ignored by the provider — never send it
  });

  it('list_reservations returns a uniform PaginatedResult (items kept verbatim)', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({ getReservations: { body: reservations } }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      { page: 1, pageSize: 2 },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r.kind).toBe('success');
    if (r.kind === 'success') {
      const data = r.data as { items: unknown[]; totalResults?: number; hasMore?: boolean };
      expect(data.items).toHaveLength(2);
      expect(data.totalResults).toBe(3);
      expect(data.hasMore).toBe(true);
    }
  });

  it('get_reservation returns the provider data verbatim (fidelity)', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({ getReservation: { body: reservation } }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_reservation',
      { reservationID: 'RES-1001' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success', data: { reservationID: 'RES-1001' } });
  });

  it('get_reservation_rate_details asks for ONE reservation and returns the list verbatim', async () => {
    // Shape from the spec (GetReservationsWithRateDetailsResponse): the booked rate per room, which
    // getReservation never returns (xcale-backend#1471).
    const row = {
      reservationID: 'RES-1001',
      rooms: [
        {
          subReservationID: 'RES-1001',
          roomTypeID: '11',
          rateID: '501',
          adults: '2',
          children: '0',
        },
        {
          subReservationID: 'RES-1001-2',
          roomTypeID: '12',
          rateID: '502',
          adults: '2',
          children: '1',
        },
      ],
    };
    const seen: URL[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const u = new URL(url.toString());
      seen.push(u);
      return u.pathname.endsWith('/getReservationsWithRateDetails')
        ? new Response(JSON.stringify({ success: true, data: [row] }), { status: 200 })
        : new Response('not found', { status: 404 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_reservation_rate_details',
      { reservationID: 'RES-1001' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success', data: [row] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.searchParams.get('reservationID')).toBe('RES-1001');
    expect(seen[0]!.searchParams.get('propertyID')).toBe('PROP1');
  });

  it('get_reservation_rate_details requires a reservationID — never lists the property', async () => {
    const provider = createCloudbedsProvider({ fetchImpl: fakeFetch({}) });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_reservation_rate_details',
      {},
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
  });

  it('maps a provider 401 to PROVIDER_AUTH_EXPIRED (reconnect signal)', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({ getReservation: { status: 401, body: { message: 'token expired' } } }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_reservation',
      { reservationID: 'X' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.AUTH_EXPIRED });
  });

  it('rejects invalid args with INVALID_INPUT', async () => {
    const provider = createCloudbedsProvider({ fetchImpl: fakeFetch({}) });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_reservation',
      {},
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
  });

  it('rejects a missing propertyID context with INVALID_INPUT', async () => {
    const provider = createCloudbedsProvider({ fetchImpl: fakeFetch({}) });
    const r = await provider.callTool('mcp_cloudbeds_get_hotel_details', {}, ctx({}));
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
  });

  it('list_properties (discovery tool) runs WITHOUT propertyID context and calls getHotels', async () => {
    const hotels = { success: true, data: [{ propertyID: '320754', propertyName: 'Demo Hotel' }] };
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify(hotels), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    // Empty context — the discovery tool must be exempt from the propertyID requirement.
    const r = await provider.callTool('mcp_cloudbeds_list_properties', {}, ctx({}));
    expect(r).toMatchObject({ kind: 'success' });
    expect((r as { data: unknown }).data).toEqual(hotels.data);
    expect(new URL(calledUrl).pathname.endsWith('/getHotels')).toBe(true);
  });

  it('get_rate_plans sends the date range + propertyID and serialises detailedRates for the wire', async () => {
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2026-08-10', endDate: '2026-08-12', detailedRates: true },
      ctx({ propertyID: 'PROP1' }),
    );
    const qs = new URL(calledUrl).searchParams;
    expect(qs.get('propertyID')).toBe('PROP1');
    expect(qs.get('startDate')).toBe('2026-08-10');
    expect(qs.get('endDate')).toBe('2026-08-12');
    expect(qs.get('detailedRates')).toBe('true');
  });

  it('get_rate_plans returns the rate plans verbatim (rateID + nightly detail reach the consumer)', async () => {
    const ratePlans = {
      success: true,
      data: [
        {
          rateID: '3206090',
          roomTypeID: '679065',
          roomRate: 700,
          roomRateDetailed: [{ date: '2026-08-10', rate: 350, minLos: 1 }],
        },
      ],
    };
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({ getRatePlans: { body: ratePlans } }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2026-08-10', endDate: '2026-08-12' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success' });
    expect((r as { data: unknown }).data).toEqual(ratePlans.data);
  });

  // Observed against the live sandbox: Cloudbeds answers a *bad* request with HTTP 200 and
  // `success:false` (missing param, or an ungranted scope) — the envelope, not the status code, is
  // what fails. A tool that trusted the 200 would hand the agent a phantom empty result.
  //
  // Cloudbeds signals a scope denial THIS way (200 + success:false), never 401/403, so the envelope
  // must be classified into the typed error the contract requires — a denied scope is a reconnect
  // signal (AUTH_EXPIRED), not an opaque PROVIDER_ERROR (soul.md priority #2).
  it('maps a 200 + success:false scope denial to AUTH_EXPIRED (the reconnect signal)', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: {
          status: 200,
          body: {
            success: false,
            message: 'Scope required for this call was not granted by property.',
          },
        },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2026-08-10', endDate: '2026-08-12' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({
      kind: 'error',
      code: ProviderErrorCode.AUTH_EXPIRED,
      message: 'Scope required for this call was not granted by property.',
    });
  });

  it('maps the REVOKED-APP message to AUTH_EXPIRED — it names neither scope nor token', async () => {
    // OBSERVED 2026-08-05 against property 320754, minutes after disconnecting the app from its
    // Manage Apps page: every call answered `success:false` with this exact sentence. It matched none
    // of the patterns — no 401, no "scope", no "token" — so a revoked app produced an opaque
    // PROVIDER_ERROR on every tool, and the app-state handler could not tell a disconnection from a
    // provider hiccup. This is the string that broke the certification's third point in practice.
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getAppState: {
          status: 200,
          body: { success: false, message: "You don't have access to property ID" },
        },
      }),
    });

    const r = await provider.callTool(
      'mcp_cloudbeds_get_app_state',
      {},
      ctx({ propertyID: 'PROP1' }),
    );

    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.AUTH_EXPIRED });
  });

  // A caller-fixable envelope failure (missing/invalid param) must classify as INVALID_INPUT so the
  // agent can correct and retry — distinct from the reconnect path above.
  it('maps a 200 + success:false required-param failure to INVALID_INPUT', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: {
          status: 200,
          body: { success: false, message: 'startDate is required.' },
        },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2026-08-10', endDate: '2026-08-12' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({
      kind: 'error',
      code: ProviderErrorCode.INVALID_INPUT,
      message: 'startDate is required.',
    });
  });

  // Anything the classifier does not recognize stays PROVIDER_ERROR — no over-eager relabeling.
  it('leaves an unrecognized success:false message as PROVIDER_ERROR', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: {
          status: 200,
          body: { success: false, message: 'Temporary glitch, try later.' },
        },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2026-08-10', endDate: '2026-08-12' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
  });

  // OBSERVED 2026-11-13 (La Cima, xcale-backend#5215): for a window with no rate loaded or sellable,
  // getRatePlans answers 200 + success:false with this sentence. It is the property's answer, not an
  // outage — the agent read three PROVIDER_ERRORs as the hotel's system failing and escalated.
  const NO_RATE_FOUND =
    'We are sorry but we could not accommodate your request. No rate found. Please verify roomTypeID or choose fewer number of guests.';

  it('get_room_calendar answers "No rate found" as a calendar fact, not a provider failure', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: { status: 200, body: { success: false, message: NO_RATE_FOUND } },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_room_calendar',
      { startDate: '2027-02-01', endDate: '2027-03-01' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({
      kind: 'success',
      data: { from: '2027-02-01', to: '2027-03-01', roomTypes: [], noRateFound: true },
    });
    const data = (r as { data: { weekdays: unknown } }).data;
    expect(data.weekdays).toBeDefined();
    const message = (r as { message?: string }).message ?? '';
    expect(message).toMatch(/no rate/i);
    expect(message).toMatch(/priced or booked/i);
    expect(message).toMatch(/not loaded yet or the dates are closed/i);
    expect(message).toMatch(/room type/i);
  });

  it('get_room_calendar matches "No rate found" case-insensitively', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: { status: 200, body: { success: false, message: 'NO RATE FOUND.' } },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_room_calendar',
      { startDate: '2027-02-01', endDate: '2027-03-01', roomTypeID: '679065' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success', data: { noRateFound: true, roomTypes: [] } });
  });

  it('get_room_calendar keeps any other getRatePlans envelope failure a PROVIDER_ERROR', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: {
          status: 200,
          body: { success: false, message: 'Temporary glitch, try later.' },
        },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_room_calendar',
      { startDate: '2027-02-01', endDate: '2027-03-01' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({
      kind: 'error',
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: 'Temporary glitch, try later.',
    });
  });

  it('get_rate_plans keeps "No rate found" an error, led by the fact, with Cloudbeds\' words after', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: { status: 200, body: { success: false, message: NO_RATE_FOUND } },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2027-03-03', endDate: '2027-03-05' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.PROVIDER_ERROR });
    const message = (r as { message: string }).message;
    expect(message).toMatch(/^Cloudbeds has no rate for this window/);
    expect(message).toContain(NO_RATE_FOUND);
  });

  it('get_rate_plans leaves an unrelated envelope message verbatim', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        getRatePlans: {
          status: 200,
          body: { success: false, message: 'Temporary glitch, try later.' },
        },
      }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_get_rate_plans',
      { startDate: '2027-03-03', endDate: '2027-03-05' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({
      kind: 'error',
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: 'Temporary glitch, try later.',
    });
  });

  // --- create_reservation (E-08 write path) -------------------------------------------------

  const validBooking = {
    startDate: '2026-08-10',
    endDate: '2026-08-12',
    guestFirstName: 'Ana',
    guestLastName: 'Gomez',
    guestCountry: 'CO',
    guestZip: '110111',
    guestEmail: 'ana@example.com',
    rooms: [{ roomTypeID: '679065', quantity: 1, roomRateID: '3206090' }],
    adults: [{ roomTypeID: '679065', quantity: 2 }],
    children: [{ roomTypeID: '679065', quantity: 0 }],
    thirdPartyIdentifier: 'xtest-1',
  };

  async function captureCreate(args: Record<string, unknown>) {
    let body = '';
    let calledUrl = '';
    let method = '';
    const capturingFetch = (async (url: string | URL, init?: RequestInit) => {
      calledUrl = url.toString();
      method = init?.method ?? 'GET';
      body = init?.body?.toString() ?? '';
      return new Response(JSON.stringify({ success: true, reservationID: 'R-1' }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    const r = await provider.callTool(
      'mcp_cloudbeds_create_reservation',
      args,
      ctx({ propertyID: 'PROP1' }),
    );
    return { r, body: new URLSearchParams(body), calledUrl, method };
  }

  it('create_reservation POSTs form-encoded bracketed arrays and injects propertyID from context', async () => {
    const { r, body, calledUrl, method } = await captureCreate(validBooking);
    expect(r).toMatchObject({ kind: 'success' });
    expect(method).toBe('POST');
    expect(calledUrl.endsWith('/postReservation')).toBe(true);
    // propertyID is Explicit Context — never an agent arg.
    expect(body.get('propertyID')).toBe('PROP1');
    // §7-A: PHP-style bracketed arrays, confirmed against the sandbox.
    expect(body.get('rooms[0][roomTypeID]')).toBe('679065');
    expect(body.get('rooms[0][quantity]')).toBe('1');
    expect(body.get('rooms[0][roomRateID]')).toBe('3206090');
    expect(body.get('adults[0][quantity]')).toBe('2');
    expect(body.get('children[0][quantity]')).toBe('0');
    // Booking-only: a declared method, defaulted by the schema.
    expect(body.get('paymentMethod')).toBe('cash');
  });

  it('create_reservation never sends card/payment-authorization fields (booking-only stays booking-only)', async () => {
    const { body } = await captureCreate(validBooking);
    expect(body.get('cardToken')).toBeNull();
    expect(body.get('paymentAuthorizationCode')).toBeNull();
    // The consumer's external reference does reach the wire (it owns reconciliation).
    expect(body.get('thirdPartyIdentifier')).toBe('xtest-1');
  });

  // #66: the abort-after-write window. The transport gives up after 15 s and Cloudbeds may already
  // have written the row; postReservation has no idempotency key, so the caller's own reference is
  // the only way to find out before a retry double-books the room. A booking without one is refused.
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])(
    'create_reservation refuses a %s thirdPartyIdentifier and never reaches the provider',
    async (_label, thirdPartyIdentifier) => {
      let called = false;
      const provider = createCloudbedsProvider({
        fetchImpl: (async () => {
          called = true;
          return new Response('{}', { status: 200 });
        }) as FetchLike,
      });
      const r = await provider.callTool(
        'mcp_cloudbeds_create_reservation',
        { ...validBooking, thirdPartyIdentifier },
        ctx({ propertyID: 'PROP1' }),
      );
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
      expect((r as { message: string }).message).toContain('thirdPartyIdentifier');
      expect(called).toBe(false);
    },
  );

  it('create_reservation rejects an unknown field (strict schema) and never reaches the provider', async () => {
    const provider = createCloudbedsProvider({ fetchImpl: fakeFetch({}) });
    const r = await provider.callTool(
      'mcp_cloudbeds_create_reservation',
      { ...validBooking, cardToken: 'tok_visa' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
  });

  // --- sourceID (booking attribution C1, docs/design/cloudbeds-booking-source/api-contract.md) ---

  // Recorded from the tool BEFORE `sourceID` existed (validBooking, propertyID PROP1): the exact bytes
  // the request body carried. Without `sourceID` the body must stay identical to it.
  const BODY_BEFORE_SOURCE_ID =
    'propertyID=PROP1&startDate=2026-08-10&endDate=2026-08-12&guestFirstName=Ana&guestLastName=Gomez&guestCountry=CO&guestZip=110111&guestEmail=ana%40example.com&rooms%5B0%5D%5BroomTypeID%5D=679065&rooms%5B0%5D%5Bquantity%5D=1&rooms%5B0%5D%5BroomRateID%5D=3206090&adults%5B0%5D%5BroomTypeID%5D=679065&adults%5B0%5D%5Bquantity%5D=2&children%5B0%5D%5BroomTypeID%5D=679065&children%5B0%5D%5Bquantity%5D=0&paymentMethod=cash&thirdPartyIdentifier=xtest-1';

  it('create_reservation without sourceID sends the body it sent before the field existed', async () => {
    const { body } = await captureCreate(validBooking);
    expect(body.toString()).toBe(BODY_BEFORE_SOURCE_ID);
    expect(body.has('sourceID')).toBe(false);
  });

  it('create_reservation hands a primary sourceID to postReservation as given', async () => {
    const { r, body } = await captureCreate({ ...validBooking, sourceID: 's-1195759' });
    expect(r).toMatchObject({ kind: 'success' });
    expect(body.get('sourceID')).toBe('s-1195759');
  });

  it.each(['ss-12-1', 's-12-1', '', '12'])(
    'create_reservation rejects sourceID %j by its schema and never reaches the provider',
    async (sourceID) => {
      let called = false;
      const provider = createCloudbedsProvider({
        fetchImpl: (async () => {
          called = true;
          return new Response('{}', { status: 200 });
        }) as FetchLike,
      });
      const r = await provider.callTool(
        'mcp_cloudbeds_create_reservation',
        { ...validBooking, sourceID },
        ctx({ propertyID: 'PROP1' }),
      );
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
      expect(called).toBe(false);
    },
  );

  it('create_reservation says where the sourceID comes from', () => {
    const tool = createCloudbedsProvider({ fetchImpl: fakeFetch({}) })
      .listTools()
      .find((t) => t.name === 'mcp_cloudbeds_create_reservation');
    expect(tool?.description).toContain('get_property_configuration');
    expect(tool?.description).toContain('sources');
    expect(tool?.description).toContain('primary');
  });

  it('create_reservation returns the provider payload verbatim (fields live at the envelope root)', async () => {
    const created = {
      success: true,
      reservationID: '9312390733482',
      status: 'confirmed',
      grandTotal: 770,
    };
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({ postReservation: { body: created } }),
    });
    const r = await provider.callTool(
      'mcp_cloudbeds_create_reservation',
      validBooking,
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success' });
    expect((r as { data: unknown }).data).toEqual(created);
  });

  it('list_reservations passes the external-reference filter through (consumer-side reconciliation)', async () => {
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify({ success: true, data: [], total: 0 }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      { page: 1, pageSize: 10, sourceReservationId: 'xtest-abc' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(new URL(calledUrl).searchParams.get('sourceReservationId')).toBe('xtest-abc');
  });

  it('list_reservations can ask for the three moments of a stay — arriving, in-house, departed', async () => {
    // Cloudbeds' guest-communication blueprint names exactly these filters, and certification asks
    // for at least one of the three. `status=checked_out` alone is not the departed window: it
    // returns every guest who ever left, so without the checkOut pair the post-stay moment is
    // reachable only by paging the property's whole history.
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify({ success: true, data: [], total: 0 }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      {
        page: 1,
        pageSize: 10,
        status: 'checked_out',
        checkOutFrom: '2026-08-01',
        checkOutTo: '2026-08-02',
      },
      ctx({ propertyID: 'PROP1' }),
    );
    const qs = new URL(calledUrl).searchParams;
    expect(qs.get('status')).toBe('checked_out');
    expect(qs.get('checkOutFrom')).toBe('2026-08-01');
    expect(qs.get('checkOutTo')).toBe('2026-08-02');
    // The old names are not Cloudbeds parameters (silently ignored): they never go on the wire.
    expect(qs.has('checkedOutFrom')).toBe(false);
    expect(qs.has('checkedOutTo')).toBe(false);
  });

  // L4 of xcale-backend#4941 (matesjara/xcale-mcp-server#243). Wire names, format and inclusivity
  // were observed through our caller in the CTO's spike on the issue (2026-12-10).
  describe('list_reservations — creation and modification windows', () => {
    async function call(
      args: Record<string, unknown>,
      body: unknown = { success: true, data: [], total: 0 },
    ) {
      const seen: { url: string; headers: Record<string, string> }[] = [];
      const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
        seen.push({
          url: url.toString(),
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return new Response(JSON.stringify(body), { status: 200 });
      }) as FetchLike;
      const r = await createCloudbedsProvider({ fetchImpl }).callTool(
        'mcp_cloudbeds_list_reservations',
        { page: 1, pageSize: 10, ...args },
        ctx({ propertyID: 'PROP1' }),
      );
      return { r, seen };
    }

    it('passes resultsFrom/resultsTo to getReservations exactly as given', async () => {
      const { r, seen } = await call({
        resultsFrom: '2026-12-01 00:00:00',
        resultsTo: '2026-12-05 23:59:59',
      });
      expect(r.kind).toBe('success');
      const qs = new URL(seen[0]!.url).searchParams;
      expect(qs.get('resultsFrom')).toBe('2026-12-01 00:00:00');
      expect(qs.get('resultsTo')).toBe('2026-12-05 23:59:59');
      expect(qs.has('createdFrom')).toBe(false);
      expect(qs.has('createdTo')).toBe(false);
    });

    it('passes modifiedFrom/modifiedTo to getReservations exactly as given, combined with status', async () => {
      const { seen } = await call({
        modifiedFrom: '2026-12-01 00:00:00',
        modifiedTo: '2026-12-05 23:59:59',
        status: 'canceled',
      });
      const qs = new URL(seen[0]!.url).searchParams;
      expect(qs.get('modifiedFrom')).toBe('2026-12-01 00:00:00');
      expect(qs.get('modifiedTo')).toBe('2026-12-05 23:59:59');
      expect(qs.get('status')).toBe('canceled');
    });

    it.each([
      ['resultsFrom', '2026-12-01'],
      ['resultsTo', '2026-12-05T23:59:59Z'],
      ['modifiedFrom', '2026-12-01T00:00:00'],
      ['modifiedTo', '2026-12-05 23:59:59-05:00'],
      ['resultsFrom', 'garbage'],
    ])('refuses %s=%j by its schema and never reaches Cloudbeds', async (key, value) => {
      const { r, seen } = await call({ [key]: value });
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
      expect(seen).toHaveLength(0);
    });

    it('returns a success:false envelope as an error, never as an empty list', async () => {
      const { r } = await call(
        { resultsFrom: '2026-12-01 00:00:00' },
        { success: false, message: 'Parameter resultsFrom is not a valid datetime' },
      );
      expect(r).toMatchObject({
        kind: 'error',
        code: ProviderErrorCode.PROVIDER_ERROR,
        message: 'Parameter resultsFrom is not a valid datetime',
      });
    });

    it('carries only the caller\u2019s own credential and property', async () => {
      const { seen } = await call({ modifiedFrom: '2026-12-01 00:00:00' });
      expect(seen).toHaveLength(1);
      const auth = JSON.stringify(seen[0]!.headers);
      expect(auth).toContain('tok');
      expect(new URL(seen[0]!.url).searchParams.get('propertyID')).toBe('PROP1');
      expect(new URL(seen[0]!.url).origin).toBe('https://hotels.cloudbeds.com');
    });

    it('says what the windows are for, the exact format and that there is no deleted flag', () => {
      const tool = createCloudbedsProvider({ fetchImpl: fakeFetch({}) })
        .listTools()
        .find((t) => t.name === 'mcp_cloudbeds_list_reservations');
      for (const s of [
        'resultsFrom',
        'modifiedFrom',
        'YYYY-MM-DD HH:MM:SS',
        'dateCreated',
        'dateModified',
        'deleted',
      ])
        expect(tool?.description).toContain(s);
    });
  });

  it('list_reservations maps the deprecated checkedOutFrom/checkedOutTo aliases to checkOutFrom/checkOutTo', async () => {
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify({ success: true, data: [], total: 0 }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      {
        page: 1,
        pageSize: 10,
        checkedOutFrom: '2026-08-01',
        checkedOutTo: '2026-08-02',
      },
      ctx({ propertyID: 'PROP1' }),
    );
    const qs = new URL(calledUrl).searchParams;
    expect(qs.get('checkOutFrom')).toBe('2026-08-01');
    expect(qs.get('checkOutTo')).toBe('2026-08-02');
    expect(qs.has('checkedOutFrom')).toBe(false);
    expect(qs.has('checkedOutTo')).toBe(false);

    // The new name wins when both are given.
    await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      {
        page: 1,
        pageSize: 10,
        checkOutFrom: '2026-09-01',
        checkedOutFrom: '2026-08-01',
      },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(new URL(calledUrl).searchParams.get('checkOutFrom')).toBe('2026-09-01');
  });

  it('list_reservations keeps the deprecated aliases free strings, trimming a datetime to its date', async () => {
    let calledUrl = '';
    const capturingFetch = (async (url: string | URL) => {
      calledUrl = url.toString();
      return new Response(JSON.stringify({ success: true, data: [], total: 0 }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    const r = await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      {
        page: 1,
        pageSize: 10,
        checkedOutFrom: '2026-08-01T10:00:00Z',
        checkedOutTo: '2026-08-02T23:59:59+00:00',
      },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).not.toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    const qs = new URL(calledUrl).searchParams;
    expect(qs.get('checkOutFrom')).toBe('2026-08-01');
    expect(qs.get('checkOutTo')).toBe('2026-08-02');
    expect(qs.has('checkedOutFrom')).toBe(false);
    expect(qs.has('checkedOutTo')).toBe(false);

    // Anything that does not start with a date goes through as-is (Cloudbeds' envelope answers).
    await provider.callTool(
      'mcp_cloudbeds_list_reservations',
      { page: 1, pageSize: 10, checkedOutFrom: 'tomorrow' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(new URL(calledUrl).searchParams.get('checkOutFrom')).toBe('tomorrow');
  });

  it('list_reservations refuses a non-date departed window before any fetch', async () => {
    let fetched = false;
    const capturingFetch = (async () => {
      fetched = true;
      return new Response(JSON.stringify({ success: true, data: [], total: 0 }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    for (const bad of [
      { checkOutFrom: '2026-08-01T00:00:00Z' },
      { checkOutTo: '2026-08-01T00:00:00Z' },
      { checkOutFrom: 'tomorrow' },
    ]) {
      const r = await provider.callTool(
        'mcp_cloudbeds_list_reservations',
        { page: 1, pageSize: 10, ...bad },
        ctx({ propertyID: 'PROP1' }),
      );
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    }
    expect(fetched).toBe(false);
  });

  // --- modify_reservation (W3) -----------------------------------------------------------------

  // Observed: Cloudbeds maps the method-name prefix to the HTTP verb. `putReservation` sent as POST is
  // a router 404 (`{"status":false,"error":"Unknown method."}`); as PUT it validates and works. This
  // test pins the verb, because getting it wrong fails as "endpoint doesn't exist", not as a bad request.
  it('modify_reservation uses HTTP PUT (a POST is an Unknown-method 404 at Cloudbeds)', async () => {
    let method = '';
    let calledUrl = '';
    let body = '';
    const capturingFetch = (async (url: string | URL, init?: RequestInit) => {
      method = init?.method ?? 'GET';
      calledUrl = url.toString();
      body = init?.body?.toString() ?? '';
      return new Response(JSON.stringify({ success: true, data: { status: 'canceled' } }), {
        status: 200,
      });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    const r = await provider.callTool(
      'mcp_cloudbeds_modify_reservation',
      { reservationID: 'R-1', status: 'canceled' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success' });
    expect(method).toBe('PUT');
    expect(calledUrl.endsWith('/putReservation')).toBe(true);
    const qs = new URLSearchParams(body);
    expect(qs.get('propertyID')).toBe('PROP1');
    expect(qs.get('reservationID')).toBe('R-1');
    // Cancel is a status transition: Reservation:Delete is not granted, so this is the only path.
    expect(qs.get('status')).toBe('canceled');
  });

  it('modify_reservation surfaces a rejected status transition as an error', async () => {
    const provider = createCloudbedsProvider({
      fetchImpl: fakeFetch({
        putReservation: {
          status: 200,
          body: { success: false, message: 'Incorrect status. You cannot change status' },
        },
      }),
    });
    // A real status the property refuses for this reservation (checked out before checking in).
    const r = await provider.callTool(
      'mcp_cloudbeds_modify_reservation',
      { reservationID: 'R-1', status: 'checked_out' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({
      kind: 'error',
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: 'Incorrect status. You cannot change status',
    });
  });

  // #67: status is the one destructive transition in the toolset, so it takes Cloudbeds' closed
  // vocabulary. An invented or misspelt value is refused before any call leaves for the property.
  it.each(['cancelled', 'checkout', 'bogus_status', ''])(
    'modify_reservation refuses the status %j without calling Cloudbeds',
    async (status) => {
      let called = false;
      const provider = createCloudbedsProvider({
        fetchImpl: (async () => {
          called = true;
          return new Response('{}', { status: 200 });
        }) as FetchLike,
      });
      const r = await provider.callTool(
        'mcp_cloudbeds_modify_reservation',
        { reservationID: 'R-1', status },
        ctx({ propertyID: 'PROP1' }),
      );
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
      expect((r as { message: string }).message).toContain('canceled');
      expect(called).toBe(false);
    },
  );

  it('modify_reservation passes every status of the vocabulary through to Cloudbeds', async () => {
    for (const status of [
      'confirmed',
      'not_confirmed',
      'canceled',
      'checked_in',
      'checked_out',
      'no_show',
    ]) {
      let body = '';
      const provider = createCloudbedsProvider({
        fetchImpl: (async (_url: string | URL, init?: RequestInit) => {
          body = init?.body?.toString() ?? '';
          return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
        }) as FetchLike,
      });
      const r = await provider.callTool(
        'mcp_cloudbeds_modify_reservation',
        { reservationID: 'R-1', status },
        ctx({ propertyID: 'PROP1' }),
      );
      expect(r).toMatchObject({ kind: 'success' });
      expect(new URLSearchParams(body).get('status')).toBe(status);
    }
  });

  it('modify_reservation rejects the non-modifiable check-in date (strict schema)', async () => {
    const provider = createCloudbedsProvider({ fetchImpl: fakeFetch({}) });
    // Cloudbeds' mutable set is [customFields, estimatedArrivalTime, rooms, status, checkoutDate,
    // dateCreated] — `startDate` is NOT modifiable, so the schema must not accept it.
    const r = await provider.callTool(
      'mcp_cloudbeds_modify_reservation',
      { reservationID: 'R-1', startDate: '2026-10-06' },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
  });

  // xcale-backend#1243 (F1): the room-change shape is the published `PutReservationRequest.rooms`.
  // Live, the old shape (roomTypeID, quantity, roomRateID) was refused: "Parameter checkinDate is
  // required" (evidence P4, 2026-10-08).
  it('modify_reservation sends a room change in the spec shape, aimed at one booked room', async () => {
    let body = '';
    const capturingFetch = (async (_url: string | URL, init?: RequestInit) => {
      body = init?.body?.toString() ?? '';
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });
    const r = await provider.callTool(
      'mcp_cloudbeds_modify_reservation',
      {
        reservationID: 'R-1',
        rooms: [
          {
            subReservationID: 'R-1-1',
            roomTypeID: '426977',
            checkinDate: '2027-02-09',
            checkoutDate: '2027-02-11',
            adults: 2,
            children: 0,
            rateID: '1259705',
            adjustPrice: true,
          },
        ],
      },
      ctx({ propertyID: 'PROP1' }),
    );
    expect(r).toMatchObject({ kind: 'success' });
    const qs = new URLSearchParams(body);
    expect(qs.get('rooms[0][subReservationID]')).toBe('R-1-1');
    expect(qs.get('rooms[0][roomTypeID]')).toBe('426977');
    expect(qs.get('rooms[0][checkinDate]')).toBe('2027-02-09');
    expect(qs.get('rooms[0][checkoutDate]')).toBe('2027-02-11');
    expect(qs.get('rooms[0][adults]')).toBe('2');
    expect(qs.get('rooms[0][children]')).toBe('0');
    expect(qs.get('rooms[0][rateID]')).toBe('1259705');
    // A boolean reaches the form body as text, like sendEmailConfirmation on create.
    expect(qs.get('rooms[0][adjustPrice]')).toBe('true');
    expect(qs.has('rooms[0][roomRateID]')).toBe(false);
  });

  it('modify_reservation refuses a room without its dates or party, and the old shape', async () => {
    const provider = createCloudbedsProvider({ fetchImpl: fakeFetch({}) });
    for (const room of [
      { roomTypeID: '426977', quantity: 1, roomRateID: '1259705' },
      { roomTypeID: '426977', checkinDate: '2027-02-09', checkoutDate: '2027-02-11', adults: 2 },
    ]) {
      const r = await provider.callTool(
        'mcp_cloudbeds_modify_reservation',
        { reservationID: 'R-1', rooms: [room] },
        ctx({ propertyID: 'PROP1' }),
      );
      expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.INVALID_INPUT });
    }
  });

  it('publishes contextDiscovery in the manifest (propertyID via list_properties)', () => {
    const provider = createCloudbedsProvider();
    expect(provider.manifest.contextDiscovery).toEqual({
      key: 'propertyID',
      tool: 'mcp_cloudbeds_list_properties',
      resultPath: '0.propertyID',
    });
  });
});

// Webhook subscription tools (W4) were REMOVED from the published toolset (see tools.ts): the
// endpointUrl is a bearer credential, the URL schema was unconstrained, and the delete tool could
// unhook the consumer's own receiver — all unsafe as agent surface. Their wire-shaping tests went
// with them. Webhook wiring is the consumer's control-plane concern; re-exposure is tracked in
// docs/design/roadmap.md behind an https-allowlist + secret redaction + a consent gate.

describe('list_addons — the one v2.0 surface (PMS v2 is not v1.3)', () => {
  it('GETs the v2 addons service with X-Property-Id as a HEADER, not a param', async () => {
    let calledUrl = '';
    let headers: Record<string, string> = {};
    const capturingFetch = (async (url: string | URL, init?: RequestInit) => {
      calledUrl = url.toString();
      headers = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify([{ id: 'addon-1', name: 'Breakfast' }]), { status: 200 });
    }) as FetchLike;

    const r = await createCloudbedsProvider({ fetchImpl: capturingFetch }).callTool(
      'mcp_cloudbeds_list_addons',
      {},
      ctx({ propertyID: 'PROP1' }),
    );

    expect(r.kind).toBe('success');
    // A different host AND a different shape: no /api/v1.3 prefix, and the property rides in a header.
    // Sending it as a `propertyID` query param — the v1.3 habit — returns another property's addons or
    // none, with a perfectly healthy 200.
    expect(calledUrl).toBe('https://api.cloudbeds.com/addons/v1/addons');
    expect(headers['X-Property-Id']).toBe('PROP1');
  });

  it('walks the catalogue by offset and limit, and asks for nothing extra when given neither', async () => {
    // The v2 answer is `{ offset, limit, data }` (observed live, 2026-10-09) and one property
    // answered exactly 10: a page, not a catalogue. A caller that must read every add-on — the
    // knowledge harvest of xcale-backend#1467 — has to be able to ask for the next one.
    const urls: string[] = [];
    const capturingFetch = (async (url: string | URL) => {
      urls.push(url.toString());
      return new Response(JSON.stringify({ offset: 0, limit: 10, data: [] }), { status: 200 });
    }) as FetchLike;
    const provider = createCloudbedsProvider({ fetchImpl: capturingFetch });

    await provider.callTool(
      'mcp_cloudbeds_list_addons',
      { offset: 20, limit: 50 },
      ctx({ propertyID: 'PROP1' }),
    );
    await provider.callTool('mcp_cloudbeds_list_addons', {}, ctx({ propertyID: 'PROP1' }));

    expect(urls[0]).toBe('https://api.cloudbeds.com/addons/v1/addons?offset=20&limit=50');
    expect(urls[1]).toBe('https://api.cloudbeds.com/addons/v1/addons');
  });

  it('surfaces a scope refusal as AUTH_EXPIRED — "reconnect", not "no addons"', async () => {
    // OBSERVED against the live sandbox (2026-08-02), and the reason this tool can exist at all: the
    // endpoint answered `403 {"message":"You do not have correct scope to perform this action"}`
    // rather than a 404, which is what proved `read:addon` has an endpoint behind it. Every property
    // connected before this tool shipped holds a token without the scope, so this IS their path — and
    // it has to read as "re-consent", never as an empty catalogue.
    const denying = (async () =>
      new Response(
        JSON.stringify({ message: 'You do not have correct scope to perform this action' }),
        {
          status: 403,
        },
      )) as FetchLike;

    const r = await createCloudbedsProvider({ fetchImpl: denying }).callTool(
      'mcp_cloudbeds_list_addons',
      {},
      ctx({ propertyID: 'PROP1' }),
    );

    expect(r).toMatchObject({ kind: 'error', code: ProviderErrorCode.AUTH_EXPIRED });
  });
});
