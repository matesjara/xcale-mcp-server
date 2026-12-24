import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

import {
  type CredentialResolverDeps,
  resolveCredential,
} from '../core/credential/credential-resolver';
import { ReferenceAuthExpiredError } from '../core/credential/reference-resolver';
import { ProviderErrorCode } from '../core/errors';
import { SecretString } from '../core/secret-string';
import type { ProviderRegistry } from '../core/registry';
import {
  ACTING_USER_FIELD_META_KEY,
  AUDIENCE_META_KEY,
  CONFIRMATION_META_KEY,
  IDEMPOTENCY_KEY_FIELD_META_KEY,
  IDENTITY_POLICY_META_KEY,
  type InboundCallContext,
} from '../core/types';
import { toMcpResult } from './result-mapping';

/**
 * Build a per-request MCP Server bound to the registry and this call's INBOUND context (the raw
 * forwarded token/reference). Stateless: one Server per request. The single dispatch point below
 * runs the CredentialResolver before the provider executes. This is the ONLY place that imports the
 * MCP SDK + the core.
 */
export function createMcpServer(
  registry: ProviderRegistry,
  ctx: InboundCallContext,
  resolverDeps: CredentialResolverDeps = {},
): Server {
  const server = new Server(
    { name: 'xcale-mcp-server', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  // Pillar: tools/list — flat list across all providers (namespaced mcp_{slug}_{verb}).
  //
  // This handler REBUILDS each tool field by field, so anything a provider declares beyond the
  // three MCP core fields stops here unless it is named below. That is how `identityPolicy` was
  // shipped and never reached a consumer (review of #101): the providers declared it, the
  // repo's own tests read the provider list and saw it, and the wire never carried it.
  //
  // `_meta` carries each declaration only when the tool has it, and both can sit on the same tool
  // (`search_guests` is person-bound AND operator-only), so the object is assembled key by key rather
  // than one key per branch — a second branch would overwrite the first. A tool with neither carries
  // no `_meta` at all, which keeps providers that never classify byte-identical on the wire.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: Tool[] = registry.providers.flatMap((provider) =>
      provider.listTools().map((tool) => {
        const meta: Record<string, unknown> = {
          ...(tool.identityPolicy ? { [IDENTITY_POLICY_META_KEY]: tool.identityPolicy } : {}),
          ...(tool.audience ? { [AUDIENCE_META_KEY]: tool.audience } : {}),
          ...(tool.actingUserField !== undefined
            ? { [ACTING_USER_FIELD_META_KEY]: tool.actingUserField }
            : {}),
          ...(tool.confirmation !== undefined
            ? { [CONFIRMATION_META_KEY]: tool.confirmation }
            : {}),
          ...(tool.idempotencyKeyField !== undefined
            ? { [IDEMPOTENCY_KEY_FIELD_META_KEY]: tool.idempotencyKeyField }
            : {}),
        };
        return {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as Tool['inputSchema'],
          ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
          // The SDK's `ToolSchema` names `annotations`, so the standard hint survives validation —
          // unlike a custom top-level field, which zod strips (see `IDENTITY_POLICY_META_KEY`).
          ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}),
        };
      }),
    );
    return { tools };
  });

  // Pillar: tools/call — route by tool name, execute via the provider, map the result.
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const provider = registry.getProviderByTool(name);
    if (provider === undefined) {
      return toMcpResult({
        kind: 'error',
        code: ProviderErrorCode.UNKNOWN_TOOL,
        toolName: name,
        providerSlug: 'unknown',
        message: `Unknown tool: ${name}`,
      });
    }
    // Credential Resolution phase: turn the inbound wire value into a ResolvedCredential, dispatched
    // by the provider's declared delivery strategy. Exactly one resolution per tools/call.
    const delivery = provider.auth.credentialDelivery ?? 'forwarded';
    // Multi-credential providers: wrap the wire bundle's raw values into SecretStrings so the resolver
    // carries them as `ResolvedCredential.secrets` (the materializer injects per the called tool's group).
    const groups = provider.auth.type === 'api_key' ? provider.auth.groups : undefined;
    const secrets =
      groups !== undefined && ctx.credentials !== undefined
        ? Object.fromEntries(
            Object.entries(ctx.credentials).map(([k, v]) => [k, new SecretString(v)]),
          )
        : undefined;
    let credential;
    try {
      credential = await resolveCredential(delivery, ctx.token, resolverDeps, secrets);
    } catch (err) {
      // Error-ownership boundary: a revoked durable credential is PROVIDER-owned → a typed
      // PROVIDER_AUTH_EXPIRED ToolResult (reconnect). A transport-owned failure (bad/expired
      // reference, callback down) is NOT a ToolResult — it propagates to a JSON-RPC error.
      if (err instanceof ReferenceAuthExpiredError) {
        return toMcpResult({
          kind: 'error',
          code: ProviderErrorCode.AUTH_EXPIRED,
          toolName: name,
          providerSlug: provider.manifest.slug,
          message: 'reconnect required',
        });
      }
      throw err;
    }
    const result = await provider.callTool(name, args ?? {}, {
      credential,
      metadata: ctx.metadata,
    });
    return toMcpResult(result);
  });

  return server;
}
