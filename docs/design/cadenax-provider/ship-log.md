# Ship Log — cadenax-provider

- **Status:** on-dev
- **Released to prod:** not yet
- **Related:** feature-design.md · implementation-plan.md · api-contract.md (observed 2026-12-15)

## Build notes & deviations

- Built against shapes read from Cadenax's source, tests and OpenAPI (`CofinetCol/cofinet-backend` `main` at `bf7ce56`), then observed against Cadenax staging on 2026-12-15 (`api-contract.md`). The fixtures are anonymized recordings, except `whoami-two-offices.json` (a multi-office key was never issued) (`src/providers/cadenax/__fixtures__/README.md`).
- A paginated search drops an unknown argument instead of refusing it: `definePaginatedList` merges the pagination input and the merged schema is not strict. The office still comes only from the connection; the tests assert the request.
- No logo: Cadenax's mark has not been supplied, so `logoUrl` is omitted.
- The ten write tools (matesjara/xcale-mcp-server#233) are built to the write wire observed on 2026-12-25 (`api-contract.md` › Writes, `__fixtures__/write-*.json`); the routes Cadenax's staging was not called on — the reservation update, contracts, delivery orders, companies and contacts — are read from Cadenax's OpenAPI and source (`cofinet-backend` `main`, 2026-12-25). `POST /companies` takes the connection's office in the body as well as the query, as Cadenax's validator requires. A delivery order goes through `POST /deliveries`, the route behind Cadenax's idempotency ledger, with its allocation in kilograms.

## Ship Log

### Migrations

- N/A (stateless server, no migration)

### Manual UI / QA (dev period)

- 2026-11-23 `scripts/contract-probe.mjs --provider cadenax` (offline): catalog entry and 11 published tools; the two control-plane tools absent from `tools/list`. Adjustment: none.
- 2026-12-15 first observed calls with a staging key (`cof_stag_`, office USA): every read through `scripts/contract-probe.mjs --live`, `ok`; `resolve_staff_by_phone` observed with `found: true`; fixtures recorded and anonymized; corrected where the wire differs — staging's key prefix redacted from error messages, a validation failure's reason forwarded, the expiring-contracts description matched to its plain array; `api-contract.md` written · matesjara/xcale-mcp-server#232 (first observed calls with a development key)

### Feature flags / config

- `CADENAX_BASE_URL` on **dev** — ✅ 2026-12-15, `https://staging-api-cofinet.cadenax.com/api` (Doppler `xcale-mcp-server/dev`; the key for probes is `CADENAX_STAGING_API_KEY`) · matesjara/xcale-mcp-server#232
- `CADENAX_BASE_URL` on **prod** — N/A (empty means production)

### Deploy verification (prod)

- [ ] Deploy verification: re-observe companies/contacts search scope with a sales key (prod-task matesjara/xcale-mcp-server#256, re-observe the client searches' scope)
- [ ] `whoami` with a production key connects one office — ⬜ pending, tracked in prod-task matesjara/xcale-mcp-server#257 (the first observed calls, matesjara/xcale-mcp-server#232, are done)
- [ ] The first write in production — a reservation created and cancelled by a named staff member through xcale, its key replayed once — ⬜ pending, tracked in prod-task matesjara/xcale-mcp-server#275
- [ ] The staff-phone backfill on Cadenax's side (`npm run backfill:user-phone-e164`) runs in production (prod-task matesjara/xcale-mcp-server#257); a staff member whose phone was never backfilled reads `found: false` — ⬜ pending

## Known gaps at ship

- The writes observed on staging are the reservation's create, create-from-lots and cancel; the other write routes are read from Cadenax's source and first meet the wire in production (prod-task matesjara/xcale-mcp-server#275)
- The sync pull → `parked` issue matesjara/xcale-mcp-server#234 (the sync cursor tool)
- The client book: the scope of `companies/search` and `contacts/search` is read from Cadenax's source and not yet confirmed on the wire → matesjara/xcale-mcp-server#256
- The sync key gets its own provider entry, `cadenax-sync` (CTO, 2026-12-18; matesjara/xcale-backend#602); #234 is rescoped to it
- A key that reaches several offices cannot connect (design AD-2), so there is no cross-office agent yet
