import type { RequestSpec } from '../../core/auth/http-request';
import { ProviderErrorCode } from '../../core/errors';
import type { RequestResult } from '../../core/http';
import { type ToolOutcome, err, ok } from '../../core/tool';
import type { CloudbedsClient } from './client';
import { providerDetail } from './tools';

/**
 * The reservation folio — every transaction of one reservation, read from Cloudbeds' **Accounting
 * API v1.0** (`POST /accounting/v1.0/folios/transactions`) to its last page.
 *
 * The wire (api-contract §1.3), each point observed against a live property: `X-Property-ID` is a
 * header; the reservation is addressed by `sourceIdentifier` (the alphanumeric `reservationID`);
 * `limit` and the cursor — `pageToken` — are body fields (a cursor sent under any other name is
 * silently ignored and returns page 1 again); `includeTotal: true` is what makes the response carry
 * the folio's `totals`. The response is JSON directly, with failures as HTTP statuses.
 *
 * Fidelity over unification (ADR 0009): rows are forwarded verbatim, with two tags added — `group`
 * and `voided`. The tool never sums, re-derives or defaults anything, and never returns
 * `groups.*.totals` (per page, and wrong for the folio). It never returns a partial folio either:
 * every failure is an error result.
 */

/** The `limit` sent on every page (Cloudbeds' own default, sent so a page has a known bound). */
export const FOLIO_PAGE_LIMIT = 100;
/** At most this many pages per read; a token after the last of them is an error, never a truncation. */
export const FOLIO_MAX_PAGES = 50;
/**
 * The whole read's time budget across pages, under the consumer's 20 s MCP client timeout. Not
 * configurable. Racing a page against what is left of it stops the WAIT, not the request: the
 * core's own 15 s abort still ends the request itself.
 */
export const FOLIO_BUDGET_MS = 18_000;

const FOLIO_SEGMENTS = ['accounting', 'v1.0', 'folios', 'transactions'] as const;

export interface IFolioTotals {
  count: number;
  totalDebit: number;
  totalCredit: number;
  currency: string;
  currencyScale: number;
}

export interface IFolioTransaction {
  group: string;
  voided: boolean;
  id?: string | number;
  amount?: number;
  currency?: string;
  currencyScale?: number;
  description?: string | null;
  quantity?: number | null;
  transactionType?: string | null;
  internalTransactionCode?: string | null;
  internalCodeGroup?: string | null;
  customTransactionCode?: string | null;
  generalLedgerCustomCode?: string | null;
  transactionDatetime?: string | null;
  transactionDatetimePropertyTime?: string | null;
  serviceDate?: string | null;
  sourceId?: number | null;
  sourceIdentifier?: string | null;
  sourceKind?: string | null;
  folioId?: string | number | null;
  posted?: boolean | null;
  state?: 'VOIDED' | string | null;
  readOnly?: boolean | null;
  checkinDate?: string | null;
  checkoutDate?: string | null;
  reservationStatus?: string | null;
  paymentDetails?: unknown;
  allocatedPayments?: unknown;
  routingContext?: unknown;
  locked?: boolean | null;
  lockedByFiscalDocuments?: boolean | null;
  parentId?: string | number | null;
  rootId?: string | number | null;
  originId?: string | number | null;
  [field: string]: unknown;
}

export interface IReservationFolio {
  reservationID: string;
  transactions: IFolioTransaction[];
  totals: IFolioTotals;
  foreignCurrencyTotals: unknown | null;
  pagesRead: number;
}

export interface ReadFolioOptions {
  /**
   * The `limit` sent per page (default `FOLIO_PAGE_LIMIT`). A parameter of `readFolio` ONLY — never
   * in the tool's input schema, an env var or config; the tool never passes it, so it always sends
   * 100. It exists so a live QA can run this same code multi-page on a short folio (IQ-7).
   */
  readonly pageLimit?: number;
}

type AuthedRequest = (spec: RequestSpec) => Promise<RequestResult>;

type ParsedPage =
  | {
      ok: true;
      rows: IFolioTransaction[];
      totals: IFolioTotals;
      foreignCurrencyTotals: unknown;
      nextPageToken: string | null;
    }
  | { ok: false; missing: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Strict on what the tool returns or relies on (IQ-5); row contents are never validated. Only an
 * absent or `null` `nextPageToken` ends paging — an empty or non-string one is an unexpected page,
 * never "the last" (IQ-6): reading it as the end could truncate a folio.
 */
function parseFolioPage(data: unknown): ParsedPage {
  if (!isPlainObject(data)) return { ok: false, missing: 'the body is not an object' };
  const { groups, totals, nextPageToken } = data;
  if (!isPlainObject(groups)) return { ok: false, missing: 'groups is not an object' };

  const rows: IFolioTransaction[] = [];
  for (const [name, group] of Object.entries(groups)) {
    if (!isPlainObject(group) || !Array.isArray(group.transactions)) {
      return { ok: false, missing: `groups.${name}.transactions is not an array` };
    }
    for (const row of group.transactions) {
      if (!isPlainObject(row))
        return { ok: false, missing: `groups.${name} holds a row that is not an object` };
      rows.push({ ...row, group: name, voided: row.state === 'VOIDED' });
    }
  }

  if (!isPlainObject(totals)) return { ok: false, missing: 'totals is not an object' };
  for (const key of ['count', 'totalDebit', 'totalCredit', 'currencyScale'] as const) {
    if (typeof totals[key] !== 'number')
      return { ok: false, missing: `totals.${key} is not a number` };
  }
  if (typeof totals.currency !== 'string')
    return { ok: false, missing: 'totals.currency is not a string' };

  if (nextPageToken !== undefined && nextPageToken !== null) {
    if (typeof nextPageToken !== 'string' || nextPageToken === '') {
      return { ok: false, missing: 'nextPageToken is not a non-empty string' };
    }
  }

  return {
    ok: true,
    rows,
    totals: {
      count: totals.count as number,
      totalDebit: totals.totalDebit as number,
      totalCredit: totals.totalCredit as number,
      currency: totals.currency,
      currencyScale: totals.currencyScale as number,
    },
    foreignCurrencyTotals: data.foreignCurrencyTotals ?? null,
    nextPageToken: (nextPageToken as string | null | undefined) ?? null,
  };
}

const SCOPE_DENIED_MESSAGE =
  'This connection cannot read the folio (Cloudbeds answered 403): the credential lacks the payments and accounting permission (read:payment), or does not belong to this property.';

/**
 * A 403 on THIS endpoint means one permission is missing (the same credential reads reservations,
 * guests and rates), so it is `PROVIDER_SCOPE_DENIED` — decided by the status alone, never by the
 * body (whose text for a missing scope has not been observed). The core's generic 403 →
 * `AUTH_EXPIRED` mapping is untouched: every other tool keeps it.
 */
function classifyFolioFailure(res: Extract<RequestResult, { ok: false }>): ToolOutcome {
  const detail = providerDetail(res.body);
  if (res.status === 403) {
    return err(
      ProviderErrorCode.SCOPE_DENIED,
      detail ? `${SCOPE_DENIED_MESSAGE} ${detail}` : SCOPE_DENIED_MESSAGE,
    );
  }
  return err(
    res.errorCode,
    `Cloudbeds folio failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`,
  );
}

const BUDGET_SPENT = err(
  ProviderErrorCode.PROVIDER_UNAVAILABLE,
  `Cloudbeds folio did not finish within ${FOLIO_BUDGET_MS / 1000} s; not read`,
);

const TIMED_OUT = Symbol('folio-budget-spent');

/** Race one page against what is left of the budget; the timer is always cleared. */
async function withinBudget(
  page: Promise<RequestResult>,
  remainingMs: number,
): Promise<RequestResult | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), remainingMs);
  });
  try {
    return await Promise.race([page, budget]);
  } finally {
    clearTimeout(timer);
  }
}

/** Read the whole folio of one reservation. Never throws; never returns partial data. */
export async function readFolio(
  client: CloudbedsClient,
  request: AuthedRequest,
  propertyID: string,
  reservationID: string,
  opts: ReadFolioOptions = {},
): Promise<ToolOutcome> {
  const limit = opts.pageLimit ?? FOLIO_PAGE_LIMIT;
  const startedAt = Date.now();
  const rows: IFolioTransaction[] = [];
  let pageToken: string | null = null;

  for (let page = 1; page <= FOLIO_MAX_PAGES; page++) {
    const remaining = FOLIO_BUDGET_MS - (Date.now() - startedAt);
    if (remaining <= 0) return BUDGET_SPENT;

    const body: Record<string, unknown> = {
      sourceIdentifier: reservationID,
      sourceKind: 'RESERVATION',
      includeTotal: true,
      limit,
      ...(pageToken === null ? {} : { pageToken }),
    };

    let res: RequestResult | typeof TIMED_OUT;
    try {
      res = await withinBudget(
        client.postV2([...FOLIO_SEGMENTS], request, body, { 'X-Property-ID': propertyID }),
        remaining,
      );
    } catch {
      return err(ProviderErrorCode.PROVIDER_UNAVAILABLE, 'Cloudbeds folio failed (network error)');
    }
    if (res === TIMED_OUT || Date.now() - startedAt >= FOLIO_BUDGET_MS) return BUDGET_SPENT;
    if (!res.ok) return classifyFolioFailure(res);

    const parsed = parseFolioPage(res.data);
    if (!parsed.ok) {
      return err(
        ProviderErrorCode.PROVIDER_ERROR,
        `Cloudbeds folio returned an unexpected page (page ${page}): ${parsed.missing}`,
      );
    }
    rows.push(...parsed.rows);

    if (parsed.nextPageToken === null) {
      return ok({
        reservationID,
        transactions: rows,
        totals: parsed.totals,
        foreignCurrencyTotals: parsed.foreignCurrencyTotals,
        pagesRead: page,
      } satisfies IReservationFolio);
    }
    if (parsed.nextPageToken === pageToken) {
      return err(
        ProviderErrorCode.PROVIDER_ERROR,
        'Cloudbeds folio returned the same page token twice; not read',
      );
    }
    pageToken = parsed.nextPageToken;
  }

  return err(
    ProviderErrorCode.PROVIDER_ERROR,
    `Cloudbeds folio exceeds ${FOLIO_MAX_PAGES} pages; not read`,
  );
}
