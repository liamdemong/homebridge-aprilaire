import { setTimeout as sleep } from 'node:timers/promises';

import { AprilAireRateLimitError, AprilAireRequestError, errorMessage } from './errors.js';
import {
  parseDehumidifierSettings,
  parseDehumidifierStatus,
  parseDeviceInfo,
  parseHierarchy,
} from './parse.js';
import {
  DEVICE_API_BASE,
  HUMIDITY_SETPOINT_MAX,
  HUMIDITY_SETPOINT_MIN,
  type DehumidifierSettings,
  type DehumidifierSettingsPatch,
  type DehumidifierStatus,
  type DeviceInfo,
  type Hierarchy,
} from './types.js';

export interface TokenProvider {
  getIdToken(): Promise<string>;
  /** Called after the API rejects a token, so the next `getIdToken()` refreshes or signs in again. */
  invalidate(): void;
}

const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;
const MIN_RATE_LIMIT_RETRY_MS = 1_000;
const MAX_RATE_LIMIT_RETRY_MS = 5 * 60_000;

/** How long to wait after HTTP 429. Honors Retry-After, otherwise 60 seconds, and never longer than 5 minutes. */
export function rateLimitRetryMs(response: Response, now = Date.now()): number {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  const seconds = Number(header);
  const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(delayMs)) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  return Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.max(MIN_RATE_LIMIT_RETRY_MS, delayMs));
}

export interface AprilAireClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export class AprilAireClient {
  private readonly fetch: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private rateLimitedUntil = 0;

  constructor(
    private readonly auth: TokenProvider,
    options: AprilAireClientOptions = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.baseUrl = options.baseUrl ?? DEVICE_API_BASE;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
  }

  async getHierarchy(): Promise<Hierarchy> {
    return parseHierarchy(await this.request('GET', '/hierarchy'));
  }

  async getDeviceInfo(deviceId: string): Promise<DeviceInfo> {
    return parseDeviceInfo(await this.request('GET', `/${encodeURIComponent(deviceId)}/status`));
  }

  async getDehumidifierStatus(deviceId: string): Promise<DehumidifierStatus> {
    return parseDehumidifierStatus(
      await this.request('GET', `/${encodeURIComponent(deviceId)}/status/dehumidifier`),
    );
  }

  /** Resolves to `undefined` for devices that are not dehumidifiers. */
  async getDehumidifierSettings(deviceId: string): Promise<DehumidifierSettings | undefined> {
    return parseDehumidifierSettings(
      await this.request('GET', `/${encodeURIComponent(deviceId)}/settings`),
    );
  }

  async setMode(deviceId: string, mode: 'on' | 'off'): Promise<void> {
    await this.patchSettings(deviceId, { mode });
  }

  async setHumiditySetpoint(deviceId: string, setpoint: number): Promise<void> {
    if (
      !Number.isInteger(setpoint) ||
      setpoint < HUMIDITY_SETPOINT_MIN ||
      setpoint > HUMIDITY_SETPOINT_MAX
    ) {
      throw new RangeError(
        `Humidity setpoint must be a whole number from ${HUMIDITY_SETPOINT_MIN} to ${HUMIDITY_SETPOINT_MAX}, got ${setpoint}`,
      );
    }
    await this.patchSettings(deviceId, { humiditySetpoint: setpoint });
  }

  private async patchSettings(deviceId: string, patch: DehumidifierSettingsPatch): Promise<void> {
    await this.request('PATCH', `/${encodeURIComponent(deviceId)}/settings`, {
      dehumidifier: patch,
    });
  }

  private async request(method: 'GET' | 'PATCH', path: string, body?: unknown): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    let refreshedAuth = false;
    let attempt = 0;

    for (;;) {
      attempt++;
      this.throwIfRateLimited();
      const token = await this.auth.getIdToken();

      let response: Response;
      try {
        response = await this.fetch(url, {
          method,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt < this.maxAttempts) {
          await sleep(this.retryDelayMs * attempt);
          continue;
        }
        throw new AprilAireRequestError(
          `${method} ${path} failed after ${attempt} attempts: ${errorMessage(err)}`,
          undefined,
          { cause: err },
        );
      }

      if (response.status === 401) {
        if (!refreshedAuth) {
          refreshedAuth = true;
          attempt--;
          this.auth.invalidate();
          continue;
        }
        throw new AprilAireRequestError(
          `${method} ${path} was rejected as unauthorized after signing in again`,
          response.status,
        );
      }

      if (response.status === 429) {
        const retryAfterMs = rateLimitRetryMs(response);
        this.rateLimitedUntil = Date.now() + retryAfterMs;
        const text = await response.text();
        const detail = text.trim() === '' ? '' : `: ${text.slice(0, 200)}`;
        throw new AprilAireRateLimitError(
          `${method} ${path} was rate limited${detail}. Pausing cloud reads for ${Math.ceil(retryAfterMs / 1000)} seconds.`,
          retryAfterMs,
        );
      }

      if (response.status >= 500 && attempt < this.maxAttempts) {
        await sleep(this.retryDelayMs * attempt);
        continue;
      }

      const text = await response.text();
      if (!response.ok) {
        throw new AprilAireRequestError(
          `${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 200)}`,
          response.status,
        );
      }
      if (text.trim() === '') {
        return undefined;
      }
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new AprilAireRequestError(
          `${method} ${path} returned a response that is not JSON`,
          response.status,
          { cause: err },
        );
      }
    }
  }

  private throwIfRateLimited(): void {
    const remainingMs = this.rateLimitedUntil - Date.now();
    if (remainingMs <= 0) {
      return;
    }
    throw new AprilAireRateLimitError(
      `AprilAire is still rate limiting requests. Pausing cloud reads for ${Math.ceil(remainingMs / 1000)} seconds.`,
      remainingMs,
    );
  }
}
