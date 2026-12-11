# Cloudbeds reservation folio — API Contract (provider delta)

> Last modified: 2026-12-11
> Consumer: matesjara/xcale-backend#2900 (reservation invoicing), its feature design
> `xcale-backend/docs/design/reservation-invoicing/feature-design.md` (AD-10, AD-11)
> CTO decisions: [2026-12-10](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7582723160),
> [2026-12-11](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7610912750)
> Evidence: spikes [2026-12-10](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7582679011),
> [2026-12-11](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7610879046)
> Status: contract — not built

The Cloudbeds provider gains one read tool, `mcp_cloudbeds_get_reservation_folio`: every transaction of one
reservation's folio, read from Cloudbeds' Accounting API v1.0 to its last page, with the folio's own totals. It also
publishes, in two existing tools' descriptions, what the rows say about when a reservation last changed
(`dateModified`, `dateModifiedUTC`). The change is additive (ADR 0001): no input is renamed, removed or narrowed.

What is **not** in this contract, because it is already on `dev`: `list_reservations`' `checkOutFrom/To`
(#247, `94ef608`) and `resultsFrom/To` / `modifiedFrom/To` (#243,
`docs/design/cloudbeds-reservation-date-filters/api-contract.md`). They are used as they are.

## 0. Implementation status

| Piece                                                                                     | Status      |
| :---------------------------------------------------------------------------------------- | :---------- |
| `mcp_cloudbeds_get_reservation_folio` (tool, client POST to the Accounting host)          | not built   |
| Descriptions of `list_reservations` and `get_reservation_rate_details` (§2)               | not built   |
| Manifest: `schemaVersion` and `providerVersion` move (§4)                                 | not built   |
| Error code `PROVIDER_SCOPE_DENIED` in the closed set (§1.6)                               | not built   |
| ADR (unnumbered): the closed error set gains `PROVIDER_SCOPE_DENIED` (ADR 0007, additive) | not written |

## 1. `mcp_cloudbeds_get_reservation_folio`

### 1.1 Tool

| Field            | Value                                                                                                                                                                                      |
| :--------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name             | `mcp_cloudbeds_get_reservation_folio`                                                                                                                                                      |
| `requiredScopes` | `['read:payment']` — already in `REGISTERED_SCOPES` (`src/providers/cloudbeds/auth.ts:84`); the registered list does not change                                                            |
| `audience`       | `operator` — it reads a guest's charges and payments                                                                                                                                       |
| `identityPolicy` | `{ mode: 'subject-bound', identityFields: [], recordOwnershipField: 'reservationID', recordOwnershipKind: 'cloudbeds:reservation', recordAction: 'read' }` — the same as `get_reservation` |
| `readOnly`       | yes. The one HTTP call it makes is a `POST`, which only carries the search filter; it writes nothing                                                                                       |

**Description (published, written for an agent):**

> Get every transaction on one reservation's folio — room nights, taxes, add-ons, products, payments, and voids — with
> the folio's totals, read from Cloudbeds' accounting ledger. Use it to see what a stay was charged and paid, line by
> line. Charges are positive amounts and payments negative. A voided charge or payment appears as two rows marked
> `voided` (the original and its reversal) that cancel out; the totals already leave them out. `totals` is the whole
> folio. Pass the reservationID that list_reservations or get_reservation returns. Each row comes as Cloudbeds sends
> it.

### 1.2 Input

```ts
// zod is the source of truth; tools/list's JSON Schema is generated from it.
const input = z
  .object({
    // The alphanumeric reservationID that getReservations / getReservation return (e.g. "4Q7K2M9XTA").
    // NOT the numeric sourceId Cloudbeds puts on each folio row.
    // Validation: non-empty string, trimmed.
    reservationID: z.string().trim().min(1),
  })
  .strict();
```

No other input. The tool always reads the whole folio; paging is internal (§1.3).

### 1.3 Wire

One call per page to the Accounting API, until the last page:

|                  |                                                                                                                                                               |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Method · URL     | `POST https://api.cloudbeds.com/accounting/v1.0/folios/transactions`                                                                                          |
| Headers          | `Authorization: Bearer <credential>` (as every Cloudbeds call) · **`X-Property-ID: <propertyID>`** from the call's context · `content-type: application/json` |
| Body, first page | `{ "sourceIdentifier": "<reservationID>", "sourceKind": "RESERVATION", "includeTotal": true, "limit": 100 }`                                                  |
| Body, next pages | the same, plus `"pageToken": "<the previous response's nextPageToken>"`                                                                                       |
| Last page        | the response has no `nextPageToken`, or it is `null`                                                                                                          |

- **`X-Property-ID` is a header**, not v1.3's `propertyID` query parameter. Cloudbeds refuses a call without it
  (`400 "Missing X-PROPERTY-ID header"`) and answers `403 ACCESS_DENIED` when it names a property that is not the
  credential's. The tool always sends the property of its context, so neither should happen.
- **The reservation is addressed by `sourceIdentifier`** (the alphanumeric `reservationID`). The numeric `sourceId`
  is never sent: a string there is a `400`, and the tool does not have the number.
- **The cursor goes back as `pageToken` in the body.** Sending it as `nextPageToken`, `cursor` or `page_token` is
  silently ignored by Cloudbeds and returns page 1 again — an endless loop of the same rows. `limit` is a body field;
  `pageSize`, `size` and `maxResults` are ignored.
- **`limit: 100`** is Cloudbeds' default page size, sent explicitly so a page has a known bound. An unlimited call
  returned a 19-row folio whole, with no token. Correctness does not rest on the size: if Cloudbeds clamped `limit`
  lower without saying so, paging would still reach the end. The build's QA run on live data reads with `limit: 100`
  a folio of more than 100 rows if one exists, or else a multi-page read, and records what it saw.
- **`includeTotal: true`** is what makes the response carry `totals`; without it `totals` is `null`.
- `includeVoided` is not sent: voided rows are returned without it (observed), and the tool needs them.
- **Page cap:** at most **50 pages** (5,000 rows at 100 per page) per call. A folio that still has a `nextPageToken`
  after page 50 is an error (§1.6), never a truncated folio. The observed folios run 1 to 19 rows.
- The client gets a JSON `POST` to the Accounting host, beside its existing `getV2` / `postPayments`
  (`src/providers/cloudbeds/client.ts`). The response is JSON directly — **no** v1.3 `{success, data}` envelope —
  and a failure is an HTTP status.

### 1.4 What Cloudbeds returns, and what the tool keeps

Observed response of one page:

```ts
// Cloudbeds' page — not the tool's output.
interface ICloudbedsFolioPage {
  groups: Record<
    string,
    { transactions: ICloudbedsFolioRow[]; totals: unknown /* per PAGE — never used */ }
  >;
  nextPageToken?: string | null;
  totals: {
    count: number;
    totalDebit: number;
    totalCredit: number;
    currency: string;
    currencyScale: number;
  } | null;
  foreignCurrencyTotals: unknown | null; // null on every folio seen
}
```

- **The top-level `totals` is the whole folio, on every page** (a 19-row folio read in pages of 4 carried `count: 19`
  on each). The tool takes it from the **last** page read.
- **`groups.<name>.totals` is per page** and was seen to be wrong for the folio (one page showed `totalDebit
-140000`). The tool **never** returns it.
- Rows are concatenated across every page and every group, in the order received, each tagged with the group it came
  under.

**Each row is forwarded verbatim** — every field Cloudbeds sends, including its guest, user (staff) and room fields
and any field it adds later — with two tags added: `group` and `voided` (§1.5). Nothing is renamed, defaulted or
dropped from a row; the only thing the tool leaves out of the response is `groups.*.totals`, because it is per page and
wrong for the folio. This is the provider's convention for reads (fidelity over unification, ADR 0009). Who may see a
guest's data is the consumer's to decide, through the tool's `identityPolicy` and `audience`; a consumer that keeps
guest data out of something it builds from the folio does so on its side.

### 1.5 Output

```ts
export interface IReservationFolio {
  reservationID: string; // as given in the input
  transactions: IFolioTransaction[]; // every row of every page and group, VOIDED included
  totals: IFolioTotals; // the folio's top-level totals, from the last page read
  foreignCurrencyTotals: unknown | null; // verbatim; null on every folio observed
  pagesRead: number; // ≥ 1
}

export interface IFolioTotals {
  count: number; // rows Cloudbeds counts in the folio, VOIDED rows included
  totalDebit: number; // sum of positive amounts, VOIDED rows excluded
  totalCredit: number; // absolute sum of negative amounts, VOIDED rows excluded
  currency: string; // ISO 4217, e.g. "COP"
  currencyScale: number; // decimal places of the currency
}

export interface IFolioTransaction {
  group: string; // the `groups.<name>` key the row came under; "default" on every folio observed
  voided: boolean; // true exactly when state === "VOIDED"
  // ── Cloudbeds' fields, verbatim. The ones below were observed and are typed as seen; a field Cloudbeds
  //    omits on a row is absent, not null. ──
  id?: string | number;
  amount?: number; // charge > 0, payment < 0
  currency?: string;
  currencyScale?: number;
  description?: string | null;
  quantity?: number | null;
  transactionType?: string | null; // e.g. "payment" for a payment row; other values verbatim
  internalTransactionCode?: string | null;
  internalCodeGroup?: string | null; // e.g. "PAYMENT"
  customTransactionCode?: string | null;
  generalLedgerCustomCode?: string | null;
  transactionDatetime?: string | null; // ISO 8601, as Cloudbeds sends it
  transactionDatetimePropertyTime?: string | null; // ISO 8601 with the property's offset (e.g. "-05:00")
  serviceDate?: string | null; // YYYY-MM-DD, property calendar
  sourceId?: number | null; // Cloudbeds' numeric reservation id
  sourceIdentifier?: string | null; // the alphanumeric reservationID
  sourceKind?: string | null; // "RESERVATION"
  folioId?: string | number | null;
  posted?: boolean | null; // false only seen on stays not yet checked out (future nights)
  state?: 'VOIDED' | string | null; // null or "VOIDED" on every row observed; any other value verbatim
  readOnly?: boolean | null;
  checkinDate?: string | null; // YYYY-MM-DD
  checkoutDate?: string | null; // YYYY-MM-DD — the reservation's CURRENT end date, not when the guest left
  reservationStatus?: string | null;
  paymentDetails?: unknown; // verbatim
  allocatedPayments?: unknown; // verbatim
  routingContext?: unknown; // null on every row observed
  locked?: boolean | null;
  lockedByFiscalDocuments?: boolean | null;
  parentId?: string | number | null; // links a tax row to its charge
  rootId?: string | number | null;
  originId?: string | number | null; // the source object's id — NOT a link to a voided row
  // Every other field Cloudbeds sends on the row (its guest, user and room fields among them, whose names the
  // spikes did not record), verbatim. A consumer reads the typed fields above and does not depend on these.
  [field: string]: unknown;
}
```

`state`, `transactionType` and `internalCodeGroup` are open strings: the tool lists what was observed and returns any
other value as it comes, for the consumer to judge.

### 1.6 Errors

The typed tool result (ADR 0007). Every failure is an error result; **the tool never returns a partial folio**.

| Case                                                                     | Code                        | Message (fact for the caller)                                                                                                                                                                                             |
| :----------------------------------------------------------------------- | :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reservationID` missing or empty                                         | `PROVIDER_INVALID_INPUT`    | the zod message                                                                                                                                                                                                           |
| HTTP 401                                                                 | `PROVIDER_AUTH_EXPIRED`     | `Cloudbeds folio failed (HTTP 401)` — a dead credential, as every tool                                                                                                                                                    |
| HTTP 403                                                                 | **`PROVIDER_SCOPE_DENIED`** | `This connection cannot read the folio (Cloudbeds answered 403): the credential lacks the payments and accounting permission (read:payment), or does not belong to this property.` plus Cloudbeds' detail when it has one |
| HTTP 400                                                                 | `PROVIDER_INVALID_INPUT`    | Cloudbeds' own message (e.g. a `sourceIdentifier` it cannot parse), as the core maps a 400 (`src/core/http.ts`)                                                                                                           |
| HTTP 429                                                                 | `PROVIDER_RATE_LIMITED`     | as the core maps it                                                                                                                                                                                                       |
| HTTP 5xx, network, timeout                                               | `PROVIDER_UNAVAILABLE`      | as the core maps it                                                                                                                                                                                                       |
| A 200 page that is not the shape of §1.4 (no `groups`, or `totals` null) | `PROVIDER_ERROR`            | `Cloudbeds folio returned an unexpected page (page N): <what was missing>`                                                                                                                                                |
| A `nextPageToken` still present after page 50                            | `PROVIDER_ERROR`            | `Cloudbeds folio exceeds 50 pages; not read`                                                                                                                                                                              |
| A `nextPageToken` equal to the one just sent                             | `PROVIDER_ERROR`            | `Cloudbeds folio returned the same page token twice; not read`                                                                                                                                                            |

**Why a 403 is not `AUTH_EXPIRED` here.** The core maps every 403 to `AUTH_EXPIRED`, which flips the connection to
expired and asks the hotel to reconnect (`core/http.ts`). On this endpoint a 403 means this one permission is missing:
the same credential reads reservations, guests and rates. Reconnecting the same way does not grant it — the hotel has
to tick payments when it mints its key (or re-consent, on OAuth). So the folio's 403 is a fact about this tool, as the
partner-only refusal already is (`classifyTransportFailure`, `tools.ts`). A credential that is truly revoked fails
every other tool with `AUTH_EXPIRED`, and the consumer's sweep calls `list_reservations` before the folio.

**`PROVIDER_SCOPE_DENIED` — a new code in the closed set** (`src/core/errors.ts`, `CONTEXT.md`), added additively
(ADR 0007): _the credential is valid, but lacks the permission this tool needs; reconnecting the same way does not
grant it — whoever owns the credential has to grant that permission._ No code in the set says this today:
`PROVIDER_AUTH_EXPIRED` asks for a reconnect and `PROVIDER_ERROR` says nothing a caller can act on. It is provider
knowledge with no consumer concept in it, so any provider can return it for the same fact. **A consumer reads the code,
never the message text**: the message is for a person and may change. A consumer that does not know the code yet
treats it as any unknown failure (the typed result's code is a string), so adding it breaks nobody. This change
reaches `src/core`, so its build escalates to a person under the repo's pipeline rules (ADR 0017).

**The page cap** (`PROVIDER_ERROR`, `Cloudbeds folio exceeds 50 pages; not read`) means the folio was not read, so a
consumer treats it as unknown: it never truncates the folio and never acts on part of it. Every non-`ok` result of this
tool means the same — no folio — so a consumer needs no code other than `PROVIDER_SCOPE_DENIED` to tell the cases it
must act on apart.

**What is not an error.** A folio with VOIDED rows, `totalCredit > totalDebit` (an overpayment), a currency the
consumer does not expect, a non-null `foreignCurrencyTotals`, more than one group or `folioId`, a non-null
`routingContext`, a `state` other than `null`/`VOIDED`, or rows whose sum differs from `totals`: all are returned as
they are. Judging them is the consumer's (§3).

### 1.7 Mock data

**Success — one checked-out stay, a voided add-on, two pages.** Two Cloudbeds calls (`limit` shown at 3 for brevity;
the tool sends 100):

```json
{
  "ok": true,
  "data": {
    "reservationID": "4Q7K2M9XTA",
    "transactions": [
      {
        "group": "default",
        "voided": false,
        "id": "9001",
        "amount": 350000,
        "currency": "COP",
        "currencyScale": 2,
        "description": "Room rate",
        "quantity": 1,
        "transactionType": "rate",
        "internalTransactionCode": "1000",
        "internalCodeGroup": "ROOM_REVENUE",
        "customTransactionCode": null,
        "generalLedgerCustomCode": null,
        "transactionDatetime": "2026-12-05T07:02:11Z",
        "transactionDatetimePropertyTime": "2026-12-05T02:02:11-05:00",
        "serviceDate": "2026-12-04",
        "sourceId": 118822331,
        "sourceIdentifier": "4Q7K2M9XTA",
        "sourceKind": "RESERVATION",
        "folioId": "55001",
        "posted": true,
        "state": null,
        "readOnly": false,
        "checkinDate": "2026-12-04",
        "checkoutDate": "2026-12-06",
        "reservationStatus": "checked_out",
        "paymentDetails": null,
        "allocatedPayments": null,
        "routingContext": null,
        "locked": false,
        "lockedByFiscalDocuments": false,
        "parentId": null,
        "rootId": "9001",
        "originId": "7711"
      },
      {
        "group": "default",
        "voided": false,
        "id": "9002",
        "amount": 350000,
        "currency": "COP",
        "currencyScale": 2,
        "description": "Room rate",
        "quantity": 1,
        "transactionType": "rate",
        "internalTransactionCode": "1000",
        "internalCodeGroup": "ROOM_REVENUE",
        "customTransactionCode": null,
        "generalLedgerCustomCode": null,
        "transactionDatetime": "2026-12-06T07:01:40Z",
        "transactionDatetimePropertyTime": "2026-12-06T02:01:40-05:00",
        "serviceDate": "2026-12-05",
        "sourceId": 118822331,
        "sourceIdentifier": "4Q7K2M9XTA",
        "sourceKind": "RESERVATION",
        "folioId": "55001",
        "posted": true,
        "state": null,
        "readOnly": false,
        "checkinDate": "2026-12-04",
        "checkoutDate": "2026-12-06",
        "reservationStatus": "checked_out",
        "paymentDetails": null,
        "allocatedPayments": null,
        "routingContext": null,
        "locked": false,
        "lockedByFiscalDocuments": false,
        "parentId": null,
        "rootId": "9002",
        "originId": "7712"
      },
      {
        "group": "default",
        "voided": true,
        "id": "9003",
        "amount": 40000,
        "currency": "COP",
        "currencyScale": 2,
        "description": "Breakfast",
        "quantity": 1,
        "transactionType": "addon",
        "internalTransactionCode": "3000",
        "internalCodeGroup": "ADDON",
        "customTransactionCode": null,
        "generalLedgerCustomCode": null,
        "transactionDatetime": "2026-12-05T13:10:00Z",
        "transactionDatetimePropertyTime": "2026-12-05T08:10:00-05:00",
        "serviceDate": "2026-12-05",
        "sourceId": 118822331,
        "sourceIdentifier": "4Q7K2M9XTA",
        "sourceKind": "RESERVATION",
        "folioId": "55001",
        "posted": true,
        "state": "VOIDED",
        "readOnly": false,
        "checkinDate": "2026-12-04",
        "checkoutDate": "2026-12-06",
        "reservationStatus": "checked_out",
        "paymentDetails": null,
        "allocatedPayments": null,
        "routingContext": null,
        "locked": false,
        "lockedByFiscalDocuments": false,
        "parentId": null,
        "rootId": "9003",
        "originId": "8810"
      },
      {
        "group": "default",
        "voided": true,
        "id": "9004",
        "amount": -40000,
        "currency": "COP",
        "currencyScale": 2,
        "description": "Breakfast",
        "quantity": 1,
        "transactionType": "addon",
        "internalTransactionCode": "3000",
        "internalCodeGroup": "ADDON",
        "customTransactionCode": null,
        "generalLedgerCustomCode": null,
        "transactionDatetime": "2026-12-05T15:30:00Z",
        "transactionDatetimePropertyTime": "2026-12-05T10:30:00-05:00",
        "serviceDate": "2026-12-05",
        "sourceId": 118822331,
        "sourceIdentifier": "4Q7K2M9XTA",
        "sourceKind": "RESERVATION",
        "folioId": "55001",
        "posted": true,
        "state": "VOIDED",
        "readOnly": false,
        "checkinDate": "2026-12-04",
        "checkoutDate": "2026-12-06",
        "reservationStatus": "checked_out",
        "paymentDetails": null,
        "allocatedPayments": null,
        "routingContext": null,
        "locked": false,
        "lockedByFiscalDocuments": false,
        "parentId": null,
        "rootId": "9004",
        "originId": "8810"
      },
      {
        "group": "default",
        "voided": false,
        "id": "9005",
        "amount": -700000,
        "currency": "COP",
        "currencyScale": 2,
        "description": "Card payment",
        "quantity": 1,
        "transactionType": "payment",
        "internalTransactionCode": "9000",
        "internalCodeGroup": "PAYMENT",
        "customTransactionCode": null,
        "generalLedgerCustomCode": null,
        "transactionDatetime": "2026-12-06T16:20:05Z",
        "transactionDatetimePropertyTime": "2026-12-06T11:20:05-05:00",
        "serviceDate": "2026-12-06",
        "sourceId": 118822331,
        "sourceIdentifier": "4Q7K2M9XTA",
        "sourceKind": "RESERVATION",
        "folioId": "55001",
        "posted": true,
        "state": null,
        "readOnly": true,
        "checkinDate": "2026-12-04",
        "checkoutDate": "2026-12-06",
        "reservationStatus": "checked_out",
        "paymentDetails": { "method": "visa" },
        "allocatedPayments": null,
        "routingContext": null,
        "locked": false,
        "lockedByFiscalDocuments": false,
        "parentId": null,
        "rootId": "9005",
        "originId": "6630"
      }
    ],
    "totals": {
      "count": 5,
      "totalDebit": 700000,
      "totalCredit": 700000,
      "currency": "COP",
      "currencyScale": 2
    },
    "foreignCurrencyTotals": null,
    "pagesRead": 2
  }
}
```

The non-voided positive amounts sum to `totalDebit` (700000) and the non-voided negative ones to `totalCredit`; the two
VOIDED rows (`9003`, `9004`) net to zero and are outside both.

**Invalid input:**

```json
{
  "ok": false,
  "code": "PROVIDER_INVALID_INPUT",
  "message": "reservationID: String must contain at least 1 character(s)"
}
```

**The credential cannot read the folio (403):**

```json
{
  "ok": false,
  "code": "PROVIDER_SCOPE_DENIED",
  "message": "This connection cannot read the folio (Cloudbeds answered 403): the credential lacks the payments and accounting permission (read:payment), or does not belong to this property. ACCESS_DENIED"
}
```

**A folio that does not end:**

```json
{ "ok": false, "code": "PROVIDER_ERROR", "message": "Cloudbeds folio exceeds 50 pages; not read" }
```

### 1.8 Isolation

The call carries only the credential the consumer handed it for this request and the `propertyID` of its context, in
`X-Property-ID`; token custody stays in xcale-backend (ADR 0003, 0010). Cloudbeds checks the header against the
credential's property (403 otherwise), and the tool never takes a property id as input. A test asserts the
credential, the header and the body of every outgoing page.

## 2. When a reservation last changed — `dateModified` and `dateModifiedUTC`

No input changes; the two tools that list reservation rows say what those rows carry, in their published
descriptions, so a caller knows which one gives an absolute time.

| Tool                                         | Cloudbeds endpoint               | `dateModified`                                        | `dateModifiedUTC`                          |
| :------------------------------------------- | :------------------------------- | :---------------------------------------------------- | :----------------------------------------- |
| `mcp_cloudbeds_list_reservations`            | `getReservations`                | yes — naive `YYYY-MM-DD HH:MM:SS`, **property-local** | **no** — not on this endpoint              |
| `mcp_cloudbeds_get_reservation_rate_details` | `getReservationsWithRateDetails` | yes — the same property-local text                    | **yes** — naive `YYYY-MM-DD HH:MM:SS`, UTC |

- **Zone, observed:** on `getReservationsWithRateDetails`, `dateModified` minus `dateModifiedUTC` is exactly the
  property's offset (−5 h on 436 of 436 rows at a Colombian property), and `list_reservations`' `modifiedFrom/To`
  filter matches the property-local `dateModified`, not the UTC value. This settles the zone that
  `cloudbeds-reservation-date-filters/api-contract.md` §1.3 left unobserved; the filters themselves do not change.
- **A checkout sets `dateModified`:** on 2,414 of 2,414 checked-out reservations its local date is on or after the
  reservation's `endDate` (2,253 on the very day). **Any later edit moves it too**, so it is the last change, not the
  checkout.
- **`getReservationsWithRateDetails` ignores `status`.** Asked for `status=checked_out` over a modification window it
  returned every status. `get_reservation_rate_details` filters by `reservationID`, so this only matters to a caller
  that lists over that endpoint by other means: it filters on `status` itself. `list_reservations`' `status` filter
  works.

Description lines to add:

- `list_reservations`: _"Each row's dateModified is the property's local time of its last change (a checkout normally
  sets it, and so does any later edit). This list carries no dateModifiedUTC; get_reservation_rate_details returns it for one
  reservation."_
- `get_reservation_rate_details`: _"The row carries dateModified (property-local) and dateModifiedUTC (the same moment
  in UTC)."_

**How a consumer gets `dateModifiedUTC` for a list row:** one `get_reservation_rate_details` call for that
reservation. A consumer that needs it at a particular moment (for example, the first time it sees a reservation as
`checked_out`) makes that one call then and keeps the value; the cost is one call per reservation it reads this way.

## 3. Consumer notes

What a consumer must know to use the folio correctly. The consumer's own design is
`xcale-backend/docs/design/reservation-invoicing/feature-design.md` (AD-10, AD-11).

- **The folio's figure is `totals.totalDebit`**, with `totalCredit`, `currency` and `currencyScale` beside it. There is
  no `grandTotal`.
- **Reconciling the rows to the totals** (Cloudbeds' rule, observed on 165 of 165 checked-out folios): excluding rows
  whose `voided` is true, the positive `amount`s over every page and group sum to `totalDebit`, and the absolute sum of
  the negative ones to `totalCredit`. Without the VOIDED exclusion, 4 of 140 differed. `totals.count` counts every row
  returned, VOIDED included (140 of 140).
- **`totalDebit` against v1.3:** equal to `get_reservation`'s `total` on 170 of 170 stays read (extras, taxes, voids
  and overpayments included), and `totalCredit` to its `balanceDetailed.paid`.
- **A void is two VOIDED rows** — the original and an opposite-signed reversal posted later, same `serviceDate` — for
  charges (with their tax rows) and for payments.
- **`posted: false`** was seen only on stays not yet checked out (future nights awaiting the night audit), and
  `totalDebit` includes those rows. On 165 checked-out folios there were none.
- **What one property could not show:** a second group or `folioId`, a non-null `routingContext` (charges routed to a
  master or company folio), a non-null `foreignCurrencyTotals`, a currency other than the property's. The tool returns
  them as they come; a consumer that cannot handle one should treat it as unknown.
- **An overpayment is data:** `totalCredit > totalDebit` happened on checked-out stays (rounding cents, and real
  overpayments).
- **`checkoutDate` on a row is the reservation's current end date**, not the moment the guest left. No field Cloudbeds
  exposes carries that moment; the closest is `dateModifiedUTC` (§2), which a later edit also moves.
- **Cost:** one Cloudbeds call per 100 rows; a stay rarely passes one page.

## 4. Compatibility

Additive only (ADR 0001, ADR 0007): a new tool, two longer descriptions and one new error code. `tools/list` changes,
so the manifest's `schemaVersion` moves to the build date and `providerVersion` steps from `0.16.5`. The consumer
keys its `tools/list` cache on `schemaVersion`, so the new value must differ from the one on `dev`: if the build lands
on the date already there (`2026-12-11` today), it takes that date with a same-day suffix, `2026-12-11.2` (the field is
a free string; a later same-day bump goes to `.3`). `read:payment` is already
registered and already required by `get_payment_options`, so the OAuth authorize URL, the App Details registration
and existing connections do not move. To reverse before a consumer reads it: remove the tool, the two lines and the
code.

## 5. Out of scope

- When to read a folio, what to do with it, and the checks a consumer runs on it (xcale-backend, AD-10 and AD-11).
- Writing to the folio (`post_adjustment` stays unbuilt) and Cloudbeds' Fiscal Documents API.
- The other source kinds the endpoint accepts (`HOUSE_ACCOUNT`, `GROUP_PROFILE`, `ACCOUNTS_RECEIVABLE_LEDGER`) and its
  other filters (`folioId`, dates, `groupBy`, `sort`).

## 6. Evidence

Observed 2026-12-10 and 2026-12-11, read-only, with one Colombian property's stored `cbat_` key (`authMethod:
api_key`), decrypted in memory and never printed; no guest data kept. The full records are the two spikes linked at the
top.

| Check                                                                                                       | Result                                                                                                                          |
| :---------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| `cbat_` key on the Accounting API v1.0 (`/internal-transaction-codes`, `/settings`, `/folios/transactions`) | 200                                                                                                                             |
| `X-Property-ID` missing / another property / non-numeric                                                    | 400 `Missing X-PROPERTY-ID header` / 403 `ACCESS_DENIED` / 403 `ACCESS_DENIED`                                                  |
| `sourceIdentifier` = alphanumeric `reservationID`; `sourceId` as a string; neither                          | 200; 400 malformed body; 400 `Provide either sourceId or sourceIdentifier`                                                      |
| `includeTotal:true` / absent                                                                                | top-level `totals` present / `null`                                                                                             |
| Paging: `limit` in the body, cursor as `pageToken`                                                          | works; 90 of 140 folios spanned several pages at `limit: 3`; rows over all pages = `totals.count` on 140 of 140                 |
| Cursor as `nextPageToken` / `cursor` / `page_token`; `pageSize` / `size` / `maxResults`                     | ignored (page 1 again; default page)                                                                                            |
| No `limit`                                                                                                  | a 19-row folio whole, no token                                                                                                  |
| Top-level `totals` vs `groups.*.totals`                                                                     | whole folio on every page vs per page (one page `totalDebit -140000`)                                                           |
| Sums of non-VOIDED rows = `totalDebit` / `totalCredit`                                                      | 165 of 165 checked-out folios; 4 of 140 differ if VOIDED rows are counted                                                       |
| `totalDebit` = v1.3 `getReservation.total`; `totalCredit` = `balanceDetailed.paid`                          | 170 of 170                                                                                                                      |
| `state` values; `posted:false`; groups; `routingContext`; `foreignCurrencyTotals`; currency                 | `null`/`VOIDED`; only on non-checked-out stays; one `default` group and one `folioId`; always `null`; always `null`; always COP |
| `dateModified` − `dateModifiedUTC` on `getReservationsWithRateDetails`                                      | −5 h on 436 of 436                                                                                                              |
| `modifiedFrom/To` on `getReservations` matches                                                              | the property-local `dateModified`                                                                                               |
| `status=checked_out` on `getReservationsWithRateDetails`                                                    | ignored (all statuses returned)                                                                                                 |

Cloudbeds' published reference for this endpoint (`listFolioTransactions`) gives `limit` a default of 100 and a maximum
of 1100, `includeVoided` a default of `true`, and `read:payment` as its scope; the wire above follows what was
observed, which differs from that reference in one place (it lists `sourceId` as required; `sourceIdentifier` alone
works).

**Not observed:** a key without `read:payment` — the 403 of §1.6 is the status Cloudbeds gave a credential denied on
this host (another property's id), and **its body for a missing scope was not seen**, which is why the tool maps the
status and never reads the body to decide the code; the QA of the OAuth release gate (a key or token without
`read:payment`) reads one and records it; the Accounting API on an OAuth token (the test property's
connection is expired); a page of more than 3 rows with `limit` sent (the build's QA run reads one with `limit: 100`,
§1.3); routed, multi-folio or foreign-currency folios. These are why §1.6 returns a fact and §3 lists
what a consumer should treat as unknown. Before any OAuth hotel reads a folio, the consumer's design holds a release
gate on observing the OAuth path.
