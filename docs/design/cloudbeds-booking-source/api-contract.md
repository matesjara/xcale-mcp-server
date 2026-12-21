# Cloudbeds booking source — API Contract (provider delta)

> Consumer: matesjara/xcale-backend#2987 (booking attribution) · Leaf: matesjara/xcale-mcp-server#239 (C1)
> Backend contract: xcale-backend `docs/design/booking-attribution/api-contract.md` § 9 and § 9b
> Status: in build · Date: 2026-12-09

A Cloudbeds reservation is filed under a **source** (Settings → Property → Sources). Today
`mcp_cloudbeds_create_reservation` cannot name one, so every reservation lands on the default source,
Website/Booking Engine (`s-1`). This delta lets the caller name a primary source. It is additive and
changes nothing for a caller that does not send it. This document restates, for this provider, the
backend contract's § 9 (the provider side); the decisions belong to the backend's design
(`booking-attribution/feature-design.md`, AD-10).

## 0. Evidence provenance

Everything here is taken from the backend's design documents; nothing was observed again for this leaf.

| Tag             | Source                                                                                                                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **[SPEC]**      | Cloudbeds' published `postReservation` spec: the `sourceID` request field.                                                                                                                                                                                                                             |
| **[WIRE]**      | `getSources` of Bio Habitat and of Soy Local Provenza, read 2026-11-17: each source is `{ sourceID, sourceName, isThirdParty, status, … }`; a primary source is `isThirdParty: false`, active is `status: true`; ids of the form `s-{digits}` (Bio Habitat `s-1195759`, Provenza `s-297233360195712`). |
| **[VALIDATOR]** | Cloudbeds' own validator on `getReservations`, which rejects `s-{id}-1` for a primary source, with the words of the spec (feature design Q-1, CTO record 2026-11-17: matesjara/xcale-backend#2987, comment 6960356954).                                                                                |
| **[CREATION]**  | Observed once, Bio Habitat, 2026-11-17: `postReservation` with `sourceID=s-1195759` answered 200; `getReservation.sourceID` was `s-1195759`; `grandTotal` equalled the quote; the test reservation was cancelled (matesjara/xcale-backend#2987, comment 6962576672).                                   |

The spec, `getSources` and the validator agree on the form `s-{id}`, without a suffix (Q-1, resolved for the
contract on 2026-11-17).

## 1. Tools in this contract

| Tool                               | Change                                        |
| ---------------------------------- | --------------------------------------------- |
| `mcp_cloudbeds_create_reservation` | **Extended** — one optional input, `sourceID` |

No new tool, no new scope (`postReservation` is already `write:reservation`), no change to `get_property_configuration`:
its `sources` part already passes each source intact, with `sourceID`, `isThirdParty` and `status`
(`cloudbeds-booking-source-charges/api-contract.md` § 0).

## 2. `mcp_cloudbeds_create_reservation` (extended)

### 2.1 Input

All existing fields are unchanged (the schema stays `.strict()`). One is added:

```ts
sourceID: z.string()
  .regex(/^s-\d+$/)
  .optional();
```

- The value is the `sourceID` of a **primary** source as `get_property_configuration.sources` returns it, for
  example `"s-1195759"`. Absent means Website/Booking Engine, as today.
- Accepted: `^s-\d+$` only. Rejected by the schema, before any call to Cloudbeds, with `PROVIDER_INVALID_INPUT`:
  `"ss-12-1"` (a third-party source), `"s-12-1"` (a suffixed id), `""` and `"12"`.
- The server does not check that the source exists, is active or is primary: it knows the shape, not the
  property's configuration. Cloudbeds answers for that (§ 2.3).

### 2.2 Wire mapping

`sourceID` goes to `postReservation` as the same form field, as given: no translation, no suffix. It travels with
the other fields, form-encoded. When it is absent the field is not sent, so the request body is the one the tool
sent before this change, byte for byte.

### 2.3 Errors

No new error. A source Cloudbeds refuses (deleted since it was read, inactive) comes back through the tool's one
unwrap as the provider's own words, like any other `postReservation` refusal. What Cloudbeds answers when a
`sourceID` was deleted between the quote and the creation is not observed yet; it is to be observed only in the
sandbox, never by deleting a hotel's source (backend contract § 9b.9). Until then a refusal is reported with
Cloudbeds' words and is not retried.

### 2.4 If Cloudbeds ever rejects `s-{id}` on creation

The backend's contract keeps a fallback: translate to `s-{id}-1` inside the tool without changing its input
(AD-10). [CREATION] observed `s-{id}` accepted, and [VALIDATOR] rejects the suffixed form for a primary source, so
no translation is built. It would be a change to this document first.

## 3. Compatibility

Additive (ADR 0001). A caller that does not send `sourceID` gets today's behaviour. `schemaVersion` and
`providerVersion` of the manifest move, because the published `tools/list` changes (a new input and a new sentence in
the description).

## 4. Out of scope

- Which source a tenant chooses, falling back to `s-1`, and keeping the choice are the consumer's (xcale-backend).
- Erbon and LobbyPMS do not change in this server: they already send `idSource`/`idSegment` and `channel`.
