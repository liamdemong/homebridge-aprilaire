export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sign-in was rejected, or the account needs a step this plugin cannot complete (MFA, password reset).
 * Retrying with the same credentials will not help and can lock the account.
 */
export class AprilAireAuthError extends Error {
  override name = 'AprilAireAuthError';
}

/** A network, service, or unexpected response failure. Usually worth retrying later. */
export class AprilAireRequestError extends Error {
  override name = 'AprilAireRequestError';

  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * The cloud refused the call with HTTP 429. `retryAfterMs` is how long to wait before another request.
 * Callers should fail the current operation immediately and pause background reads.
 */
export class AprilAireRateLimitError extends AprilAireRequestError {
  override name = 'AprilAireRateLimitError';

  constructor(
    message: string,
    readonly retryAfterMs: number,
    options?: ErrorOptions,
  ) {
    super(message, 429, options);
  }
}

/**
 * Whether the failure is account-wide and the cloud layer has already reported it: rejected credentials or a rate limit.
 * The cloud refuses every request until it is resolved, so callers should not log it again or retry it right away.
 */
export function isReportedByCloud(
  err: unknown,
): err is AprilAireAuthError | AprilAireRateLimitError {
  return err instanceof AprilAireAuthError || err instanceof AprilAireRateLimitError;
}
