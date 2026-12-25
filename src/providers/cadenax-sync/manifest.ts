import type { ProviderManifest } from '../../core/provider-port';

export const SLUG = 'cadenax-sync';

/**
 * Cadenax's change feed, as its own gateway entry beside `cadenax` (matesjara/xcale-backend#602,
 * decision 2). Cadenax mints a `sync` key (read-only, never acts for a person) apart from the `agent`
 * key, so a connection holds one or the other; two entries keep them from overwriting each other, and
 * the hyphenated slug keeps `mcp_cadenax_` prefix filters from matching this one.
 *
 * Both tools are control-plane: the feed is pulled by the consumer's nightly CRM sync, never chosen
 * by an agent, so `tools/list` is empty and the tools are dispatched by name.
 *
 * - `connectionProbe`: Cadenax's key-identity endpoint (`GET /auth/me`), which proves a pasted key is
 *   live — and, here, refuses a key the feed would refuse every night (not `sync`, role below
 *   `manager`).
 * - `contextDiscovery`: the same answer names the one office the key is scoped to.
 *
 * No `logoUrl`: this server publishes a provider's own mark and Cadenax's has not been supplied.
 */
export const cadenaxSyncManifest: ProviderManifest = {
  slug: SLUG,
  displayName: 'Cadenax sync',
  category: 'trading',
  schemaVersion: '2026-12-25',
  providerVersion: '0.1.0',
  capabilities: { webhooks: false, polling: true, pagination: true },
  contextDiscovery: {
    key: 'office',
    tool: `mcp_${SLUG}_whoami`,
    resultPath: 'assignedOffices.0.code',
  },
  connectionProbe: { tool: `mcp_${SLUG}_whoami` },
};
