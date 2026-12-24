import type { z } from 'zod';

import type { RequestSpec } from './auth/http-request';
import type { ProviderErrorCode } from './errors';
import type { RequestResult } from './http';
import type { ToolAudience, ToolConfirmation, ToolIdentityPolicy } from './types';

/**
 * The light result a handler returns. The provider dispatcher (createProvider) wraps it into the
 * full `ToolResult`, adding `toolName`/`providerSlug` so handlers stay focused on logic.
 */
export type ToolOutcome =
  | { readonly ok: true; readonly data: unknown; readonly message?: string }
  | { readonly ok: false; readonly code: ProviderErrorCode; readonly message: string };

export function ok(data: unknown, message?: string): ToolOutcome {
  return message === undefined ? { ok: true, data } : { ok: true, data, message };
}

export function err(code: ProviderErrorCode, message: string): ToolOutcome {
  return { ok: false, code, message };
}

/**
 * Context handed to a tool handler: an authenticated-request executor + the already-validated, typed
 * metadata. The handler builds a `RequestSpec` and calls `request(spec)`; the core materializes auth
 * (reveals + applies placement) and transports it, so the handler never touches the secret.
 */
export interface ToolHandlerContext<M = unknown> {
  /** Execute an authenticated request; the core reveals + applies auth and sends it. */
  readonly request: (spec: RequestSpec) => Promise<RequestResult>;
  readonly metadata: M;
}

/**
 * A tool's definition. `input` (zod) is the SINGLE SOURCE OF TRUTH: it validates the args AND
 * generates the published JSON Schema. The handler receives args already validated and TYPED
 * (`z.infer<I>`) — no `parse()` or `unknown` inside business logic.
 */
export interface ToolDefinition<I extends z.ZodTypeAny = z.ZodTypeAny, M = unknown> {
  readonly name: string;
  readonly description: string;
  readonly input: I;
  /**
   * The provider scopes this tool needs to run — provider knowledge, so it lives with the tool.
   *
   * It is the SINGLE SOURCE of an oauth2 provider's scope surface: the `authDescriptor`'s `scopes` is
   * the UNION of its tools' `requiredScopes` (`deriveOAuthScopes`), never a hand-written list. Adding a
   * tool therefore requests its scope automatically, and no list can drift from the provider's app
   * registration.
   *
   * `[]` is meaningful and NOT the same as omitted: it means "authenticates, but needs no specific
   * scope" (e.g. Cloudbeds' webhook methods, which the OpenAPI spec declares as `OAuth2: []`).
   * Omitted means the provider has no scope model at all (api_key providers).
   */
  readonly requiredScopes?: readonly string[];
  /**
   * Whose data this tool can reach, declared by whoever wrote it and PUBLISHED in `tools/list`.
   *
   * Provider knowledge, so it lives with the tool — the same argument as `requiredScopes` one field
   * up. A consumer receives a name, a description and a schema, and none of those say that
   * `guestPhone` identifies a person, or that `search_guests` with every filter omitted returns the
   * property's whole guest list. It can enforce a rule it is told; it cannot invent one.
   *
   * Absent means the tool touches nobody's personal records — true of most of them.
   */
  readonly identityPolicy?: ToolIdentityPolicy;
  /**
   * Who this tool may serve — a guest (`customer`) or the account's staff (`operator`) — declared
   * with the tool and PUBLISHED in `tools/list` (ADR `tool-audience-gate-on-guest-channels`).
   *
   * Same argument as `identityPolicy`: provider knowledge, so it lives here and not in a name list on
   * the consumer's side that would fail open for the next tool added. Absent means unclassified; a
   * provider that marks one published tool must mark all of them (`audience-coverage.test.ts`).
   */
  readonly audience?: ToolAudience;
  /**
   * The tool changes nothing at the provider — published as the standard MCP annotation
   * `readOnlyHint`.
   *
   * Provider knowledge, declared by whoever knows the HTTP method behind the handler: a consumer
   * sees a name and a schema, and `list_*` is a naming habit, not a guarantee. xcale-backend runs a
   * tool with no conversation behind it — harvesting a connected app into a tenant's knowledge
   * (xcale-backend#1467) — only when this says so. Absent means "not known to be read-only", and a
   * consumer must treat it as closed; never set it to `false`, which would read as a classification
   * nobody made.
   */
  readonly readOnly?: true;
  /**
   * The input argument that names the person a write acts for, PUBLISHED in `tools/list`. It must be a
   * required, first-level string property of `input`; `createProvider` refuses anything else, because
   * the consumer would leave such a tool out. Absent means the tool acts for nobody in particular.
   */
  readonly actingUserField?: string;
  /** How a call of this tool is confirmed (`ToolConfirmation`), PUBLISHED in `tools/list`. Absent means no class. */
  readonly confirmation?: ToolConfirmation;
  /**
   * The input argument carrying the call's idempotency key, PUBLISHED in `tools/list`. Same shape rule
   * as `actingUserField`, and only valid on a tool that also declares `actingUserField` (the person is
   * half of the key).
   */
  readonly idempotencyKeyField?: string;
  /**
   * Control-plane tool: dispatched by `tools/call`, **withdrawn from `tools/list`**.
   *
   * Some provider operations are infrastructure the CONSUMER performs (subscribe a webhook receiver,
   * disable an app) and are not moves an agent may make on a guest's behalf. Publishing them made
   * them agent surface, which is how the webhook tools were withdrawn wholesale in the first place:
   * their `endpointUrl` is a bearer credential and any read tool can surface guest-authored text that
   * steers an agent.
   *
   * A flag on the definition is the honest place for that distinction, because the tool list IS the
   * agent's menu: the consumer builds its catalog from `tools/list`, so a tool that never appears
   * there can never be chosen by a model, hallucinated into a plan, or reached through prompt
   * injection. It stays callable by name over the same authenticated transport, which is exactly what
   * a control plane needs — it knows the name, the agent does not.
   *
   * This is NOT an authorization boundary: anything holding the Hop-B secret and a live token can
   * still call it. It removes the agent as an attack surface, not the caller.
   */
  readonly controlPlane?: boolean;
  /**
   * Which `CredentialGroup` (on the provider's `authDescriptor.groups`) this tool's secret comes from.
   * The materializer injects that group's field for this tool's calls. Absent ⇒ the provider's single
   * credential (`fields[0]`). Only meaningful for multi-credential providers (HiMed).
   */
  readonly credentialGroup?: string;
  readonly handler: (args: z.infer<I>, ctx: ToolHandlerContext<M>) => Promise<ToolOutcome>;
}

/** Declare a tool. Identity helper that preserves the input/metadata types for the handler. */
export function defineTool<I extends z.ZodTypeAny, M = unknown>(
  def: ToolDefinition<I, M>,
): ToolDefinition<I, M> {
  return def;
}

/**
 * Returns a `defineTool` bound to a provider's metadata type `M`, so each tool's handler receives
 * typed, validated `ctx.metadata` while still inferring its own input type — no per-tool generics.
 * Use it for providers that declare a `metadataSchema`; use plain `defineTool` when there is none.
 */
export function toolFactory<M>() {
  return function tool<I extends z.ZodTypeAny>(def: ToolDefinition<I, M>): ToolDefinition<I, M> {
    return def;
  };
}
