import { AprilAireRequestError } from './errors.js';

/**
 * Rejects with a retryable `AprilAireRequestError` if `promise` has not settled within `ms`.
 * The underlying work is not cancelled; its late result is ignored.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AprilAireRequestError(`${what} timed out after ${Math.ceil(ms / 1000)}s`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
