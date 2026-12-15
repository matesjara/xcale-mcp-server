# Cadenax fixtures

**Recorded** on 2026-12-15 against Cadenax staging with a `cof_stag_` key of the USA office, then anonymized: ids
replaced, names, contacts and money values faked, lists cut to two rows. The contract they come from is
`docs/design/cadenax-provider/api-contract.md`.

| Fixture                                         | Kind                                                                   |
| :---------------------------------------------- | :--------------------------------------------------------------------- |
| `whoami.json`                                   | Recorded — `GET /auth/me`                                              |
| `lots-search.json`                              | Recorded — `GET /lots/search`                                          |
| `reservation.json`                              | Recorded — `GET /reservations/{id}`                                    |
| `contracts-expiring.json`                       | Recorded — `GET /contracts/expiring` (a plain array)                   |
| `error-validation.json`, `error-not-found.json` | Recorded — a 400 validation failure and a 404                          |
| `staff-by-phone.json`                           | Documented — the `found: true` answer, never observed (no staff phone) |
| `whoami-two-offices.json`                       | Documented — a key that reaches two offices, never issued              |

The tools return Cadenax's payload untouched, so the tests assert the envelope and the request, never the fields
of a row.
