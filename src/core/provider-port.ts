import type { JsonSchema, McpToolDefinition, ProviderCallContext, ToolResult } from './types';

/**
 * How a provider's credential reaches the server on a `tools/call`
 * (ADR: credential-delivery-strategies). Exactly two strategies; opt-in per provider (default
 * `forwarded`). Published in the catalog so one declaration drives both the consumer (what to send)
 * and the server (whether to resolve a reference).
 */
export type CredentialDelivery = 'forwarded' | 'reference';

/**
 * Non-secret auth blueprint a provider publishes via the catalog (ADR:
 * provider-knowledge-vs-credential-custody). Adaptive — as rich as the auth type requires.
 * SECRETS (clientId/clientSecret/keys) NEVER appear here; they are the consumer's generic config.
 */
/**
 * A named credential a SUBSET of a provider's tools use (ADR: himed-multi-credential-provider). A tool
 * selects its group via `ToolDefinition.credentialGroup`, and the materializer injects that group's
 * `field`. Used by providers whose surfaces authenticate with different tokens (HiMed: Demográficos /
 * directory / Autoagendamiento). Single-credential providers declare no groups.
 */
export interface CredentialGroup {
  readonly key: string; // e.g. 'demograficos' | 'directorio' | 'autoagendamiento'
  readonly label: string;
  readonly field: {
    readonly key: string;
    readonly label: string;
    readonly placement: 'header' | 'query' | 'body';
  };
  /**
   * A no-argument tool that proves THIS group's secret — a consumer calls every group's probe before it
   * persists the bundle, so a connection never stores a token nobody verified (the provider-level
   * `connectionProbe` exercises one group only). Typically a control-plane tool: it must have no side
   * effect and answer AUTH_EXPIRED for a bad secret.
   */
  readonly probe?: string;
}

export type ProviderAuthDescriptor =
  | {
      /**
       * Credential-less provider (Profitroom-class): the external API takes no secret. The target
       * account is non-secret routing data in `X-Provider-Metadata`, validated by the provider's
       * `contextSchema`. Nothing is revealed and no auth is applied. ADR credential-less-provider-auth.
       */
      readonly type: 'none';
      /** Never set: there is no credential to deliver. Declared so `auth.credentialDelivery` stays readable on the union. */
      readonly credentialDelivery?: never;
    }
  | {
      readonly type: 'api_key' | 'bearer';
      readonly credentialDelivery?: CredentialDelivery;
      readonly fields: ReadonlyArray<{
        readonly key: string;
        readonly label: string;
        /**
         * Where the credential is applied. `body` injects it as a field of the JSON request body
         * (ADR: body-placement-for-api-key) — used by providers that authenticate from the body
         * (HiMed). Requires a JSON string body; a URLSearchParams/absent body is a descriptor bug.
         */
        readonly placement: 'header' | 'query' | 'body';
      }>;
      /**
       * Multi-credential providers: each `CredentialGroup` names a secret a subset of the tools use.
       * When present, `fields` lists every group's `field` (flattened) so the consumer's connect form
       * stays derivable from `fields` alone, and the materializer injects per the called tool's group.
       * Absent ⇒ single-secret (the sole `fields[0]`).
       */
      readonly groups?: ReadonlyArray<CredentialGroup>;
    }
  | {
      /**
       * HTTP Basic auth (WooCommerce-class): a single composed `key:secret` credential is
       * Base64-encoded into the `Authorization: Basic …` header. The two provider secrets are
       * joined by the consumer (Rail A) before forwarding **in the order `fields` declares them**
       * (`fields[0]:fields[1]`); this server stays single-secret and only encodes. See ADR 0018
       * (basic-http-auth-scheme).
       *
       * `fields` declares the credential inputs a consumer must collect (non-secret labels only) so
       * the connect form is derivable from the catalog alone — the consumer-agnostic litmus. Unlike
       * `api_key` there is no `placement`: Basic always targets the `Authorization` header.
       */
      readonly type: 'basic';
      readonly credentialDelivery?: CredentialDelivery;
      readonly fields: ReadonlyArray<{
        readonly key: string;
        readonly label: string;
      }>;
    }
  | {
      /**
       * Timestamped hash token (Autocore-class): the first IMPERATIVE auth variant. The materializer —
       * still the only reveal — computes, for every HTTP request, `header: base64(key;ts;digest)` with
       * `ts` the Unix time in whole seconds and `digest` the lowercase sha256 hex of `secret + ts`. The
       * recipe is fixed by the variant, not declared; only the header name and the inputs are data.
       *
       * `fields` are label-only inputs, as for `basic`: the consumer (Rail A) composes them into one
       * credential `fields[0]:fields[1]` (key:secret) and this server splits it at the first `:` after
       * the reveal. ADR timestamped-hash-token-auth-scheme.
       */
      readonly type: 'timestamped_hash_token';
      readonly credentialDelivery?: CredentialDelivery;
      /** The request header that carries the token (e.g. `Auth-Token`). */
      readonly header: string;
      readonly fields: ReadonlyArray<{
        readonly key: string;
        readonly label: string;
      }>;
    }
  | {
      readonly type: 'oauth2';
      readonly credentialDelivery?: CredentialDelivery;
      readonly authorizationUrl: string;
      readonly tokenUrl: string;
      readonly scopes: readonly string[];
      readonly tokenPlacement: 'bearer_header' | 'custom_header';
      readonly supportsRefresh: boolean;
    }
  | {
      /**
       * Declarative credential-exchange mint (Siigo-class): a durable credential is exchanged at a
       * token endpoint for a short-lived bearer token. Rail A (the Credential Authority) runs this
       * generically from the descriptor; secrets never appear here. STRICTLY DECLARATIVE — data only,
       * never hooks/templates/expressions (ADR: credential-delivery-strategies). Imperative auth
       * (HMAC/signing) is NOT an extension of this variant — it requires its own variant + an ADR.
       */
      readonly type: 'credential_exchange';
      readonly credentialDelivery?: CredentialDelivery;
      /** Token endpoint that mints the short-lived token. */
      readonly tokenEndpoint: string;
      readonly method: 'POST';
      /** Map logical credential fields → the provider's wire field names (used verbatim, never interpolated). */
      readonly bodyFields: Readonly<Record<string, string>>;
      /**
       * Where to read the token (and optional expiry) in the mint response: a top-level key, or a
       * closed dotted key path into nested objects (`data.token`) — keys of `[A-Za-z0-9_]` joined by
       * `.`, nothing more (ADR: credential-exchange-response-path-and-token-ttl).
       */
      readonly responseFields: { readonly token: string; readonly expiry?: string };
      /**
       * How long, in seconds, a minted token is valid when the mint response carries no usable
       * expiry (Avirato: none, observed). A read expiry wins. Absent, the consumer has no lifetime
       * to reuse the token by.
       */
      readonly tokenTtlSeconds?: number;
      /**
       * The provider binds the minted token to the IP that logged in (Avirato), so the consumer's mint
       * request must leave from this server's dedicated egress IPs: the consumer POSTs the login to
       * `/credential-exchange/relay` instead of calling `tokenEndpoint` itself. Explicit opt-in per
       * provider; absent means the relay refuses the provider. Custody, cache and single-flight stay
       * with the consumer (ADR: credential-exchange-response-path-and-token-ttl).
       */
      readonly relayMint?: boolean;
      /**
       * Non-secret static headers required on every call (e.g. Siigo `Partner-Id`). The header name
       * is knowledge; its VALUE comes from deployment config, never from this descriptor or the catalog.
       */
      readonly staticHeaders?: ReadonlyArray<{
        readonly name: string;
        readonly source: 'deployment';
      }>;
      /** How the minted token is applied to data calls. */
      readonly tokenPlacement: 'bearer_header';
    };

/** Optional capabilities a provider may declare. Reserved (modeled, not enforced in v1). */
export interface ProviderCapabilities {
  readonly streaming?: boolean;
  readonly longRunning?: boolean;
  readonly webhooks?: boolean;
  readonly polling?: boolean;
  readonly files?: boolean;
  readonly pagination?: boolean;
  readonly autoRefresh?: boolean;
}

/**
 * A provider's declaration of its phone-number lookup (`ProviderManifest.staffLookup`). Paths are
 * dot-separated and relative to the tool's success `data`, like `contextDiscovery.resultPath`.
 */
export interface StaffLookup {
  /** Full name of a tool of the same provider, `readOnly` and `controlPlane`. */
  readonly tool: string;
  /** The tool's argument that takes the phone, in `+E.164`. */
  readonly phoneField: string;
  /** Path, inside the success `data`, to the boolean that answers yes or no. */
  readonly matchedPath: string;
  /** Path to the person's id at the provider. */
  readonly idPath: string;
  /** Path to the person's name. */
  readonly namePath: string;
}

/** Provider identity + lifecycle metadata, published via the catalog. */
export interface ProviderManifest {
  /** Stable, consumer-agnostic id, kebab-case (e.g. `nevatal`). */
  readonly slug: string;
  readonly displayName: string;
  readonly category: string;
  /** Bumped when listTools() output changes incompatibly (cache key on the consumer). */
  readonly schemaVersion: string;
  /** The adapter's own semver. */
  readonly providerVersion: string;
  /** Relative or absolute URL to the provider's logo image (SVG/PNG). */
  readonly logoUrl?: string;
  /** Reserved lifecycle (modeled now, not enforced in v1). */
  readonly apiVersion?: string;
  readonly deprecated?: boolean;
  readonly sunsetDate?: string;
  readonly capabilities?: ProviderCapabilities;
  /**
   * How the consumer can AUTO-RESOLVE this provider's required call context after connect, instead
   * of asking the user for it in a form. Names a discovery tool that needs NO context and lists the
   * entities carrying the context value, plus where to read it. When present, the consumer discovers
   * the context post-OAuth (e.g. Cloudbeds `propertyID` via `getHotels`) rather than collecting it —
   * eliminating a whole class of "wrong value pasted" errors. STRICTLY DECLARATIVE (data only).
   */
  readonly contextDiscovery?: {
    /** The context key it resolves — matches the required key in `contextSchema` (e.g. `propertyID`). */
    readonly key: string;
    /** A no-context tool that lists entities carrying `key` (e.g. `mcp_cloudbeds_list_properties`). */
    readonly tool: string;
    /** Dot-path into the tool's success `data` where the value lives (e.g. `0.propertyID`). */
    readonly resultPath: string;
  };
  /**
   * How a consumer can PROVE a credential before persisting a connection, without knowing anything
   * about this provider: the name of a cheap tool that needs no arguments beyond the call context.
   * A success means the credential is real *and* the provider is reachable with it.
   *
   * Declared by providers whose auth has no redirect flow to prove itself — an OAuth callback is its
   * own proof, a pasted API key is not. It is what makes a generic "connect with a credential" flow
   * possible on the consumer side (xcale-backend ADR
   * `credential-connections-for-mcp-backed-providers`): without it, a consumer would have to
   * hardcode a per-provider validation call, which is the provider knowledge this server exists to
   * hold.
   *
   * STRICTLY DECLARATIVE (a tool name, nothing else) — never a hook, template, or expression.
   * Additive: absent means the provider offers no such proof, and a consumer must not invent one.
   */
  readonly connectionProbe?: {
    /** A tool taking no arguments, e.g. `mcp_toteat_get_shift_status`. */
    readonly tool: string;
  };
  /**
   * Which of this provider's tools answers "do you know this phone number?", and where to read the
   * answer, so a consumer can ask any provider that question without knowing the provider.
   *
   * STRICTLY DECLARATIVE (names and paths, nothing else) — never a hook, template, or expression.
   * Additive: absent means the provider offers no such lookup, and a consumer must not invent one.
   */
  readonly staffLookup?: StaffLookup;
  /**
   * Which `contextSchema` keys identify the ACCOUNT, in order — the tuple a consumer should key a
   * connection on when the same credential can address several of them.
   *
   * Not every required context key is part of that identity. Toteat needs `xir`, `xil` and `xiu` on
   * every call, but the account is the venue `(xir, xil)`: `xiu` names the API entry, so folding it
   * in would make a rotated API entry look like a second, different venue and quietly duplicate the
   * connection. Only the provider knows which of its keys are identity and which are credentials'
   * companions — guessing "all of them" is how that duplication happens.
   *
   * Absent ⇒ the consumer falls back to every required context key, which is the right default for
   * a provider whose context IS its identity (Cloudbeds' `propertyID`).
   */
  readonly accountContextKeys?: readonly string[];
}

/**
 * The contract every provider implements. The core depends on THIS, never on a concrete provider.
 * Adding a provider = a new `src/providers/{slug}/` module + one line in `src/providers/index.ts`.
 */
export interface IProvider {
  readonly manifest: ProviderManifest;
  readonly auth: ProviderAuthDescriptor;
  /**
   * Additional ways to CONNECT this provider — never additional ways to AUTHENTICATE.
   *
   * `auth` above stays the single input to materialization; these describe alternative routes by
   * which a consumer can *obtain* a credential that `auth` then applies unchanged. Cloudbeds is the
   * case: an OAuth access token and a property-minted `cbat_…` API key are both sent as
   * `Authorization: Bearer …`, so the wire is identical and only the acquisition differs.
   *
   * **Invariant, enforced by `__tests__/auth-materialization-parity.test.ts`:** every descriptor a
   * provider publishes — this array and `auth` — must materialize a given secret into a
   * byte-identical request. A second method that genuinely needs a different placement is a test
   * failure by design: it needs a per-connection descriptor selector, which this field is not.
   *
   * Additive (ADR `additive-contract-versioning`): absent means "one way in", which is every
   * provider but Cloudbeds. See ADR `multiple-connect-methods-per-provider`.
   */
  readonly additionalAuth?: readonly ProviderAuthDescriptor[];
  /**
   * JSON Schema of the provider's required call context (generated from its `metadataSchema`),
   * published via the catalog so a consumer knows what context to forward (e.g. `propertyID`).
   * Absent when the provider needs no context (Explicit Context principle).
   */
  readonly contextSchema?: JsonSchema;
  /**
   * The tools this provider PUBLISHES — the agent's menu, served verbatim by `tools/list`.
   * Control-plane tools are absent here on purpose (see `ToolDefinition.controlPlane`).
   */
  listTools(): readonly McpToolDefinition[];
  /**
   * Every tool name this provider can EXECUTE, published or not.
   *
   * Separate from `listTools()` because the router and the menu are different questions, and
   * answering both from one list is how a control-plane tool became unreachable: the registry indexed
   * `listTools()`, so a tool withdrawn from the menu was withdrawn from dispatch too and every call
   * came back `UNKNOWN_TOOL`. Routing asks "can you run this?"; the menu asks "what may be chosen?".
   */
  routableToolNames(): readonly string[];
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ProviderCallContext,
  ): Promise<ToolResult>;
}
