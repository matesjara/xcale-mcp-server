import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { buildCatalog } from '../catalog';
import { createProvider } from '../provider-factory';
import type { ProviderManifest, StaffLookup } from '../provider-port';
import { createRegistry } from '../registry';
import { runProviderConformance } from '../testing/provider-conformance';
import { ok, defineTool } from '../tool';

const GOOD: StaffLookup = {
  tool: 'mcp_lookupdemo_find_person',
  phoneField: 'phone',
  matchedPath: 'found',
  idPath: 'person.id',
  namePath: 'person.name',
};

/** A provider with one hidden lookup tool and one published tool; `overrides` bend the declaration. */
function build(opts: { staffLookup?: Partial<StaffLookup>; lookupHidden?: boolean } = {}) {
  const manifest: ProviderManifest = {
    slug: 'lookupdemo',
    displayName: 'Lookup Demo',
    category: 'test',
    schemaVersion: '1',
    providerVersion: '0.1.0',
    staffLookup: { ...GOOD, ...opts.staffLookup },
  };
  return createProvider({
    manifest,
    auth: { type: 'none' },
    tools: [
      defineTool({
        name: 'mcp_lookupdemo_find_person',
        description: 'find a person by phone',
        input: z.object({ phone: z.string() }).strict(),
        readOnly: true,
        controlPlane: opts.lookupHidden === false ? false : true,
        handler: async () => ok({ found: false }),
      }),
      defineTool({
        name: 'mcp_lookupdemo_ping',
        description: 'ping',
        input: z.object({}).strict(),
        handler: async () => ok({}),
      }),
    ],
  });
}

describe('staffLookup — conformance', () => {
  it('passes for a well-formed declaration on a hidden read tool', async () => {
    await runProviderConformance(build());
  });

  it('is carried by the catalog when declared', () => {
    const [entry] = buildCatalog(createRegistry([build()]));
    expect(entry?.staffLookup).toEqual(GOOD);
  });

  it('fails when the tool is not one of the provider tools', async () => {
    await expect(
      runProviderConformance(build({ staffLookup: { tool: 'mcp_lookupdemo_missing' } })),
    ).rejects.toThrow(/staffLookup\.tool/);
  });

  it('fails when the tool is published in tools/list', async () => {
    await expect(runProviderConformance(build({ lookupHidden: false }))).rejects.toThrow(
      /staffLookup\.tool.*tools\/list/,
    );
  });

  it('fails when phoneField is empty', async () => {
    await expect(
      runProviderConformance(build({ staffLookup: { phoneField: '' } })),
    ).rejects.toThrow(/staffLookup\.phoneField/);
  });

  it.each([
    ['matchedPath', ''],
    ['matchedPath', '.found'],
    ['idPath', 'person.'],
    ['idPath', 'person..id'],
    ['namePath', 'person. name'],
    ['namePath', 'person.na me'],
  ] as const)('fails when %s is malformed (%j)', async (field, value) => {
    await expect(
      runProviderConformance(build({ staffLookup: { [field]: value } })),
    ).rejects.toThrow(new RegExp(`staffLookup\\.${field}`));
  });
});
