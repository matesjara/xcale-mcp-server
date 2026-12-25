# Cadenax sync fixtures

**Recorded** on 2026-12-25 against Cadenax staging (`staging-api-cofinet.cadenax.com`), office `USA`, read-only GETs,
with the `sync` key (role `manager`, purpose `sync`) and, for the refusal, the `agent` / `sales` key. Then anonymized and
trimmed. The contract they come from is `docs/design/cadenax-provider/api-contract.md` › _Sync feed_.

| Fixture                                                   | Kind                                                                                                                           |
| :-------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------- |
| `whoami-sync.json`                                        | Recorded — `GET /auth/me` with the sync key                                                                                    |
| `whoami-agent-sales.json`                                 | Recorded — `GET /auth/me` with the agent key (`purpose: agent`, `role: sales`): the refusal's input                            |
| `changes-page-1.json`                                     | Recorded — a page with `hasMore: true`, trimmed to one company, two contacts (phone reachable, phone missing), one reservation |
| `changes-page-last.json`                                  | Recorded — the final page, `hasMore: false`, trimmed to one delivery and one contract                                          |
| `changes-empty.json`                                      | Recorded — resuming from the final cursor: `data: []`, `hasMore: false`, a cursor still returned                               |
| `error-invalid-cursor.json`                               | Recorded — `400`, a garbage `since`                                                                                            |
| `error-invalid-limit.json`                                | Recorded — `400`, `limit=1001` and above (`maxLimit: 1000`)                                                                    |
| `error-office-unknown.json`, `error-office-required.json` | Recorded — `400`, an unknown office and none                                                                                   |
| `error-forbidden-role.json`                               | Recorded — `403 Insufficient permissions`, the agent key (role `sales`) on `/sync/changes`                                     |

**Redacted.** Ids are replaced with placeholders (`64f0000000000000000000xx`); company, contact, owner and warehouse
names, emails and phones are faked (`Example …`, `+15550000001`); every timestamp is `2030-01-01T00:00:00.000Z` and every
`version` its epoch-millisecond twin (`1893456000000`); money, quantities and document numbers are fake; the key's id,
name and expiry are placeholders and the key itself was never written down. The cursors are re-encoded with the same
shape (base64url of `{ v, s: { <kind>: { t, i } } }`) over placeholder positions.

**Trimmed.** Real pages hold up to 1000 rows; these keep one or two of each kind, with every field name and nesting exactly
as Cadenax sent them, and `hasMore`, `cursor` and `scope` whole.

**Not recorded.** A `sync` key whose role is below `manager` (staging has none; the tests derive it from `whoami-sync.json`
with `role: "sales"`), a `429` and a `5xx` (not provoked), a deletion row (`op` was `upsert` on all 5,725 rows read) and an
office in migration mirror.
