import { describe, expect, it } from 'vitest';
import { ProviderErrorCode } from '../errors';

describe('ProviderErrorCode is a closed set', () => {
  it('holds exactly these seven codes — a removal or a rename fails, an addition is on purpose', () => {
    expect([...Object.values(ProviderErrorCode)].sort()).toEqual(
      [
        'PROVIDER_AUTH_EXPIRED',
        'PROVIDER_ERROR',
        'PROVIDER_INVALID_INPUT',
        'PROVIDER_RATE_LIMITED',
        'PROVIDER_SCOPE_DENIED',
        'PROVIDER_UNAVAILABLE',
        'PROVIDER_UNKNOWN_TOOL',
      ].sort(),
    );
  });
});
