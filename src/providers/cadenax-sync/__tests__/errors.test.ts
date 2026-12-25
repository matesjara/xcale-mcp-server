import { describe, expect, it } from 'vitest';

import { ProviderErrorCode } from '../../../core/errors';
import type { RequestResult } from '../../../core/http';
import invalidCursor from '../__fixtures__/error-invalid-cursor.json';
import invalidLimit from '../__fixtures__/error-invalid-limit.json';
import officeUnknown from '../__fixtures__/error-office-unknown.json';
import forbiddenRole from '../__fixtures__/error-forbidden-role.json';
import { cadenaxSyncErrorCode, unwrapCadenaxSync } from '../errors';

const failure = (status: number, body: unknown, errorCode: ProviderErrorCode): RequestResult => ({
  ok: false,
  status,
  errorCode,
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

describe('cadenax-sync errors', () => {
  it('keeps INVALID_SYNC_CURSOR in the message of a 400, as invalid input', () => {
    const r = unwrapCadenaxSync(
      failure(400, invalidCursor, ProviderErrorCode.INVALID_INPUT),
      'pull changes',
    );
    expect(r).toEqual({
      ok: false,
      code: ProviderErrorCode.INVALID_INPUT,
      message: `Cadenax pull changes failed (HTTP 400, INVALID_SYNC_CURSOR): ${invalidCursor.error}`,
    });
  });

  it("carries Cadenax's own codes for a limit or an office it refuses", () => {
    expect(
      unwrapCadenaxSync(failure(400, invalidLimit, ProviderErrorCode.INVALID_INPUT), 'pull'),
    ).toMatchObject({
      code: ProviderErrorCode.INVALID_INPUT,
      message: expect.stringContaining('SYNC_INVALID_LIMIT'),
    });
    expect(
      unwrapCadenaxSync(failure(400, officeUnknown, ProviderErrorCode.INVALID_INPUT), 'pull'),
    ).toMatchObject({ message: expect.stringContaining('SYNC_OFFICE_UNKNOWN') });
  });

  it('reads the machine code from details.code, never from the root', () => {
    expect(
      cadenaxSyncErrorCode(
        JSON.stringify({ error: 'x', details: { code: 'INVALID_SYNC_CURSOR' } }),
      ),
    ).toBe('INVALID_SYNC_CURSOR');
    expect(cadenaxSyncErrorCode(JSON.stringify({ error: 'x', code: 'ROOT_CODE' }))).toBeUndefined();
  });

  it('maps 401 to reconnect-required whatever the core said', () => {
    const r = unwrapCadenaxSync(
      failure(401, { error: 'Invalid or expired API key' }, ProviderErrorCode.PROVIDER_ERROR),
      'pull',
    );
    expect(r).toMatchObject({ ok: false, code: ProviderErrorCode.AUTH_EXPIRED });
  });

  it('maps 403 to a provider error with its sentence, though the core defaults it to reconnect', () => {
    const r = unwrapCadenaxSync(
      failure(403, forbiddenRole, ProviderErrorCode.AUTH_EXPIRED),
      'pull changes',
    );
    expect(r).toEqual({
      ok: false,
      code: ProviderErrorCode.PROVIDER_ERROR,
      message: 'Cadenax pull changes failed (HTTP 403): Insufficient permissions',
    });
  });

  it('keeps 429 as rate limited and 5xx as unavailable', () => {
    expect(
      unwrapCadenaxSync(failure(429, { error: 'Too many' }, ProviderErrorCode.RATE_LIMITED), 'p'),
    ).toMatchObject({ code: ProviderErrorCode.RATE_LIMITED });
    for (const status of [500, 503]) {
      expect(
        unwrapCadenaxSync(failure(status, {}, ProviderErrorCode.PROVIDER_UNAVAILABLE), 'p'),
      ).toMatchObject({ code: ProviderErrorCode.PROVIDER_UNAVAILABLE });
    }
  });

  it('drops a sentence that is too long or names a key, and never echoes a URL or raw body', () => {
    const long = unwrapCadenaxSync(
      failure(400, { error: 'x'.repeat(301) }, ProviderErrorCode.INVALID_INPUT),
      'read',
    );
    expect(long).toMatchObject({ message: 'Cadenax read failed (HTTP 400)' });
    const key = unwrapCadenaxSync(
      failure(400, { error: 'header X-API-Key was cof_stag_abc' }, ProviderErrorCode.INVALID_INPUT),
      'read',
    );
    expect(key).toMatchObject({ message: 'Cadenax read failed (HTTP 400)' });
    const html = unwrapCadenaxSync(
      failure(
        404,
        '<html>Cannot GET /api/sync/changes?since=secret</html>',
        ProviderErrorCode.PROVIDER_ERROR,
      ),
      'read',
    );
    expect(JSON.stringify(html)).not.toContain('secret');
    expect(JSON.stringify(html)).not.toContain('http');
  });

  it('refuses a 2xx that is not an object, and returns an object untouched', () => {
    for (const data of [null, 'ok', 3]) {
      expect(unwrapCadenaxSync({ ok: true, status: 200, data }, 'read')).toMatchObject({
        ok: false,
        code: ProviderErrorCode.PROVIDER_ERROR,
      });
    }
    const data = { data: [], cursor: 'c', hasMore: false };
    expect(unwrapCadenaxSync({ ok: true, status: 200, data }, 'read')).toEqual({ ok: true, data });
  });
});
