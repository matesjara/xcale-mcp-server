import type { ProviderManifest } from '../../core/provider-port';

export const SLUG = 'cloudbeds';

export const cloudbedsManifest: ProviderManifest = {
  slug: SLUG,
  displayName: 'Cloudbeds',
  category: 'hospitality',
  // Bumped: `list_addons` (read:addon, PMS v2.0) is a new tool in tools/list. Additive, but the
  // consumer caches tools/list keyed on schemaVersion, so without a bump a warm cache would never
  // surface it (same precedent as 0.3.0/0.4.0). NOT bumped by `create_email_template` /
  // `schedule_email` in the same change: both are control-plane, withdrawn from tools/list, so
  // they move nothing this key caches.
  // NOT bumped by the API-key connect method: `schemaVersion` keys the consumer's `tools/list`
  // cache, and that change adds a way IN, not a tool. `providerVersion` carries it instead — the
  // catalog entry (auth descriptors, connectionProbe) is read fresh at consumer bootstrap.
  // Bumped again: `get_room_calendar` (read:rate) is a new tool in tools/list — same precedent as
  // `list_addons` above. The consumer's cache is a 5-minute TTL keyed on the gateway URL rather
  // than on this field (`xcale-backend/src/modules/mcp/tools-cache.ts`), so the real exposure is a
  // few minutes of staleness, not permanent invisibility. Bumped anyway: this is the rule the repo
  // wrote for itself two lines up, and the nearest precedent is a FIX commit for exactly this
  // omission (`bb48775`).
  //
  // Bumped again: three published tools now carry an `identityPolicy`, so `listTools()` output
  // changed — the rule the paragraphs above keep restating. No tool was added or removed and no
  // input schema moved, so a consumer that ignores the field sees exactly the menu it saw before;
  // one that reads it can finally tell a guest lookup from a room-type read.
  //
  // Re-dated 2026-09-24: the first cut of that change never reached the wire — `tools/list` rebuilds
  // each tool from three fields and dropped it, so the menu a consumer saw did NOT change and a
  // bumped version promised something that had not shipped. It travels in `_meta` now (ADR 0019),
  // and the date moves with the surface actually changing.
  //
  // Reconciled at merge (2026-09-25): both bumps above landed in the same window — the new tool and the
  // published `identityPolicy` — so one date and one version carry the two, and the version steps once
  // more so two independent surface changes do not collapse onto one `providerVersion`.
  //
  // Bumped again (#113): `get_property_configuration` publishes `sources` — the taxes and fees
  // each reservation source carries — with a new description and `read:reservation` in its scopes.
  //
  // Bumped again (xcale#1243): every published tool now carries an `audience` in `_meta`
  // (`customer` | `operator`, ADR `tool-audience-gate-on-guest-channels`), so `listTools()` output
  // changed. No tool added or removed and no input schema moved — a consumer that ignores the key
  // sees the same menu; one that reads it can refuse staff-only tools when a guest is talking.
  //
  // Bumped again (xcale-backend#1471): `get_reservation_rate_details` (read:reservation, operator) is
  // a new tool in tools/list — the booked rate of every room of one reservation, which
  // `get_reservation` does not return.
  //
  // Bumped again (#67, #66): two write tools' input schemas moved, so `listTools()` output changed.
  // `modify_reservation.status` is now an enum of Cloudbeds' reservation statuses (was free text),
  // and `create_reservation.thirdPartyIdentifier` is now required (was optional). Both narrow what
  // is accepted; xcale-backend already sends only `status: 'canceled'` and always stamps
  // `thirdPartyIdentifier`, so its calls are unchanged. The status description states what each
  // front-desk status does in Cloudbeds and leaves when to send it to the tenant's instructions.
  // Bumped again: `find_guest_reservations` is a new tool, published with the record-lookup
  // vocabulary of ADR 0023 (xcale-backend#1852, Own Records), naming the id space of its
  // reservation ids (`cloudbeds:reservation`).
  // Bumped again (xcale-backend#1859): nine tools that reach one reservation or one guest by its id
  // now publish a `subject-bound` policy with that id as the record field and the `recordAction` of
  // what they do with it (`read`, or `change` for the writes; `modify_reservation` declares none, as it
  // also cancels), and `assign_guest_to_room` publishes `subject-scoped`.
  // Bumped again (xcale-backend#3728): `find_guest_reservations` matches a phone with or without the
  // `+` and the country code, and its description says an empty list is not "no reservation", so a
  // consumer's warm cache must not keep the old "exact" description.
  // Bumped again (#240): `get_room_calendar` answers Cloudbeds' "No rate found" as `noRateFound: true`
  // with no room types instead of PROVIDER_ERROR, and its description says so; `get_rate_plans`
  // leads that error with the fact. The tool's meaning changed, so `schemaVersion` moves (ADR 0001):
  // a consumer's warm `tools/list` cache must drop the old `get_room_calendar` description.
  // `providerVersion` moves to 0.16.2 with it.
  // Bumped again (xcale-mcp-server#239): `create_reservation` accepts an optional `sourceID` (a
  // primary source, `^s-\d+$`) and its description says where it comes from, so a warm `tools/list`
  // cache must drop the old schema. `providerVersion` moves to 0.16.3 with it.
  // Bumped again (xcale-mcp-server#247): `list_reservations` takes its departed window as
  // `checkOutFrom` / `checkOutTo` (dates, scheduled check-out, inclusive) and sends it to Cloudbeds
  // under those names; `checkedOutFrom` / `checkedOutTo` stay as deprecated aliases for one release.
  // The input schema moved, so a warm `tools/list` cache must drop the old one.
  // Bumped again (xcale-mcp-server#243): `list_reservations` takes a creation window
  // (`resultsFrom` / `resultsTo`) and a modification window (`modifiedFrom` / `modifiedTo`), each a
  // naive `YYYY-MM-DD HH:MM:SS`; the input schema and the description moved, so a warm `tools/list`
  // cache must drop the old ones. `providerVersion` moves to 0.16.5 with it.
  // Bumped again (xcale-mcp-server#252): the new read tool `get_reservation_folio` (every row of one
  // reservation's folio from the Accounting API, with the folio's totals), two description lines on
  // where `dateModified` / `dateModifiedUTC` live, and the closed-set error code
  // `PROVIDER_SCOPE_DENIED` it returns for a 403. `tools/list` changed, so a warm cache must drop the
  // old one: the date is the build's, which `dev` already carried, hence the same-day suffix.
  // `providerVersion` is a minor step (0.17.0): a new tool and a new error code.
  schemaVersion: '2026-12-11.2',
  providerVersion: '0.17.0',
  logoUrl: '/assets/cloudbeds.svg',
  capabilities: { pagination: true },
  // A Cloudbeds token is scoped to its property; discover the propertyID via getHotels instead of
  // asking the user to paste it (the old flow let the OAuth client_id be pasted here by mistake).
  contextDiscovery: {
    key: 'propertyID',
    tool: `mcp_${SLUG}_list_properties`,
    resultPath: '0.propertyID',
  },
  // Required by the API-key connect method (ADR `multiple-connect-methods-per-provider`): an OAuth
  // callback proves itself, a pasted `cbat_…` key does not, and the consumer's
  // `buildCredentialConfig()` refuses to register a method it cannot verify.
  //
  // `list_properties` and not `get_hotel_details`: the probe runs BEFORE the connection exists, so
  // the propertyID that every other read needs has not been discovered yet. This is the one read
  // that takes no context — which is exactly why `contextDiscovery` above already leans on it.
  // Verified against a real property key (20064, 2026-08-20): `getHotels` → 200, `success:true`.
  // Caveat (fixed-probe design, same as Toteat): the probe needs `read:hotel`, so an API key
  // minted WITHOUT that scope fails connect as "credential invalid" rather than "scope missing".
  connectionProbe: { tool: `mcp_${SLUG}_list_properties` },
};
