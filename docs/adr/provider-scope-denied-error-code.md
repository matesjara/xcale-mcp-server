# ADR: The closed error set gains `PROVIDER_SCOPE_DENIED`

- **Status:** Accepted
- **Date:** 2026-12-11
- **Decision makers:** CTO (records on matesjara/xcale-backend#2900, 2026-12-11)
- **Relates to:** 0001 (additive versioning), 0007 (typed tool result, closed set) — amends 0007's set additively, does not supersede it
- **Tags:** errors, core, cloudbeds

## Context

Cloudbeds' folio endpoint (`mcp_cloudbeds_get_reservation_folio`, matesjara/xcale-mcp-server#252) answers `403` when the credential lacks the one permission it needs (`read:payment`) — a credential that reads reservations, guests and rates just fine. The core maps every 403 to `PROVIDER_AUTH_EXPIRED` (`src/core/http.ts`), which flips the connection to expired and asks the hotel to reconnect. Reconnecting the same way cannot grant a permission: whoever owns the credential has to grant it. `PROVIDER_ERROR` is honest but gives the consumer nothing to act on.

## Decision

Add `PROVIDER_SCOPE_DENIED` to the closed set (`ProviderErrorCode.SCOPE_DENIED`): the credential is valid but lacks the permission this tool needs; reconnecting the same way does not grant it.

- It is provider knowledge with no consumer concept in it; any provider may return it for the same fact.
- A provider maps it **from the status of an endpoint whose 403 is known to mean a permission**, never by reading message text.
- The core's generic status mapping (`mapHttpStatusToErrorCode`) does not change: every other tool still maps a 403 to `PROVIDER_AUTH_EXPIRED`.
- A consumer reads the code, never the message.

## Alternatives considered

- **`PROVIDER_AUTH_EXPIRED`** — a reconnect loop that never ends in the permission.
- **`PROVIDER_ERROR` plus message matching in the consumer** — fragile; the message is for a person and may change.
- **Changing `mapHttpStatusToErrorCode` for all 403s** — would hide real revocations, the failure `classifyEnvelopeFailure` documents.

## Consequences

- The set grows additively (ADR 0001, 0007); a consumer that does not know the code treats it as any unknown failure, since the typed result's code is a string. xcale-backend learns it in its own build (#2900).
- The PR reaches `src/core/errors.ts`, so under ADR 0017 it escalates to a person instead of auto-merging.
- The layer's `.claude/rules/xcale-mcp-server-soul.md` sentence "a 401/403 a reconnect cannot fix is `PROVIDER_ERROR`" is fixed through a `parked` issue on matesjara/xcale-harness, unblocked by #252's merge.
