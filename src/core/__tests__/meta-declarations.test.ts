import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { createProvider } from '../provider-factory';
import type { ProviderAuthDescriptor, ProviderManifest } from '../provider-port';
import { ok, defineTool, type ToolDefinition } from '../tool';

const manifest: ProviderManifest = {
  slug: 'demo',
  displayName: 'Demo',
  category: 'test',
  schemaVersion: '1',
  providerVersion: '0.1.0',
};
const auth: ProviderAuthDescriptor = {
  type: 'api_key',
  fields: [{ key: 'k', label: 'K', placement: 'header' }],
};

const input = z
  .object({
    actingUserId: z.string(),
    idempotencyKey: z.string(),
    optionalText: z.string().optional(),
    count: z.number(),
    nested: z.object({ who: z.string() }),
  })
  .strict();

function build(extra: Partial<ToolDefinition>) {
  return () =>
    createProvider({
      manifest,
      auth,
      tools: [
        defineTool({
          name: 'mcp_demo_write',
          description: 'write',
          input,
          handler: async () => ok({}),
          ...extra,
        }),
      ],
    });
}

describe('registration check of the _meta declarations', () => {
  it('accepts a required first-level string as acting-user and idempotency fields', () => {
    const provider = build({
      actingUserField: 'actingUserId',
      idempotencyKeyField: 'idempotencyKey',
      confirmation: 'sensitive',
    })();
    expect(provider.listTools()[0]).toMatchObject({
      actingUserField: 'actingUserId',
      idempotencyKeyField: 'idempotencyKey',
      confirmation: 'sensitive',
    });
  });

  it('refuses an acting-user field that is not an argument of the tool', () => {
    expect(build({ actingUserField: 'missing' })).toThrow(/actingUserField.*missing/);
  });

  it('refuses an acting-user field that is optional', () => {
    expect(build({ actingUserField: 'optionalText' })).toThrow(/required/);
  });

  it('refuses an acting-user field that is not a string', () => {
    expect(build({ actingUserField: 'count' })).toThrow(/string/);
  });

  it('refuses an acting-user field that is not first-level', () => {
    expect(build({ actingUserField: 'nested.who' })).toThrow(/actingUserField/);
    expect(build({ actingUserField: 'nested' })).toThrow(/string/);
  });

  it('refuses an idempotency field that is not a required first-level string', () => {
    const base = { actingUserField: 'actingUserId' };
    expect(build({ ...base, idempotencyKeyField: 'missing' })).toThrow(/idempotencyKeyField/);
    expect(build({ ...base, idempotencyKeyField: 'optionalText' })).toThrow(/required/);
    expect(build({ ...base, idempotencyKeyField: 'count' })).toThrow(/string/);
  });

  it('refuses an idempotency field with no acting-user field', () => {
    expect(build({ idempotencyKeyField: 'idempotencyKey' })).toThrow(
      /idempotencyKeyField.*actingUserField/,
    );
  });

  it('refuses a declared field on a control-plane tool too', () => {
    expect(build({ controlPlane: true, actingUserField: 'missing' })).toThrow(/actingUserField/);
  });

  it('a tool that declares none publishes none of the three', () => {
    const tool = build({})().listTools()[0] as unknown as Record<string, unknown>;
    expect('actingUserField' in tool).toBe(false);
    expect('confirmation' in tool).toBe(false);
    expect('idempotencyKeyField' in tool).toBe(false);
  });
});
