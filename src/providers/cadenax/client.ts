import type { RequestSpec } from '../../core/auth/http-request';
import type { RequestResult } from '../../core/http';

/** Cadenax production API. Staging is `https://staging-api-cofinet.cadenax.com/api` (its OpenAPI `servers`). */
const DEFAULT_BASE_URL = 'https://api-cofinet.cadenax.com/api';

/** Executes an authenticated request; the core reveals the key and sets `X-API-Key`. */
export type AuthedRequest = (spec: RequestSpec) => Promise<RequestResult>;

export interface CadenaxClientDeps {
  readonly baseUrl?: string;
}

/** Query values of one call; `undefined` ones are left out. */
export type CadenaxQuery = Readonly<Record<string, string | number | boolean | undefined>>;

export interface CadenaxClient {
  /**
   * GET `${baseUrl}/{segments…}[?query]`. Each segment is encoded here, so a caller passes raw
   * values (`['lots', id]`) and can never build a path out of one. The credential is NOT here: the
   * core materializer adds the `X-API-Key` header.
   */
  get(
    segments: readonly string[],
    request: AuthedRequest,
    query?: CadenaxQuery,
  ): Promise<RequestResult>;

  /**
   * A write, at most once: the request is built here and sent through `request` exactly once, never
   * retried (ADR 0015). Cadenax's own ledger, keyed by `Idempotency-Key`, is what makes a repeat by
   * the caller safe; this adapter keeps none.
   */
  write(call: CadenaxWrite, request: AuthedRequest): Promise<RequestResult>;
}

function encodePath(segments: readonly string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

/** One mutating call. The acting user and the key are per call and live nowhere else. */
export interface CadenaxWrite {
  readonly method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly segments: readonly string[];
  /** `?office=` — the connection's, on every write (it is part of the idempotency fingerprint). */
  readonly office: string;
  /** Sent as `X-Acting-User`. */
  readonly actingUserId: string;
  /** Sent as `Idempotency-Key`; creates only. */
  readonly idempotencyKey?: string;
  readonly body?: unknown;
}

export function createCadenaxClient(deps: CadenaxClientDeps = {}): CadenaxClient {
  const baseUrl = (deps.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');

  return {
    get: (segments, request, query = {}) => {
      const path = encodePath(segments);
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) params.append(key, String(value));
      }
      const qs = params.toString();
      return request({ method: 'GET', url: `${baseUrl}/${path}${qs ? `?${qs}` : ''}` });
    },
    write: (call, request) =>
      request({
        method: call.method,
        url: `${baseUrl}/${encodePath(call.segments)}?${new URLSearchParams({ office: call.office }).toString()}`,
        headers: {
          'X-Acting-User': call.actingUserId,
          ...(call.idempotencyKey !== undefined ? { 'Idempotency-Key': call.idempotencyKey } : {}),
          ...(call.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
      }),
  };
}
