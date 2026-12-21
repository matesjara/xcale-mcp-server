import { describe, expect, it } from 'vitest';

import { PROVIDERS } from '../../providers';
import { buildCatalog } from '../catalog';
import { createRegistry } from '../registry';

describe('buildCatalog', () => {
  const catalog = buildCatalog(createRegistry(PROVIDERS));

  it('lists every registered provider with discovery metadata', () => {
    expect(catalog.length).toBe(PROVIDERS.length);
    const echo = catalog.find((e) => e.slug === 'echo');
    expect(echo).toBeDefined();
    expect(echo?.authDescriptor.type).toBe('api_key');
    expect(echo?.toolCount).toBeGreaterThan(0);
    expect(echo?.providerVersion).toBe('0.1.0');
    expect(echo?.schemaVersion.length).toBeGreaterThan(0);
  });

  it('carries no secrets and no consumer-specific concepts', () => {
    // Scan for secret VALUES and consumer concepts — but first drop each authDescriptor's `bodyFields`,
    // which legitimately holds non-secret WIRE FIELD NAMES like `password` (Erbon's /auth/login expects
    // `{username,password}`). Secret VALUES never enter the descriptor (SecretString +
    // Credential-in-Transit-Only), so excluding only the name-map keeps the `password` term catching a
    // real leak ANYWHERE ELSE in the catalog. See ADR 0020 (0020-authdescriptor-field-names-are-non-secret.md).
    const scrubbed = catalog.map((e) => {
      const auth = { ...(e.authDescriptor as Record<string, unknown>) };
      delete auth.bodyFields;
      return { ...e, authDescriptor: auth };
    });
    const json = JSON.stringify(scrubbed);
    expect(json).not.toMatch(/clientSecret|client_secret|password|tenant|\bplan\b/i);
  });

  it('publishes additionalAuthDescriptors only for providers declaring extra connect methods', () => {
    // ADR multiple-connect-methods-per-provider: cloudbeds publishes the API-key lane.
    const cloudbeds = catalog.find((e) => e.slug === 'cloudbeds');
    expect(cloudbeds?.additionalAuthDescriptors?.length).toBeGreaterThan(0);
    expect(cloudbeds?.additionalAuthDescriptors?.[0]?.type).toBe('bearer');
    // Omitted — not empty, not null — when a provider declares none (additive-contract discipline).
    const echo = catalog.find((e) => e.slug === 'echo');
    expect(echo).toBeDefined();
    expect(echo && 'additionalAuthDescriptors' in echo).toBe(false);
  });

  it('publishes staffLookup only for providers declaring it', () => {
    const cadenax = catalog.find((e) => e.slug === 'cadenax');
    expect(cadenax?.staffLookup).toEqual({
      tool: 'mcp_cadenax_resolve_staff_by_phone',
      phoneField: 'phone',
      matchedPath: 'found',
      idPath: 'staff.id',
      namePath: 'staff.name',
    });
    // Omitted — key absent — everywhere else (additive-contract discipline).
    for (const e of catalog.filter((e) => e.slug !== 'cadenax')) {
      expect('staffLookup' in e, e.slug).toBe(false);
    }
  });
});
