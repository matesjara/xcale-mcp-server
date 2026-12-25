import type { ProviderAuthDescriptor } from '../../core/provider-port';

/**
 * Cadenax authenticates an integration with one API key in the `X-API-Key` header, the same as the
 * `cadenax` entry (its own declaration: this entry's published contract). The key is a principal of
 * its own (Cadenax ADR 0026) carrying a role, the offices it reaches and a purpose; a `sync` key is
 * the one that may read the change feed. Nothing about that scope is declared here — Cadenax answers.
 *
 * `forwarded`: a non-financial provider whose credential is scoped to one office and, being `sync`,
 * can only read. The key travels in a header, never in a URL.
 */
export const cadenaxSyncAuth: ProviderAuthDescriptor = {
  type: 'api_key',
  credentialDelivery: 'forwarded',
  fields: [{ key: 'X-API-Key', label: 'API key', placement: 'header' }],
};
