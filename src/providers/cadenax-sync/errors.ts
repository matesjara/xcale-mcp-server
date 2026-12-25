import { ProviderErrorCode } from '../../core/errors';
import type { RequestResult } from '../../core/http';
import { err, ok, type ToolOutcome } from '../../core/tool';

/**
 * Cadenax error shaping for the sync feed. This is the entry's OWN copy of `cadenax/errors.ts`
 * (Provider Self-Containment: nothing is imported from a sibling provider), narrowed to what the
 * feed answers. The bodies were Observed against staging on 2026-12-25
 * (`docs/design/cadenax-provider/api-contract.md` › Sync feed).
 *
 * A failure is `{ error: "<sentence>", details?: { code: "<MACHINE_CODE>" } }`; the machine code is in
 * `details.code`, never at the root. The feed's codes: `INVALID_SYNC_CURSOR` (a `since` this service
 * did not issue), `SYNC_INVALID_LIMIT`, `SYNC_OFFICE_REQUIRED`, `SYNC_OFFICE_UNKNOWN`. A 403 on a key
 * whose role is below `manager` carries a bare `{ error: "Insufficient permissions" }`.
 *
 * The core's status map is the default, overridden where Cadenax's statuses mean something else:
 *
 * - **401 is the only "reconnect".** An unknown, revoked or expired key: a new key fixes it, so
 *   `PROVIDER_AUTH_EXPIRED`.
 * - **403 is never "reconnect".** It refuses what a LIVE key may do (a role below `manager`, a purpose,
 *   an office outside its scope); pasting the same key again changes nothing, so `PROVIDER_ERROR`.
 *   Pinned by a test.
 *
 * A message carries the operation, the status, Cadenax's code and its own sentence — never the raw
 * body, a URL or a header. The code stays in the message of a `400` (`INVALID_SYNC_CURSOR` above all):
 * the consumer keys on it to drop its cursor and start the feed again.
 */

/** A machine code: an upper-case word of letters, digits and underscores — never free text. */
const MACHINE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

/** A key as Cadenax prints it (`cof_live_…`, `cof_dev_…`, `cof_stag_…`) or its header: never forwarded. */
const NAMES_A_KEY = /cof_[a-z]+_|x-api-key/i;

const MAX_SENTENCE = 300;

interface CadenaxErrorBody {
  readonly error?: unknown;
  /** Only on a request validation failure: `{ error: "Validation failed", message: "<why>" }`. */
  readonly message?: unknown;
  /** `{ code }` on the feed's refusals; an array of field errors on a validation failure. */
  readonly details?: { readonly code?: unknown } | readonly unknown[] | null;
}

/**
 * The error body's fields. The core hands a provider at most the first 500 characters of a failure
 * body, so a long one arrives cut and does not parse; its `code` and `error` are then recovered by
 * pattern, when they arrived whole.
 */
function parseBody(body: string): { code?: string; sentence?: string } {
  let code: unknown;
  let sentence: unknown;
  try {
    const parsed = JSON.parse(body) as CadenaxErrorBody | null;
    if (parsed && typeof parsed === 'object') {
      code = Array.isArray(parsed.details)
        ? undefined
        : (parsed.details as { code?: unknown } | null | undefined)?.code;
      sentence =
        typeof parsed.error === 'string' && typeof parsed.message === 'string'
          ? `${parsed.error}: ${parsed.message}`
          : parsed.error;
    }
  } catch {
    code = body.match(/"code"\s*:\s*"([^"]*)"/)?.[1];
    sentence = body.match(/"error"\s*:\s*"([^"]*)"/)?.[1];
  }

  const text = typeof sentence === 'string' ? sentence.trim() : '';
  const resolvedCode =
    typeof code === 'string' && MACHINE_CODE.test(code)
      ? code
      : MACHINE_CODE.test(text)
        ? text
        : undefined;
  const forwardable =
    text.length > 0 &&
    text.length <= MAX_SENTENCE &&
    !NAMES_A_KEY.test(text) &&
    text !== resolvedCode;

  return {
    ...(resolvedCode ? { code: resolvedCode } : {}),
    ...(forwardable ? { sentence: text } : {}),
  };
}

/** The machine code of a Cadenax error body (`details.code`), if there is one. */
export function cadenaxSyncErrorCode(body: string): string | undefined {
  return parseBody(body).code;
}

/** The typed failure of a call Cadenax refused, with its own code and sentence. */
export function cadenaxSyncFailure(
  res: Extract<RequestResult, { ok: false }>,
  operation: string,
): ToolOutcome {
  const { code, sentence } = parseBody(res.body);
  const message =
    `Cadenax ${operation} failed (HTTP ${res.status}${code ? `, ${code}` : ''})` +
    (sentence ? `: ${sentence}` : '');

  if (res.status === 401) return err(ProviderErrorCode.AUTH_EXPIRED, message);
  if (res.status === 403) return err(ProviderErrorCode.PROVIDER_ERROR, message);
  return err(res.errorCode, message);
}

/**
 * The one unwrap every Cadenax sync call goes through. A 2xx body is returned as Cadenax sent it
 * (Fidelity over Unification); only a non-object is refused here.
 */
export function unwrapCadenaxSync(res: RequestResult, operation: string): ToolOutcome {
  if (!res.ok) return cadenaxSyncFailure(res, operation);
  if (res.data === null || typeof res.data !== 'object') {
    return err(
      ProviderErrorCode.PROVIDER_ERROR,
      `Cadenax ${operation} returned an unrecognized response shape`,
    );
  }
  return ok(res.data);
}
