import { z } from 'zod';

import type { ToolIdentityPolicy } from '../../core/types';

/** A Cadenax document id (a MongoDB ObjectId). One path segment, and never anything else. */
export const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'A 24-character Cadenax id');

/** An ISO calendar date, `YYYY-MM-DD`, that exists. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use an ISO calendar date (YYYY-MM-DD)')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Not a real calendar date');

/**
 * Every published tool is `operator`: Cadenax is Cofinet's internal book, read by its own staff. The
 * mark is a declaration whose meaning the consumer and the tenant's own configuration decide (see
 * matesjara/xcale-backend#602); nothing in this server filters by it.
 */
export const AUDIENCE = 'operator' as const;

/**
 * The records of Cofinet's clients (who reserved, contracted and received what, and their contacts)
 * are returned or changed without the caller naming a person: the broadest scope each tool has.
 */
export const CLIENT_RECORDS: ToolIdentityPolicy = { mode: 'subject-scoped' };
