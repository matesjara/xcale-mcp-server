import { expect } from 'vitest';

import { assertNever, ProviderErrorCode } from '../errors';
import type { IProvider, ProviderAuthDescriptor } from '../provider-port';
import { SecretString } from '../secret-string';

const SLUG_RE = /^[a-z0-9-]+$/;
// The closed dotted key path of `credential_exchange.responseFields` (ADR:
// credential-exchange-response-path-and-token-ttl) — keys joined by `.`, no indices or wildcards.
const RESPONSE_PATH_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
// A dot-separated path into a tool's success `data` (`contextDiscovery.resultPath`, `staffLookup.*Path`):
// non-empty segments, no leading/trailing/double dots, no whitespace. Segments may be array indices.
const DATA_PATH_RE = /^[^\s.]+(\.[^\s.]+)*$/;

/**
 * Shape-per-variant + serializability for ONE auth descriptor. Applied to `provider.auth` and to
 * every entry of `provider.additionalAuth` (ADR: multiple-connect-methods-per-provider) — the
 * catalog publishes them all, so a malformed additional connect method is a consumer-facing bug.
 */
function assertAuthDescriptorShape(auth: ProviderAuthDescriptor, label: string): void {
  // Exhaustive switch, so a new variant surfaces here (not silently).
  switch (auth.type) {
    case 'oauth2':
      expect(auth.tokenUrl.length, `${label}: oauth2.tokenUrl`).toBeGreaterThan(0);
      expect(auth.authorizationUrl.length, `${label}: oauth2.authorizationUrl`).toBeGreaterThan(0);
      break;
    case 'api_key':
    case 'bearer':
      expect(auth.fields.length, `${label}: fields`).toBeGreaterThan(0);
      break;
    case 'credential_exchange':
      expect(
        auth.tokenEndpoint.length,
        `${label}: credential_exchange.tokenEndpoint`,
      ).toBeGreaterThan(0);
      expect(
        Object.keys(auth.bodyFields).length,
        `${label}: credential_exchange.bodyFields`,
      ).toBeGreaterThan(0);
      expect(
        auth.responseFields.token,
        `${label}: credential_exchange.responseFields.token`,
      ).toMatch(RESPONSE_PATH_RE);
      if (auth.responseFields.expiry !== undefined) {
        expect(
          auth.responseFields.expiry,
          `${label}: credential_exchange.responseFields.expiry`,
        ).toMatch(RESPONSE_PATH_RE);
      }
      if (auth.tokenTtlSeconds !== undefined) {
        expect(
          Number.isInteger(auth.tokenTtlSeconds) && auth.tokenTtlSeconds > 0,
          `${label}: credential_exchange.tokenTtlSeconds must be a positive integer`,
        ).toBe(true);
      }
      break;
    case 'basic':
      // Basic declares the credential inputs a consumer must collect (in Basic order); it composes
      // them at the consumer and only encodes here. At least one field must be declared.
      expect(auth.fields.length, `${label}: basic fields`).toBeGreaterThan(0);
      break;
    case 'timestamped_hash_token':
      // The token is built from exactly two composed inputs (key:secret) and placed in one named
      // header. ADR timestamped-hash-token-auth-scheme.
      expect(auth.header.length, `${label}: timestamped_hash_token.header`).toBeGreaterThan(0);
      expect(auth.fields.length, `${label}: timestamped_hash_token fields`).toBe(2);
      break;
    case 'none':
      // Credential-less: nothing to collect, nothing to deliver. Only the serializability check below
      // applies. ADR credential-less-provider-auth.
      break;
    default:
      assertNever(auth);
  }

  // Enforcement #5 (ADR: credential-delivery-strategies): the auth descriptor is serializable DATA
  // only — a JSON round-trip must be identical. Catches any function/behavior smuggled into it.
  expect(
    JSON.parse(JSON.stringify(auth)) as unknown,
    `${label} must be pure serializable data`,
  ).toEqual(auth);
}

/**
 * The generic contract every provider must satisfy — the machine-checkable form of the
 * Provider Self-Containment success criterion. A provider's own test calls this, then adds its
 * behavior-specific assertions. No manual exceptions: if a provider can't pass this, the
 * architecture (not the test) is what to revisit.
 */
export async function runProviderConformance(provider: IProvider): Promise<void> {
  const m = provider.manifest;
  expect(m.slug, 'manifest.slug must be kebab-case').toMatch(SLUG_RE);
  expect(m.displayName.length, 'manifest.displayName').toBeGreaterThan(0);
  expect(m.category.length, 'manifest.category').toBeGreaterThan(0);
  expect(m.schemaVersion.length, 'manifest.schemaVersion').toBeGreaterThan(0);
  expect(m.providerVersion.length, 'manifest.providerVersion').toBeGreaterThan(0);

  // The primary descriptor and every additional connect method meet the same contract.
  assertAuthDescriptorShape(provider.auth, 'auth');
  (provider.additionalAuth ?? []).forEach((alt, i) =>
    assertAuthDescriptorShape(alt, `additionalAuth[${i}]`),
  );

  // The conformance surface is what the provider can ROUTE (ADR 0013): a provider whose tools are
  // all control-plane publishes nothing in `listTools()` and is still legitimate. A provider with
  // nothing routable has no capability at all.
  const routable = provider.routableToolNames();
  expect(routable.length, 'routableToolNames() must be non-empty').toBeGreaterThan(0);

  const prefix = `mcp_${m.slug}_`;
  const seen = new Set<string>();
  for (const name of routable) {
    expect(name.startsWith(prefix), `tool "${name}" must be namespaced "${prefix}*"`).toBe(true);
    expect(seen.has(name), `duplicate tool name "${name}"`).toBe(false);
    seen.add(name);
  }

  // The published menu is a subset of what is routable, and each published tool is fully described.
  for (const tool of provider.listTools()) {
    expect(
      seen.has(tool.name),
      `listTools() tool "${tool.name}" must be in routableToolNames()`,
    ).toBe(true);
    expect(typeof tool.description, `${tool.name}.description`).toBe('string');
    expect(tool.inputSchema, `${tool.name}.inputSchema`).toBeTypeOf('object');
  }

  // `staffLookup` is data a consumer acts on without knowing the provider, so it must point at real,
  // hidden things: the tool is dispatchable (routable) yet absent from the published menu.
  // Whether it is `readOnly` and which arguments it takes live on the unpublished tool definition,
  // which the provider port does not expose; the Cadenax test pins those for its own tool.
  if (m.staffLookup !== undefined) {
    const sl = m.staffLookup;
    expect(
      provider.routableToolNames(),
      `staffLookup.tool "${sl.tool}" must be a tool of this provider`,
    ).toContain(sl.tool);
    expect(
      provider.listTools().some((t) => t.name === sl.tool),
      `staffLookup.tool "${sl.tool}" must not appear in tools/list (control plane)`,
    ).toBe(false);
    expect(sl.phoneField.length, 'staffLookup.phoneField must be non-empty').toBeGreaterThan(0);
    expect(sl.phoneField, 'staffLookup.phoneField must have no whitespace').not.toMatch(/\s/);
    for (const key of ['matchedPath', 'idPath', 'namePath'] as const) {
      expect(sl[key], `staffLookup.${key} must be a dot-separated path`).toMatch(DATA_PATH_RE);
    }
  }

  // An unknown tool must yield a typed UNKNOWN_TOOL error, never throw.
  const result = await provider.callTool(
    '___does_not_exist___',
    {},
    {
      credential: { secret: new SecretString('') },
    },
  );
  expect(result.kind, 'unknown tool → error result').toBe('error');
  if (result.kind === 'error') {
    expect(result.code).toBe(ProviderErrorCode.UNKNOWN_TOOL);
    expect(result.providerSlug).toBe(m.slug);
  }
}
