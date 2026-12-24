import type { z } from 'zod';

import { CredentialShapeError, materialize } from './auth/authentication-materializer';
import { ProviderErrorCode } from './errors';
import { type FetchLike, sendRequest } from './http';
import { toJsonSchema } from './json-schema';
import type { IProvider, ProviderAuthDescriptor, ProviderManifest } from './provider-port';
import type { ToolDefinition } from './tool';
import {
  type JsonSchema,
  type McpToolDefinition,
  type ToolResult,
  toolError,
  toolSuccess,
} from './types';

export interface ProviderSpec<M = unknown> {
  readonly manifest: ProviderManifest;
  readonly auth: ProviderAuthDescriptor;
  /**
   * Alternative CONNECT methods, published to the catalog and never used for materialization —
   * `auth` above stays the only descriptor `materialize()` ever sees. See
   * `IProvider.additionalAuth` and ADR `multiple-connect-methods-per-provider`.
   */
  readonly additionalAuth?: readonly ProviderAuthDescriptor[];
  /** Declares the provider's required call context (e.g. propertyID). The core never assumes names. */
  readonly metadataSchema?: z.ZodType<M>;
  // `any` for the input type is required to hold a heterogeneous tool collection (each tool's
  // zod input differs); the per-tool types stay sound at each defineTool/toolFactory call site.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly tools: ReadonlyArray<ToolDefinition<any, M>>;
  /** Injectable HTTP transport for deterministic tests (default: global fetch via `sendRequest`). */
  readonly fetchImpl?: FetchLike;
  /**
   * Injectable clock (ms since the epoch) for deterministic tests, read only by time-dependent auth
   * (`timestamped_hash_token`). Default: the system clock.
   */
  readonly clock?: () => number;
}

/**
 * Registration-time check of the `_meta` declarations: a provider cannot publish what its consumer
 * would leave out. A declared field must name a required, first-level string property of the tool's
 * input, and an idempotency key field needs an acting-user field beside it.
 */
function assertDeclaredFields(
  tool: Pick<ToolDefinition, 'name' | 'actingUserField' | 'idempotencyKeyField'>,
  inputSchema: JsonSchema,
): void {
  const props =
    (inputSchema as { properties?: Record<string, { type?: unknown }> }).properties ?? {};
  const required = (inputSchema as { required?: readonly string[] }).required ?? [];
  const check = (declaration: string, field: string | undefined): void => {
    if (field === undefined) return;
    const where = `Tool "${tool.name}" declares ${declaration} "${field}"`;
    if (!Object.hasOwn(props, field)) {
      throw new Error(`${where}, which is not a first-level property of its input`);
    }
    if (props[field]?.type !== 'string') throw new Error(`${where}, which is not a string`);
    if (!required.includes(field)) throw new Error(`${where}, which is not required`);
  };
  check('actingUserField', tool.actingUserField);
  check('idempotencyKeyField', tool.idempotencyKeyField);
  if (tool.idempotencyKeyField !== undefined && tool.actingUserField === undefined) {
    throw new Error(`Tool "${tool.name}" declares idempotencyKeyField without an actingUserField`);
  }
}

function formatZodError(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/**
 * Build an IProvider from a spec. This is the generic dispatcher that enforces the platform
 * invariants (ADR: canonical-provider-pattern): JSON Schema generated from each tool's zod `input`;
 * metadata + args validated BEFORE the handler; typed handlers; uniform error mapping.
 */
export function createProvider<M = unknown>(spec: ProviderSpec<M>): IProvider {
  const slug = spec.manifest.slug;
  const byName = new Map(spec.tools.map((t) => [t.name, t]));
  for (const t of spec.tools) assertDeclaredFields(t, toJsonSchema(t.input));
  // `byName` holds EVERY tool (control-plane ones are callable); the published list holds only the
  // agent surface. The asymmetry is the point — see `ToolDefinition.controlPlane`. Scope derivation
  // still unions all of them: a control-plane tool that needed a scope would have to request it, and
  // hiding that from the consent screen would be the dishonest half of this trade.
  const toolDefs: McpToolDefinition[] = spec.tools
    .filter((t) => t.controlPlane !== true)
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: toJsonSchema(t.input),
      // Published so the consumer can enforce a rule it is TOLD rather than one it has to guess.
      // Omitted when absent, so a tool that names nobody's records stays byte-identical on the wire.
      ...(t.identityPolicy ? { identityPolicy: t.identityPolicy } : {}),
      // Same rule for the audience: a provider that never classified stays byte-identical.
      ...(t.audience ? { audience: t.audience } : {}),
      // Omitted unless declared, for the same reason: absent is the closed answer.
      ...(t.readOnly ? { readOnly: true as const } : {}),
      // Argument names and a class, published only when set (see `ACTING_USER_FIELD_META_KEY`).
      ...(t.actingUserField !== undefined ? { actingUserField: t.actingUserField } : {}),
      ...(t.confirmation !== undefined ? { confirmation: t.confirmation } : {}),
      ...(t.idempotencyKeyField !== undefined
        ? { idempotencyKeyField: t.idempotencyKeyField }
        : {}),
    }));
  const contextSchema = spec.metadataSchema ? toJsonSchema(spec.metadataSchema) : undefined;

  return {
    manifest: spec.manifest,
    auth: spec.auth,
    ...(spec.additionalAuth !== undefined ? { additionalAuth: spec.additionalAuth } : {}),
    ...(contextSchema ? { contextSchema } : {}),
    listTools: () => toolDefs,
    // Every tool, including the control-plane ones `toolDefs` filters out — this is what the registry
    // routes on. `byName` is the same set, and it is the one that decides what `callTool` can run.
    routableToolNames: () => [...byName.keys()],
    callTool: async (toolName, args, ctx): Promise<ToolResult> => {
      const tool = byName.get(toolName);
      if (!tool) {
        return toolError({
          code: ProviderErrorCode.UNKNOWN_TOOL,
          toolName,
          providerSlug: slug,
          message: `Unknown tool: ${toolName}`,
        });
      }

      // The context-discovery tool resolves the required context, so by definition it cannot require
      // it — exempt it from metadata validation (see manifest.contextDiscovery). Every other tool is
      // still validated against the provider's metadataSchema before its handler runs.
      const discoveryTool = spec.manifest.contextDiscovery?.tool;
      let metadata: M;
      if (spec.metadataSchema && toolName !== discoveryTool) {
        const parsedMeta = spec.metadataSchema.safeParse(ctx.metadata ?? {});
        if (!parsedMeta.success) {
          return toolError({
            code: ProviderErrorCode.INVALID_INPUT,
            toolName,
            providerSlug: slug,
            message: `Invalid context metadata — ${formatZodError(parsedMeta.error)}`,
          });
        }
        metadata = parsedMeta.data;
      } else {
        metadata = (ctx.metadata ?? {}) as M;
      }

      const parsedArgs = tool.input.safeParse(args);
      if (!parsedArgs.success) {
        return toolError({
          code: ProviderErrorCode.INVALID_INPUT,
          toolName,
          providerSlug: slug,
          message: formatZodError(parsedArgs.error),
        });
      }

      // A grouped tool whose group secret the consumer did not send: a typed, reconnectable answer
      // rather than the materializer's throw surfacing as a JSON-RPC internal error.
      if (tool.credentialGroup !== undefined && !ctx.credential.secrets?.[tool.credentialGroup]) {
        return toolError({
          code: ProviderErrorCode.AUTH_EXPIRED,
          toolName,
          providerSlug: slug,
          message: `No credential for group "${tool.credentialGroup}" — reconnect the account with it`,
        });
      }

      let outcome;
      try {
        outcome = await tool.handler(parsedArgs.data, {
          // The authenticated-request executor: the core materializes auth (reveals + applies the
          // declared placement) and transports it, so the handler never touches the secret. The plain
          // materialized request stays inside this core span — it never passes through provider code.
          request: (reqSpec) =>
            sendRequest(
              // Multi-credential providers: the called tool's group picks which secret/field to inject.
              materialize(spec.auth, ctx.credential, reqSpec, tool.credentialGroup, spec.clock),
              spec.fetchImpl ? { fetchImpl: spec.fetchImpl } : {},
            ),
          metadata,
        });
      } catch (e) {
        // A stored credential that does not have its descriptor's shape: a typed, reconnectable answer
        // (like the missing group secret above) rather than a JSON-RPC internal error. Its message is
        // fixed and carries no credential material. Anything else still propagates.
        if (e instanceof CredentialShapeError) {
          return toolError({
            code: ProviderErrorCode.AUTH_EXPIRED,
            toolName,
            providerSlug: slug,
            message: e.message,
          });
        }
        throw e;
      }
      return outcome.ok
        ? toolSuccess({
            toolName,
            providerSlug: slug,
            data: outcome.data,
            ...(outcome.message !== undefined ? { message: outcome.message } : {}),
          })
        : toolError({ code: outcome.code, toolName, providerSlug: slug, message: outcome.message });
    },
  };
}
