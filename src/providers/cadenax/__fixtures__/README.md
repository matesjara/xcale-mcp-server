# Cadenax fixtures

**Recorded** on 2026-12-15 against Cadenax staging with a `cof_stag_` key of the USA office, then anonymized: ids
replaced, names, contacts and money values faked, lists cut to two rows. The recordings of Cofinet's lots, reservation and expiring contracts were further scrubbed: warehouse, country, origin, variety and process names, stock and contract quantities, package sizes, sequence numbers and every date were replaced with visibly fake values (dates all `2030-01-01`), keeping each shape. The contract they come from is
`docs/design/cadenax-provider/api-contract.md`.

| Fixture                                         | Kind                                                                                         |
| :---------------------------------------------- | :------------------------------------------------------------------------------------------- |
| `whoami.json`                                   | Recorded — `GET /auth/me`                                                                    |
| `lots-search.json`                              | Recorded — `GET /lots/search`                                                                |
| `reservation.json`                              | Recorded — `GET /reservations/{id}`                                                          |
| `contracts-expiring.json`                       | Recorded — `GET /contracts/expiring` (a plain array)                                         |
| `error-validation.json`, `error-not-found.json` | Recorded — a 400 validation failure and a 404                                                |
| `staff-by-phone.json`                           | Recorded — `GET /users/by-phone`, the `found: true` answer                                   |
| `whoami-two-offices.json`                       | Documented — a key that reaches two offices, never issued                                    |
| `write-*.json` (eleven)                         | Recorded 2026-12-25 — the write wire, each `{ request, response: { status, body } }` (below) |

**The `write-*` recordings** (2026-12-25, staging, USA, an `agent` / `sales` key): `write-create-reservation` and
`write-create-reservation-replay` (the same key and body, answered with the stored result), `write-create-from-lots`,
`write-cancel-reservation` and `write-cancel-reservation-again`, and the refusals `write-error-key-reused` (409),
`write-error-acting-user-required` and `write-error-acting-user-unknown` (403), `write-error-insufficient-stock` (400),
`write-error-price-review` (422) and `write-error-office-denied` (403). The acting user, client, lot and reservation ids
are placeholders (`64f0000000000000000000b1`…), the key is a made-up 47-character `xc1_` string, and money, quantities,
dates, the reservation number and the lot's sku are fake. Every reservation behind them was cancelled.

The tools return Cadenax's payload untouched, so the tests assert the envelope and the request, never the fields
of a row.
