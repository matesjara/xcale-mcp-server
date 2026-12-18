# Cadenax provider — API contract

**Last modified:** 2026-12-18 · **Status:** Observed against Cadenax staging · Feature design:
[`feature-design.md`](feature-design.md) · Epic: matesjara/xcale-backend#602 (Cadenax integration) ·
Observed in matesjara/xcale-mcp-server#232 (first observed calls).

This is the wire the `cadenax` provider speaks, on both sides: the MCP tools it publishes, and the Cadenax HTTP
calls behind them. Every fact below was **Observed** on 2026-12-15 with a staging key (`cof_stag_…`, role `sales`,
purpose `agent`, one office: `USA`), reads only, through `scripts/contract-probe.mjs --live` and direct calls.
What was not observed says so.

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

## Published tools (all `audience: operator`, `readOnly`)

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

**The client book.** The 2026-12-15 observation (matesjara/xcale-mcp-server#232) recorded `companies/search` and
`contacts/search` as one client book shared by every office, with no counts kept. Cadenax's source says otherwise: for any
key not bound to a super administrator, `searchCompanies` and `searchContacts` return only the clients holding a Cartera
(portfolio) in the key's office(s) (`isPortfolioScopedPrincipal`; cofinet-backend#838, merged to staging and to its
`main` on 2026-11-26, 19 days before the observation; issues #787 and #793). The test key was role `sales`, one office,
not a super administrator, so **the live observation disagrees with the source and the cause is unknown** (a staging
deployment lag, or a shared book assumed rather than measured). The live observation has not confirmed the source. The
tool descriptions state the source's behaviour (results are the clients with a portfolio in the connection's office; a
client not found may belong to another office); a re-observation with a `sales` key is tracked as a prod-task,
matesjara/xcale-mcp-server#256.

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

No observed body carried `details.code`; the machine-code path stays Documented (ADR 0026 clause 9). A message never
forwards a sentence that names a key: any `cof_<env>_` prefix, staging's `cof_stag_` included, or `x-api-key`.

## Fixtures

`src/providers/cadenax/__fixtures__/`: `whoami`, `staff-by-phone`, `lots-search`, `reservation`, `contracts-expiring`,
`error-validation` and `error-not-found` are anonymized recordings of these calls (ids replaced, names, contacts and
money values faked, lists cut to two rows). `whoami-two-offices` stays Documented: no multi-office key was issued.
