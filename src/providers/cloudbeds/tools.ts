import { z } from 'zod';

import { ProviderErrorCode } from '../../core/errors';
import type { RequestResult } from '../../core/http';
import { definePaginatedList } from '../../core/pagination';
import { type ToolDefinition, err, ok, toolFactory } from '../../core/tool';
import { isRealDate, resolveHorizon, shapeRoomCalendars } from './availability-calendar';
import { WEEKDAYS_IN_DATA_NOTE, weekdayNote, weekdaysFrom } from './weekday';
import type { CloudbedsClient } from './client';
import type { CloudbedsContext } from './context';
import { readFolio } from './folio';
import { SLUG } from './manifest';

type Unwrapped =
  | { readonly ok: true; readonly data: unknown; readonly total?: number }
  | { readonly ok: false; readonly code: ProviderErrorCode; readonly message: string };

/**
 * Cloudbeds' reservation statuses — what a reservation can be set to (`modify_reservation`) and what
 * an email schedule can fire on (`create_email_schedule`). A closed list, so an invented or misspelt
 * value (`"cancelled"`, `"checkout"`) is refused here with the valid ones named, instead of reaching
 * the one destructive write in the toolset (#67).
 */
const RESERVATION_STATUSES = [
  'confirmed',
  'not_confirmed',
  'canceled',
  'checked_in',
  'checked_out',
  'no_show',
] as const;

/**
 * Classify a Cloudbeds `success:false` envelope into a typed error code by its `message`.
 *
 * Cloudbeds signals a **scope/permission denial as HTTP 200 + `success:false`**, never 401/403
 * (e.g. `"Scope required for this call was not granted by property."`). `mapHttpStatusToErrorCode`
 * therefore never fires for the dominant auth failure, so the classification has to happen on the
 * envelope here — otherwise a denied scope reaches the consumer as an opaque `PROVIDER_ERROR` and
 * the "reconnect required" signal (`AUTH_EXPIRED`) is never raised (soul.md priority #2). Matching
 * is on the message because that is the only discriminator Cloudbeds gives us; it is deliberately
 * conservative — anything unrecognized stays `PROVIDER_ERROR` rather than being mislabeled.
 */
function classifyEnvelopeFailure(message: string | undefined): ProviderErrorCode {
  const m = (message ?? '').toLowerCase();
  // Scope/permission/token → the connection must be re-authorized. This is the reconnect path.
  //
  // `access to property` is the REVOKED-APP case, and it earns its own mention because it looks like
  // none of the others. OBSERVED 2026-08-05: the property disconnected the app from its Manage Apps
  // page, and every call then answered `success:false` with **"You don't have access to property ID"**
  // — no 401, no "scope", no "token". It fell through to PROVIDER_ERROR, so a revoked app produced an
  // opaque failure on every tool instead of "reconnect required", and the app-state handler could not
  // tell a disconnection from a provider hiccup (it read `unknown` and correctly did nothing).
  //
  // The known ambiguity, stated rather than hidden: a token whose metadata carries the WRONG
  // propertyID answers the same way, and that is a consumer bug, not a revocation. AUTH_EXPIRED is
  // still the better of the two — it surfaces as an actionable reconnect instead of an opaque error,
  // and a wrong propertyID fails at connect time, not mid-life.
  if (/\bscope\b|permission|not granted|unauthor|forbidden|\btoken\b|access to property/.test(m)) {
    return ProviderErrorCode.AUTH_EXPIRED;
  }
  // Caller-fixable input problems → the agent can correct and retry.
  if (/required|invalid|missing|must be|not valid|malformed/.test(m)) {
    return ProviderErrorCode.INVALID_INPUT;
  }
  return ProviderErrorCode.PROVIDER_ERROR;
}

/**
 * Cloudbeds wraps payloads as `{ success, data, total?, message? }`. Provider-specific shaping stays
 * here. Fidelity over unification: we return the provider's `data` verbatim (no entity remodeling).
 *
 * NOTE (observed): Cloudbeds answers a bad request with **HTTP 200 + `success:false`** (e.g. a missing
 * required param, or `"Scope required for this call was not granted by property."`), so the envelope —
 * not the status code — is what tells us a call failed. Every tool must unwrap through here; that is
 * why the paginated list reuses it too rather than re-implementing the check.
 */
// A calendar date, no time: Cloudbeds answers a datetime on a date filter with 200 + success:false.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A naive datetime as Cloudbeds' own rows write it (`dateCreated`, `dateModified`): a space, no zone,
 * no `T`, no offset. A bare date is refused on purpose: Cloudbeds reads it as midnight and silently
 * drops the whole end day (xcale-mcp-server#243 spike); `T…Z` answers 200 + success:false.
 */
const NAIVE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const naiveDatetime = z.string().regex(NAIVE_DATETIME, 'must be YYYY-MM-DD HH:MM:SS');

/**
 * A deprecated `checkedOut*` alias was a free string on the contract, so it stays one. Cloudbeds
 * answers a datetime with success:false, so a value that starts with a date is trimmed to it;
 * anything else goes through as-is and Cloudbeds' envelope error surfaces as before.
 */
function aliasDate(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return m ? m[1] : value;
}

/**
 * Some Cloudbeds endpoints are served ONLY to partner integrations. Asked with a property-level API
 * key they answer **HTTP 403** and `"This call is restricted to third-party integrations."` —
 * measured 2026-08-20 against a live property on `getEmailTemplates` and `getEmailSchedule`.
 *
 * The core maps every 403 to `AUTH_EXPIRED` (`core/http.ts`), which is right for a dead credential
 * and wrong for this one: the credential is valid and every other read succeeds with it. Left alone,
 * a single call to an email tool flips a healthy connection to EXPIRED and asks the hotel to
 * reconnect — which fixes nothing, because the next call refuses identically. A reconnect loop
 * pointed at a customer is worse than a plain error.
 *
 * Deliberately narrow: it matches only this phrase, on a 403, so a genuinely revoked or expired
 * credential — which also answers 403 — keeps raising AUTH_EXPIRED. Widening this to "any 403 with
 * a body" would hide real revocations, which is the failure this provider already learned once
 * (see `classifyEnvelopeFailure`, the revoked-app case).
 */
const PARTNER_ONLY_REFUSAL = /restricted to third-party integrations/i;

function classifyTransportFailure(res: Extract<RequestResult, { ok: false }>): {
  code: ProviderErrorCode;
  detail?: string;
} {
  if (res.status === 403 && PARTNER_ONLY_REFUSAL.test(res.body)) {
    return {
      code: ProviderErrorCode.PROVIDER_ERROR,
      detail: 'This call is restricted to third-party integrations.',
    };
  }
  const detail = providerDetail(res.body);
  return detail ? { code: res.errorCode, detail } : { code: res.errorCode };
}

/**
 * What Cloudbeds said about a failed call, so the agent has something to correct (#71). A 400 used
 * to reach it as "failed (HTTP 400)" while the body named the missing parameter.
 *
 * Cloudbeds answers errors as `{success:false, message}` or `{status:false, error}`; either field is
 * taken when it is a non-empty string — the provider's own parsed message, the only part of the body
 * allowed into error text (`add-provider` › `errors-and-tests.md` › Error text). Nothing else is ever
 * returned: not plain text, not an HTML page, not JSON without a string message (an array, an
 * object-valued message, a body the transport cut at 500 chars and that no longer parses). The raw
 * body can echo the request — a 400 on a guest write carried the guest's email and phone — and error
 * text reaches logs, the consumer and the agent's prompt. The message is folded to one line and
 * capped. The error CODE is untouched — it still comes from the HTTP status.
 */
const MAX_DETAIL = 300;

export function providerDetail(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { message, error } = parsed as { message?: unknown; error?: unknown };
  return oneLine(message) ?? oneLine(error);
}

function oneLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = value.replace(/\s+/g, ' ').trim();
  if (line === '') return undefined;
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL)}…` : line;
}

/**
 * `getSources` wraps its source list one level deeper than the rest of the API: `data` is
 * `[[source, …]]` (observed on the wire, property 199593, 2026-09-28). A flat list is accepted too,
 * so a Cloudbeds fix to the envelope does not break the read.
 */
function sourceListOf(data: unknown): unknown {
  return Array.isArray(data) && data.length === 1 && Array.isArray(data[0]) ? data[0] : data;
}

/** At most this many reservations per guest lookup — one `getReservation` call each. */
const FIND_GUEST_RESERVATIONS_MAX = 10;

const GUEST_LIST_CONCURRENCY = 3;
const MIN_PHONE_DIGITS = 7;

/**
 * The forms a phone may be stored in. Each variant is a >=7-digit suffix of the guest's number — exactly
 * what xcale-backend's identity gate (`sameSubject`, identity-gate.ts) already accepts as the same person —
 * so the provider widens nothing beyond the consumer's identity rule. Fewer than 7 digits: only the value
 * as given. No country table, no property read.
 */
function phoneVariants(value: string): string[] {
  const given = value.trim();
  const digits = given.replace(/\D/g, '');
  if (digits.length < MIN_PHONE_DIGITS) return [given];
  const out = [given, `+${digits}`, digits];
  for (let n = 1; n <= 3; n++) {
    const rest = digits.slice(n);
    if (rest.length >= MIN_PHONE_DIGITS) out.push(rest);
  }
  return [...new Set(out)];
}

type GuestListField = 'guestPhone' | 'guestCellPhone' | 'guestEmail';

/** One single-filter `getGuestList` query per (field, variant): combining filters is unobserved. */
function guestListQueries(args: {
  guestPhone?: string;
  guestCellPhone?: string;
  guestEmail?: string;
}): { field: GuestListField; value: string }[] {
  const out: { field: GuestListField; value: string }[] = [];
  const seen = new Set<string>();
  const add = (field: GuestListField, value: string) => {
    const key = `${field}\u0000${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ field, value });
  };
  if (args.guestPhone) for (const v of phoneVariants(args.guestPhone)) add('guestPhone', v);
  if (args.guestCellPhone)
    for (const v of phoneVariants(args.guestCellPhone)) add('guestCellPhone', v);
  if (args.guestEmail) add('guestEmail', args.guestEmail);
  return out;
}

/** Runs `fn` over `items`, at most `limit` at a time, results in order; rejects as Promise.all does. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * One row of `find_guest_reservations`: the stay of a `getReservation` answer and the contact fields of
 * the guest the search matched (`guestList[guestID]`). `null` when that guest is not on it.
 */
function guestReservationOf(data: unknown, guestID: string): Record<string, unknown> | null {
  if (typeof data !== 'object' || data === null) return null;
  const r = data as Record<string, unknown>;
  const guests = (r.guestList ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const guest = guests[guestID];
  if (!guest) return null;
  const rooms = [
    ...(Array.isArray(r.assigned) ? r.assigned : []),
    ...(Array.isArray(r.unassigned) ? r.unassigned : []),
  ] as Array<Record<string, unknown>>;
  const sum = (field: string) => rooms.reduce((n, room) => n + (Number(room[field]) || 0), 0);
  const roomTypes = [...new Set(rooms.map((room) => room.roomTypeName).filter(Boolean))];
  return {
    reservationID: r.reservationID,
    propertyID: r.propertyID,
    status: r.status,
    startDate: r.startDate,
    endDate: r.endDate,
    roomTypeName: roomTypes.join(', ') || guest.roomTypeName,
    adults: sum('adults'),
    children: sum('children'),
    guestPhone: guest.guestPhone ?? '',
    guestCellPhone: guest.guestCellPhone ?? '',
    guestEmail: guest.guestEmail ?? '',
  };
}

/**
 * `getRatePlans` answers a window it holds no rate for as HTTP 200 + `success:false` and a message
 * naming "No rate found" (observed 2026-11-13, La Cima). It is the property's answer — no rate is
 * loaded or sellable for those dates (or, with a `roomTypeID`, for that room type) — not an outage,
 * and it must not reach the agent as the same `PROVIDER_ERROR` a failing system produces. Matched on
 * the message, case-insensitively, and only for `getRatePlans`: conservative like
 * `classifyEnvelopeFailure`. Returns Cloudbeds' own message when it is that answer.
 */
const NO_RATE_FOUND = /no rate found/i;

function noRateFoundMessage(res: RequestResult): string | undefined {
  if (!res.ok || typeof res.data !== 'object' || res.data === null) return undefined;
  const { success, message } = res.data as { success?: unknown; message?: unknown };
  return success === false && typeof message === 'string' && NO_RATE_FOUND.test(message)
    ? message
    : undefined;
}

const NO_RATE_FOR_WINDOW = 'Cloudbeds has no rate for this window';

/** What the calendar says about a window Cloudbeds holds no rate for. */
const NO_RATE_CALENDAR_NOTE =
  `${NO_RATE_FOR_WINDOW}, so nothing in it can be priced or booked through the system. ` +
  'Cloudbeds does not say whether rates are not loaded yet or the dates are closed; ' +
  'when a roomTypeID was given, it may also mean that room type has none.';

function unwrap(res: RequestResult, method: string): Unwrapped {
  if (!res.ok) {
    const { code, detail } = classifyTransportFailure(res);
    return {
      ok: false,
      code,
      message: `Cloudbeds ${method} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`,
    };
  }
  // Only an object can be the envelope. A bare 200 string or number used to reach `'data' in body`,
  // which throws on a non-object and crashed the call instead of answering it (#72); it now passes
  // through as the data, as any body without a `data` field always has.
  const body =
    typeof res.data === 'object' && res.data !== null
      ? (res.data as { success?: boolean; data?: unknown; total?: number; message?: string })
      : null;
  if (body && body.success === false) {
    return {
      ok: false,
      code: classifyEnvelopeFailure(body.message),
      message: body.message ?? `Cloudbeds ${method} returned success=false`,
    };
  }
  const data = body && 'data' in body ? body.data : res.data;
  return body?.total !== undefined ? { ok: true, data, total: body.total } : { ok: true, data };
}

/**
 * The rows of a list read, or the error that says they could not be read (xcale-mcp-server#193). A
 * success envelope whose `data` is not a list used to be coerced to `[]` — "there are none" — which a
 * consumer reads as no reservation, no guest, no group. Only the method name goes into the message:
 * never the body, which can echo the request.
 */
function listOf(
  u: Extract<Unwrapped, { ok: true }>,
  method: string,
): unknown[] | Extract<Unwrapped, { ok: false }> {
  if (Array.isArray(u.data)) return u.data;
  return {
    ok: false,
    code: ProviderErrorCode.PROVIDER_ERROR,
    message:
      `Cloudbeds answered ${method} with an unexpected shape, so the list could not be read. ` +
      'This is not an empty result: try again, or report it if it persists.',
  };
}

/**
 * Trust guard for **Payments v2** 2xx responses (pay-by-link). v2 is documented to answer JSON
 * directly with failures as HTTP status — but that shape is NOT yet confirmed against a live call
 * (the payments sandbox is blocked), and this same vendor's v1.3 API reports failures as HTTP 200 +
 * `success:false`. On a money-moving path a mislabeled failure is the worst outcome, so a 2xx only
 * becomes `ok` when the body (a) is not a `success:false` envelope and (b) carries the fields the
 * tool contract promises. Anything else surfaces as a typed error, never a silent false success
 * (soul.md priority #2). Once the happy path is confirmed live, relax to the observed shape.
 */
function unwrapPayments(
  res: RequestResult,
  what: string,
  requiredFields: readonly string[],
): Unwrapped {
  if (!res.ok) {
    const { code, detail } = classifyTransportFailure(res);
    return {
      ok: false,
      code,
      message: `Cloudbeds ${what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`,
    };
  }
  const body = res.data as Record<string, unknown> | null;
  if (body && body['success'] === false) {
    const message = typeof body['message'] === 'string' ? body['message'] : undefined;
    return {
      ok: false,
      code: classifyEnvelopeFailure(message),
      message: message ?? `Cloudbeds ${what} returned success=false`,
    };
  }
  const missing = requiredFields.filter((field) => body?.[field] === undefined);
  if (!body || missing.length > 0) {
    return {
      ok: false,
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: `Cloudbeds ${what} returned an unexpected response shape (missing: ${missing.join(', ') || 'body'})`,
    };
  }
  return { ok: true, data: body };
}

/**
 * An https URL, enforced by the schema rather than by a handler.
 *
 * A webhook `endpointUrl` is where a property's guest names, emails and stay dates get delivered, and
 * the per-connection secret rides in its path. `z.string().url()` alone accepts `http://` and
 * `javascript:` — so the scheme is checked here, at the one place a caller cannot skip.
 */
const httpsUrl = z
  .string()
  .url()
  .refine((value) => value.startsWith('https://'), {
    message: 'must be an https URL — a webhook endpoint carries guest data and a path secret',
  });

/**
 * Text per language code, as Cloudbeds models an email's subject and body (`{"en": "…", "es": "…"}`,
 * on the wire as `subject[en]=…`).
 *
 * The keys are NOT enumerated against a list of our own: Cloudbeds documents `en`, `es`, `ru`,
 * `pt-br` and others, and a hardcoded set here would refuse a language they support tomorrow. The
 * shape is checked instead — a BCP-47-ish tag — and an empty map is rejected, because a template with
 * no text in any language is a template that sends an empty email.
 */
const languageMap = z
  .record(z.string().regex(/^[a-z]{2}(-[a-z]{2,4})?$/i), z.string().min(1))
  .refine((map) => Object.keys(map).length > 0, {
    message: 'needs text in at least one language',
  });

/**
 * The curated, read-first toolset. `propertyID` comes from the validated `ctx.metadata`
 * (Explicit Context); the consumer (Rail A) forwards it. The uniform `page`/`pageSize` contract is
 * translated to Cloudbeds' own param names (`pageNumber`/`resultsPerPage`) here — that translation
 * is exactly the adapter's job. (Verify the exact names once against a live sandbox.)
 */
export function buildCloudbedsTools(
  client: CloudbedsClient,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- erased input type (heterogeneous tool collection)
): ReadonlyArray<ToolDefinition<any, CloudbedsContext>> {
  const tool = toolFactory<CloudbedsContext>();

  // Every published tool declares its `audience` (ADR `tool-audience-gate-on-guest-channels`,
  // xcale#1243). `customer` is reserved for reads that touch nobody's records and write nothing:
  // inventory, rates, the hotel's own description, what it sells and how it takes payment. Everything
  // that reads guests, reservations, groups or staff, or writes anything at all, is `operator` — the
  // consumer refuses it when a guest is on the other end. Its own server-side adapters (verified
  // cancel, lookup, materialization, payment links) call by name and are unaffected. The control-plane
  // tools at the bottom are never published, so they carry no mark.
  return [
    definePaginatedList({
      name: `mcp_${SLUG}_list_reservations`,
      audience: 'operator',
      requiredScopes: ['read:reservation'], // spec: getReservations
      // Takes no person identifier and returns other people's stays anyway — the leak that needs
      // nobody to ask about anyone. Entirely legitimate for the property's own staff reading their
      // own arrivals; not something to read out to whoever happens to be in a conversation.
      identityPolicy: { mode: 'subject-scoped' },
      description:
        'List reservations for the property, filtered by status and/or by check-in or check-out ' +
        'dates. The three date/status combinations cover the three moments of a stay: arriving ' +
        '(checkInFrom/checkInTo), in-house (status=checked_in), and departed ' +
        '(checkOutFrom/checkOutTo with status=checked_out). checkOutFrom/checkOutTo are dates ' +
        "(YYYY-MM-DD) that filter on the reservation's scheduled check-out date, inclusive at " +
        'both ends. checkedOutFrom/checkedOutTo are deprecated aliases of them. ' +
        'To find reservations by when they were made use resultsFrom/resultsTo (creation window, ' +
        "matched on each row's dateCreated); by when they last changed use modifiedFrom/modifiedTo " +
        "(modification window, matched on the row's dateModified). All four are 'YYYY-MM-DD " +
        "HH:MM:SS' (a space, no zone, no T, no offset; a date alone is refused), inclusive at both " +
        "ends to the second, in the same frame as the row's own dateCreated/dateModified text, so " +
        'compare them as text and never convert to UTC. They combine with each other and with ' +
        'status and the check-in/out filters. The list carries no deleted flag: a cancellation ' +
        "is status=canceled. Each row's dateModified is the property's local time of its last " +
        'change (a checkout normally sets it, and so does any later edit). This list carries no ' +
        'dateModifiedUTC; get_reservation_rate_details returns it for one reservation.',
      input: z.object({
        status: z.string().optional(),
        checkInFrom: z.string().optional(),
        checkInTo: z.string().optional(),
        // The departed window. Same shape as the check-in pair and it costs two lines, but without
        // it the post-stay moment is unreachable: filtering `status=checked_out` alone returns every
        // guest who ever left, and a consumer would have to page the whole history to find
        // yesterday's departures. Cloudbeds' `getReservations` names these `checkOutFrom` /
        // `checkOutTo` (observed live, xcale-mcp-server#247): date only `YYYY-MM-DD` (a datetime
        // answers 200 with success:false), inclusive at both ends, keyed on the reservation's
        // scheduled check-out date, not the actual check-out time.
        checkOutFrom: z
          .string()
          .regex(DATE_ONLY, 'must be YYYY-MM-DD')
          .optional()
          .describe(
            "Departed window start, YYYY-MM-DD, on the reservation's scheduled check-out date (inclusive).",
          ),
        checkOutTo: z
          .string()
          .regex(DATE_ONLY, 'must be YYYY-MM-DD')
          .optional()
          .describe(
            "Departed window end, YYYY-MM-DD, on the reservation's scheduled check-out date (inclusive).",
          ),
        // Deprecated aliases for one release: these were never Cloudbeds parameters (silently
        // ignored there), so they map to the names above on the wire and are never sent as-is.
        checkedOutFrom: z
          .string()
          .optional()
          .describe(
            'Deprecated alias of checkOutFrom; checkOutFrom wins when both are given. A datetime is trimmed to its date.',
          ),
        checkedOutTo: z
          .string()
          .optional()
          .describe(
            'Deprecated alias of checkOutTo; checkOutTo wins when both are given. A datetime is trimmed to its date.',
          ),
        // Creation and modification windows, under Cloudbeds' own names (observed, #243). NOT
        // `createdFrom`/`createdTo`: those are not parameters and Cloudbeds silently ignores them.
        resultsFrom: naiveDatetime
          .optional()
          .describe("Creation window start, 'YYYY-MM-DD HH:MM:SS', on dateCreated (inclusive)."),
        resultsTo: naiveDatetime
          .optional()
          .describe("Creation window end, 'YYYY-MM-DD HH:MM:SS', on dateCreated (inclusive)."),
        modifiedFrom: naiveDatetime
          .optional()
          .describe(
            "Modification window start, 'YYYY-MM-DD HH:MM:SS', on dateModified (inclusive).",
          ),
        modifiedTo: naiveDatetime
          .optional()
          .describe("Modification window end, 'YYYY-MM-DD HH:MM:SS', on dateModified (inclusive)."),
        // External-reference filters — how a consumer reconciles a booking it created. Each
        // reservation in the response also carries `thirdPartyIdentifier` verbatim, so a consumer can
        // reconcile either server-side (this filter) or client-side over a bounded window.
        sourceReservationId: z
          .string()
          .optional()
          .describe("Filter by the source system's reservation id (external reference)."),
        sourceId: z.string().optional().describe('Filter by source id (channel/booking-engine).'),
      }),
      handler: async (args, ctx) => {
        const { propertyID } = ctx.metadata as CloudbedsContext;
        const res = await client.get('getReservations', ctx.request, {
          propertyID,
          pageNumber: args.page,
          // `pageSize` — NOT `resultsPerPage`. Settled against the sandbox with 27 reservations
          // (api-contract §7-C): `resultsPerPage=2` returns all 27 (silently ignored), `pageSize=2`
          // returns 2. The old name made every list return the full set — unbounded provider payload
          // straight into the agent's context.
          pageSize: args.pageSize,
          status: args.status,
          checkInFrom: args.checkInFrom,
          checkInTo: args.checkInTo,
          checkOutFrom: args.checkOutFrom ?? aliasDate(args.checkedOutFrom),
          checkOutTo: args.checkOutTo ?? aliasDate(args.checkedOutTo),
          resultsFrom: args.resultsFrom,
          resultsTo: args.resultsTo,
          modifiedFrom: args.modifiedFrom,
          modifiedTo: args.modifiedTo,
          sourceReservationId: args.sourceReservationId,
          sourceId: args.sourceId,
        });
        // Reuse the shared envelope unwrap — same `success/data/total` contract as every other tool.
        const u = unwrap(res, 'getReservations');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'getReservations');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    // The tools below reach ONE person's record by its id — a reservation or a guest — and name nobody
    // in their arguments, so `identityFields` is empty and the record field carries the binding
    // (xcale-backend#1859, slice 25; the WooCommerce precedent). A consumer that knows which records
    // its subject holds can serve those and refuse a guessed id; one that ignores the policy sees the
    // menu it saw before. `cloudbeds:reservation` and `cloudbeds:guest` are the two id spaces: a
    // reservation `42` is not guest `42`.
    tool({
      name: `mcp_${SLUG}_get_reservation`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        recordAction: 'read',
      },
      requiredScopes: ['read:reservation'], // spec: getReservation
      description:
        'Get one reservation in full by its reservationID: status, stay dates, rooms, guests and ' +
        'totals. Use it to answer anything about a specific booking, and to read back what was just ' +
        'created. To find a reservation without its id, use list_reservations.',
      input: z.object({ reservationID: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getReservation', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          reservationID: args.reservationID,
        });
        const u = unwrap(res, 'getReservation');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    // getReservation returns no rate per room, so a consumer rewriting a reservation's rooms[] (which
    // REPLACES the whole list — evidence "Multi-habitación", xcale-backend#1471) could not send the
    // booked rate of the rooms it leaves alone, and Cloudbeds would pick one nobody quoted. This
    // endpoint carries it per room (`rooms[].rateID`, with `subReservationID`, `adults`, `children`).
    // Operator: it is a list endpoint over the property, filtered here to one reservation.
    tool({
      name: `mcp_${SLUG}_get_reservation_rate_details`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        recordAction: 'read',
      },
      requiredScopes: ['read:reservation'], // spec: getReservationsWithRateDetails
      description:
        'Get the booked rate of every room of one reservation by its reservationID: per room its ' +
        'subReservationID, roomTypeID and name, rateID and rate name, adults, children, check-in and ' +
        'check-out, and the per-night rates. get_reservation does not return the rate; use this when ' +
        'the rate each room was booked at matters (e.g. before rewriting rooms[] with ' +
        'modify_reservation). Returns the provider list verbatim — at most the one reservation. ' +
        'The row carries dateModified (property-local) and dateModifiedUTC (the same moment in UTC).',
      input: z.object({ reservationID: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getReservationsWithRateDetails', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          reservationID: args.reservationID,
        });
        const u = unwrap(res, 'getReservationsWithRateDetails');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    // The folio: every transaction of one reservation's ledger, read from Cloudbeds' Accounting API
    // v1.0 to its last page (folio.ts). Operator: it reads a guest's charges and payments. `readOnly`
    // although the one call it makes is a POST — the POST only carries the search filter; it writes
    // nothing. `read:payment` is already registered (and required by get_payment_options).
    tool({
      name: `mcp_${SLUG}_get_reservation_folio`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        recordAction: 'read',
      },
      requiredScopes: ['read:payment'], // spec: Accounting v1.0 listFolioTransactions
      readOnly: true, // its one HTTP call is a POST that only carries the search filter
      description:
        "Get every transaction on one reservation's folio — room nights, taxes, add-ons, products, " +
        "payments, and voids — with the folio's totals, read from Cloudbeds' accounting ledger. Use " +
        'it to see what a stay was charged and paid, line by line. Charges are positive amounts and ' +
        'payments negative. A voided charge or payment appears as two rows marked `voided` (the ' +
        'original and its reversal) that cancel out; the totals already leave them out. `totals` is ' +
        'the whole folio. Pass the reservationID that list_reservations or get_reservation returns. ' +
        'Each row comes as Cloudbeds sends it.',
      // The alphanumeric reservationID — NOT the numeric sourceId Cloudbeds puts on each folio row.
      input: z.object({ reservationID: z.string().trim().min(1) }).strict(),
      handler: (args, ctx) =>
        readFolio(client, ctx.request, ctx.metadata.propertyID, args.reservationID),
    }),

    tool({
      name: `mcp_${SLUG}_get_guest`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'guestID',
        recordOwnershipKind: `${SLUG}:guest`,
        recordAction: 'read',
      },
      requiredScopes: ['read:guest'], // spec: getGuest
      description:
        'Get one guest by their guestID: name, contact details and profile. Use it when you already ' +
        'hold the id (from a reservation, or from search_guests). To find a guest you do NOT have an ' +
        'id for, use search_guests instead.',
      input: z.object({ guestID: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getGuest', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          guestID: args.guestID,
        });
        const u = unwrap(res, 'getGuest');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_get_availability`,
      audience: 'customer',
      requiredScopes: ['read:room'], // spec: getAvailableRoomTypes
      // The most-called tool of the booking path, and it used to say only "Get available room types for
      // a date range" — so what it RETURNS had to be taught in the consumer's prompt instead ("take the
      // photos from roomTypePhotos, use the `image` field…"). That is provider knowledge living in the
      // consumer. It belongs here, where it is written once for every consumer.
      description:
        'Get what can actually be sold for a date range: per room type, its roomTypeID, name, how many ' +
        'rooms are free, the rate, and its official photos in `roomTypePhotos` (each with an `image` ' +
        'URL). Availability and price BOTH depend on the dates, so ask for check-in and check-out ' +
        'before calling. This is the only truth about what is free — never infer it from anything else. ' +
        'Pass `adults` (and `children`, if any) when the guest says how many people are coming: ' +
        'Cloudbeds then returns only the room types that fit the party, instead of every type.',
      input: z
        .object({
          startDate: z.string().min(1),
          endDate: z.string().min(1),
          // Occupancy filtering, done by Cloudbeds rather than by the caller. Without these the tool
          // returned every room type and the consumer had to compare each `maxGuests` itself — which
          // works for a six-room hotel and stops working for a large one, where the answer to "a room
          // for four" arrives as forty rows the agent has to sift.
          //
          // VERIFIED against a live property (20064, 2026-08-20), because the guess here is not free:
          //   adults=2            → 6 of 6 types      adults=4 → 1        adults=6 → 0
          //   adults=2&children=1 → 2 types
          // So the filter is on TOTAL occupancy against each type's `maxGuests`, `adults` alone counts,
          // and an impossible party correctly returns an empty list rather than everything.
          adults: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('Number of adults. Cloudbeds filters to room types that can hold the party.'),
          children: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Number of children, counted toward the same occupancy limit as adults.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getAvailableRoomTypes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          startDate: args.startDate,
          endDate: args.endDate,
          adults: args.adults,
          children: args.children,
        });
        const u = unwrap(res, 'getAvailableRoomTypes');
        if (!u.ok) return err(u.code, u.message);
        // The weekdays ride the message, not the data: consumers read `data` as Cloudbeds' own
        // array (the backend prices extra guests from it), and wrapping it would break them (#111).
        return ok(u.data, weekdayNote({ startDate: args.startDate, endDate: args.endDate }));
      },
    }),

    // The gap this closes, observed in a live WhatsApp conversation (2026-09-07): the guest asked
    // "¿para cuándo está disponible esa?" and the agent had to answer that it could only check dates
    // the guest named — it could confirm a no, but never turn it into a yes. `get_availability` prices
    // ONE window; nobody could see forward. So the sale ended at the first "not available".
    tool({
      name: `mcp_${SLUG}_get_room_calendar`,
      audience: 'customer',
      requiredScopes: ['read:rate'], // spec: getRatePlans (already granted — no reconnect)
      description:
        'Answer WHEN a room is free, looking forward: per room type, the date ranges that can ' +
        'actually be booked (`freeWindows`) and the dates that cannot (`unavailable`). Use it when ' +
        'the guest asks when something is available, or after a "no" for their dates, instead of ' +
        'guessing dates and re-checking them one by one. In every window `to` is the CHECKOUT date, ' +
        'not the last night: 19→22 is three nights (19, 20 and 21). ' +
        'IMPORTANT — a window guarantees THAT WHOLE STAY and only that: arriving on `from` and ' +
        'leaving on `to` is sellable, checked against the minimum stay, blocked nights, ' +
        'closed arrivals and closed departures. It does NOT mean every shorter stay inside the ' +
        'window is available: a night in the middle may refuse arrivals or demand a longer stay. ' +
        'If the guest wants part of a window, offer the window as it is or check their exact dates ' +
        'with get_availability — never assume a sub-range is free. ' +
        'A room type may come back with `availabilityUnknown: true`: that means the property did ' +
        'not report availability for it, NOT that it is full — say you could not check it rather ' +
        'than that it is taken. It carries NO guest or reservation data, only inventory. Two more ' +
        'limits: it does not know the size of the party, so a free window is not proof the room ' +
        'fits them, and it does not price anything — use get_availability or get_rate_plans for ' +
        'the dates the guest settles on. ' +
        'If Cloudbeds holds no rate for the window the answer carries `noRateFound: true` and no ' +
        "room types: that is the property's answer, not a failure of its system — nothing in the " +
        'window can be priced or booked, and Cloudbeds does not say whether rates are not loaded yet ' +
        'or the dates are closed.',
      input: z
        .object({
          startDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
            .describe('YYYY-MM-DD. The first night to look at.'),
          endDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
            .optional()
            .describe(
              'YYYY-MM-DD checkout. Defaults to 30 nights ahead; anything beyond 90 is cut.',
            ),
          roomTypeID: z
            .string()
            .optional()
            .describe('Limit to one room type. Omit to get the calendar of every room type.'),
          quantity: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('How many rooms of the type are needed. Defaults to 1.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        // The regex on the input accepts shapes, not dates: `2026-13-45` matches it and `addDays`
        // would roll it forward into a plausible-looking horizon. Refuse instead of answering a
        // question nobody asked.
        if (!isRealDate(args.startDate)) {
          return err(
            ProviderErrorCode.INVALID_INPUT,
            `startDate ${args.startDate} is not a real date`,
          );
        }
        if (args.endDate !== undefined && !isRealDate(args.endDate)) {
          return err(ProviderErrorCode.INVALID_INPUT, `endDate ${args.endDate} is not a real date`);
        }
        if (args.endDate !== undefined && args.endDate <= args.startDate) {
          return err(
            ProviderErrorCode.INVALID_INPUT,
            `endDate ${args.endDate} must be after startDate ${args.startDate} — it is the checkout date`,
          );
        }

        const endDate = resolveHorizon(args.startDate, args.endDate);
        const res = await client.get('getRatePlans', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          startDate: args.startDate,
          endDate,
          roomTypeID: args.roomTypeID,
          // The whole tool rests on this: without it the response has no nightly rows to read.
          detailedRates: 'true',
        });
        // "No rate found" is a calendar fact, not a failure: nothing in the window can be sold.
        if (noRateFoundMessage(res) !== undefined) {
          return ok(
            {
              from: args.startDate,
              to: endDate,
              roomTypes: [],
              noRateFound: true,
              weekdays: weekdaysFrom(args.startDate, endDate),
            },
            `${NO_RATE_CALENDAR_NOTE} ${WEEKDAYS_IN_DATA_NOTE}`,
          );
        }
        const u = unwrap(res, 'getRatePlans');
        if (!u.ok) return err(u.code, u.message);

        // An unexpected shape is a failure, not an empty property. Coercing it to `[]` answered
        // `roomTypes: []` — "this property has no room types" — with `ok: true` (review 2026-09-09).
        if (!Array.isArray(u.data)) {
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            'Cloudbeds answered getRatePlans with an unexpected shape, so no calendar can be built. ' +
              'Check specific dates with get_availability instead.',
          );
        }

        const shaped = shapeRoomCalendars(u.data, args.startDate, endDate, args.quantity ?? 1);
        if (!shaped.ok) {
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            shaped.reason === 'no-identified-room-type'
              ? 'Cloudbeds returned rate plans with no room type id, so no calendar can be addressed. ' +
                  'Check specific dates with get_availability instead.'
              : 'Cloudbeds returned nightly rates without per-night availability for this property, ' +
                  'so no calendar can be built. Check specific dates with get_availability instead.',
          );
        }
        return ok(
          {
            from: args.startDate,
            to: endDate,
            roomTypes: shaped.roomTypes,
            // Every date a window or `unavailable` can name, checkout included (#111).
            weekdays: weekdaysFrom(args.startDate, endDate),
          },
          WEEKDAYS_IN_DATA_NOTE,
        );
      },
    }),

    tool({
      name: `mcp_${SLUG}_create_reservation`,
      audience: 'operator',
      // The spec declares `postReservation` as `write:reservation` ONLY, and this tool calls no other
      // method — so `write:guest` is, on paper, unnecessary. It is kept DELIBERATELY: the call creates
      // the guest inline from the args below, we have never exercised it without `write:guest`, and this
      // spec has already been caught omitting a real scope (`read:adjustment` appears in no `security`
      // block yet the scope exists). The bet is asymmetric — dropping it saves one permission; being
      // wrong breaks booking creation, the core flow — and settling it costs a reconnect, which has a
      // real human cost. Remove only once a run without it is observed to succeed.
      requiredScopes: ['write:reservation', 'write:guest'], // spec: postReservation
      description:
        'Create a reservation (booking) for the property. Requires the stay dates, the primary guest, ' +
        'and per room type the rooms/adults/children counts. Get roomTypeID and roomRateID from the ' +
        'availability/rate tools — never invent them. Booking-only: this declares a payment method but ' +
        'captures no card and moves no money. thirdPartyIdentifier is required: your own unique ' +
        'reference for this booking. If the call fails or times out, the reservation may still have ' +
        'been created — look for it with list_reservations (each reservation carries its ' +
        'thirdPartyIdentifier) before trying again, and retry with the SAME reference, never a new one. ' +
        'Optional sourceID files the reservation under a primary source: the sourceID of a primary source ' +
        '(isThirdParty false) from get_property_configuration.sources, as returned ("s-" and digits only); ' +
        'leave it out for the default, Website/Booking Engine.',
      input: z
        .object({
          // Stay
          startDate: z.string().min(1).describe('Check-in date, YYYY-MM-DD'),
          endDate: z.string().min(1).describe('Check-out date, YYYY-MM-DD'),

          // Primary guest
          guestFirstName: z.string().min(1),
          guestLastName: z.string().min(1),
          guestCountry: z.string().length(2).describe('ISO 3166-1 alpha-2'),
          guestZip: z.string().min(1),
          guestEmail: z.string().email(),
          guestPhone: z.string().optional(),
          guestGender: z.enum(['M', 'F', 'N/A']).optional(),

          // Rooms / occupancy — arrays keyed by room type
          rooms: z
            .array(
              z.object({
                roomTypeID: z.string().min(1),
                quantity: z.number().int().positive(),
                roomID: z.string().optional(),
                roomRateID: z.string().optional(),
              }),
            )
            .min(1),
          adults: z
            .array(
              z.object({
                roomTypeID: z.string().min(1),
                quantity: z.number().int().nonnegative(),
                roomID: z.string().optional(),
              }),
            )
            .min(1),
          children: z
            .array(
              z.object({
                roomTypeID: z.string().min(1),
                quantity: z.number().int().nonnegative(),
                roomID: z.string().optional(),
              }),
            )
            .min(1),

          // Booking-only payment declaration — NO card capture (api-contract §2.4).
          paymentMethod: z.enum(['cash', 'credit', 'ebanking', 'pay_pal']).default('cash'),

          // Consumer-supplied external reference for reconciliation (the consumer owns idempotency).
          // REQUIRED (#66) because of the abort-after-write window: the transport gives up after 15 s,
          // and Cloudbeds may already have written the row when it does. postReservation has no
          // idempotency key, so this stamp is the only way a caller can tell "the write failed" from
          // "it landed and the answer was lost" — without it, a retry double-books the room.
          thirdPartyIdentifier: z
            .string()
            .trim()
            .min(1)
            .describe(
              'Your unique reference for this booking. Reuse the same value on any retry of it.',
            ),

          // Booking source (docs/design/cloudbeds-booking-source/api-contract.md): a primary source's id
          // as `getSources` returns it. Flows to postReservation through `...args`, untranslated; a
          // third-party (`ss-`) or suffixed id never reaches Cloudbeds.
          sourceID: z
            .string()
            .regex(/^s-\d+$/)
            .optional()
            .describe(
              'sourceID of a primary source from get_property_configuration.sources, e.g. "s-1195759". Omit for Website/Booking Engine.',
            ),

          // Misc
          estimatedArrivalTime: z.string().optional().describe('HH:mm 24h'),
          sendEmailConfirmation: z.boolean().optional().describe('Cloudbeds default is true'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.post('postReservation', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
          // Booleans must reach the wire as strings; the rest is passed through verbatim.
          sendEmailConfirmation:
            args.sendEmailConfirmation === undefined
              ? undefined
              : String(args.sendEmailConfirmation),
        });
        const u = unwrap(res, 'postReservation');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_modify_reservation`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        // No `recordAction`: this tool also cancels (status "canceled"), and a consent given for a
        // change must never carry a cancellation. Cancellations go through the consumer's own booking
        // tool (xcale-backend#1859, CTO 2026-11-03).
      },
      requiredScopes: ['write:reservation'], // spec: putReservation
      description:
        'Modify an existing reservation: cancel it (status: "canceled"), extend or shorten the stay ' +
        '(checkoutDate), change a room or its party (adults, children), or set the estimated arrival ' +
        'time. At least one of those must be given. The check-out alone moves with the top-level ' +
        'checkoutDate, across the whole reservation. To move the check-in (or the whole stay), to ' +
        'change a room or to change its party, send rooms[] with the new checkinDate and checkoutDate ' +
        'per room — there is no top-level check-in field — and the subReservationID of that room ' +
        '(from get_reservation assigned[]) and ALL of roomTypeID, checkinDate, checkoutDate, adults ' +
        'and children; send its rateID too (get_reservation_rate_details has the booked one), or the ' +
        'property picks a rate itself. The property re-prices the room unless adjustPrice is false ' +
        '(then the price holds and extra guests are NOT charged). WARNING: rooms[] REPLACES the whole ' +
        'room list of the reservation — a room not sent is REMOVED. On a multi-room reservation send ' +
        'every room line (unchanged ones as they are, with their booked rateID).',
      input: z
        .object({
          reservationID: z.string().min(1),
          status: z
            .enum(RESERVATION_STATUSES)
            .optional()
            .describe(
              'New reservation status — "canceled" cancels the booking. checked_in, checked_out and ' +
                'no_show are front-desk moves in Cloudbeds: checked_in marks the guest as arrived, ' +
                'checked_out closes the reservation folio, and no_show marks a guest who did not ' +
                'arrive. The property validates the value and rejects a transition it does not allow.',
            ),
          checkoutDate: z
            .string()
            .optional()
            .describe('New check-out date, YYYY-MM-DD (extends/shortens the stay).'),
          // Shape from the published spec (`PutReservationRequest.rooms`, pms-v1.3-openapi.yaml):
          // roomTypeID, checkinDate, checkoutDate, adults and children are mandatory per room, the rate
          // is `rateID` (NOT `roomRateID`, which is postReservation's name), and `subReservationID`
          // names WHICH booked room changes. The previous shape (roomTypeID, quantity, roomRateID)
          // matched none of it and Cloudbeds refused it live: "Parameter checkinDate is required"
          // (xcale-backend#1243, evidence P4, 2026-10-08). Observed live the same day: rooms[] REPLACES
          // the reservation's whole room list — a two-room booking sent one line lost the other room
          // (evidence "Multi-habitación"). Hence the warning in the description.
          rooms: z
            .array(
              z
                .object({
                  subReservationID: z
                    .string()
                    .min(1)
                    .optional()
                    .describe(
                      'The booked room to change — getReservation assigned[].subReservationID.',
                    ),
                  roomTypeID: z.string().min(1),
                  checkinDate: z.string().min(1).describe('YYYY-MM-DD, for this room.'),
                  checkoutDate: z.string().min(1).describe('YYYY-MM-DD, for this room.'),
                  adults: z.number().int().min(0),
                  children: z.number().int().min(0),
                  rateID: z.string().min(1).optional(),
                  adjustPrice: z
                    .boolean()
                    .optional()
                    .describe('Re-price the room after the change. Cloudbeds default is true.'),
                })
                .strict(),
            )
            .min(1)
            .optional(),
          estimatedArrivalTime: z.string().optional().describe('HH:mm 24h'),
        })
        .strict(),
      handler: async (args, ctx) => {
        // `putReservation` requires HTTP PUT and at least one mutable field; Cloudbeds names the exact
        // set in its own error, so we let it validate rather than duplicating that rule here.
        const res = await client.put('putReservation', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'putReservation');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_get_rate_plans`,
      audience: 'customer',
      requiredScopes: ['read:rate'], // spec: getRatePlans
      description:
        'Get the priceable rate plans for a date range: per room type its rateID, total rate for the ' +
        'range and rooms available. Set detailedRates for a per-night breakdown (nightly rate plus ' +
        'stay restrictions such as minLos and closedToArrival). The rateID is what creating a ' +
        'reservation requires, and the nightly detail is what an accurate quote requires.',
      input: z
        .object({
          startDate: z.string().min(1),
          endDate: z.string().min(1),
          roomTypeID: z.string().optional(),
          detailedRates: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getRatePlans', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          startDate: args.startDate,
          endDate: args.endDate,
          roomTypeID: args.roomTypeID,
          // Cloudbeds reads this as a query string; send the wire value it expects.
          detailedRates: args.detailedRates === undefined ? undefined : String(args.detailedRates),
        });
        // The error stays (consumers read a list); it just leads with the fact, then Cloudbeds' words.
        const noRate = noRateFoundMessage(res);
        if (noRate !== undefined) {
          return err(ProviderErrorCode.PROVIDER_ERROR, `${NO_RATE_FOR_WINDOW}. ${noRate}`);
        }
        const u = unwrap(res, 'getRatePlans');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_room_types`,
      audience: 'customer',
      requiredScopes: ['read:room'], // spec: getRoomTypes
      readOnly: true, // GET only — published as `readOnlyHint` (xcale-backend#1467)
      description:
        'List every room type the property has configured, with its description and capacity — the ' +
        'catalogue, regardless of dates. It says nothing about what is FREE or what it costs: for that ' +
        'use get_availability. Use this to describe a room, not to sell it.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        const res = await client.get('getRoomTypes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
        });
        const u = unwrap(res, 'getRoomTypes');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_get_hotel_details`,
      audience: 'customer',
      requiredScopes: ['read:hotel'], // spec: getHotelDetails
      description:
        'Get the hotel itself: address, contact, check-in/out times, policies and amenities. Use it to ' +
        'answer questions about the property rather than about a room — "do you have parking?", "what ' +
        'time is check-in?", "where are you?".',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        const res = await client.get('getHotelDetails', ctx.request, {
          propertyID: ctx.metadata.propertyID,
        });
        const u = unwrap(res, 'getHotelDetails');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_properties`,
      audience: 'customer',
      requiredScopes: ['read:hotel'], // spec: getHotels
      description:
        'List the properties (hotels) this connection can access. Needs no propertyID — used to discover which property to operate on.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        // `getHotels` is token-scoped and takes no propertyID: it returns exactly the properties the
        // connection can see. This is the discovery entry point (see manifest.contextDiscovery).
        const res = await client.get('getHotels', ctx.request, {});
        const u = unwrap(res, 'getHotels');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    // ---- Sales group ------------------------------------------------------------------------------
    // Adds no new scope: read/write guest and reservation are already requested. Pure coverage — the
    // consent screen does not move.

    definePaginatedList({
      name: `mcp_${SLUG}_search_guests`,
      audience: 'operator',
      requiredScopes: ['read:guest'], // spec: getGuestList
      // The property's front door to a person, and it opens two ways. Named — `guestPhone` and the
      // rest identify someone. Unnamed — EVERY filter here is optional, so a call with none
      // returns the property's whole guest list, paginated. Its own description says as much
      // ("or to answer who is staying and when"). A consumer enforcing "only the person writing"
      // has to know both, and neither is visible from a name, a description or a schema.
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: ['guestPhone', 'guestEmail', 'guestFirstName', 'guestLastName'],
      },
      description:
        'Search the property’s guests by name, email, phone, or stay dates. Use it to find an existing ' +
        'guest before creating a new one, or to answer who is staying and when.',
      input: z.object({
        guestFirstName: z.string().optional(),
        guestLastName: z.string().optional(),
        guestEmail: z.string().optional(),
        guestPhone: z.string().optional(),
        status: z.string().optional().describe('Reservation status; comma-separate for several.'),
        checkInFrom: z.string().optional(),
        checkInTo: z.string().optional(),
        checkOutFrom: z.string().optional(),
        checkOutTo: z.string().optional(),
      }),
      handler: async (args, ctx) => {
        // `getGuestList` over `getGuestsByFilter`/`getGuestsByStatus` deliberately: it is the only one
        // of the three that paginates AND carries the rich filters, and its `status` is optional. The
        // other two are strictly weaker subsets — `getGuestsByFilter` has no paging at all, which is
        // how an unbounded guest list ends up in the agent's context (the `resultsPerPage` lesson).
        const res = await client.get('getGuestList', ctx.request, {
          // `propertyIDs` — plural, comma-separated — NOT the usual `propertyID`. From the spec.
          propertyIDs: ctx.metadata.propertyID,
          pageNumber: args.page,
          pageSize: args.pageSize,
          guestFirstName: args.guestFirstName,
          guestLastName: args.guestLastName,
          guestEmail: args.guestEmail,
          guestPhone: args.guestPhone,
          status: args.status,
          checkInFrom: args.checkInFrom,
          checkInTo: args.checkInTo,
          checkOutFrom: args.checkOutFrom,
          checkOutTo: args.checkOutTo,
        });
        const u = unwrap(res, 'getGuestList');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'getGuestList');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    // A person's reservations by the phone or email they hold — the record lookup of ADR 0023
    // (xcale-backend#1852). `getGuestList` filters by phone or email exactly on the stored string
    // (sandbox 320754, 2026-10-22), and channels such as Booking.com store the phone in other forms (no
    // `+`, no country code), so a phone is asked in its variants (`phoneVariants`), one single-filter
    // query each, and the matches merged by reservation. Its rows carry neither the phone nor the stay, so each match is
    // read with `getReservation`, whose `guestList` holds the guest's own phone, cell phone and email.
    // Every returned row then names its person, whatever the filter matched. Bounded: at most
    // FIND_GUEST_RESERVATIONS_MAX reservations, one getReservation each, in parallel, and at most 13
    // getGuestList calls (two phones x 6 variants + the email), 3 at a time. When Cloudbeds
    // holds more than was read, the answer says so (`hasMore`, `totalResults`) instead of reading as
    // the guest's whole history: the consumer shows what was found and that there may be more.
    tool({
      name: `mcp_${SLUG}_find_guest_reservations`,
      audience: 'operator',
      requiredScopes: ['read:guest', 'read:reservation'], // spec: getGuestList + getReservation
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: ['guestPhone', 'guestCellPhone', 'guestEmail'],
        identityFieldKinds: { guestPhone: 'phone', guestCellPhone: 'phone', guestEmail: 'email' },
        recordLookup: true,
        recordKind: 'reservation',
        resultItemsPath: 'items',
        resultIdentityFields: { guestPhone: 'phone', guestCellPhone: 'phone', guestEmail: 'email' },
        resultRecordIdField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        projection: ['roomTypeName', 'startDate', 'endDate', 'status', 'adults', 'children'],
        resultDateField: 'endDate',
      },
      description:
        'Find a guest’s reservations by phone, cell phone or exact email. A phone is matched with or ' +
        'without the `+` and the country code. Each result carries the stay (room type, dates, status, ' +
        'party) and the guest’s own contact fields. `hasMore: true` means the property holds more than ' +
        'the ones returned. An empty list means no guest profile holds this phone in those forms, or ' +
        'this email: bookings from channels such as Booking.com often carry the channel’s relay email and ' +
        'the phone in another format or none, so an empty list does not mean the person has no ' +
        'reservation — their confirmation number is the other way to find it.',
      input: z
        .object({
          // Trimmed, then required to hold something: Cloudbeds reads a blank filter as no filter and
          // answers with the property's whole guest list (observed 2026-10-22).
          guestPhone: z.string().trim().min(1).optional(),
          guestCellPhone: z.string().trim().min(1).optional(),
          guestEmail: z.string().trim().min(1).optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        // No filter at all would return the property's whole guest list.
        if (!args.guestPhone && !args.guestCellPhone && !args.guestEmail) {
          return err(
            ProviderErrorCode.INVALID_INPUT,
            'guestPhone, guestCellPhone or guestEmail is required',
          );
        }
        const queries = guestListQueries(args);
        const pages = await mapLimit(queries, GUEST_LIST_CONCURRENCY, async (q) => {
          const list = await client.get('getGuestList', ctx.request, {
            propertyIDs: ctx.metadata.propertyID,
            pageNumber: 1,
            pageSize: FIND_GUEST_RESERVATIONS_MAX,
            [q.field]: q.value,
          });
          return unwrap(list, 'getGuestList');
        });
        // Any failed query fails the lookup: a missing variant would read as "no reservation".
        const matches = new Map<string, string>();
        let pageHasMore = false;
        for (const u of pages) {
          if (!u.ok) return err(u.code, u.message);
          const rows = listOf(u, 'getGuestList');
          if (!Array.isArray(rows)) return rows;
          if (
            u.total !== undefined
              ? u.total > rows.length
              : rows.length >= FIND_GUEST_RESERVATIONS_MAX
          ) {
            pageHasMore = true;
          }
          for (const row of rows) {
            const r = row as { reservationID?: unknown; guestID?: unknown };
            if (typeof r.reservationID === 'string' && typeof r.guestID === 'string') {
              if (!matches.has(r.reservationID)) matches.set(r.reservationID, r.guestID);
            }
          }
        }
        const items = [];
        const reads = await Promise.all(
          [...matches.entries()]
            .slice(0, FIND_GUEST_RESERVATIONS_MAX)
            .map(async ([id, guestID]) => {
              const res = await client.get('getReservation', ctx.request, {
                propertyID: ctx.metadata.propertyID,
                reservationID: id,
              });
              return { guestID, r: unwrap(res, 'getReservation') };
            }),
        );
        for (const { guestID, r } of reads) {
          // One reservation that cannot be read fails the whole lookup: a list silently missing one
          // would read as "these are all your reservations".
          if (!r.ok) return err(r.code, r.message);
          const item = guestReservationOf(r.data, guestID);
          if (item) items.push(item);
        }
        // Read fewer than Cloudbeds holds: some query's page holds more than it returned (by its `total`,
        // or a full page when it gives none), or more reservations than the ceiling. Said, never a cut
        // list that looks whole. `totalResults` is only emitted when exactly one query ran: with several
        // overlapping queries no single total describes the merged set.
        const hasMore = pageHasMore || matches.size > FIND_GUEST_RESERVATIONS_MAX;
        const total = pages.length === 1 && pages[0]!.ok ? pages[0]!.total : undefined;
        return ok({ items, ...(total !== undefined ? { totalResults: total } : {}), hasMore });
      },
    }),

    tool({
      name: `mcp_${SLUG}_update_guest`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'guestID',
        recordOwnershipKind: `${SLUG}:guest`,
        recordAction: 'change',
      },
      requiredScopes: ['write:guest'], // spec: putGuest
      description:
        'Update an existing guest’s details (name, email, phone, address). Only the fields you send ' +
        'change. Use the guestID from a search or a reservation.',
      input: z
        .object({
          guestID: z.string().min(1),
          guestFirstName: z.string().optional(),
          guestLastName: z.string().optional(),
          guestEmail: z.string().email().optional(),
          guestPhone: z.string().optional(),
          guestCellPhone: z.string().optional(),
          guestAddress1: z.string().optional(),
          guestAddress2: z.string().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        // `put*` → PUT. A `put*` method sent as POST is a router-level 404 (observed, see client.ts).
        const res = await client.put('putGuest', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'putGuest');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_guest_notes`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'guestID',
        recordOwnershipKind: `${SLUG}:guest`,
        recordAction: 'read',
      },
      requiredScopes: ['read:guest'], // spec: getGuestNotes
      description:
        'List the notes on a guest’s profile. Use it to recall preferences or past issues.',
      input: z.object({ guestID: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getGuestNotes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          guestID: args.guestID,
        });
        const u = unwrap(res, 'getGuestNotes');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_add_guest_note`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'guestID',
        recordOwnershipKind: `${SLUG}:guest`,
        recordAction: 'change',
      },
      requiredScopes: ['write:guest'], // spec: postGuestNote
      description:
        'Add a note to a guest’s profile — a preference, allergy, or anything staff should know next time.',
      input: z.object({ guestID: z.string().min(1), guestNote: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        // `userID` exists on this method ("the actual user posting the note") and is NOT sent: a
        // connection is an app, not a staff member, and inventing one would attribute the note to a
        // person who did not write it.
        const res = await client.post('postGuestNote', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          guestID: args.guestID,
          guestNote: args.guestNote,
        });
        const u = unwrap(res, 'postGuestNote');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_reservation_notes`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        recordAction: 'read',
      },
      requiredScopes: ['read:reservation'], // spec: getReservationNotes
      description: 'List the notes on a reservation. Use it to see what was agreed or flagged.',
      input: z.object({ reservationID: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getReservationNotes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          reservationID: args.reservationID,
        });
        const u = unwrap(res, 'getReservationNotes');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_add_reservation_note`,
      audience: 'operator',
      identityPolicy: {
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: 'reservationID',
        recordOwnershipKind: `${SLUG}:reservation`,
        recordAction: 'change',
      },
      requiredScopes: ['write:reservation'], // spec: postReservationNote
      description:
        'Add a note to a reservation — a special request or an agreement made with the guest.',
      input: z
        .object({ reservationID: z.string().min(1), reservationNote: z.string().min(1) })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.post('postReservationNote', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          reservationID: args.reservationID,
          reservationNote: args.reservationNote,
        });
        const u = unwrap(res, 'postReservationNote');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_assign_guest_to_room`,
      audience: 'operator',
      // Not bound by its reservation: owning the reservation says nothing about the `guestIDs` put
      // into it, and attaching a stranger's guest profile makes it readable through get_reservation.
      // The policy names one record field, so this stays a staff move, refused to whoever is writing.
      identityPolicy: { mode: 'subject-scoped' },
      requiredScopes: ['write:guest'], // spec: postGuestsToRoom
      description:
        'Assign guests to a room already on a reservation, optionally promoting one to main guest. ' +
        'Use the roomID from the reservation, not a room number.',
      input: z
        .object({
          reservationID: z.string().min(1),
          roomID: z.number().int(),
          guestIDs: z.string().min(1).describe('Guest id, or several comma-separated.'),
          mainGuestId: z.string().optional().describe('Promote this guest to main guest.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        // The destructive options this method also supports (`removeGuestIDs`, `removeAll`,
        // `removeGuestIDsFromRoom`) are deliberately NOT exposed: this tool adds. Removing guests from
        // a room needs its own decision, not an optional flag an agent can reach for mid-sentence.
        const res = await client.post('postGuestsToRoom', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          reservationID: args.reservationID,
          roomID: args.roomID,
          guestIDs: args.guestIDs,
          mainGuestId: args.mainGuestId,
        });
        const u = unwrap(res, 'postGuestsToRoom');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    // ---- Administrative group (read) -------------------------------------------------------------
    // Scope→method mapping taken from the published OpenAPI spec, not from memory:
    // github.com/cloudbeds/openapi-specs › src/pms-v1.3-openapi.yaml (`security` per operation).
    // See docs/design/cloudbeds-scope-coverage/tool-map.md for why these are the chosen groupings.

    tool({
      name: `mcp_${SLUG}_get_property_configuration`,
      // `customer` (S4, xcale-backend#1243, 2026-10-08): five reads of how the PROPERTY is set up —
      // settings, currency, taxes and fees, custom field DEFINITIONS, sources. None returns a guest's
      // record, so a guest asking "does Booking.com add a fee?" may be answered from it.
      audience: 'customer',
      // Five single-GET endpoints, ONE question an agent actually asks: "how is this property set
      // up?". Splitting them would be five trivial tools competing for the agent's attention — the
      // curation trade-off this repo already documents (Shopify 490 → ~41).
      //
      // `sources` (#113): a tax or fee listed by getTaxesAndFees only reaches a reservation when the
      // property APPLIES it to the reservation's source. Property 199593 configures card and PayPal
      // surcharges it charges by hand and applies to no source; a consumer that added every
      // exclusive entry quoted +5% (then +11%) on stays Cloudbeds prices without them. getSources is
      // the only read that says what each source actually carries.
      requiredScopes: [
        'read:appPropertySettings',
        'read:currency',
        'read:taxesAndFees',
        'read:customFields',
        'read:reservation',
      ], // spec: getAppPropertySettings, getCurrencySettings, getTaxesAndFees, getCustomFields, getSources
      description:
        'Get how this property is configured: app settings, currency, taxes and fees, custom fields, ' +
        'and its reservation sources with the taxes and fees applied to each. A configured tax or fee ' +
        "is charged on a reservation only when it is applied to that reservation's source. Use it " +
        'before quoting prices or filling fields, so amounts and required data are right.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        const { propertyID } = ctx.metadata;
        const parts = [
          { key: 'appSettings', method: 'getAppPropertySettings' },
          { key: 'currency', method: 'getCurrencySettings' },
          { key: 'taxesAndFees', method: 'getTaxesAndFees' },
          { key: 'customFields', method: 'getCustomFields' },
          { key: 'sources', method: 'getSources' },
        ] as const;

        const data: Record<string, unknown> = {};
        const unavailable: Record<string, string> = {};
        const failureCodes: ProviderErrorCode[] = [];
        for (const part of parts) {
          const u = unwrap(await client.get(part.method, ctx.request, { propertyID }), part.method);
          if (u.ok) data[part.key] = part.key === 'sources' ? sourceListOf(u.data) : u.data;
          else {
            unavailable[part.key] = u.message;
            failureCodes.push(u.code);
          }
        }

        // Partial results are reported, never silently dropped: a property's PLAN can legitimately
        // lack one of these capabilities (the real meaning of Cloudbeds' "not granted by property"),
        // and failing all five because one is absent would make the tool useless for that hotel.
        // Everything failing is a real failure, not a partial one.
        if (Object.keys(data).length === 0) {
          // If every read failed on auth (an ungranted scope on a token that predates a scope bump),
          // surface the reconnect signal — not an opaque PROVIDER_ERROR (soul.md priority #2).
          const code = failureCodes.every((c) => c === ProviderErrorCode.AUTH_EXPIRED)
            ? ProviderErrorCode.AUTH_EXPIRED
            : ProviderErrorCode.PROVIDER_ERROR;
          return err(
            code,
            `No property configuration could be read: ${Object.values(unavailable).join(' | ')}`,
          );
        }
        return ok(
          Object.keys(unavailable).length > 0 ? { ...data, unavailable } : data,
          Object.keys(unavailable).length > 0
            ? `Partial: ${Object.keys(unavailable).join(', ')} unavailable for this property.`
            : undefined,
        );
      },
    }),

    tool({
      name: `mcp_${SLUG}_get_payment_options`,
      audience: 'customer',
      requiredScopes: ['read:payment'], // spec: getPaymentMethods, getPaymentsCapabilities
      description:
        'Get the payment methods this property accepts and what it can do with payments. Use it ' +
        'before promising a guest a way to pay.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        const { propertyID } = ctx.metadata;
        const methods = unwrap(
          await client.get('getPaymentMethods', ctx.request, { propertyID }),
          'getPaymentMethods',
        );
        if (!methods.ok) return err(methods.code, methods.message);
        const caps = unwrap(
          await client.get('getPaymentsCapabilities', ctx.request, { propertyID }),
          'getPaymentsCapabilities',
        );
        // Capabilities are supplementary: methods alone already answer "how can this guest pay?".
        return ok(
          caps.ok
            ? { methods: methods.data, capabilities: caps.data }
            : { methods: methods.data, capabilities: null, capabilitiesError: caps.message },
        );
      },
    }),

    /*
     * ─── Cloudbeds Pay-by-Link (Payments v2) ──────────────────────────────────────────────────────
     *
     * A DIFFERENT API surface from every tool above: base `api.cloudbeds.com/payments/v2`, JSON, and a
     * mandatory `X-Property-Id` header (see `client.postPayments`/`getPayments`). The guest pays on
     * Cloudbeds' own hosted page — xcale never sees the card (the hard constraint, research §0).
     *
     * SCOPE (resolved — was open question #1). Pay-by-link v2 authenticates by **Bearer JWT + the app's
     * "API and Integration" role**, NOT a nominal v1.3 OAuth scope. There is no registered `write:payment`
     * scope, and declaring one would fail `scopes.test.ts` AND inject an unrequestable scope into the
     * authorize URL — breaking connect for every consumer and forcing a costly reconnect. So these tools
     * declare `requiredScopes: []` ("authenticates, needs no specific scope"), exactly the Cloudbeds
     * `OAuth2: []` precedent. The consent screen does not move.
     *
     * The v2 response is JSON DIRECTLY (`{ url, id, … }`), not the v1.3 `{ success, data }` envelope, so
     * `unwrap()` is NOT used here — failures are expected as HTTP status (401/403 already mapped to
     * AUTH_EXPIRED by the transport). BUT that expectation is unconfirmed against a live call (the
     * payments sandbox is blocked), and this same vendor's v1.3 API reports failures as HTTP 200 +
     * `success:false`. Money moves through these tools, so a 2xx is trusted only through
     * `unwrapPayments` — see its doc comment.
     */
    tool({
      name: `mcp_${SLUG}_create_payment_link`,
      audience: 'operator',
      requiredScopes: [], // Bearer + role, not a nominal scope — see the block comment above.
      description:
        // Consumer-agnostic wording — this string is published verbatim via tools/list to ANY
        // MCP client, so no consumer name may appear here (soul.md litmus test).
        'Create a Cloudbeds hosted pay-by-link for a reservation so the guest can pay online (the ' +
        'guest enters the card on Cloudbeds’ own page — the card never passes through this server ' +
        'or its consumers). Only usable when the property has Cloudbeds Payments with pay-by-link ' +
        'enabled (check get_payment_options first).',
      input: z
        .object({
          reservationID: z
            .string()
            .min(1)
            .describe('The reservation (confirmation number) to charge.'),
          amount: z
            .number()
            .positive()
            .describe('Amount to collect, > 0, in the property currency.'),
          description: z
            .string()
            .max(255)
            .optional()
            .describe('Shown to the guest on the payment page.'),
          expiresAfterDays: z
            .number()
            .int()
            .min(0)
            .max(30)
            .optional()
            .describe('Days until the link expires (0-30, default 7).'),
          authOnly: z
            .boolean()
            .optional()
            .describe('true = place an authorization hold instead of charging (default false).'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const { propertyID } = ctx.metadata;
        const res = await client.postPayments(
          ['pay-by-link'],
          ctx.request,
          {
            paid: args.amount,
            inventoryObject: { type: 'confirmation_number', id: args.reservationID },
            propertyId: propertyID,
            description: args.description,
            auth_payment: args.authOnly ?? false,
            expires_after: args.expiresAfterDays ?? 7,
          },
          { 'X-Property-Id': propertyID },
        );
        // The link's url + id are the whole point of the call — a 2xx without them is a failure.
        const u = unwrapPayments(res, 'create pay-by-link', ['url', 'id']);
        if (!u.ok) return err(u.code, u.message);
        // Verbatim, like every other tool (fidelity over remodeling): { url, id, expires_at }.
        return ok(u.data);
      },
    }),

    tool({
      name: `mcp_${SLUG}_get_payment_link_status`,
      audience: 'operator',
      requiredScopes: [], // Bearer + role, not a nominal scope — see the block comment above.
      description:
        'Get the current status of a pay-by-link (SENT | VIEWED | PAID | EXPIRED | CANCELLED | ' +
        '3DSPROCESSING) and whether it has been paid. Use it to confirm a guest completed payment.',
      input: z
        .object({
          linkId: z
            .string()
            // The id becomes ONE URL path segment. Alnum + dashes covers the observed UUID shape and
            // excludes every path/query metacharacter (`/ ? # . %`), so a crafted id cannot select a
            // sibling Payments endpoint (on top of the client's per-segment encoding).
            .regex(/^[A-Za-z0-9-]+$/, 'linkId must contain only letters, digits, and dashes')
            .describe('The pay-by-link id returned at creation.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const { propertyID } = ctx.metadata;
        const res = await client.getPayments(['pay-by-link', args.linkId], ctx.request, {
          'X-Property-Id': propertyID,
        });
        // `payByLinkStatus` is what the consumer's guardrail reads — a 2xx without it is a failure.
        const u = unwrapPayments(res, 'get pay-by-link status', ['payByLinkStatus']);
        if (!u.ok) return err(u.code, u.message);
        return ok(u.data);
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_items`,
      audience: 'customer',
      requiredScopes: ['read:item'], // spec: getItems, getItemCategories
      readOnly: true, // GET only — published as `readOnlyHint` (xcale-backend#1467)
      description:
        'List the sellable items (extras, products) of this property and their categories. Use it to ' +
        'answer what can be added to a stay.',
      input: z
        .object({
          itemCategoryID: z.string().optional().describe('Restrict to one category.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const { propertyID } = ctx.metadata;
        const items = unwrap(
          await client.get('getItems', ctx.request, {
            propertyID,
            itemCategoryID: args.itemCategoryID,
          }),
          'getItems',
        );
        if (!items.ok) return err(items.code, items.message);
        const cats = unwrap(
          await client.get('getItemCategories', ctx.request, { propertyID }),
          'getItemCategories',
        );
        return ok(cats.ok ? { items: items.data, categories: cats.data } : { items: items.data });
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_addons`,
      audience: 'customer',
      requiredScopes: ['read:addon'], // spec: GET /addons/v1/addons — PMS **v2.0**, not v1.3
      readOnly: true, // GET only — published as `readOnlyHint` (xcale-backend#1467)
      description:
        'List the add-ons the property sells alongside a stay — breakfast, transfers, late checkout ' +
        'and the like — with their prices. Use it to answer "what else can I add?" and to quote an ' +
        'extra before it is promised.',
      // The v2 service answers a page — `{ offset, limit, data }` — so a caller that must read every
      // add-on (xcale-backend#1467) walks it. Both optional: an agent asking "what can I add?" sends
      // neither and gets the service's first page, exactly as before.
      input: z
        .object({
          offset: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Add-ons to skip, to read the next page.'),
          limit: z.number().int().min(1).max(100).optional().describe('Add-ons per page.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const { propertyID } = ctx.metadata;
        const res = await client.getV2(
          ['addons', 'v1', 'addons'],
          ctx.request,
          { 'X-Property-Id': propertyID },
          { offset: args.offset, limit: args.limit },
        );
        // v2 answers JSON directly and reports failure as an HTTP status — there is no
        // `{success:false}` envelope to unwrap. The one failure we HAVE observed is the important
        // one: `403 {"message":"You do not have correct scope…"}` on a token minted before this tool
        // existed. The core maps 401/403 to AUTH_EXPIRED, so that surfaces as "reconnect required",
        // which is exactly right — the property has to re-consent for `read:addon` to be granted.
        //
        // The SUCCESS shape has never been seen (the scope was not requested until this tool added
        // it), so nothing here reads a field: the payload is returned verbatim, as everywhere else.
        return res.ok
          ? ok(res.data)
          : err(res.errorCode, `Cloudbeds addons failed (HTTP ${res.status})`);
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_email_templates`,
      audience: 'operator',
      // Read-only, and it is the ONLY way to see what was created: the write half of this scope
      // (`create_email_template` / `schedule_email`, both control-plane) has no delete and no update
      // in the API, so reading back is the whole safety net. Call this before creating anything.
      requiredScopes: ['read:communication'], // spec: getEmailTemplates, getEmailSchedule
      description:
        'List this property’s email templates and their send schedule. Read-only: use it to see what ' +
        'the property already sends guests automatically.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        const { propertyID } = ctx.metadata;
        const templates = unwrap(
          await client.get('getEmailTemplates', ctx.request, { propertyID }),
          'getEmailTemplates',
        );
        if (!templates.ok) return err(templates.code, templates.message);
        const schedule = unwrap(
          await client.get('getEmailSchedule', ctx.request, { propertyID }),
          'getEmailSchedule',
        );
        return ok(
          schedule.ok
            ? { templates: templates.data, schedule: schedule.data }
            : { templates: templates.data },
        );
      },
    }),

    tool({
      name: `mcp_${SLUG}_list_users`,
      audience: 'operator',
      requiredScopes: ['read:user'], // spec: getUsers
      // Staff rather than guests, but still a roster of named people with contact details, and it
      // takes no identifier at all. The property's own team is the audience; a guest in a
      // conversation is not.
      identityPolicy: { mode: 'subject-scoped' },
      description:
        'List the staff users of this property. Use it to know who can be assigned or contacted.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        // `property_ids` — snake_case AND plural, unlike every other method's `propertyID`. Taken from
        // the spec, not from the surrounding convention, which would have been wrong here.
        const res = await client.get('getUsers', ctx.request, {
          property_ids: ctx.metadata.propertyID,
        });
        const u = unwrap(res, 'getUsers');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    /*
     * ─── NOT BUILT ON PURPOSE: `post_adjustment` (`write:adjustment`) ─────────────────────────────
     *
     * PAUSED 2026-07-15 by JuanJo, financial. This is the note for whoever comes back to it — read it
     * before deciding it is an easy win, because from the outside it looks like one: the scope is
     * authorized and it is a single endpoint.
     *
     * WHAT IT DOES. `postAdjustment` — "Adds an adjustment to a reservation" (`reservationID`, `amount`,
     * `type`, `notes`). A line on the guest's folio: a charge or a discount. It changes what a real
     * person owes. In a conversation it reads as "te aplico 10% de descuento" or "te cargo el minibar".
     *
     * WHY IT IS NOT SAFE TO BUILD **TODAY** — three facts, all verified against the published spec and
     * our app registration, not assumed:
     *
     *   1. WE COULD NOT UNDO IT. `deleteAdjustment` ("voids the AdjustmentID transaction") requires
     *      `delete:adjustment`. That scope EXISTS in Cloudbeds' vocabulary and is NOT among our 32
     *      registered scopes (see `REGISTERED_SCOPES` in auth.ts). So we could post a charge and never
     *      void it through the API. Only a human in the Cloudbeds panel could.
     *   2. WE COULD NOT EVEN READ THEM BACK. `read:adjustment` is authorized, but NO published endpoint
     *      declares it — one of the three orphan scopes (docs/design/cloudbeds-scope-coverage). The
     *      agent cannot list a reservation's adjustments to check its own work.
     *   3. ⇒ It would be a BLIND, IRREVERSIBLE write on someone's bill. Post it, cannot verify it,
     *      cannot correct it, and nobody notices until the guest reads the invoice.
     *
     * WHY "ASK THE GUEST FIRST" DOES NOT FIX IT. The instinct is to gate it behind a confirmation. But
     * confirmation answers *when* it fires, and nothing above is about timing: a "yes" does not make a
     * blind irreversible operation reversible or visible. (It is also the wrong person — a charge is the
     * hotel's decision, not the guest's.)
     *
     * The refusal is not fear of the agent. It is that the provider has not given us the pieces to do it
     * properly. Note what the refusal costs: nothing, and it enforces itself — NOT building the tool is
     * what stops `write:adjustment` being requested (scopes are derived; see ADR tool-derived-oauth-scopes).
     * It never reaches any hotel's consent screen.
     *
     * TO REOPEN, in this order: (1) register `delete:adjustment` in App Details, (2) find out whether
     * `read:adjustment` has an endpoint at all (ask Cloudbeds — it cannot be settled from the spec).
     * With verification and an undo, the design conversation becomes a real one. Until then this is a
     * feature with its own decision, not a leftover on a list.
     */

    // ---- Groups (administrative) ------------------------------------------------------------------
    // ⚠️ `putGroup` and `patchGroup` are **POST** endpoints, not PUT — the verb is not derivable from
    // the method name (see `client.ts` › put). Written from the spec, per method.

    definePaginatedList({
      name: `mcp_${SLUG}_list_groups`,
      audience: 'operator',
      requiredScopes: ['read:group'], // spec: getGroups
      description:
        'List the property’s groups (block bookings for a company, wedding, event or tour). Use it to ' +
        'answer what group business the property holds.',
      input: z.object({
        groupCode: z.string().optional(),
        type: z.string().optional().describe('The type of group.'),
        status: z.string().optional(),
        createdFrom: z.string().optional().describe('YYYY-MM-DD'),
        createdTo: z.string().optional().describe('YYYY-MM-DD'),
      }),
      handler: async (args, ctx) => {
        const res = await client.get('getGroups', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          pageNumber: args.page,
          pageSize: args.pageSize,
          groupCode: args.groupCode,
          type: args.type,
          status: args.status,
          createdFrom: args.createdFrom,
          createdTo: args.createdTo,
        });
        const u = unwrap(res, 'getGroups');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'getGroups');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    definePaginatedList({
      name: `mcp_${SLUG}_list_group_notes`,
      audience: 'operator',
      requiredScopes: ['read:group'], // spec: getGroupNotes
      description: 'List the notes on a group. Use it to see what was agreed with the organiser.',
      input: z.object({ groupCode: z.string().min(1) }),
      handler: async (args, ctx) => {
        // Unusually, `pageSize`/`pageNumber` are REQUIRED here (spec) — the uniform contract already
        // supplies both with defaults, so this is free rather than a special case.
        const res = await client.get('getGroupNotes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          groupCode: args.groupCode,
          pageNumber: args.page,
          pageSize: args.pageSize,
        });
        const u = unwrap(res, 'getGroupNotes');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'getGroupNotes');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    tool({
      name: `mcp_${SLUG}_update_group`,
      audience: 'operator',
      requiredScopes: ['write:group'], // spec: patchGroup
      description:
        'Update an existing group’s details (name, type, status, address). Only the fields you send ' +
        'change. Get the groupCode from list_groups.',
      input: z
        .object({
          groupCode: z.string().min(1),
          name: z.string().optional(),
          type: z.string().optional(),
          status: z.string().optional(),
          sourceID: z.string().optional(),
          address1: z.string().optional(),
          address2: z.string().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        // POST, despite the name — `patchGroup` is declared POST in the spec. `patchGroup` over
        // `putGroup` because this is a partial update: putGroup takes no groupCode and replaces.
        const res = await client.post('patchGroup', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'patchGroup');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_add_group_note`,
      audience: 'operator',
      requiredScopes: ['write:group'], // spec: postGroupNote
      description:
        'Add a note to a group — something agreed with the organiser that staff should know.',
      input: z.object({ groupCode: z.string().min(1), groupNote: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.post('postGroupNote', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          groupCode: args.groupCode,
          groupNote: args.groupNote,
        });
        const u = unwrap(res, 'postGroupNote');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    // ---- Revenue / inventory group ----------------------------------------------------------------

    tool({
      name: `mcp_${SLUG}_get_dashboard`,
      audience: 'operator',
      requiredScopes: ['read:dashboard'], // spec: getDashboard
      description:
        'Get the property’s dashboard for a date: the day’s headline numbers (arrivals, departures, ' +
        'occupancy and revenue as the PMS reports them). Use it to answer "how are we doing".',
      input: z
        .object({
          date: z.string().optional().describe('YYYY-MM-DD. Defaults to the property’s today.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.get('getDashboard', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          date: args.date,
        });
        const u = unwrap(res, 'getDashboard');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    definePaginatedList({
      name: `mcp_${SLUG}_list_room_blocks`,
      audience: 'operator',
      requiredScopes: ['read:roomblock'], // spec: getRoomBlocks
      description:
        'List room blocks — rooms held out of sale (blocked, out of service, or on courtesy hold). ' +
        'Use it to explain why a room is unavailable when availability looks wrong.',
      input: z.object({
        roomBlockID: z.string().optional(),
        roomTypeID: z.string().optional(),
        roomID: z.string().optional(),
        startDate: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
        endDate: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
      }),
      handler: async (args, ctx) => {
        const res = await client.get('getRoomBlocks', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          pageNumber: args.page,
          pageSize: args.pageSize,
          roomBlockID: args.roomBlockID,
          roomTypeID: args.roomTypeID,
          roomID: args.roomID,
          startDate: args.startDate,
          endDate: args.endDate,
        });
        const u = unwrap(res, 'getRoomBlocks');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'getRoomBlocks');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    tool({
      name: `mcp_${SLUG}_create_room_block`,
      audience: 'operator',
      requiredScopes: ['write:roomblock'], // spec: postRoomBlock
      description:
        'Hold rooms out of sale for a date range — a maintenance block, an out-of-service room, or a ' +
        'courtesy hold. Rooms sent together share one block.',
      input: z
        .object({
          roomBlockType: z.enum(['blocked_dates', 'out_of_service', 'courtesy_hold']),
          roomBlockReason: z.string().min(1),
          startDate: z.string().min(1).describe('YYYY-MM-DD'),
          endDate: z.string().min(1).describe('YYYY-MM-DD'),
          rooms: z
            .array(z.object({ roomID: z.string(), roomTypeID: z.string() }))
            .min(1)
            .describe('Rooms to block. For split inventory send only source rooms.'),
          firstName: z.string().optional().describe('Courtesy holds: who the hold is for.'),
          lastName: z.string().optional(),
          lengthOfHoldInHours: z.number().int().positive().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        // `rooms` rides the PHP-style bracketed encoding the client already implements
        // (`rooms[0][roomID]=…`) — the same shape `create_reservation` proved against the sandbox.
        const res = await client.post('postRoomBlock', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'postRoomBlock');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_update_room_block`,
      audience: 'operator',
      requiredScopes: ['write:roomblock'], // spec: putRoomBlock
      description:
        'Change an existing room block: its reason, dates, or the rooms it covers. Get the ' +
        'roomBlockID from list_room_blocks.',
      input: z
        .object({
          roomBlockID: z.string().min(1),
          roomBlockReason: z.string().optional(),
          startDate: z.string().optional().describe('YYYY-MM-DD'),
          endDate: z.string().optional().describe('YYYY-MM-DD'),
          rooms: z.array(z.object({ roomID: z.string(), roomTypeID: z.string() })).optional(),
          lengthOfHoldInHours: z.number().int().positive().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        // `put*` → PUT (a `put*` sent as POST is a router-level 404 — observed; see client.ts).
        const res = await client.put('putRoomBlock', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'putRoomBlock');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    definePaginatedList({
      name: `mcp_${SLUG}_list_allotment_blocks`,
      audience: 'operator',
      requiredScopes: ['read:allotmentBlock'], // spec: getAllotmentBlocks
      description:
        'List allotment blocks — room inventory reserved for a group, event, or contract. Use it to ' +
        'see what is committed elsewhere before promising rooms.',
      input: z.object({
        allotmentBlockCode: z.string().optional(),
        allotmentBlockName: z.string().optional(),
        allotmentBlockStatus: z.string().optional().describe('Comma-separate for several.'),
        groupCode: z.string().optional(),
        roomTypeID: z.string().optional(),
        startDate: z.string().optional().describe('YYYY-MM-DD'),
        endDate: z.string().optional().describe('YYYY-MM-DD'),
      }),
      handler: async (args, ctx) => {
        const res = await client.get('getAllotmentBlocks', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          pageNumber: args.page,
          pageSize: args.pageSize,
          allotmentBlockCode: args.allotmentBlockCode,
          allotmentBlockName: args.allotmentBlockName,
          allotmentBlockStatus: args.allotmentBlockStatus,
          groupCode: args.groupCode,
          roomTypeID: args.roomTypeID,
          startDate: args.startDate,
          endDate: args.endDate,
        });
        const u = unwrap(res, 'getAllotmentBlocks');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'getAllotmentBlocks');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    tool({
      name: `mcp_${SLUG}_create_allotment_block`,
      audience: 'operator',
      requiredScopes: ['write:allotmentBlock'], // spec: createAllotmentBlock
      description:
        'Create an allotment block — inventory held for a group, event or contract, so it is not sold ' +
        'to anyone else. Get the rate plan from get_rate_plans and the group from list_groups.',
      input: z
        .object({
          allotmentBlockName: z.string().min(1),
          groupCode: z.string().optional().describe('The group this block belongs to.'),
          eventCode: z.string().optional(),
          ratePlanId: z.string().optional(),
          rateType: z.string().optional(),
          allotmentType: z.string().optional(),
          allotmentBlockStatus: z.string().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.post('createAllotmentBlock', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'createAllotmentBlock');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_update_allotment_block`,
      audience: 'operator',
      requiredScopes: ['write:allotmentBlock'], // spec: updateAllotmentBlock
      description:
        'Change an existing allotment block: its name, status, overbooking or auto-release. Get the ' +
        'allotmentBlockCode from list_allotment_blocks.',
      input: z
        .object({
          allotmentBlockCode: z.string().min(1),
          allotmentBlockName: z.string().optional(),
          allotmentBlockStatus: z.string().optional(),
          allotmentType: z.string().optional(),
          allowOverbooking: z.boolean().optional(),
          autoRelease: z.boolean().optional(),
        })
        .strict(),
      handler: async (args, ctx) => {
        // POST — `updateAllotmentBlock` is a POST endpoint (spec). No `put*` prefix to mislead here,
        // but the same rule applies: read the verb, never infer it.
        const res = await client.post('updateAllotmentBlock', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'updateAllotmentBlock');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    definePaginatedList({
      name: `mcp_${SLUG}_list_allotment_block_notes`,
      audience: 'operator',
      requiredScopes: ['read:allotmentBlock'], // spec: listAllotmentBlockNotes
      description:
        'List the notes on an allotment block — what was agreed about that held inventory.',
      input: z.object({ allotmentBlockCode: z.string().min(1) }),
      handler: async (args, ctx) => {
        const res = await client.get('listAllotmentBlockNotes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          allotmentBlockCode: args.allotmentBlockCode,
          pageNumber: args.page,
          pageSize: args.pageSize,
        });
        const u = unwrap(res, 'listAllotmentBlockNotes');
        if (!u.ok) return { ok: false, code: u.code, message: u.message };
        const items = listOf(u, 'listAllotmentBlockNotes');
        if (!Array.isArray(items)) return items;
        return { ok: true, items, totalResults: u.total };
      },
    }),

    tool({
      name: `mcp_${SLUG}_add_allotment_block_note`,
      audience: 'operator',
      /**
       * ⚠️ The spec declares `createAllotmentBlockNotes` — a POST that WRITES — under
       * **read**:allotmentBlock. `write` is declared here anyway, deliberately.
       *
       * We tried to settle it (`probe allotment`) with the one token that could: it carries
       * `read:allotmentBlock` and NOT `write:allotmentBlock`, so success or denial would have been
       * unambiguous. The property has **zero allotment blocks**, so there is nothing to attach a note
       * to and the run is INCONCLUSIVE — and it cannot be broken out of, because creating a block to
       * test with needs the very scope in question.
       *
       * So: same asymmetric bet as `create_reservation`'s `write:guest`. This spec has already been
       * caught omitting a real scope (`read:adjustment` appears in no `security` block yet the scope
       * exists), a write declaring only read is the likelier error, and the extra scope costs nothing
       * — its siblings above already request `write:allotmentBlock`. Drop it only once a run under
       * read alone is OBSERVED to succeed.
       */
      requiredScopes: ['read:allotmentBlock', 'write:allotmentBlock'], // spec says read only — see above
      description:
        'Add a note to an allotment block — something agreed about that held inventory that staff ' +
        'should know.',
      input: z.object({ allotmentBlockCode: z.string().min(1), text: z.string().min(1) }).strict(),
      handler: async (args, ctx) => {
        const res = await client.post('createAllotmentBlockNotes', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          allotmentBlockCode: args.allotmentBlockCode,
          text: args.text,
        });
        const u = unwrap(res, 'createAllotmentBlockNotes');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    // NOT built: `deleteAllotmentBlock`. Deleting held inventory for a group is not a conversational
    // move — it is an operations decision with real money behind it, and it deserves its own call.

    // ── Control plane ────────────────────────────────────────────────────────────────────────────
    //
    // Everything below is `controlPlane: true`: callable by the consumer over the same authenticated
    // transport, WITHDRAWN from tools/list. They are infrastructure the consumer performs on its own
    // behalf (subscribe my receiver, disable my app), never a move an agent makes for a guest.
    //
    // This is the boundary the earlier withdrawal asked for. Those three webhook tools were published
    // as agent surface, and the review that pulled them named the reasons: the `endpointUrl` is a
    // bearer credential (Cloudbeds deliveries carry no signature — cloudbeds-provider/
    // functional-design.md §7), a `list` tool returned it verbatim into agent context, `endpointUrl`
    // accepted any scheme or host so guest-authored text could re-point the property's event stream,
    // and a `delete` tool let the agent unhook the consumer's own receiver. Each of those is a
    // sentence about the AGENT. Taking the agent out of the reach is a stronger answer than a consent
    // gate on an agent tool, so:
    //
    //   - No `list` tool at all. Nothing returns an `endpointUrl` to any caller; `remove` takes the
    //     url the consumer already holds and answers with a count.
    //   - `endpointUrl` must be https (a plaintext event stream carries guest names, emails and stay
    //     dates), and only the consumer can supply one, because only the consumer can call these.
    //   - `requiredScopes: []` on the app-state and webhook tools — the spec declares those methods
    //     `OAuth2: []`, so they change no consent screen. The two email tools below are the
    //     exception: they need `write:communication`, and that scope IS on the consent screen.
    //
    // The two email tools are here for a second reason on top of the first. `postEmailSchedule` makes
    // Cloudbeds send real mail to real guests on a trigger, and neither it nor `postEmailTemplate` can
    // be edited or deleted through the API — probed 2026-08-02: `deleteEmailSchedule`,
    // `putEmailSchedule` and `deleteEmailTemplate` all answer "unknown method". A create with no undo
    // is not a move a model may make from inside a conversation; it is a property configuring itself,
    // once, on purpose.

    tool({
      name: `mcp_${SLUG}_get_app_state`,
      controlPlane: true,
      requiredScopes: [], // spec: getAppState
      description:
        'CONTROL PLANE — read whether this app is still enabled for the property. An error (or a ' +
        'token/permission failure) means the property has disconnected the app on Cloudbeds’ side. ' +
        'This is the poll half of Cloudbeds’ connect/disconnect contract; the push half is the ' +
        '`appstate_changed` webhook.',
      input: z.object({}).strict(),
      handler: async (_args, ctx) => {
        const res = await client.get('getAppState', ctx.request, {
          propertyID: ctx.metadata.propertyID,
        });
        const u = unwrap(res, 'getAppState');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_set_app_state`,
      controlPlane: true,
      requiredScopes: [], // spec: postAppState
      description:
        'CONTROL PLANE — tell Cloudbeds this app is enabled or disabled for the property. Sending ' +
        '`disabled` is what a disconnect performed in OUR UI must do: Cloudbeds then removes the app ' +
        'from the property’s Manage Apps page and terminates every session. ' +
        'ORDER MATTERS: this call is one-way. Once it returns, no further call on this token ' +
        'succeeds, so any other teardown (removing webhook subscriptions) must happen BEFORE it.',
      input: z
        .object({
          appState: z
            .enum(['enabled', 'disabled'])
            .describe('Cloudbeds spells the wire field `app_state`; this is that value.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.post('postAppState', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          app_state: args.appState,
        });
        const u = unwrap(res, 'postAppState');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_ensure_webhook_subscription`,
      controlPlane: true,
      requiredScopes: [], // spec: postWebhook
      description:
        'CONTROL PLANE — subscribe the consumer’s own receiver to a property event. Idempotent: ' +
        'Cloudbeds derives the subscription id from (property, endpointUrl, object, action), so ' +
        're-running with the same four returns the same subscription rather than adding a duplicate. ' +
        'IMPORTANT: Cloudbeds does NOT validate `action` — it accepts an unknown one and creates a ' +
        'subscription that never fires, so a success here does NOT prove the event exists. Only these ' +
        'have been observed to deliver: reservation/created, reservation/status_changed, ' +
        'guest/created, guest/assigned. Anything else must be confirmed by observing a real delivery.',
      input: z
        .object({
          endpointUrl: httpsUrl.describe('Public HTTPS URL that will receive deliveries.'),
          object: z.string().min(1).describe('Event object, e.g. "reservation" or "integration".'),
          action: z
            .string()
            .min(1)
            .describe('Event action, e.g. "status_changed" or "appstate_changed".'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const res = await client.post('postWebhook', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'postWebhook');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_remove_webhook_subscriptions`,
      controlPlane: true,
      requiredScopes: [], // spec: getWebhooks + deleteWebhook
      description:
        'CONTROL PLANE — delete every subscription on this property that points at the given ' +
        'endpoint URL, and answer with how many. Used on disconnect: a subscription left behind ' +
        'outlives the connection and keeps delivering to a receiver that can no longer authenticate ' +
        'it. Takes the url rather than an id because the caller knows its own url, and no id can be ' +
        'learned without listing subscriptions — which would hand the caller everyone else’s.',
      input: z
        .object({
          endpointUrl: httpsUrl.describe('The receiver URL whose subscriptions should be removed.'),
        })
        .strict(),
      handler: async (args, ctx) => {
        const { propertyID } = ctx.metadata;
        const listed = unwrap(
          await client.get('getWebhooks', ctx.request, { propertyID }),
          'getWebhooks',
        );
        if (!listed.ok) return err(listed.code, listed.message);

        const subscriptions = Array.isArray(listed.data)
          ? (listed.data as ReadonlyArray<Record<string, unknown>>)
          : [];
        // **The read shape is not the write shape.** `postWebhook` TAKES `endpointUrl`; `getWebhooks`
        // RETURNS it nested as `subscriptionData.url` — observed 2026-08-05, and reading only the
        // written name matched nothing, so a real disconnect removed 0 of 2 subscriptions and
        // reported success. Same trap as `subscriptionID` vs `id` below, which was already handled.
        //
        // Exact match, never a prefix: the secret lives in the path, and a prefix match on
        // `…/webhooks/cloudbeds/` would delete every OTHER connection's subscription too.
        const urlOf = (s: Record<string, unknown>): unknown =>
          s['endpointUrl'] ??
          (s['subscriptionData'] as Record<string, unknown> | undefined)?.['url'];
        const mine = subscriptions.filter((s) => urlOf(s) === args.endpointUrl);

        let deleted = 0;
        const failures: string[] = [];
        for (const subscription of mine) {
          const id = subscription['subscriptionID'] ?? subscription['id'];
          if (typeof id !== 'string' && typeof id !== 'number') {
            failures.push('a subscription came back with no id');
            continue;
          }
          // DELETE with query-string params — a DELETE body is not parsed (see `client.del`).
          const removed = unwrap(
            await client.del('deleteWebhook', ctx.request, {
              propertyID,
              subscriptionID: String(id),
            }),
            'deleteWebhook',
          );
          if (removed.ok) deleted++;
          else failures.push(removed.message);
        }

        // A partial delete is a failure, not a smaller success: the caller is tearing down and has to
        // know something survived. The count still rides along so it can tell partial from none.
        // Messages never carry the url — it is the delivery credential.
        return failures.length > 0
          ? err(
              ProviderErrorCode.PROVIDER_ERROR,
              `deleted ${deleted} of ${mine.length} subscriptions; ${failures.length} failed (first: ${failures[0]})`,
            )
          : ok({ deleted, matched: mine.length });
      },
    }),

    tool({
      name: `mcp_${SLUG}_create_email_template`,
      controlPlane: true,
      requiredScopes: ['write:communication'], // spec: postEmailTemplate
      description:
        'CONTROL PLANE — create a guest email template on the property (subject and body per ' +
        'language). Creating a template SENDS NOTHING: it is stored until a schedule points at it. ' +
        'Returns `emailTemplateID`, which `schedule_email` needs. ' +
        'ONE WAY: the API has no update and no delete for templates, so a property can only remove ' +
        'one from inside Cloudbeds. Read `list_email_templates` first and do not create a second copy ' +
        'of something that is already there.',
      input: z
        .object({
          name: z
            .string()
            .min(1)
            .describe('How the template is listed in Cloudbeds. Include your app name in it.'),
          from: z.string().email().describe('Sender address the guest sees.'),
          fromName: z
            .string()
            .min(1)
            .optional()
            .describe('Sender display name (defaults to `from`).'),
          subject: languageMap.describe('Subject per language code, e.g. {"en": "…", "es": "…"}.'),
          body: languageMap.describe('Body per language code. Same keys as `subject`.'),
          replyTo: z.string().email().optional().describe('Defaults to `from`.'),
          replyToName: z.string().min(1).optional(),
          cc: z.string().email().optional(),
          bcc: z.string().email().optional(),
          // Cloudbeds' own default. `marketing` subjects the send to the property's GDPR consent
          // rules; getting this wrong is a legal question, not a formatting one, so it is explicit.
          emailType: z.enum(['nonMarketing', 'marketing']).optional(),
          autofillAllLanguages: z
            .boolean()
            .optional()
            .describe("Fill untranslated languages with the property's default language."),
        })
        .strict(),
      handler: async (args, ctx) => {
        // Nested objects reach the wire as PHP-style brackets (`subject[en]=…`) — the shape Cloudbeds
        // documents, and what `formEncode` already produces for every other write in this file.
        const res = await client.post('postEmailTemplate', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          ...args,
        });
        const u = unwrap(res, 'postEmailTemplate');
        // The id rides at the TOP level (`{success, emailTemplateID}`), not inside `data` — so the
        // envelope is returned whole rather than reaching for a field that is not where it looks.
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),

    tool({
      name: `mcp_${SLUG}_schedule_email`,
      controlPlane: true,
      requiredScopes: ['write:communication'], // spec: postEmailSchedule
      description:
        'CONTROL PLANE — make Cloudbeds send an existing template to guests automatically, on a ' +
        'trigger. From the moment this returns, real mail goes to real guests without anyone ' +
        'approving each one: either when a reservation reaches a status, or a number of days before ' +
        'or after an event in the stay. ' +
        'ONE WAY, and this is the one that matters: the API has no update and no delete for ' +
        'schedules. A schedule created by mistake keeps sending until the property removes it inside ' +
        'Cloudbeds. Confirm with `list_email_templates` that an equivalent schedule does not already ' +
        'exist, and only ever create one on a deliberate, explicit instruction from the property.',
      input: z
        .object({
          emailTemplateID: z
            .string()
            .min(1)
            .describe('From `create_email_template` or `list_email_templates`.'),
          scheduleName: z
            .string()
            .min(1)
            .describe(
              'How the schedule is listed in Cloudbeds. Cloudbeds asks that it carry the name of ' +
                'the app that created it, so the property can tell who to ask about it.',
            ),
          // A discriminated union rather than two optional objects: Cloudbeds accepts exactly one
          // trigger, so make "both" and "neither" unrepresentable instead of checking for them.
          // `.strict()` on each member, not only on the outer object: without it zod STRIPS unknown
          // keys, so `{type:'reservation_status', status:'confirmed', days:3}` would quietly become a
          // fire-on-status schedule while the caller believed they had asked for "3 days later". A
          // silently dropped field is a schedule that fires at the wrong moment — and there is no
          // delete to undo it with.
          trigger: z.discriminatedUnion('type', [
            z
              .object({
                type: z.literal('reservation_status'),
                status: z.enum(RESERVATION_STATUSES),
              })
              .strict(),
            z
              .object({
                type: z.literal('reservation_event'),
                event: z.enum([
                  'after_booking',
                  'before_check_in',
                  'after_check_in',
                  'before_check_out',
                  'after_check_out',
                ]),
                days: z
                  .number()
                  .int()
                  .min(0)
                  .max(365)
                  .describe('How many days from the event. 0 = the same day.'),
                time: z
                  .string()
                  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/)
                  .describe("Local time of day, 24h — 'HH:MM' or 'HH:MM:SS'."),
              })
              .strict(),
          ]),
        })
        .strict(),
      handler: async (args, ctx) => {
        const { trigger } = args;
        const schedule =
          trigger.type === 'reservation_status'
            ? { reservationStatusChange: { status: trigger.status } }
            : {
                reservationEvent: {
                  event: trigger.event,
                  days: trigger.days,
                  // Cloudbeds' example carries seconds; accepting 'HH:MM' and padding here is the
                  // adapter's job — the caller should not have to know the vendor's time format.
                  time: trigger.time.length === 5 ? `${trigger.time}:00` : trigger.time,
                },
              };

        const res = await client.post('postEmailSchedule', ctx.request, {
          propertyID: ctx.metadata.propertyID,
          emailTemplateID: args.emailTemplateID,
          scheduleName: args.scheduleName,
          schedule,
        });
        const u = unwrap(res, 'postEmailSchedule');
        return u.ok ? ok(u.data) : err(u.code, u.message);
      },
    }),
  ];
}
