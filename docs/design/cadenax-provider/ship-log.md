# Ship Log — cadenax-provider

- **Status:** on-dev
- **Released to prod:** not yet
- **Related:** feature-design.md · implementation-plan.md · no api-contract.md until the first observed calls

## Build notes & deviations

- Built against shapes read from Cadenax's source, tests and OpenAPI (`CofinetCol/cofinet-backend` `main` at `bf7ce56`); no key existed, so nothing was called and the fixtures are not recordings (`src/providers/cadenax/__fixtures__/README.md`).
- A paginated search drops an unknown argument instead of refusing it: `definePaginatedList` merges the pagination input and the merged schema is not strict. The office still comes only from the connection; the tests assert the request.
- No logo: Cadenax's mark has not been supplied, so `logoUrl` is omitted.

## Ship Log

### Migrations

- N/A (stateless server, no migration)

### Manual UI / QA (dev period)

- 2026-11-23 `scripts/contract-probe.mjs --provider cadenax` (offline): catalog entry and 11 published tools; the two control-plane tools absent from `tools/list`. Adjustment: none.
- 2026-12-15 first observed calls with a staging key (`cof_stag_`, office USA): every read through `scripts/contract-probe.mjs --live`, `ok`; fixtures recorded and anonymized; corrected where the wire differs — staging's key prefix redacted from error messages, a validation failure's reason forwarded, the expiring-contracts description matched to its plain array; `api-contract.md` written · matesjara/xcale-mcp-server#232 (first observed calls with a development key)

### Feature flags / config

- `CADENAX_BASE_URL` on **dev** — ✅ 2026-12-15, `https://staging-api-cofinet.cadenax.com/api` (Doppler `xcale-mcp-server/dev`; the key for probes is `CADENAX_STAGING_API_KEY`) · matesjara/xcale-mcp-server#232
- `CADENAX_BASE_URL` on **prod** — N/A (empty means production)

### Deploy verification (prod)

- [ ] `whoami` with a production key connects one office — ⬜ pending, and not before the first observed calls on dev · matesjara/xcale-mcp-server#232

## Known gaps at ship

- Write tools → `parked` issue matesjara/xcale-mcp-server#233 (Cadenax write tools)
- The sync pull → `parked` issue matesjara/xcale-mcp-server#234 (the sync cursor tool)
- An office key reads the whole client book over live REST → Cadenax's to decide, CofinetCol/cofinet-backend#787
- A key that reaches several offices cannot connect (design AD-2), so there is no cross-office agent yet
