import { loadConfig } from '../../config';
import type { FetchLike } from '../../core/http';
import { createProvider } from '../../core/provider-factory';
import type { IProvider } from '../../core/provider-port';
import { cadenaxSyncAuth } from './auth';
import { createCadenaxSyncClient } from './client';
import { cadenaxSyncContext } from './context';
import { cadenaxSyncManifest } from './manifest';
import { buildCadenaxSyncTools } from './tools';

export interface CadenaxSyncProviderDeps {
  /** Injectable transport for deterministic tests (default: global fetch). */
  readonly fetchImpl?: FetchLike;
  /** Base URL override — production by default; staging or a local Cadenax in development. */
  readonly baseUrl?: string;
}

/**
 * Factory with DI. `metadataSchema: cadenaxSyncContext` declares the required `office` call context
 * (published as `contextSchema`); the key arrives forwarded and the core sets `X-API-Key`.
 */
export function createCadenaxSyncProvider(deps: CadenaxSyncProviderDeps = {}): IProvider {
  const client = createCadenaxSyncClient(deps.baseUrl ? { baseUrl: deps.baseUrl } : {});
  return createProvider({
    manifest: cadenaxSyncManifest,
    auth: cadenaxSyncAuth,
    metadataSchema: cadenaxSyncContext,
    tools: buildCadenaxSyncTools(client),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
}

/**
 * Default instance registered in src/providers/index.ts: production, unless the deployment points it
 * elsewhere with `CADENAX_BASE_URL` — the same setting as the `cadenax` entry, so one value points
 * both at staging (Cadenax pairs environments: a staging key belongs to its staging database).
 */
const { cadenaxBaseUrl } = loadConfig();
export const cadenaxSyncProvider = createCadenaxSyncProvider(
  cadenaxBaseUrl ? { baseUrl: cadenaxBaseUrl } : {},
);
