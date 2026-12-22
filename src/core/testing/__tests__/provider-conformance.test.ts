import { describe, expect, it } from 'vitest';

import { ProviderErrorCode } from '../../errors';
import type { IProvider } from '../../provider-port';
import { toolError } from '../../types';
import { runProviderConformance } from '../provider-conformance';

const SLUG = 'fake';

/**
 * @param published tools in the agent's menu (`listTools()`)
 * @param routable every tool the provider can run (`routableToolNames()`), control-plane included
 */
function fakeProvider(published: readonly string[], routable: readonly string[]): IProvider {
  return {
    manifest: {
      slug: SLUG,
      displayName: 'Fake',
      category: 'test',
      schemaVersion: '1',
      providerVersion: '0.1.0',
    },
    auth: { type: 'api_key', fields: [{ key: 'k', label: 'K', placement: 'header' }] },
    listTools: () =>
      published.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
    routableToolNames: () => routable,
    callTool: async (toolName) =>
      toolError({
        code: ProviderErrorCode.UNKNOWN_TOOL,
        toolName,
        providerSlug: SLUG,
        message: `Unknown tool: ${toolName}`,
      }),
  };
}

describe('runProviderConformance — routable tools', () => {
  it('accepts a provider whose published tools are all routable', async () => {
    await expect(
      runProviderConformance(fakeProvider(['mcp_fake_a'], ['mcp_fake_a', 'mcp_fake_hidden'])),
    ).resolves.toBeUndefined();
  });

  it('accepts a provider whose tools are all control-plane (nothing published, something routable)', async () => {
    await expect(
      runProviderConformance(fakeProvider([], ['mcp_fake_control'])),
    ).resolves.toBeUndefined();
  });

  it('rejects a provider with no routable tools at all', async () => {
    await expect(runProviderConformance(fakeProvider([], []))).rejects.toThrow(/non-empty/);
  });

  it('rejects a routable tool that is not namespaced', async () => {
    await expect(runProviderConformance(fakeProvider([], ['control']))).rejects.toThrow(
      /must be namespaced/,
    );
  });

  it('rejects a duplicate routable name', async () => {
    await expect(
      runProviderConformance(fakeProvider([], ['mcp_fake_a', 'mcp_fake_a'])),
    ).rejects.toThrow(/duplicate tool name/);
  });

  it('rejects a published tool that is not routable', async () => {
    await expect(
      runProviderConformance(fakeProvider(['mcp_fake_a', 'mcp_fake_b'], ['mcp_fake_a'])),
    ).rejects.toThrow(/mcp_fake_b.*routableToolNames/);
  });
});
