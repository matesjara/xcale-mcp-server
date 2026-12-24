import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { createProvider } from '../../core/provider-factory';
import type { ProviderAuthDescriptor, ProviderManifest } from '../../core/provider-port';
import { createRegistry } from '../../core/registry';
import { SecretString } from '../../core/secret-string';
import { defineTool, ok, type ToolDefinition } from '../../core/tool';
import {
  ACTING_USER_FIELD_META_KEY,
  CONFIRMATION_META_KEY,
  IDEMPOTENCY_KEY_FIELD_META_KEY,
} from '../../core/types';
import { createMcpServer } from '../mcp-server';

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
const input = z.object({ actingUserId: z.string(), idempotencyKey: z.string() }).strict();

async function listOverTheWire(tools: ReadonlyArray<ToolDefinition>) {
  const registry = createRegistry([createProvider({ manifest, auth, tools })]);
  const server = createMcpServer(registry, { token: new SecretString('super-secret-token') });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(clientSide);
  const { tools: listed } = await client.listTools();
  await client.close();
  return listed;
}

const tool = (name: string, extra: Partial<ToolDefinition> = {}) =>
  defineTool({ name, description: name, input, handler: async () => ok({}), ...extra });

describe('the acting-user, confirmation and idempotency declarations over the wire', () => {
  it('publishes each declaration in _meta when the tool sets it', async () => {
    const [listed] = await listOverTheWire([
      tool('mcp_demo_create', {
        actingUserField: 'actingUserId',
        confirmation: 'sensitive',
        idempotencyKeyField: 'idempotencyKey',
      }),
    ]);
    expect(listed?._meta).toEqual({
      [ACTING_USER_FIELD_META_KEY]: 'actingUserId',
      [CONFIRMATION_META_KEY]: 'sensitive',
      [IDEMPOTENCY_KEY_FIELD_META_KEY]: 'idempotencyKey',
    });
  });

  it('publishes only the keys that are set', async () => {
    const [onlyClass, onlyActing] = await listOverTheWire([
      tool('mcp_demo_a', { confirmation: 'always' }),
      tool('mcp_demo_b', { actingUserField: 'actingUserId' }),
    ]);
    expect(onlyClass?._meta).toEqual({ [CONFIRMATION_META_KEY]: 'always' });
    expect(onlyActing?._meta).toEqual({ [ACTING_USER_FIELD_META_KEY]: 'actingUserId' });
  });

  it('keeps the existing _meta keys beside the new ones', async () => {
    const [listed] = await listOverTheWire([
      tool('mcp_demo_c', { audience: 'operator', confirmation: 'write' }),
    ]);
    expect(listed?._meta).toEqual({
      'xcale.app/audience': 'operator',
      [CONFIRMATION_META_KEY]: 'write',
    });
  });

  it('a tool that sets none carries no _meta at all, byte-identical to before', async () => {
    const [listed] = await listOverTheWire([tool('mcp_demo_plain')]);
    expect(Object.keys(listed ?? {}).sort()).toEqual(['description', 'inputSchema', 'name']);
    expect(JSON.stringify(listed)).not.toContain('xcale.app');
  });

  it('publishes argument names and the class only: no credential, no per-call value', async () => {
    const listed = await listOverTheWire([
      tool('mcp_demo_d', {
        actingUserField: 'actingUserId',
        confirmation: 'sensitive',
        idempotencyKeyField: 'idempotencyKey',
      }),
    ]);
    const wire = JSON.stringify(listed);
    expect(wire).not.toContain('super-secret-token');
    for (const v of Object.values(listed[0]?._meta ?? {})) {
      expect(typeof v).toBe('string');
    }
    expect(Object.values(listed[0]?._meta ?? {}).sort()).toEqual([
      'actingUserId',
      'idempotencyKey',
      'sensitive',
    ]);
  });
});
