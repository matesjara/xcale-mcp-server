# Cadenax provider — API contract

**Last modified:** 2026-12-25 · **Status:** Observed against Cadenax staging (reads and writes) · Feature design:
[`feature-design.md`](feature-design.md) · Epic: matesjara/xcale-backend#602 (Cadenax integration) ·
Observed in matesjara/xcale-mcp-server#232 (the reads) and #269 (the writes).

This is the wire the `cadenax` provider speaks, on both sides: the MCP tools it publishes, and the Cadenax HTTP
calls behind them. Every fact below was **Observed** with a staging key (`cof_stag_…`, role `sales`, purpose `agent`, one office:
`USA`): the reads on 2026-12-15, through `scripts/contract-probe.mjs --live` and direct calls; the writes on 2026-12-25,
by direct calls (section _Writes_). What was not observed says so, and is marked **Documented** with where it was read.

## Environments

| Environment | Base URL                                        | Key prefix  |
| :---------- | :---------------------------------------------- | :---------- |
| Production  | `https://api-cofinet.cadenax.com/api` (default) | `cof_live_` |
| Staging     | `https://staging-api-cofinet.cadenax.com/api`   | `cof_stag_` |

Every route sits under `/api`: without it Cadenax answers Express's HTML `404 Cannot GET`. The deployment sets
`CADENAX_BASE_URL` (Doppler `xcale-mcp-server/dev` points at staging); empty means production. A key belongs to one
environment.

## Authentication and context

- One header, `X-API-Key: <key>`, revealed only at egress (`auth.ts`).
- `GET /auth/me` proves the key and answers its principal:
  `{ kind: "api_key", keyId, name, role, purpose, environment, expiresAt, assignedOffices: [{ code, name, isActive,
migrationState, defaultCurrency }] }` — a bare object, no envelope. It is `connectionProbe` and `contextDiscovery`
  (`assignedOffices.0.code`): the office is the connection's context, and **no tool takes an office**.
- A key that reaches more than one office is refused at connect, with the offices named (design AD-2). Not observed:
  the staging key reaches one.
- Every office-scoped call sends `office=<the connection's office>`. Without it Cadenax answers 400 (validation);
  with an office outside the key's scope, 400 `Invalid office code` on searches and 403 on `/users/by-phone`.

## Published read tools (all `audience: operator`, `readOnly`)

Bodies are returned **as Cadenax sent them**; only list envelopes are mapped onto the uniform page.

| Tool                                  | Cadenax call                             | 2xx body (observed)                                                                             |
| :------------------------------------ | :--------------------------------------- | :---------------------------------------------------------------------------------------------- |
| `mcp_cadenax_search_lots`             | `GET /lots/search`                       | list envelope                                                                                   |
| `mcp_cadenax_get_lot`                 | `GET /lots/{id}`                         | the lot, bare                                                                                   |
| `mcp_cadenax_search_reservations`     | `GET /reservations/search`               | list envelope                                                                                   |
| `mcp_cadenax_get_reservation`         | `GET /reservations/{id}`                 | `{ success, reservation }`                                                                      |
| `mcp_cadenax_search_contracts`        | `GET /contracts/search`                  | list envelope                                                                                   |
| `mcp_cadenax_list_expiring_contracts` | `GET /contracts/expiring?days=`          | a **plain array** of contracts, each with `daysUntilExpiry` — no envelope, no summary           |
| `mcp_cadenax_get_contract`            | `GET /contracts/{id}?includeDeliveries=` | the contract, bare                                                                              |
| `mcp_cadenax_search_deliveries`       | `GET /deliveries/search`                 | list envelope plus `totals: [{ currency, value, freightValue, totalValue, quantityKg, count }]` |
| `mcp_cadenax_get_delivery`            | `GET /deliveries/{id}`                   | the delivery order, bare                                                                        |
| `mcp_cadenax_search_companies`        | `GET /companies/search` (no office)      | list envelope — clients with a Cartera in the connection's office (see below)                   |
| `mcp_cadenax_search_contacts`         | `GET /contacts/search` (no office)       | list envelope; `companyId` narrows to one company                                               |

**List envelope:** `{ success: true, data: [...], pagination: { page, limit, total, totalPages } }`. The tool's
`page`/`pageSize` (default 1/25, at most 100) go out as `page`/`limit`; the result is
`{ items, page, pageSize, totalPages, totalResults, hasMore }`.

**Filters observed to narrow** (USA, 2026-12-15): lots `lotStatus=physical`,
`isAvailableForReservation=true&availableStock_gt=0`, `sort`/`order`; reservations `status=active`;
contracts `status=active`; contacts `companyId`. Reservations `status=expired` returns none, as the design
says (Cadenax never writes `expired`), so the tool's `status` does not offer it. An unknown `sort` value is ignored silently, which is why each tool's `sort` is a
closed enum.

**Every row of an office-scoped search carried `office: "USA"`.** Companies and contacts take no `office` parameter.

**The client book.** `companies/search` and `contacts/search` take no office. Per Cadenax's source they return the clients
with a Cartera (portfolio) in the connection's office, and the tool descriptions say so: a client not found may belong to
another office. That scope is read from the source, not yet confirmed on the wire: matesjara/xcale-mcp-server#256.

## Control-plane tools (not in `tools/list`)

| Tool                                 | Cadenax call                         | Answer                                                                                                                                                                  |
| :----------------------------------- | :----------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_cadenax_whoami`                 | `GET /auth/me`                       | the principal above; a key whose `purpose` is not `agent` is refused (a sync key is the later `cadenax-sync` entry)                                                     |
| `mcp_cadenax_resolve_staff_by_phone` | `GET /users/by-phone?phone=&office=` | `404 { error }` (Cadenax's JSON) for every "no" → `{ found: false }` (observed); any other 404 — HTML, empty body — stays a failure; a match → `{ found: true, staff }` |

Both answers were observed. A match is `200 { data: { id, name, role, isActive, assignedOffices: ["<code>", …] } }`
(offices as plain codes), returned as `{ found: true, staff }`. Cadenax matches on the user's `phoneE164`, which only its
backfill fills (`npm run backfill:user-phone-e164`, its xcale integration runbook step 3): a staff member whose phone
was never backfilled reads `found: false`. Run on staging on 2026-12-15; production still needs it before go-live.

## Errors (observed)

| Status | Body                                                                                          | Tool result                                           |
| :----- | :-------------------------------------------------------------------------------------------- | :---------------------------------------------------- |
| 400    | `{ success: false, error: "Validation failed", message: "<why>", details: [<field errors>] }` | `INVALID_INPUT`, message `… Validation failed: <why>` |
| 401    | `{ error: "Invalid or expired API key" }`                                                     | `PROVIDER_AUTH_EXPIRED` (reconnect)                   |
| 403    | `{ error }` — another office on `/users/by-phone`                                             | `PROVIDER_ERROR` (never reconnect)                    |
| 404    | `{ error: "Lot not found" }`; a malformed id adds `path` and `requestId`                      | `PROVIDER_ERROR`                                      |

The reads' refusals carried no `details.code`; the writes' do (section _Writes_, ADR 0026 clause 9). A message never
forwards a sentence that names a key: any `cof_<env>_` prefix, staging's `cof_stag_` included, or `x-api-key`.

## Writes

**Observed** on 2026-12-25 against staging, USA, with the same `agent` / `sales` key as the reads. The recordings are
`__fixtures__/write-*.json` (anonymized: each is `{ request, response: { status, body } }`). The eleven tools
below publish it (matesjara/xcale-mcp-server#233). Every reservation the observation created was cancelled before it ended.

### Published write tools (all `audience: operator`)

Every write tool takes a required `actingUserId` (sent as `X-Acting-User`; `actingUserField`), each create also a required
`idempotencyKey` (sent as `Idempotency-Key`; `idempotencyKeyField`). Neither value is echoed in a result, a message or an
error, and nothing is kept between calls. The office is the connection's, in the query of every call, never an argument.
Each is sent once and never retried (ADR 0015). Bodies come back as Cadenax sent them; the `ok` message of a create says that
the same request by the same person within 24 hours returns the existing record, not a second one. The ADR of the three
`_meta` keys is [ADR 0030](../../adr/0030-acting-user-confirmation-idempotency-meta-keys.md).

| Tool                                | Cadenax call                                                                                                                                                                                                                                                        | Confirmation | Key | Evidence                                         |
| :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------- | :-- | :----------------------------------------------- |
| `mcp_cadenax_create_reservation`    | `POST /reservations`                                                                                                                                                                                                                                                | `write`      | yes | Observed                                         |
| `mcp_cadenax_update_reservation`    | `PATCH /reservations/{id}` — `expiryDate`, `expectedDeliveryDate`, `notes`                                                                                                                                                                                          | `write`      | no  | Documented (OpenAPI)                             |
| `mcp_cadenax_cancel_reservation`    | `DELETE /reservations/{id}` — soft; body `{ reason? }`                                                                                                                                                                                                              | `sensitive`  | no  | Observed                                         |
| `mcp_cadenax_create_contract`       | `POST /contracts`                                                                                                                                                                                                                                                   | `write`      | yes | Documented (OpenAPI, source)                     |
| `mcp_cadenax_close_contract`        | `PUT /contracts/{id}` with `{ status: "completed" }` — the contract was fulfilled; its scheduled deliveries are untouched. `completed` is read from Cadenax's update validator; the OpenAPI body schema does not list `status`                                      | `sensitive`  | no  | Documented (validator, source)                   |
| `mcp_cadenax_cancel_contract`       | `POST /contracts/{id}/cancel` with `{ reason, confirmAction: true }` — soft; also cancels every scheduled delivery of the contract. Refusals carry only a sentence (`400` reason or confirmation missing, or not cancellable; `403`/`404`) besides the common codes | `sensitive`  | no  | Documented (`contractController.cancelContract`) |
| `mcp_cadenax_create_delivery_order` | `POST /deliveries` with `allocation` items (reservation, allocation, kg) — behind the ledger, unlike `POST /reservations/{id}/create-delivery`                                                                                                                      | `sensitive`  | yes | Documented (OpenAPI)                             |
| `mcp_cadenax_create_company`        | `POST /companies` — the connection's office is also in the body, which Cadenax's validator reads                                                                                                                                                                    | `sensitive`  | yes | Documented (source)                              |
| `mcp_cadenax_update_company`        | `PUT /companies/{id}`                                                                                                                                                                                                                                               | `write`      | no  | Documented (OpenAPI)                             |
| `mcp_cadenax_create_contact`        | `POST /contacts`                                                                                                                                                                                                                                                    | `write`      | yes | Documented (OpenAPI)                             |
| `mcp_cadenax_update_contact`        | `PUT /contacts/{id}` — its phone included                                                                                                                                                                                                                           | `write`      | no  | Documented (OpenAPI)                             |

Not published: `POST /reservations/create-from-lots` (observed, but `create_reservation` covers it), any hard delete, and the rest of Cadenax's writes.
A refusal keeps its status, `details.code` and sentence; two codes sit outside `details`: `ORDERS_BLOCK_CANCELLATION` (a
cancel refused with `409`, the code at the body's root) and `RESERVATION_BLOCKED` (a bare word in `error`, from the
purchase-order routes, not from these tools).

### What every write carries

| Part              | Value                                                                                                                                                                                                                                                |
| :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X-API-Key`       | as the reads.                                                                                                                                                                                                                                        |
| `X-Acting-User`   | the Cadenax user id the key acts for. **Required on every mutating call** from an `agent` key — observed on POST and DELETE (the cancel included); PUT and PATCH Documented from Cadenax's source; the author is the reservation's `createdBy`.      |
| `Idempotency-Key` | optional on the creates below (Documented: no keyless create was recorded); a 47-character `xc1_` key (`xc1_` + 43 of `[A-Za-z0-9_-]`) was accepted as sent.                                                                                         |
| `?office=USA`     | **in the query, never the body, on every write**, DELETE included. Missing: 400 `Office parameter is required`; an office outside the key's scope: 403 `{ error: "Access denied for this office" }` with no `details.code` (observed with `CANADA`). |
| Body              | JSON, `Content-Type: application/json`.                                                                                                                                                                                                              |

A refusal is `{ error: "<sentence>", details: { code: "<CODE>", … } }`: the sentence is in `error`, the machine code in
`details.code`, and there is no `success` field (the cancel's 400 is the exception: `{ success: false, error, message }`).
`cadenaxFailure` already reads this shape.

### Create a reservation — `POST /reservations?office=USA`

Body (observed): `clientId`; `lotAllocations: [{ lotId, allocatedPackages, pricePerKg, spot: true }]`; optional `notes`,
`expiryDate`, `expectedDeliveryDate`, `contactId`, `priceGuard`. An allocation names **packages**, not kilograms: the
quantity is packages × the lot's `bagSize`. `pricePerKg` is required (at least 0.01). Each allocation either ties to a
contract (`contractId`) or declares `spot: true`; `spot: true` was the only declaration observed. The client must hold a
Cartera in the office and already have a reservation, delivery or contract there (see _Documented_ below).

| Case                                                                            | Status · code                                                                                                                                                              | Fixture                            |
| :------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------- |
| Created, author and key sent                                                    | `201 { success, message: "Reservation created successfully", reservation }`                                                                                                | `write-create-reservation`         |
| Same key, same body, same author                                                | `201`, **the same reservation** (same `_id`, one record), no replay marker                                                                                                 | `write-create-reservation-replay`  |
| Same key, another body                                                          | `409` `IDEMPOTENCY_KEY_REUSED`                                                                                                                                             | `write-error-key-reused`           |
| No `X-Acting-User`                                                              | `403` `ACTING_USER_REQUIRED`                                                                                                                                               | `write-error-acting-user-required` |
| An author that does not exist (a well-formed id, or malformed)                  | `403` `ACTING_USER_UNKNOWN`                                                                                                                                                | `write-error-acting-user-unknown`  |
| More packages than the lot has available                                        | `400` `INSUFFICIENT_LOT_STOCK`, `details: { lotId, sku, lotStatus, availableKg, requestedKg }`                                                                             | `write-error-insufficient-stock`   |
| A line priced at or under 1 per kg or at or under the lot cost, no `priceGuard` | `422` `PRICE_REVIEW_REQUIRED`, `details: { reasonRequired, lines: [{ lotId, pricePerKg, unitCost, packages, quantityKg, reasons: ["PRICE_LTE_ONE", "PRICE_LTE_COST"] }] }` | `write-error-price-review`         |
| An office the key does not reach                                                | `403`, `{ error: "Access denied for this office" }`, no code                                                                                                               | `write-error-office-denied`        |

- **The created reservation** carries `createdBy` as a **bare user id** (the author), `status: "active"`, `origin: "manual"`,
  its `reservationNumber`, one entry in `lotAllocations` with `allocatedQuantity`, `allocatedPackages`, `movementId`, and an
  `expiryDate` Cadenax fills **90 days after creation** when the request sends none. `GET /reservations/{id}` returns the
  fuller, populated shape of `reservation.json`.
- **The replay is Cadenax's stored answer, not a new read.** Status and body come back as stored — the only difference
  observed is an extra `reservation._lastWrite: null` — and no header or field says it is a replay (`idempotency.ts:182`).
  The stored answer is returned even after the reservation was cancelled: replaying a cancelled create's key within the
  window answered `201` with `status: "active"` while the reservation was `cancelled`, and created nothing. The ledger is
  keyed by `(apiKeyId, Idempotency-Key)`; per Cadenax's source (Documented) a refusal releases the key, so a corrected retry may reuse it.
- **The author is checked before the key.** A request with an unknown author answers `ACTING_USER_UNKNOWN` whatever its key
  held; the 409 only shows for a known author.
- **Stock is checked against the lot's `lotStatus`**: the observed lot was `expected`, so the sentence says "Insufficient
  expected stock" and names the lot's `sku`; a `physical` lot reads its physical stock (Documented, not observed).
- A create made and then cancelled returned the lot's available stock to what it was before.

### Create from lots — `POST /reservations/create-from-lots?office=USA`

Same headers; body `{ clientId, lots: [{ lotId, packages, pricePerKg, spot }], notes? }`. Observed: `201`, and a second
send with the same key and body answered the same reservation (same `_id`, the same `_lastWrite: null` difference).
Fixture `write-create-from-lots`.

### Cancel a reservation — `DELETE /reservations/{id}?office=USA`

Body `{ reason? }` (at most 500 characters). It is Cadenax's cancel, not a hard delete: the reservation stays with
`status: "cancelled"`, `remainingQuantity: 0`, its allocation `status: "cancelled"`, and the stock returns to the lot.

| Case                                         | Status · code                                                                                                                                               | Fixture                          |
| :------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------- |
| Cancelled, author sent                       | `200 { success, message: "Reservation cancelled successfully", reservation, deliveriesCancelled, deliveriesEdited, cancelledDeliveries, editedDeliveries }` | `write-cancel-reservation`       |
| Already cancelled                            | `400 { success: false, error: "Invalid operation", message: "Can only release active or partial reservations" }`                                            | `write-cancel-reservation-again` |
| No `X-Acting-User`                           | `403` `ACTING_USER_REQUIRED` (as the create; no fixture of its own)                                                                                         |                                  |
| An id that is no reservation (of the office) | `404 { success: false, error: "Reservation not found" }`                                                                                                    | (as the read's 404)              |

The cancel takes no `Idempotency-Key`: it is not behind the ledger, and a repeat is refused as above.

### Which creates accept the key

**Observed** to honour it (a repeat returned the same record): `POST /reservations` and `POST /reservations/create-from-lots`.

**Documented** from Cadenax's source (`cofinet-backend`, `main`, 2026-12-25; the route files wrap the handler in the
`idempotency` middleware), not called: `POST /contracts`, `POST /deliveries`, `POST /deliveries/create-from-lots`,
`POST /companies`, `POST /companies/with-contact`, `POST /contacts`, `POST /contracts/suggestions/confirm` (a
contract-board write), and, unless the body says `dryRun: true`, `POST /deliveries/create-from-multiple-sources`,
`POST /movements`, the lot write-off `POST …/lots/{lotId}` and `PUT /returns/{id}/status`. Not behind it: the cancel, the updates
(`PATCH /reservations/{id}`, `PUT /contracts/{id}`, `PUT`/`PATCH` of companies and contacts) and `POST /reservations/{id}/create-delivery`;
a key sent there is ignored. The ledger applies only to API-key principals, and it
fingerprints method, path, **query (so the office)**, body and the acting user: the same key and body with another office
or another author is a different request. A replay re-checks the credential's reach on the office
(`403` `IDEMPOTENCY_REPLAY_OFFICE_DENIED`) and a ledger outage refuses with `503` `IDEMPOTENCY_LEDGER_UNAVAILABLE`;
a request still running under the same key answers `409` `IDEMPOTENCY_REQUEST_IN_PROGRESS`. The window is 24 hours.

### Documented, not observed

| What                                                                    | Status · code (from Cadenax's source)                                                               | Why not observed                                                                            |
| :---------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------ |
| A write to an office in migration mirror                                | `423` `OFFICE_MIGRATION_MIRROR_READ_ONLY` (`officeMigrationGuard.ts`)                               | The key reaches only `USA`, `migrationState: "operational"`; no mirror office is reachable. |
| An author who is deactivated, or belongs to another office              | `403` `ACTING_USER_INACTIVE`, `ACTING_USER_OFFICE_MISMATCH`                                         | No such staff member was available to name without writing to staging's user directory.     |
| The user directory is unreachable                                       | `503` `ACTING_USER_DIRECTORY_UNAVAILABLE`                                                           | An outage.                                                                                  |
| A client with no Cartera in the office; a first transaction of a client | `403` `CLIENT_HAS_NO_PORTFOLIO_IN_OFFICE`, `LEAD_REQUIRES_PREPARED_ORDER`                           | Would need a client outside the office's book; the observed client had both.                |
| A lot that is not a lot of the office                                   | `403` `LOT_OUTSIDE_OFFICE`                                                                          | Would need a lot of another office.                                                         |
| A contract-tie declaration missing in `strict` mode                     | `400` `CONTRACT_TIE_DECLARATION_REQUIRED`, `CONTRACT_TIE_DECLARATION_CONTRADICTORY`                 | Staging runs `tolerant`; every observed allocation declared `spot`.                         |
| A cancel blocked by an order that uses the reservation                  | `409` `ORDERS_BLOCK_CANCELLATION`, with the code at the **top level** of the body, not in `details` | The observed reservations had no delivery order.                                            |
| The other writes (update, contracts, deliveries, companies, contacts)   | their own routes, in Cadenax's OpenAPI and source (table above)                                     | Not part of this observation; no staging write was made for them.                           |
| A company create or edit with an owner that is unknown or inactive      | `400` `CLIENT_OWNER_NOT_FOUND`, `CLIENT_OWNER_INACTIVE` (the tools do not send an owner)            | Not reachable through the tools' arguments.                                                 |
| A contract write by a key with a list price floor                       | `403` `FLOORED_KEY_CANNOT_WRITE_CONTRACTS`                                                          | The observed key has no floor.                                                              |

## Sync feed (`cadenax-sync`)

**Observed** on 2026-12-25 against staging, office `USA`, with a **`sync`** key (role `manager`, purpose `sync`, one
office) and, for the refusal, the `agent` / `sales` key. The recordings are in `src/providers/cadenax-sync/__fixtures__/`.
This is the wire of the second gateway entry, `cadenax-sync` (matesjara/xcale-mcp-server#234): the same host, the same
`X-API-Key` header and the same `{ office }` context as `cadenax`, but its own manifest, so a connection holds one key or
the other. Its two tools are control-plane and read-only, never in `tools/list`.

| Tool                            | Cadenax call                              | Answer                                                                                                                                                |
| :------------------------------ | :---------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_cadenax-sync_whoami`       | `GET /auth/me`                            | the principal, as above; refused: not an API key, not exactly one office, `purpose` other than `sync`, `role` other than `manager` or `admin`         |
| `mcp_cadenax-sync_pull_changes` | `GET /sync/changes?office=&since=&limit=` | one page of the feed, **verbatim**; input `since` (opaque string, 1-2048) and `limit` (integer, 1-500); `office` from the context; no auto-pagination |

The route is `/sync/changes` under the base URL, which already ends in `/api` (`GET {base}/sync/changes`, full path
`/api/sync/changes`).

### The page

```
{ data: [<change>…], cursor: "<opaque>", hasMore: <boolean>, scope: { office: "USA", migrationState: "operational" } }
```

- **`data`** — the changes, ordered by Cadenax. Each is the **current state** of one entity, never an event:

  | Field        | Observed                                                                                                                                     |
  | :----------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
  | `kind`       | `company` · `contact` · `reservation` · `contract` · `delivery` (a page mixes kinds)                                                         |
  | `op`         | `upsert` on every one of 5,725 rows read. A deletion mark is **Documented, not observed** (only deletions after Cadenax's cutover carry one) |
  | `id`         | the entity's 24-hex id                                                                                                                       |
  | `office`     | the office code on reservations, contracts and deliveries; **`null`** on companies and contacts                                              |
  | `occurredAt` | ISO instant the entity came to be (a delivery's is its date, not its record's)                                                               |
  | `changedAt`  | ISO instant of the last change                                                                                                               |
  | `version`    | an **integer**, the change instant in epoch milliseconds (equal to `changedAt`'s); dedupe by `kind`, `id`, `version`                         |
  | `data`       | the entity, **nested** under `data` (below)                                                                                                  |

  `data` by kind (field names exact): **company** `id, name, country, type, sector, email, isActive, taxId,
billingCurrency, paymentTermsDays, paymentTermsType, ownerId, owner{id,name}, primaryContactId, createdAt, updatedAt`;
  **contact** `id, companyId, name, email, phone, phoneRaw, role, reachability{whatsapp,email}, deletedAt, createdAt,
updatedAt` (`reachability.whatsapp` is `valid`, `unverified` or `missing`; `phone` is E.164 or `null`);
  **reservation** `id, reservationNumber, status, office, clientId, contactId, quantity, fulfilledQuantity,
remainingQuantity, totalValue, currency, currencySource, lotIds[], contractIds[], reservationDate, expiryDate,
expectedDeliveryDate, createdAt, updatedAt` (`status`: `active`, `partial`, `fulfilled`, `cancelled`);
  **contract** `id, contractNumber, status, modality, office, clientId, contactId, productId, startDate, endDate,
committedQuantity, deliveredQuantity, reservedQuantity, remainingQuantity, compliance, pricePerKg, currency,
currencySource, createdAt, updatedAt` (`status`: `active`, `cancelled`); **delivery** `id, deliveryNumber, status,
paymentStatus, office, warehouse, clientId, scheduledDate, actualDate, reservationIds[], contractId, contractIds[],
totalAmount, currency, currencySource, createdAt, updatedAt` (`status`: `scheduled`, `delivered`, `cancelled`,
  `fully returned`).

- **`cursor`** — an opaque string, handed back as `since`. It is a base64url token (the feed keeps one position per kind),
  returned on **every** page, the last and the empty one included: resuming from a final cursor answers
  `{ data: [], cursor, hasMore: false }`. Never parsed, built or compared here.
- **`hasMore`** — a boolean; the only loop condition. Pages were full (`limit` rows) until the last, shorter one.
- **`scope`** — `{ office, migrationState }`.

### Parameters

- `limit` — optional; default **500** rows; the maximum is **1000**: `1001`, `5000`, `0`, `-1` and `abc` answer
  `400 SYNC_INVALID_LIMIT` with `details.maxLimit: 1000`. The tool's schema stops at 500, inside it.
- `since` — optional; absent starts from the beginning of the office's feed. A value Cadenax did not issue is refused.
- `office` — required (`400 SYNC_OFFICE_REQUIRED`); an unknown code is `400 SYNC_OFFICE_UNKNOWN`. A foreign office the
  key does not reach was not tried.

A full walk of staging's `USA` at `limit=1000` took six pages (5,725 rows: 2,375 reservations, 2,294 deliveries, 683
companies, 356 contacts, 17 contracts) and ended with `hasMore: false`. A `companyPortfolio` position appears in the final
cursor without any change of that kind in the feed (the Carteras scope the contacts and companies).

### Errors

| Status   | Body                                                                                                                | Tool result                                                          |
| :------- | :------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------- |
| 400      | `{ error: "The sync cursor could not be read: …", details: { code: "INVALID_SYNC_CURSOR" } }` (a garbage `since`)   | `PROVIDER_INVALID_INPUT`, the code in the message (pinned by a test) |
| 400      | `{ error: "limit must be an integer between 1 and 1000", details: { code: "SYNC_INVALID_LIMIT", maxLimit: 1000 } }` | `PROVIDER_INVALID_INPUT`                                             |
| 400      | `{ error: "Unknown office: ZZZ", details: { code: "SYNC_OFFICE_UNKNOWN" } }`; `SYNC_OFFICE_REQUIRED` likewise       | `PROVIDER_INVALID_INPUT`                                             |
| 403      | `{ error: "Insufficient permissions" }` — the `agent` / `sales` key on `/sync/changes`; no `details.code`           | `PROVIDER_ERROR` (never reconnect), the sentence in the message      |
| 401      | `{ error: "Invalid or expired API key" }` (as every route)                                                          | `PROVIDER_AUTH_EXPIRED`                                              |
| 429, 5xx | **Documented**, not provoked on staging                                                                             | `PROVIDER_RATE_LIMITED`, `PROVIDER_UNAVAILABLE`                      |

An empty page is `ok` (`data: []`, `hasMore: false`). The tool refuses as `PROVIDER_ERROR` ("unrecognized response shape")
a 2xx body whose `data` is not an array, whose `hasMore` is not a boolean, or whose `cursor` is not a non-empty string
while `hasMore` is true. Not observed: a `sync` key of role below `manager` (no such key exists on staging; the `/auth/me`
refusal for it is Documented from the role rule) and the page of an office in migration mirror (`migrationState` other
than `operational`).

**Identity.** The pull returns Cofinet's clients' contacts and records without the caller naming a person, so it declares
`identityPolicy: { mode: 'subject-scoped' }`, as every `cadenax` tool that returns them; `whoami` returns the key's own
profile and declares none.

## Fixtures

`src/providers/cadenax/__fixtures__/`: `whoami`, `staff-by-phone`, `lots-search`, `reservation`, `contracts-expiring`,
`error-validation` and `error-not-found` are anonymized recordings of the reads (ids replaced, names, contacts and
money values faked, lists cut to two rows); the eleven `write-*` files are the recordings of the writes, each
`{ request, response }`, with ids, dates, money and quantities replaced and the acting user, the key and the lot
placeholders. `whoami-two-offices` stays Documented: no multi-office key was issued. The feed's recordings are in
`src/providers/cadenax-sync/__fixtures__/` (section _Sync feed_).
