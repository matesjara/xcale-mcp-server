import { z } from 'zod';

/**
 * Cadenax sync call context (Explicit Context principle), published to the consumer as
 * `contextSchema` — this entry's own declaration, equal in shape to the `cadenax` entry's.
 *
 * **`office` is the office code the connection pulls** (`USA`, `CANADA`, `GR`). The feed requires
 * `?office=CODE` and validates it against the calling key. It comes from the connection, discovered
 * at connect by `whoami`, never from a tool argument.
 *
 * A code, not an id: letters, digits, `_` and `-`, as Cadenax prints them (`USA_CANADA`).
 */
export const cadenaxSyncContext = z
  .object({
    office: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,32}$/, 'An office code: letters, digits, _ or -'),
  })
  .strict();

export type CadenaxSyncContext = z.infer<typeof cadenaxSyncContext>;
