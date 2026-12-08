# ADR: An upstream negative answer is a fact, not an error

- **Status:** Accepted (2026-12-08)
- **Date:** 2026-12-08
- **Decision makers:** CTO (C-level decision on matesjara/xcale-mcp-server#240, PR #241)
- **Tags:** contract, errors, cloudbeds, agent-fit
- **Number:** _unassigned (assigned at merge)_
- **Relates to:** [0001 — additive contract versioning](0001-additive-contract-versioning.md),
  [0007 — typed tool result and error contract](0007-typed-tool-result-error-contract.md)

## Context

Cloudbeds answers `getRatePlans` for a window it holds no rate for with HTTP 200, `success:false` and a
message naming "No rate found". That is the property's own state (no rate is loaded or sellable for those
dates), not an outage. Mapped to `PROVIDER_ERROR`, it looks the same as a failing system: La Cima's agent
received three `PROVIDER_ERROR`s on one calendar question and escalated a hotel-system failure that never
happened (xcale-backend#5215).

## Decision

When a provider reports the property's own state as a failure envelope, a **read tool returns it as a typed
fact**, not as `PROVIDER_ERROR`: a flag (`noRateFound: true`), an empty list and a note saying what it does
and does not mean. First use: `cloudbeds.get_room_calendar` returns `ok` with `roomTypes: []`,
`noRateFound: true` and a note.

- **The contract says so.** The tool description states the case, and `schemaVersion` moves (2026-12-07),
  because the tool's semantics changed (ADR 0001: "change a tool's semantics" is breaking, so a consumer's
  warm `tools/list` cache must drop the old description).
- **The match stays narrow:** one method (`getRatePlans`) and one message pattern (case-insensitive "No rate
  found"). Any other envelope failure keeps `PROVIDER_ERROR`; a new provider's remap needs its own evidence
  of the message and its own review.
- **`get_rate_plans` keeps its error for now.** Consumers (xcale-backend's stay-truth and stay-options
  adapters) read it as a list, so only its message changes: it leads with the fact, then Cloudbeds' words.
  Moving it to a fact is a separate change, made with those consumers.

## Consequences

- **No consumer code changes.** No xcale-backend adapter reads `get_room_calendar`'s errors; the
  booking-concierge agent reads the description. xcale-backend caches `tools/list` for 5 minutes keyed by
  (slug, `schemaVersion`), so the worst case is 5 minutes on the old description.
- **Trade-off:** one uniform error code (simple for every consumer, but an agent cannot tell "the property
  has no rate" from "the system is down") against an agent that judges well. We take the second for a read
  whose negative answer is information; the cost is that a consumer of a tool that adopts this pattern
  must handle a flag as well as an error.
- Other providers may follow the pattern for the same shape of answer; the narrowness above is the guard
  against turning real failures into silent empty results.
