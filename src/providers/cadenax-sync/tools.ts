import { z } from 'zod';

import { ProviderErrorCode } from '../../core/errors';
import { err, ok, toolFactory, type ToolDefinition } from '../../core/tool';
import type { ToolIdentityPolicy } from '../../core/types';
import type { CadenaxSyncClient } from './client';
import type { CadenaxSyncContext } from './context';
import { cadenaxSyncFailure, unwrapCadenaxSync } from './errors';
import { SLUG } from './manifest';

const tool = toolFactory<CadenaxSyncContext>();

const noArgs = z.object({}).strict();

/**
 * The records of Cofinet's clients (contacts, companies, reservations, contracts, deliveries) come
 * back without the caller naming a person: the broadest scope, as every `cadenax` tool that returns
 * them declares.
 */
const CLIENT_RECORDS: ToolIdentityPolicy = { mode: 'subject-scoped' };

/** Roles Cadenax lets read the feed (Observed: a `sales` key is refused with 403). */
const FEED_ROLES: ReadonlySet<string> = new Set(['manager', 'admin']);

/**
 * The most rows one page may ask for. Cadenax's own maximum is 1000 (Observed 2026-12-25: 1001 and
 * above answer `400 SYNC_INVALID_LIMIT`, `maxLimit: 1000`); a page of 500 is the bound this entry
 * publishes, inside it.
 */
const MAX_LIMIT = 500;

const pullInput = z
  .object({
    since: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .optional()
      .describe(
        "The cursor from the previous page or run, exactly as Cadenax returned it. Omit it to start from the beginning of the office's feed. Never build or edit one.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(
        `Rows to read in this page, 1-${MAX_LIMIT}. Omit it for Cadenax's own default (500).`,
      ),
  })
  .strict();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function buildCadenaxSyncTools(
  client: CadenaxSyncClient,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- erased input type (heterogeneous tool collection)
): ReadonlyArray<ToolDefinition<any, CadenaxSyncContext>> {
  return [
    tool({
      name: `mcp_${SLUG}_whoami`,
      description:
        'Identify the API key: its name, role, purpose (`sync` is the read-only key of the change ' +
        "feed), environment, expiry, and the office it reaches with that office's migration state " +
        'and default currency. The cheapest call that proves a key, and the one that names the ' +
        'office a connection pulls. Refuses a key that reaches more than one office (a connection ' +
        'is one key in one office), a key whose purpose is not `sync` and a key whose role is ' +
        'neither `manager` nor `admin`: the feed would refuse it every night.',
      input: noArgs,
      controlPlane: true,
      readOnly: true,
      handler: async (_args, ctx) => {
        const outcome = unwrapCadenaxSync(await client.get(['auth', 'me'], ctx.request), 'whoami');
        if (!outcome.ok) return outcome;

        const profile = outcome.data as {
          kind?: unknown;
          purpose?: unknown;
          role?: unknown;
          assignedOffices?: unknown;
        };
        // A human session answers this endpoint with a user profile; only a key connects.
        if (profile.kind !== 'api_key' || !Array.isArray(profile.assignedOffices)) {
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            'Cadenax whoami did not describe an API key',
          );
        }
        const codes = profile.assignedOffices
          .map((office) => (office as { code?: unknown } | null)?.code)
          .filter((code): code is string => typeof code === 'string');
        if (codes.length !== 1 || profile.assignedOffices.length !== 1) {
          // Cadenax expands "every office" to the concrete list, so "all" and "several" are the same
          // answer and neither names one office to pull.
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            `This Cadenax key reaches ${profile.assignedOffices.length} offices` +
              (codes.length > 0 ? ` (${codes.join(', ')})` : '') +
              '; a connection needs a key scoped to exactly one office.',
          );
        }
        // The agent key belongs to the `cadenax` entry; the feed answers only a `sync` key.
        if (profile.purpose !== 'sync') {
          const purpose = typeof profile.purpose === 'string' ? profile.purpose : 'unknown';
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            `This Cadenax key has purpose "${purpose}", not "sync": the change feed answers only a ` +
              'sync key. Connect a sync key.',
          );
        }
        // A role below `manager` is refused by the feed (403) on every pull; say so at connect.
        if (typeof profile.role !== 'string' || !FEED_ROLES.has(profile.role)) {
          const role = typeof profile.role === 'string' ? profile.role : 'unknown';
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            `This Cadenax key has role "${role}": the change feed needs a manager or admin key.`,
          );
        }
        return ok(profile);
      },
    }),

    tool({
      name: `mcp_${SLUG}_pull_changes`,
      description:
        "One page of the changes in the connection's Cadenax office since a cursor, for a " +
        'consumer syncing the office into its CRM. Each change is the CURRENT state of one ' +
        'contact, company, reservation, contract or delivery (`kind`, `id`, `version`, `data`), ' +
        'not an event. The answer carries `cursor`, `hasMore` and the office `scope`: pass ' +
        '`cursor` back as `since` while `hasMore` is true — `hasMore`, never the page length, ' +
        'decides — and keep the last cursor for the next run. A `since` Cadenax did not issue ' +
        'answers INVALID_SYNC_CURSOR: drop it and start again without `since`. One page per call, ' +
        'never more. Requires a sync key of role manager or admin.',
      input: pullInput,
      controlPlane: true,
      readOnly: true,
      identityPolicy: CLIENT_RECORDS,
      handler: async (args, ctx) => {
        const res = await client.get(['sync', 'changes'], ctx.request, {
          office: ctx.metadata.office,
          since: args.since,
          limit: args.limit,
        });
        if (!res.ok) return cadenaxSyncFailure(res, 'pull changes');
        const outcome = unwrapCadenaxSync(res, 'pull changes');
        if (!outcome.ok) return outcome;

        // A page a consumer can loop on: the changes, the only loop condition, and a cursor to come
        // back with whenever there is more. Written against the Observed names (api-contract.md).
        const page = outcome.data;
        const cursor = isRecord(page) ? page['cursor'] : undefined;
        const wellFormed =
          isRecord(page) &&
          Array.isArray(page['data']) &&
          typeof page['hasMore'] === 'boolean' &&
          (page['hasMore'] === false || (typeof cursor === 'string' && cursor.length > 0));
        if (!wellFormed) {
          return err(
            ProviderErrorCode.PROVIDER_ERROR,
            'Cadenax pull changes returned an unrecognized response shape',
          );
        }
        return ok(page);
      },
    }),
  ];
}
