/**
 * Closed set of provider error codes (ADR: typed-tool-result-error-contract).
 * Evolves ADDITIVELY only — never rename or repurpose an existing code without a version bump.
 * The canonical list also lives in CONTEXT.md. PROVIDER_SCOPE_DENIED joined additively
 * (docs/adr/provider-scope-denied-error-code.md).
 */
export const ProviderErrorCode = {
  AUTH_EXPIRED: 'PROVIDER_AUTH_EXPIRED',
  RATE_LIMITED: 'PROVIDER_RATE_LIMITED',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  INVALID_INPUT: 'PROVIDER_INVALID_INPUT',
  UNKNOWN_TOOL: 'PROVIDER_UNKNOWN_TOOL',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  SCOPE_DENIED: 'PROVIDER_SCOPE_DENIED',
} as const;

export type ProviderErrorCode = (typeof ProviderErrorCode)[keyof typeof ProviderErrorCode];

/** Exhaustiveness guard — makes a missing `switch` case a compile error. */
export function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}
