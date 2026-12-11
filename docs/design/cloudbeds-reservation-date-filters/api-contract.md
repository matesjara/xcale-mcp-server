# Cloudbeds reservation date filters — API Contract (provider delta)

> Last modified: 2026-12-11
> Consumer: matesjara/xcale-backend#5727 (L5c), its contract §9.1 (`docs/design/tenant-results-dashboard/api-contract.md`)
> Leaf: matesjara/xcale-mcp-server#243 (L4 of matesjara/xcale-backend#4941) · CTO decision: 2026-12-10, on the issue
> Status: built (#250)

`mcp_cloudbeds_list_reservations` can list reservations by when they were created and by when they were last
modified. Two optional pairs are added under Cloudbeds' own names and handed to `getReservations` as given. The
change is additive (ADR 0001): a caller that sends none of the four gets today's behaviour.

## 1. The tool

`mcp_cloudbeds_list_reservations` (scope `read:reservation`, audience `operator`, identity policy `subject-scoped`)
— unchanged except for four optional inputs and a longer description.

| Input          | Type   | Filters on               | Meaning                                |
| -------------- | ------ | ------------------------ | -------------------------------------- |
| `resultsFrom`  | string | the row's `dateCreated`  | creation window, start (inclusive)     |
| `resultsTo`    | string | the row's `dateCreated`  | creation window, end (inclusive)       |
| `modifiedFrom` | string | the row's `dateModified` | modification window, start (inclusive) |
| `modifiedTo`   | string | the row's `dateModified` | modification window, end (inclusive)   |

Each is `z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)`, optional. Existing inputs (`status`,
`checkInFrom/To`, `checkOutFrom/To`, the deprecated `checkedOutFrom/To`, `sourceReservationId`, `sourceId`, `page`,
`pageSize`) are unchanged.

### 1.1 Format

A **naive datetime**, `YYYY-MM-DD HH:MM:SS`: a space between date and time, no zone, no `T`, no offset — the same
text the rows carry in `dateCreated` / `dateModified`. The input schema refuses anything else with
`PROVIDER_INVALID_INPUT`, before any call to Cloudbeds: a date alone (`2026-12-05`), `2026-12-05T00:00:00`, a `Z` or
an offset suffix, free text.

Why a date alone is refused: Cloudbeds accepts it and reads it as midnight, so a `…To` of `2026-12-05` silently drops
the whole of December 5th (38 rows expected, 33 returned in the spike). `T…`, `Z` and offsets are answered by Cloudbeds
with HTTP 200 and `success:false`. Refusing both in our schema turns two silent or opaque failures into one clear one.

The caller **never converts to UTC**; the value is sent verbatim.

### 1.2 Inclusivity and combination

- **Inclusive at both ends, to the second.** `resultsFrom = resultsTo = <a row's own dateCreated>` returns that row;
  `resultsFrom = dateCreated + 1 s` excludes it. Same for `modifiedFrom/To` on `dateModified`.
- Each bound may be sent alone (open-ended window).
- The four filters combine with each other and with `status`, the check-in/check-out windows and the
  external-reference filters.

### 1.3 Time zone

**Observed: the property's local time.** Cloudbeds compares in the same frame as the `dateCreated` / `dateModified`
text of its rows (a filter equal to a row's own text returns it), and that frame is the property's local time: on
`getReservationsWithRateDetails`, `dateModified` minus `dateModifiedUTC` is exactly the property's offset (−5 h on 436
of 436 rows at a Colombian property), and a `modifiedFrom/To` window matched the rows by their local `dateModified`,
never by their UTC value ([spike of 2026-12-11](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7610879046)).
A consumer sends the filter in the property's local time, as the row text reads, and never converts it to UTC.

### 1.4 Wire mapping

The four values go to `GET /api/v1.3/getReservations` as query parameters of the same name, as given, with
`propertyID`, `pageNumber` and `pageSize` as before. Absent inputs are not sent.

**The `createdFrom` / `createdTo` trap.** These are not Cloudbeds parameters. Cloudbeds ignores them silently — with
a window, or with `garbage`, it answers the unfiltered list (2,991 rows on the spike's property). The tool never
sends them and never accepts them.

### 1.5 Errors

A malformed value that got past our schema (or any other bad request) comes back from Cloudbeds as HTTP 200 with
`success:false` and a message, e.g. `Parameter resultsFrom is not a valid datetime`. The tool's shared envelope
unwrap returns it as an error with Cloudbeds' own message (`PROVIDER_ERROR`, or `AUTH_EXPIRED` when the message is a
scope or token denial) — **never as an empty list**. A consumer reading an empty `items` may trust the window was
empty.

### 1.6 What a list item carries

Observed keys: `propertyID, reservationID, dateCreated, dateModified, status, guestID, profileID, guestName,
startDate, endDate, adults, children, balance, sourceID, sourceName, thirdPartyIdentifier, allotmentBlockCode,
groupCode, origin`. Items are returned verbatim.

- Creation time is `dateCreated`, modification time `dateModified`, both property-local (§1.3). `dateModifiedUTC` is
  returned only by `getReservationsWithRateDetails` (the `get_reservation_rate_details` tool), not by this list nor by
  `getReservation` ([spike of 2026-12-11](https://github.com/matesjara/xcale-backend/issues/2900#issuecomment-7610879046)).
- **The list carries no deleted flag.** No `isDeleted` on any item, none on `getReservation`; `includeDeleted=true`
  is ignored. A cancellation is a `status` (`canceled`). A consumer must not infer a deletion from absence.
- The list item carries no `total` and no `propertyCurrency` (`getReservation`, the single read, has `total`).
- Cloudbeds warns that some modifications may not be reflected in `dateModified`. The modification filter is faithful
  to `dateModified`, not necessarily to every edit.

### 1.7 Isolation

The tool stays tenant-credentialed by the caller: the call carries the credential the consumer handed it for that
request and the `propertyID` of its context, nothing else. Token custody stays in xcale-backend. The filters add no
cross-tenant path. A test asserts the credential and the property of the outgoing request.

## 2. Compatibility

Additive only (ADR 0001): nothing is renamed, removed or narrowed. The manifest's `schemaVersion` and
`providerVersion` move, because the published `tools/list` changes (four inputs, a longer description), so the
consumer's cached schema is dropped. To reverse before L5c consumes the filters: drop the two pairs from the
tool's input.

## 3. Out of scope

- Which window a consumer asks for, how it pages, and what a dashboard does with the rows (xcale-backend).
- The OAuth path was not exercised in the spike (see Evidence); the filters are query parameters and do not depend
  on the connection method.

## 4. Evidence

Observed 2026-12-10, read-only, GET calls only, with one property's stored `cbat_` key, through the request shape our
client sends (`src/providers/cloudbeds/client.ts`). The full record is the CTO's spike on the issue:
<https://github.com/matesjara/xcale-mcp-server/issues/243#issuecomment-7589598008>. No guest data was kept.

| Check                                                                                                                                                            | Result                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Creation window `2026-12-01 00:00:00` … `2026-12-05 23:59:59` against a ground truth read from a wider window (128 rows) and filtered in memory by `dateCreated` | 38 expected, 38 returned, 0 missing, 0 extra; the nearest rows outside (before and after) absent |
| Modification window, same days, against a ground truth of 181 rows filtered by `dateModified`                                                                    | 44 expected, 44 returned, 0 missing, 0 extra; the nearest rows outside absent                    |
| From = To = a row's own `dateCreated` / `dateModified`                                                                                                           | 1 row, that row; +1 s excludes it (inclusive to the second)                                      |
| One bound alone                                                                                                                                                  | open-ended (`resultsFrom` alone 55, `resultsTo` alone 2,974)                                     |
| Combined with `status=canceled` / creation + modification windows                                                                                                | 13 / 8 (filters combine)                                                                         |
| `T00:00:00`, `T00:00:00Z`, `-05:00`, `garbage`                                                                                                                   | HTTP 200, `success:false`, `Parameter … is not a valid datetime`                                 |
| Date alone                                                                                                                                                       | accepted, read as midnight: 33 instead of 38 (creation), 35 instead of 44 (modification)         |
| `createdFrom` / `createdTo`                                                                                                                                      | silently ignored, unfiltered 2,991                                                               |
| `includeDeleted=true`; `isDeleted` on any row                                                                                                                    | ignored; absent                                                                                  |

**Not observed:** an OAuth token; a second property; how a deleted reservation
behaves.
