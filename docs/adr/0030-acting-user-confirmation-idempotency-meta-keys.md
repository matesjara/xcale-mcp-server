# ADR 0030: A write tool's acting user, confirmation class and idempotency key travel in `_meta`

- **Status:** Accepted (the keys shipped in PR #270; this record lands with the first provider that
  declares them, the Cadenax write tools, #233)
- **Date:** 2026-12-25
- **Decision makers:** xcale team; CTO record on #268
- **Tags:** mcp, contract, tools-list, writes, idempotency
- **Number:** _unassigned (assigned at merge)_
- **Extends:** [0019 — identity policy travels in `_meta`](0019-identity-policy-travels-in-tool-meta.md)

## Context

A tool that writes on behalf of a person needs three facts a consumer cannot derive from a name, a
description and a JSON Schema: which argument names the person, how the call is confirmed before it
runs, and which argument carries the call's idempotency key. Cadenax is the first provider that needs
all three: its API key writes only for a named staff member (`X-Acting-User`), and its creates replay
a stored answer for the same `Idempotency-Key` within 24 hours.

ADR 0019 settled where provider declarations travel: `_meta`, under this server's namespace, because
the MCP SDK strips any other top-level field. These three declarations are the same kind of thing, and
meet the same bar: a published contract, hard to take back once a consumer reads it, with real choices.
The design is on record in xcale-backend's `docs/design/closed-audience-agents/api-contract.md` § 8.

## Decision

Three keys in a tool's `_meta`, published by `tools/list` only when the tool declares them
(`src/core/types.ts`, `src/protocol/mcp-server.ts`):

| Key | Value | Meaning |
| :-- | :-- | :-- |
| `xcale.app/actingUserField` | an argument name | The required, first-level string argument that names the person the write is done for. |
| `xcale.app/confirmation` | `none` \| `write` \| `sensitive` \| `always` | How the call is confirmed before it runs. Absent means the provider declared no class. |
| `xcale.app/idempotencyKeyField` | an argument name | The required, first-level string argument that carries the call's idempotency key. |

- **Names, never values.** The keys carry argument names and a class, never the acting person or a key
  of any call, and never a credential. The consumer fills the arguments in; the model does not see them.
- **Registration refuses what a consumer would leave out.** `createProvider` throws when a declared
  field is not a required, first-level string property of the tool's input. A tool whose declaration
  cannot be honoured would be dropped by the consumer, so it never reaches the menu.
- **An idempotency key needs a person.** `idempotencyKeyField` is valid only beside an
  `actingUserField`: the person is half of the key (the same key by another person is another
  request). `createProvider` refuses the other combination.
- **A declaration, not an enforcement point.** The gateway publishes and proves; it does not police
  confirmation or de-duplicate. A write is sent at most once, never retried inside the adapter, and
  the gateway keeps no ledger (ADR 0015): the provider's own ledger gives the guarantee, and a create's
  description and `ok` message say what a repeat does.
- **Additive.** A tool with none of the keys carries no `_meta` entry for them; a consumer that
  ignores them sees the menu it saw before. A provider that first declares them bumps its
  `schemaVersion` (ADR 0001): Cadenax did, to `2026-12-25`.
- **Proof over the wire.** `src/protocol/__tests__/meta-declarations.test.ts` lists tools through a
  real MCP client, so the SDK validates both ends, as ADR 0019 requires.

## Consequences

- A consumer can build the acting-user, confirmation and idempotency behaviour of every write tool
  from the catalog, with no list of tool names.
- A provider whose write cannot name a person simply declares none of the three.
- A fourth value of `confirmation` is a contract change: consumers read an unknown value as the
  strictest class, so adding one is safe to ship but must be recorded here.

## Alternatives considered

- **Top-level fields on the tool.** Rejected on the evidence of ADR 0019: the SDK removes them.
- **A consumer-side map from tool name to these facts.** The rot ADR 0019 rejected: it protects a
  name that no longer exists the day a tool is renamed.
- **A gateway-side ledger of idempotency keys.** Rejected by ADR 0015 (stateless gateway, no
  exactly-once claim): the provider's ledger is the one that sees every caller.
