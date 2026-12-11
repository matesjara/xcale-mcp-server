# Cloudbeds reservation folio — Implementation Plan

> **Feature**: `mcp_cloudbeds_get_reservation_folio`, the closed-set error code `PROVIDER_SCOPE_DENIED`, and the
> `dateModified` / `dateModifiedUTC` lines in two existing tool descriptions
> **Phases**: single phase (M)
> **Slug**: `cloudbeds-reservation-folio`
> **Inputs**: [api-contract.md](api-contract.md) (merged on `dev` in #251) ·
> [cloudbeds-reservation-date-filters/api-contract.md](../cloudbeds-reservation-date-filters/api-contract.md) ·
> the consumer's feature design, `xcale-backend/docs/design/reservation-invoicing/feature-design.md` (AD-10, AD-11) ·
> ADR 0001, 0007, 0009, 0017, 0019, 0023, 0029 · CTO records on
> [xcale-backend#2900 (7610912750)](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7610912750) and
> [(7611031193)](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7611031193)
> **Issue**: [matesjara/xcale-mcp-server#252](https://github.com/matesjara/xcale-mcp-server/issues/252)
> **Status**: Draft
> **Last Updated**: 2026-12-11

> This is a **build-time, as-planned snapshot**. The build is one issue (#252), one lane, one PR: that PR ticks the
> checkboxes as slices land. It is committed and archived with the design folder at the `/git-workflow` Release step
> (Release dev→main, after the prod soak window). It is NOT maintained as an as-built reflection of the final code.

> **Inputs note.** This repo's folder holds a provider-delta contract, not a feature design: the feature's WHY/WHAT is
> the consumer's (`xcale-backend/docs/design/reservation-invoicing/feature-design.md`), and this provider adds a read
> tool to it, as `cloudbeds-reservation-date-filters` did. The contract is the agreed surface this plan implements.

---

## 1. Meta-Description

The Cloudbeds provider gains one read tool, `mcp_cloudbeds_get_reservation_folio`, which reads every transaction of
one reservation's folio from Cloudbeds' Accounting API v1.0 (`POST api.cloudbeds.com/accounting/v1.0/folios/transactions`)
page by page to the last page — `limit: 100` and `pageToken` in the JSON body, `X-Property-ID` as a header,
`includeTotal: true` — and returns every row verbatim tagged with `group` and `voided`, the folio's **top-level**
`totals` from the last page read, `foreignCurrencyTotals` verbatim and `pagesRead`. It never returns
`groups.*.totals` and never returns a partial folio: a 51st page, a repeated page token or a malformed page is an
error result, and a read that has not finished within an **18 s budget across all pages** (the consumer's MCP client
gives up at 20 s) stops and returns `PROVIDER_UNAVAILABLE`. A 403 on this endpoint becomes the new closed-set code `PROVIDER_SCOPE_DENIED` ("this connection cannot
read the folio"), not `PROVIDER_AUTH_EXPIRED`, decided by the status alone. The paging, page validation and shaping
live in a new provider module, `src/providers/cloudbeds/folio.ts`; the client gains a JSON `POST` to the
`api.cloudbeds.com` host beside `getV2`; `tools.ts` registers the tool and adds one sentence to the descriptions of
`list_reservations` and `get_reservation_rate_details`; the manifest moves `schemaVersion` and `providerVersion`.

**This build reaches shared code.** Adding `PROVIDER_SCOPE_DENIED` edits `src/core/errors.ts` (the closed set) and
`CONTEXT.md`, and the build writes the unnumbered ADR the contract plans. Under ADR 0017 that is shared reach
(`src/core/**`), so **the `/implement` lane does not auto-merge: it escalates to a person before the merge into `dev`**,
with the worktree, branch and green PR left in place. Nothing in `src/protocol/` or `src/auth/` changes, and the core's
status mapping (`src/core/http.ts:8-14`) does not change — every other tool still maps a 403 to `PROVIDER_AUTH_EXPIRED`.

"Done" for the phase: the tool is in `tools/list` (42 Cloudbeds tools) with `readOnlyHint`, `operator` audience and the
`subject-bound` policy of `get_reservation`; every row of §1.6 of the contract is a test; the typecheck, format check
and suite are green; the offline contract probe shows the published surface; and a read-only run on La Cima's live
folios records what `limit: 100` paging did.

**Honored decisions**:
- **ADR 0001 (additive versioning)** — a new tool, two longer descriptions, one new code; nothing renamed or narrowed;
  `schemaVersion` moves because `tools/list` changes.
- **ADR 0007 (typed result, closed codes)** — the code set grows additively; the new ADR records the addition rather
  than editing 0007 (records are history).
- **ADR 0009 (canonical provider pattern)** — zod input as single source, typed handler, DI with fixtures, fidelity
  over unification (rows verbatim), explicit context (`propertyID` from `ctx.metadata`, never an input).
- **ADR 0017 (agentic auto-merge)** — reach into `src/core/**` escalates; the plan says so up front.
- **ADR 0019 / 0023 (identity policy in `_meta`)** — the tool publishes `subject-bound` with
  `recordOwnershipField: 'reservationID'`, `recordOwnershipKind: 'cloudbeds:reservation'`, `recordAction: 'read'`.
- **ADR 0029 (a negative answer is a fact)** — not applied: a 403 here is not the property's state, it is a missing
  permission, which is why it gets a code and not an `ok` result.
- **Provider Self-Containment** — every file outside `src/providers/cloudbeds/` this plan touches is the error code
  and its documentation, stated and justified here.

---

## 2. Codebase Reality Check

> Every claim below is anchored to code read on `origin/dev` at `e89ed7b`. No invented paths.

| Seam / Anchor | File:line | What's there today | What the plan needs from it |
|:--|:--|:--|:--|
| Closed error set | `src/core/errors.ts:6-13` | six codes, `as const`; header says "evolves ADDITIVELY only" and "canonical list also lives in CONTEXT.md" | add `SCOPE_DENIED: 'PROVIDER_SCOPE_DENIED'` |
| Exhaustive switches over the code | `grep assertNever src` → only `authentication-materializer.ts:104`, `credential-resolver.ts:57`, `provider-conformance.ts:70` (all over auth/delivery, none over `ProviderErrorCode`) | no `switch` on `ProviderErrorCode` anywhere in the repo | nothing breaks when the union grows |
| Wire mapping of a code | `src/protocol/result-mapping.ts:18-27` | `structuredContent.code = result.code`, generic | unchanged — the new code travels as-is |
| Core status mapping | `src/core/http.ts:8-14` | 401 and 403 → `AUTH_EXPIRED` for every provider | **unchanged**; the folio maps its own 403 provider-side |
| Transport | `src/core/http.ts:72-115` | non-2xx → `{ok:false,status,errorCode,body}` (body redacted, ≤500 chars); network/timeout → status 0, `PROVIDER_UNAVAILABLE`; 15 s timeout per request | used as-is, once per page |
| Partner-only 403 precedent | `src/providers/cloudbeds/tools.ts:115-131` (`PARTNER_ONLY_REFUSAL`, `classifyTransportFailure`) | provider-side remap of one 403 away from `AUTH_EXPIRED` | the precedent the folio's 403 follows; the folio does **not** consult the phrase (status only) |
| Provider's error text | `src/providers/cloudbeds/tools.ts:144-168` (`providerDetail`, `oneLine`) | parses `message` / `error` from a JSON body, one line, ≤300 chars | reused for the 403 detail and the 400 message; must be exported |
| v2 JSON host | `src/providers/cloudbeds/client.ts:25` (`V2_BASE_URL`), `:33` (`v2Path`), `:94-100` + `:196-207` (`getV2`) | GET only on `api.cloudbeds.com`, segments percent-encoded, caller passes the property header | add `postV2` beside it |
| JSON POST precedent | `src/providers/cloudbeds/client.ts:76-81` + `:181-188` (`postPayments`) | JSON body, `content-type: application/json`, caller headers | the shape `postV2` mirrors on the other base |
| Context | `src/providers/cloudbeds/context.ts:8` | `{ propertyID: string }` | the `X-Property-ID` value |
| Scope registered | `src/providers/cloudbeds/auth.ts:84` | `'read:payment'` in `REGISTERED_SCOPES` | the tool's `requiredScopes`; list unchanged |
| Tool to mirror | `src/providers/cloudbeds/tools.ts:557-583` (`get_reservation`) | `operator`, `subject-bound` on `reservationID`, `.strict()` input | the folio's metadata is the same |
| Insertion point | `src/providers/cloudbeds/tools.ts:589-615` (`get_reservation_rate_details`), next tool at `:617` | — | the folio tool goes right after it |
| `list_reservations` description | `src/providers/cloudbeds/tools.ts:442-456` | ends `'is status=canceled.'` | one sentence appended (contract §2) |
| `get_reservation_rate_details` description | `src/providers/cloudbeds/tools.ts:600-605` | ends `'… at most the one reservation.'` | one sentence appended (contract §2) |
| `readOnly` precedent | `src/providers/cloudbeds/tools.ts:1081`, `:1700`, `:1731`; published at `src/protocol/mcp-server.ts:64` | `readOnly: true // GET only …` → `readOnlyHint` | the folio sets it, with a comment that its POST only carries a filter |
| Manifest versions | `src/providers/cloudbeds/manifest.ts:78-83` | `schemaVersion: '2026-12-11'`, `providerVersion: '0.16.5'`, bump history in comments | new bump + its comment |
| Tool count / versions pinned | `src/providers/cloudbeds/__tests__/audience.test.ts:58`, `:72-73`, `:146` | 41 tools; `'2026-12-11'`; `'0.16.5'` | 42; the new versions |
| Customer set pinned | `src/providers/cloudbeds/__tests__/audience.test.ts:23-34` | the folio is not in it | unchanged (the folio is `operator`) |
| Scope guards | `src/providers/cloudbeds/__tests__/scopes.test.ts:15`, `:31-36`, `:64` | every tool scope registered; no dead registered scope; derived OAuth scopes pinned | pass unchanged (`read:payment` already used by `get_payment_options`) |
| Identity-policy guard | `src/providers/cloudbeds/__tests__/identity-policy.test.ts:41-52` | every `identityFields` entry exists in the schema | passes (`identityFields: []`) |
| Client test style | `src/providers/cloudbeds/__tests__/payments-client.test.ts:15-23` (`captureSpec`) | records each `RequestSpec` | extended for `postV2` |
| Provider test style | `src/providers/cloudbeds/__tests__/partner-only-endpoints.test.ts:22-40` | `createCloudbedsProvider({ fetchImpl })` + `callTool` with a `SecretString` credential | the folio's tool-level tests |
| CONTEXT.md | `CONTEXT.md:70-74` (`PROVIDER_AUTH_EXPIRED`: "a 401/403 a reconnect cannot fix is `PROVIDER_ERROR`"), `:150-152` (`ProviderErrorCode`) | the code set's glossary | new entry; the `AUTH_EXPIRED` sentence rewritten to its final version |
| ADR index | `docs/adr/README.md:15-16` (unnumbered house convention), `:49` (last row) | — | one row for the new ADR |
| Rationale doc | `docs/architecture-review.md:225-232` | the code set as a code block | the new line added |
| Request shape | `src/core/auth/http-request.ts:24-30` (`RequestSpec`) | method, url, headers, body — no per-request timeout | the budget is enforced in `folio.ts`, not by widening `RequestSpec` (no further core reach) |
| Per-request timeout | `src/core/http.ts:27` (`DEFAULT_TIMEOUT_MS = 15_000`), used by `src/core/provider-factory.ts:134-135` | every request aborts at 15 s | a page still in flight when the budget ends is abandoned and aborted there |
| The one caller's deadline | `xcale-backend/src/modules/mcp/mcp-client.ts:39` (per the CTO's record on #253) | the backend's MCP client gives up at 20 s | the 18 s budget sits under it |
| Contract probe | `scripts/contract-probe.mjs:1-30` | offline `server/discover` + `tools/list`; `--live` for a real call | the offline surface check |

**Genuinely new files** (no existing anchor — justified):
- `src/providers/cloudbeds/folio.ts` — the paging loop, page validation and output shaping. `tools.ts` is 2,566 lines;
  the provider already keeps a non-trivial read in its own module (`availability-calendar.ts`), and a pure module
  with an injected request is testable without the provider.
- `src/providers/cloudbeds/__tests__/folio.test.ts` — the folio's tests (paging, cap, VOIDED, errors, isolation).
- `src/providers/cloudbeds/__fixtures__/folioTransactions.page1.json`, `folioTransactions.page2.json` — two pages of
  the contract's §1.7 folio as Cloudbeds sends them.
- `src/core/__tests__/errors.test.ts` — pins the closed set exactly, so a code can only be added on purpose.
- `docs/adr/provider-scope-denied-error-code.md` — the unnumbered ADR the contract plans (§0, §1.6).

---

## 3. Target File Tree

```
src/core/
├── errors.ts                                   # MOD — SCOPE_DENIED: 'PROVIDER_SCOPE_DENIED'
├── http.ts                                     # CTX — status mapping unchanged
└── __tests__/errors.test.ts                    # NEW — the closed set pinned
src/protocol/result-mapping.ts                  # CTX — carries any code as-is
src/providers/cloudbeds/
├── client.ts                                   # MOD — postV2 (JSON POST on api.cloudbeds.com)
├── folio.ts                                    # NEW — readFolio: paging, validation, shaping, 403 → SCOPE_DENIED
├── tools.ts                                    # MOD — get_reservation_folio; two description lines; export providerDetail
├── manifest.ts                                 # MOD — schemaVersion, providerVersion, bump comment
├── auth.ts                                     # CTX — read:payment already registered (:84)
├── context.ts                                  # CTX — propertyID
├── __fixtures__/
│   ├── folioTransactions.page1.json            # NEW — 3 rows, nextPageToken, groups.default.totals wrong on purpose
│   └── folioTransactions.page2.json            # NEW — 2 rows, nextPageToken null, an unknown extra row field
└── __tests__/
    ├── folio.test.ts                           # NEW — §1.3–§1.8 of the contract
    ├── payments-client.test.ts                 # MOD — postV2 shaping
    └── audience.test.ts                        # MOD — 42 tools, new versions
CONTEXT.md                                      # MOD — PROVIDER_SCOPE_DENIED entry; AUTH_EXPIRED sentence
docs/adr/provider-scope-denied-error-code.md    # NEW — unnumbered ADR (number minted at merge)
docs/adr/README.md                              # MOD — index row
docs/architecture-review.md                     # MOD — the code block gains the line
docs/design/cloudbeds-reservation-folio/
└── api-contract.md                             # MOD — §0 status table: built / written
```

---

## 4. Per-File Changes (symbols, not bodies)

### `src/core/errors.ts` — MODIFIED (anchor `errors.ts:6-13`)

| Symbol | Kind | Signature | Intent | Seam |
|:--|:--|:--|:--|:--|
| `ProviderErrorCode.SCOPE_DENIED` | NEW member | `SCOPE_DENIED: 'PROVIDER_SCOPE_DENIED'` | The credential is valid but lacks the permission this tool needs; reconnecting the same way does not grant it. Appended last, nothing renamed. | `ProviderErrorCode` union widens; `result-mapping.ts:22` carries it; consumers treat an unknown code as a generic failure (ADR 0007) |
| file header comment | MODIFIED | — | Point to the new ADR beside 0007. | — |

### `src/core/__tests__/errors.test.ts` — NEW

| Symbol | Kind | Signature | Intent | Seam |
|:--|:--|:--|:--|:--|
| `describe('ProviderErrorCode is a closed set')` | NEW test | — | `Object.values(ProviderErrorCode)` equals exactly the seven strings; a removal or a rename fails. | `errors.ts` |

### `src/providers/cloudbeds/client.ts` — MODIFIED (anchors `client.ts:94-100` interface, `:196-207` impl)

| Symbol | Kind | Signature | Intent | Seam |
|:--|:--|:--|:--|:--|
| `CloudbedsClient.postV2` | NEW iface method | `postV2(segments: readonly string[], request: AuthedRequest, body: Record<string, unknown>, headers: Record<string, string>): Promise<RequestResult>` | JSON `POST` to `V2_BASE_URL` + `v2Path(segments)`; `content-type: application/json` plus caller headers; body `JSON.stringify`'d. The Accounting API answers JSON directly — callers read `res.ok` / `res.data`, never `unwrap()`. Fixed host, independent of the v1.3 `baseUrl` override. | called by `folio.ts` with `['accounting', 'v1.0', 'folios', 'transactions']` |
| `createCloudbedsClient(...).postV2` | NEW impl | as above | Mirrors `postPayments` on the other base. | `core/auth` materializer adds the Bearer |

### `src/providers/cloudbeds/folio.ts` — NEW

| Symbol | Kind | Signature | Intent | Seam |
|:--|:--|:--|:--|:--|
| `FOLIO_PAGE_LIMIT` | NEW const | `100` | The `limit` sent on every page (contract §1.3). | — |
| `FOLIO_MAX_PAGES` | NEW const | `50` | Page cap; a token after page 50 is an error, never a truncated folio. | — |
| `FOLIO_BUDGET_MS` | NEW const | `18_000` | The whole read's time budget, across pages, beside the cap. Not configurable. | the consumer's 20 s client timeout |
| `IReservationFolio`, `IFolioTotals`, `IFolioTransaction` | NEW exported types | as contract §1.5, verbatim | The tool's output types. `IFolioTransaction` keeps the index signature: rows are forwarded verbatim. | `tools.ts` handler's `ok(data)` |
| `ReadFolioOptions` | NEW type | `{ readonly pageLimit?: number }` | Default `FOLIO_PAGE_LIMIT`. A parameter of `readFolio` only — never in the tool's input schema, an env var or config; the tool never passes it, so it always sends 100. It exists so the live QA can run the same code multi-page on a short folio (IQ-7). | QA script only |
| `readFolio` | NEW fn | `readFolio(client: CloudbedsClient, request: AuthedRequest, propertyID: string, reservationID: string, opts?: ReadFolioOptions): Promise<ToolOutcome>` | Loop: body `{ sourceIdentifier, sourceKind: 'RESERVATION', includeTotal: true, limit }` (+ `pageToken` from page 2), header `X-Property-ID: propertyID`; validate each page; accumulate rows; stop when `nextPageToken` is absent or `null`; error on page 51, on a token equal to the one just sent, on a malformed page, on any non-2xx. Each page's request races what is left of `FOLIO_BUDGET_MS` (the core's 15 s abort still bounds it); when the budget is spent — mid-request or between pages — no further page is requested and the result is `PROVIDER_UNAVAILABLE`, `Cloudbeds folio did not finish within 18 s; not read`. Totals from the last page. Never throws; never returns partial data. | `postV2`; `ToolOutcome` (`core/tool.ts:12-22`) |
| `classifyFolioFailure` | NEW fn (module-private) | `classifyFolioFailure(res: Extract<RequestResult, { ok: false }>): ToolOutcome` | 403 → `PROVIDER_SCOPE_DENIED` with the contract's sentence plus `providerDetail(res.body)` when present, **decided by the status alone**; every other status keeps `res.errorCode` (401 → `AUTH_EXPIRED`, 400 → `INVALID_INPUT` with Cloudbeds' message, 429, 5xx/0) with the text `Cloudbeds folio failed (HTTP <status>)[: detail]`. | `providerDetail` from `tools.ts` |
| `parseFolioPage` | NEW fn (module-private) | `parseFolioPage(data: unknown, page: number): { ok: true; rows: IFolioTransaction[]; totals: IFolioTotals; foreignCurrencyTotals: unknown; nextPageToken: string \| null } \| { ok: false; missing: string }` | Accepts §1.4: `groups` a plain object whose every value has a `transactions` array; `totals` an object with numeric `count`, `totalDebit`, `totalCredit`, `currencyScale` and string `currency` (IQ-5); `nextPageToken` absent, `null` or a non-empty string (IQ-6). Rows are flattened group by group in received order, each spread verbatim with `group: <key>` and `voided: state === 'VOIDED'` added. `groups.*.totals` is read by nothing and copied nowhere. On failure, names what was missing for `Cloudbeds folio returned an unexpected page (page N): <what>`. | — |

### `src/providers/cloudbeds/tools.ts` — MODIFIED

| Symbol | Kind | Signature | Intent | Seam |
|:--|:--|:--|:--|:--|
| `providerDetail` | MODIFIED (exported) | `export function providerDetail(body: string): string \| undefined` (`tools.ts:146`) | Exported unchanged so `folio.ts` reuses the one rule for what of a body may reach error text. | `folio.ts` |
| `mcp_cloudbeds_list_reservations` description | MODIFIED (`tools.ts:442-456`) | — | Append the contract's §2 sentence: `dateModified` is property-local, a checkout normally sets it and any later edit does too; this list carries no `dateModifiedUTC`; `get_reservation_rate_details` returns it for one reservation. | published `tools/list` |
| `mcp_cloudbeds_get_reservation_rate_details` description | MODIFIED (`tools.ts:600-605`) | — | Append: the row carries `dateModified` (property-local) and `dateModifiedUTC` (the same moment in UTC). | published `tools/list` |
| `mcp_cloudbeds_get_reservation_folio` | NEW tool (after `tools.ts:615`) | `tool({ name, audience: 'operator', identityPolicy: { mode: 'subject-bound', identityFields: [], recordOwnershipField: 'reservationID', recordOwnershipKind: \`${SLUG}:reservation\`, recordAction: 'read' }, requiredScopes: ['read:payment'], readOnly: true, description, input: z.object({ reservationID: z.string().trim().min(1) }).strict(), handler })` | The contract's §1.1 description verbatim (where `dateModifiedUTC` lives is said by the two §2 lines above, as #252 asks). Handler: `readFolio(client, ctx.request, ctx.metadata.propertyID, args.reservationID)`. Comment on `readOnly`: the one call is a POST that carries only the search filter. | `folio.ts`; manifest bump |

### `src/providers/cloudbeds/manifest.ts` — MODIFIED (anchor `manifest.ts:78-83`)

| Symbol | Kind | Signature | Intent | Seam |
|:--|:--|:--|:--|:--|
| `cloudbedsManifest.schemaVersion` | MODIFIED | `'<build date>'`, or `'2026-12-11.2'` if the build lands on 2026-12-11 (`.3` for a later same-day bump) | `tools/list` changed; must differ from `dev`'s value (contract §4). | consumer's `tools/list` cache |
| `cloudbedsManifest.providerVersion` | MODIFIED | `'0.17.0'` (IQ-4) | New tool and new error code. | catalog |
| bump comment | MODIFIED | — | One paragraph in the file's style: the folio tool (#252), the two description lines, the code. | — |

### `src/providers/cloudbeds/__fixtures__/folioTransactions.page1.json`, `.page2.json` — NEW

Cloudbeds' page shape (§1.4), carrying the contract's §1.7 rows: page 1 has rows `9001`–`9003` under `groups.default`,
`nextPageToken: "tok-2"`, the whole-folio `totals` (`count: 5`, `700000` / `700000`, `COP`, `2`), and a
`groups.default.totals` with `totalDebit: -140000` (the observed wrong per-page value). Page 2 has `9004`–`9005`,
`nextPageToken: null`, the same top-level `totals`, and one row carrying an extra field the contract does not type
(e.g. `"guestName"` with a fake value) to prove verbatim forwarding. No real guest data.

### `CONTEXT.md` — MODIFIED (anchors `:70-74`, `:150-152`)

| Symbol | Kind | Intent |
|:--|:--|:--|
| **`PROVIDER_SCOPE_DENIED`** | NEW entry | The credential is valid but lacks the permission this tool needs; reconnecting the same way does not grant it — whoever owns the credential grants it. A consumer reads the code, never the message. _Avoid_: `PROVIDER_AUTH_EXPIRED` for it (a reconnect loop), `PROVIDER_ERROR` (nothing to act on). |
| **`PROVIDER_AUTH_EXPIRED`** | MODIFIED sentence | "a 401/403 a reconnect cannot fix is `PROVIDER_ERROR`" becomes: a missing permission the tool needs is `PROVIDER_SCOPE_DENIED`; any other 401/403 a reconnect cannot fix is `PROVIDER_ERROR`. Final version, no history. |
| **`ProviderErrorCode`** | MODIFIED | Name the new code in the list's example and point to the new ADR. |

### `docs/adr/provider-scope-denied-error-code.md` — NEW (unnumbered; the number is minted at merge by `scripts/number-adrs.ts`)

`# ADR: The closed error set gains PROVIDER_SCOPE_DENIED`. Status Accepted, decision makers: CTO (records on
xcale-backend#2900, 2026-12-11). Relates to 0001 and 0007 (amends 0007's set additively, does not supersede it).
Context: the folio's 403 is a missing permission on a credential that reads everything else; the core maps every 403 to
`AUTH_EXPIRED`, which asks for a reconnect that cannot grant it; `PROVIDER_ERROR` gives the consumer nothing to act on.
Decision: the code, its meaning, that it is provider knowledge with no consumer concept (any provider may return it for
the same fact), that a provider maps it **from the status of an endpoint whose 403 is known to mean a permission**,
never by reading message text, and that the core's generic mapping stays as it is. Alternatives: `AUTH_EXPIRED`
(reconnect loop), `PROVIDER_ERROR` + message matching on the consumer (fragile), changing `mapHttpStatusToErrorCode`
for all 403s (would hide real revocations, the failure `classifyEnvelopeFailure` documents). Consequences: consumers
that do not know the code treat it as a generic failure; xcale-backend learns it in its own build (#2900); the layer's
`.claude/rules/xcale-mcp-server-soul.md:71-72` sentence "a 401/403 a reconnect cannot fix is `PROVIDER_ERROR`" is
fixed through a `parked` issue on matesjara/xcale-harness, unblocked by #252's merge (§10).

### `docs/adr/README.md` — MODIFIED (after `:49`)

One index row: `provider-scope-denied-error-code` · Accepted · "`PROVIDER_SCOPE_DENIED` joins the closed set: a valid
credential lacking a tool's permission, mapped from the status of an endpoint known for it; core mapping unchanged".

### `docs/architecture-review.md` — MODIFIED (anchor `:225-232`)

The code block gains `SCOPE_DENIED: 'PROVIDER_SCOPE_DENIED', // valid credential, missing permission — no reconnect`.

### `docs/design/cloudbeds-reservation-folio/api-contract.md` — MODIFIED (anchor `:21-29`)

§0's five rows move to `built` / `written`, with the PR number. Nothing else in the contract changes.

**i18n / indexes / migrations**: none (stateless server).

---

## 5. Vertical Slices (ordered, /tdd-ready)

| # | Slice | Owns (writes) | Band | Depends on | DoD check |
|:--|:--|:--|:--|:--|:--|
| 1 | The code: `PROVIDER_SCOPE_DENIED` in the closed set, its glossary and its ADR | `src/core/errors.ts`, `src/core/__tests__/errors.test.ts`, `CONTEXT.md`, `docs/adr/provider-scope-denied-error-code.md`, `docs/adr/README.md`, `docs/architecture-review.md` | `foundation` | — | `errors.test.ts` red → green; `npm run typecheck` |
| 2 | The wire: `postV2` on the client | `client.ts`, `__tests__/payments-client.test.ts` | `foundation` | — | client test asserts URL `https://api.cloudbeds.com/accounting/v1.0/folios/transactions`, `POST`, JSON body string, `content-type`, `X-Property-ID`; segments percent-encoded |
| 3 | The reader: `readFolio` single page → multi-page → guards → the 18 s budget → error mapping | `folio.ts`, `__tests__/folio.test.ts`, `__fixtures__/folioTransactions.page{1,2}.json`, `tools.ts` (export of `providerDetail` only) | `foundation` (sequential) | #1, #2 | `folio.test.ts` (§7 list) green |
| 4 | The tool: registration, the two description lines, manifest, pinned counts | `tools.ts`, `manifest.ts`, `__tests__/audience.test.ts`, `__tests__/folio.test.ts` (tool-level cases) | `integration` | #3 | tool-level tests green, including the published schema without `pageLimit` and the two §2 description lines pinned; `audience`, `scopes`, `identity-policy` suites green; offline contract probe shows the tool |
| 5 | Verification: the gate, the contract status, the live read on La Cima | `api-contract.md` (§0 only) | `integration` | #4 | §8 gate; QA record on the PR |

TDD order inside slice 3 (one red-green each): one page with no token → rows tagged, totals, `pagesRead: 1`; two
pages from the fixtures → order kept, `pageToken` on page 2, totals from the last page; VOIDED rows kept and tagged;
`groups.*.totals` absent from the output; extra field forwarded; 51 pages → cap error; repeated token → error;
malformed pages; the 18 s budget (a hung page, a slow multi-page read); each HTTP status; a failure on page 2 returns
no rows.

- [ ] Slice 1
- [ ] Slice 2
- [ ] Slice 3
- [ ] Slice 4
- [ ] Slice 5

---

## 6. Subagent Delegation Map

**Recommendation for this plan**: **Solo.** No independent slice and about 16 files, most of them one-line or
documentation edits; slices 1–5 form one sequential chain. Under the threshold (> 4 independent slices or > ~12 substantial files).

**Sub-issues (Step 6b)**: none. Neither trigger holds — no two slices have disjoint footprints that could build in
parallel (3 and 4 share `tools.ts`), and the diff is small enough to review as one PR. #252 stays 1:1:1.

| Band | Owner | Slices | Notes |
|:--|:--|:--|:--|
| Foundation | Orchestrator, sequential | #1, #2, #3 | The code, the client method and the reader everything else uses |
| Integration | Orchestrator | #4, #5 | Registration, versions, gate, live QA |

No delegation briefs: nothing fans out.

---

## 7. Test Strategy

| Layer | What's tested | How | Command |
|:--|:--|:--|:--|
| Core | The closed set is exactly seven codes | Vitest unit (`errors.test.ts`) | `npm test` |
| Client | `postV2` shaping | `captureSpec` (`payments-client.test.ts`) | `npm test` |
| Reader | Paging, guards, shaping, mapping (list below) | `readFolio` with an injected `AuthedRequest` returning queued `RequestResult`s; fixtures | `npm test` |
| Tool | Input validation, metadata, the whole call path through the materializer | `createCloudbedsProvider({ fetchImpl })` + `callTool` (as `partner-only-endpoints.test.ts:22-40`) | `npm test` |
| Published surface | The tool in `tools/list` with `readOnlyHint`, `_meta` audience and identity policy; 42 tools | `audience.test.ts` over the real `tools/list` handler; `node --import tsx scripts/contract-probe.mjs --provider cloudbeds` (offline) | `npm test`, probe |
| Static | Whole change | `tsc`, Prettier | `npm run typecheck`, `npm run format:check` |
| Live (read-only) | La Cima's folios at `limit: 100` | QA run, below | recorded on the PR |

**`folio.test.ts` must cover** (each one assertion-backed, each row of contract §1.6 a test):

- *Wire and isolation (§1.3, §1.8):* every outgoing page is `POST https://api.cloudbeds.com/accounting/v1.0/folios/transactions`
  with `X-Property-ID` equal to `ctx.metadata.propertyID`, a JSON body `{ sourceIdentifier, sourceKind: 'RESERVATION',
  includeTotal: true, limit: 100 }`, `pageToken` present from page 2 only and equal to the previous `nextPageToken`;
  no `sourceId`, `includeVoided`, `nextPageToken` or `propertyID` key in the body; at the tool level, the Bearer is the
  credential handed in and the property comes from metadata, never from input (a `propertyID` in the arguments is
  refused by `.strict()`).
- *Multi-page folio:* the two fixtures → five rows in received order, `pagesRead: 2`, `totals` from page 2,
  `foreignCurrencyTotals: null`; the output has no `groups` key and no row carries the page's `-140000`.
- *Many pages:* a generated 7-page folio (rows `1..n`, distinct tokens) → all rows, `pagesRead: 7`; totals differing
  between pages → the last page's wins.
- *The cap:* 50 pages each with a token → `PROVIDER_ERROR`, `Cloudbeds folio exceeds 50 pages; not read`, exactly 50
  requests made, no `data`. 50 pages with the 50th's token `null` → `ok`, `pagesRead: 50`.
- *The 18 s budget (vitest fake timers):* a first page that never answers → after 18 s, `PROVIDER_UNAVAILABLE`,
  `Cloudbeds folio did not finish within 18 s; not read`, no `data`; three pages each answering after 7 s → page 3 is
  never fully read, the result is `PROVIDER_UNAVAILABLE` and no rows escape; no request is made after the budget is
  spent; a two-page read that finishes in 17 s → `ok`.
- *Repeated token:* page 2 answers the token page 1 sent → `PROVIDER_ERROR`, `… same page token twice; not read`.
- *VOIDED rows:* rows with `state: 'VOIDED'` are returned with `voided: true`; `state: null` and an unknown state
  (`'ADJUSTED'`) → `voided: false`, state verbatim; the tool sums nothing and never re-derives `totals`.
- *Verbatim rows:* every field of a fixture row, the untyped extra field included, is deep-equal in the output apart
  from the added `group` and `voided`; a row lacking a field has it absent, not `null`.
- *Shape guards:* `groups` missing, `groups` an array, a group without a `transactions` array, `totals: null`, `totals`
  missing `totalDebit`, `nextPageToken: ""`, `nextPageToken: 42`, a 200 with a non-object body → `PROVIDER_ERROR`,
  `Cloudbeds folio returned an unexpected page (page N): <what>`; asserted also on page 2 so no partial rows escape.
- *Not errors:* a second group (rows tagged with each key), `totalCredit > totalDebit`, non-null
  `foreignCurrencyTotals` and `routingContext`, a currency other than COP → all `ok`, verbatim.
- *403 mapping:* a 403 with `{"message":"ACCESS_DENIED"}` → `PROVIDER_SCOPE_DENIED`, message = the contract's
  sentence + ` ACCESS_DENIED`; a 403 with an HTML or empty body → the sentence alone; a 403 carrying the partner-only
  phrase → still `PROVIDER_SCOPE_DENIED` (status only); a 403 on page 2 → the same code, no rows. Regression guard: a
  403 on `get_reservation` through the same provider is still `PROVIDER_AUTH_EXPIRED`.
- *Other statuses:* 401 → `PROVIDER_AUTH_EXPIRED`, `Cloudbeds folio failed (HTTP 401)`; 400 with
  `{"message":"Provide either sourceId or sourceIdentifier"}` → `PROVIDER_INVALID_INPUT` carrying that message; 429 →
  `PROVIDER_RATE_LIMITED`; 503 and a thrown fetch (status 0) → `PROVIDER_UNAVAILABLE`; the error text never carries a
  body that is not a parsed `message`/`error` string.
- *Input (tool level):* `reservationID` missing, `""` or `"   "` → `PROVIDER_INVALID_INPUT` and **no** HTTP call;
  `" 4Q7K2M9XTA "` is sent trimmed.
- *`pageLimit` is not published (tool level, IQ-7):* the published `inputSchema` of the folio tool has exactly one
  property, `reservationID`, and no `pageLimit`; a call with `pageLimit` in the arguments is refused by `.strict()`;
  every page the tool sends carries `limit: 100`.
- *The §2 description lines (tool level):* `list_reservations`' published description contains the sentence that its
  rows carry no `dateModifiedUTC` and that `get_reservation_rate_details` returns it; `get_reservation_rate_details`'
  contains the sentence that the row carries `dateModified` (property-local) and `dateModifiedUTC` (UTC).

**Live QA on La Cima (read-only, slice 5).** The POST is a search and writes nothing; no other call is made.
1. Credential: La Cima's stored `cbat_` key, decrypted in memory with xcale-backend's own `decrypt()` and Doppler
   `xcale/prd` exactly as the 2026-12-10/11 spikes did — never printed, never written to disk, never on a command line.
2. A throwaway `tsx` script outside the repo (deleted after) calls `createCloudbedsProvider().callTool('mcp_cloudbeds_get_reservation_folio', …)`
   in-process with that `SecretString` and La Cima's `propertyID` in metadata — the same code path as a `tools/call`.
3. Pick the folio most likely to pass 100 rows (the longest checked-out stays by nights, from `list_reservations`).
   If one has `pagesRead ≥ 2` at `limit: 100`, record it. If none passes 100 rows, the fallback calls `readFolio`
   directly with `pageLimit: 3` (IQ-7) on a long folio to observe a multi-page read on live data, and records that no
   >100-row folio was found. The tool cannot take `pageLimit`, so the fallback script builds its own pieces:
   `createCloudbedsClient()` and an `AuthedRequest` that adds `Authorization: Bearer <key>` (revealed in memory from
   the `SecretString`) to the `RequestSpec` and sends it with the core's `sendRequest`.
4. On each folio read (≥ 10, including one with VOIDED rows): record `pagesRead`, row count against `totals.count`,
   the non-VOIDED positive / negative sums against `totalDebit` / `totalCredit`, and `totalDebit` against
   `get_reservation`'s `total`. Only counts, amounts, statuses and dates go on the PR; no guest data.
5. The 403 body for a key without `read:payment` is **not** part of this QA (no such key exists); it stays the
   consumer's OAuth release gate (R-1, observation 6) and a follow-up issue (§10).

The `mcp-contract-qa` gate reads the offline probe and this record.

---

## 8. Definition of Done — the gate

- [ ] Slices 1–5 ticked (§5).
- [ ] `cd xcale-mcp-server && npm run typecheck` clean.
- [ ] `cd xcale-mcp-server && npm run format:check` clean.
- [ ] `cd xcale-mcp-server && npm test` green — `folio.test.ts`, `errors.test.ts`, `payments-client.test.ts`,
      `audience.test.ts`, `scopes.test.ts`, `identity-policy.test.ts`, `partner-only-endpoints.test.ts` and every
      conformance suite.
- [ ] Offline probe: `node --import tsx scripts/contract-probe.mjs --provider cloudbeds` lists
      `mcp_cloudbeds_get_reservation_folio` with `readOnlyHint`, its schema (`reservationID` only, `additionalProperties: false`)
      and the two new description lines; the manifest shows the new `schemaVersion`.
- [ ] Live QA on La Cima recorded on the PR (§7).
- [ ] The ADR file, the README row, `CONTEXT.md` and the contract's §0 updated in the same PR.
- [ ] Commit checkpoints: one commit per green slice (`feat(core): …`, `feat(cloudbeds): …`, `docs(adr): …`), one
      branch, one PR to `dev` closing #252 by URL.
- [ ] **Escalation, not merge:** the PR reaches `src/core/errors.ts`, so the lane stops with a green PR and escalates
      to a person (ADR 0017); the PR body says so in its first line.
- [ ] At the build's merge, the follow-ups of §10 are filed or unblocked.
- [ ] Ready for archival at the `/git-workflow` Release step (Release dev→main, after the prod soak window).

---

## 9. Risks & Rollback

| Risk | Impact | Mitigation / Rollback |
|:--|:--|:--|
| A consumer that switches exhaustively on codes breaks on the new one | M | ADR 0007 already requires unknown codes to be treated generically; the consumer (xcale-backend#2900) is the only one and learns the code in its own build. Rollback: remove the member, the entry and the tool — nothing persisted. |
| A Cloudbeds 403 that is really a revoked key reads as `SCOPE_DENIED` | L | The contract's ordering: the consumer's sweep calls `list_reservations` first, which reports a revoked key as `AUTH_EXPIRED`. Only this tool maps 403 differently. |
| Cloudbeds clamps `limit` below 100 silently | L | Paging reaches the end whatever the size; the cap (5,000 rows nominal) is the only bound, and it errors rather than truncates. |
| A long folio outlasts the caller | L | The 18 s budget returns `PROVIDER_UNAVAILABLE` before the backend's 20 s timeout, and paging stops. Folios observed run 1–19 rows (one page). A folio needing more than ~18 s of Cloudbeds time cannot be read by this tool until the backend raises its timeout for this call — a backend call for #2900. |
| Cloudbeds changes a row's fields | L | Rows are verbatim; only `state` feeds `voided`, and `groups` / `totals` shape changes error instead of guessing. |
| Release: `schemaVersion` equal to `dev`'s | M | The bump rule in §4 (`2026-12-11.2` on a same-day build) and the pinned value in `audience.test.ts`. |

Everything is additive and stateless: reverting the PR's merge commit (`git revert -m 1`) removes it whole.

---

## 10. Follow-ups outside this build

| Follow-up | Where | Filed by | When |
|:--|:--|:--|:--|
| Fix `.claude/rules/xcale-mcp-server-soul.md:71-72` ("a 401/403 a reconnect cannot fix is `PROVIDER_ERROR`") to name `PROVIDER_SCOPE_DENIED` | an issue on matesjara/xcale-harness, labeled `parked`, saying it is unblocked by the merge of #252 | the session that merges this plan | at this plan's merge; the sentence stays true until #252 ships |
| Observe the 403 body Cloudbeds returns to a key or token without `read:payment` (contract §6, not observed) and record it; the tool's mapping is by status and does not depend on it | an issue on matesjara/xcale-mcp-server, linked to the consumer's OAuth release gate (R-1, observation 6, xcale-backend#2900) | the session that merges #252's build | at the build's merge |

---

## Appendix — Implementation Questions, decided

The technical calls the contract left open, decided by the CTO on
[PR #253](https://github.com/matesjara/xcale-mcp-server/pull/253#issuecomment-7613056411).

| # | Question | Blocks | Decision |
|:--|:--|:--|:--|
| IQ-1 | How does the client reach the Accounting host? | Slice 2 | `[CTO]` A generic `postV2(segments, request, body, headers)` on `api.cloudbeds.com`, the POST twin of `getV2`, called with `['accounting','v1.0','folios','transactions']` — not an accounting-specific method. |
| IQ-2 | Where does the paging logic live? | Slice 3 | `[CTO]` A new module `folio.ts` with a pure `readFolio`, not inline in `tools.ts`. |
| IQ-3 | Where is the 403 mapped? | Slice 3 | `[CTO]` Provider-side in `folio.ts`, by status alone, for this endpoint only; `core/http.ts`'s `mapHttpStatusToErrorCode` is not touched, so every other tool keeps 403 → `AUTH_EXPIRED`. The partner-only phrase is not consulted. |
| IQ-4 | Which `providerVersion`? | Slice 4 | `[CTO]` `0.17.0` — a new tool plus a new error code is a minor step, not a patch. `schemaVersion` per contract §4. |
| IQ-5 | How strict is "a page not of the shape of §1.4"? | Slice 3 | `[CTO]` Strict on what the tool returns or relies on: `groups` a plain object, each group's `transactions` an array, `totals` an object with numeric `count`/`totalDebit`/`totalCredit`/`currencyScale` and string `currency`. Row contents are never validated. |
| IQ-6 | `nextPageToken: ""` or a non-string? | Slice 3 | `[CTO]` Unexpected page (`PROVIDER_ERROR`), not "last page": treating it as the end could truncate a folio, and an empty token cannot be sent back. Only absent or `null` ends paging. |
| IQ-7 | How does QA observe a multi-page read if no folio passes 100 rows? | Slice 5 | `[CTO]` `pageLimit` is a parameter of `readFolio` only (default 100) — never in the tool's input schema, an env var or config — so the live QA runs the same code at `limit: 3`; a test pins that the published schema has no such field and that the tool always sends 100. |
| IQ-8 | A total deadline across pages? | Slice 3 | `[CTO]` Yes: `FOLIO_BUDGET_MS = 18_000` in `folio.ts`, beside the cap, under the backend client's 20 s. Each page gets the core's timeout or what is left of the budget, whichever is smaller — realized in `folio.ts` by racing each request against the remaining budget, since `RequestSpec` carries no timeout and widening it would add core reach. Spent → `PROVIDER_UNAVAILABLE` (contract §1.6's timeout row), never a partial folio. |
| IQ-9 | The `PROVIDER_AUTH_EXPIRED` sentence that says a non-reconnectable 403 is `PROVIDER_ERROR` | Slice 1 | `[CTO]` Rewritten in `CONTEXT.md` in the build. The same sentence in the layer's `xcale-mcp-server-soul.md:71-72` is fixed through a `parked` issue on matesjara/xcale-harness, filed by the session that merges this plan and unblocked by #252's merge (§10) — no harness PR from this work. |
