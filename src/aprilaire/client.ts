import { setTimeout as sleep } from 'node:timers/promises';

import { AprilAireRateLimitError, AprilAireRequestError, errorMessage } from './errors.js';
import { withTimeout } from './timeout.js';
import {
  parseDehumidifierSettings,
  parseDehumidifierStatus,
  parseDeviceInfo,
  parseHierarchy,
} from './parse.js';
import { DEVICE_API_BASE, HUMIDITY_SETPOINT_MAX, HUMIDITY_SETPOINT_MIN } from './types.js';
import type {
  DehumidifierSettings,
  DehumidifierSettingsPatch,
  DehumidifierStatus,
  DeviceInfo,
  Hierarchy,
} from './types.js';

export interface TokenProvider {
  getIdToken(): Promise<string>;
  /** Called after the API rejects a token, so the next `getIdToken()` refreshes or signs in again. */
  invalidate(): void;
}

const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;
const MIN_RATE_LIMIT_RETRY_MS = 1000;
const MAX_RATE_LIMIT_RETRY_MS = 5 * 60_000;

/** How long to wait after HTTP 429. Honors Retry-After, otherwise 60 seconds, and never longer than 5 minutes. */
function rateLimitRetryMs(response: Response): number {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  const seconds = Number(header);
  const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  if (!Number.isFinite(delayMs)) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  return Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.max(MIN_RATE_LIMIT_RETRY_MS, delayMs));
}

/** Releases the connection of a response that will not be read; undici otherwise holds it until garbage collection. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is being dropped either way.
  }
}

export interface ClientLogger {
  warn(message: string, ...parameters: Array<unknown>): void;
}

export interface AprilAireClientOptions {
  fetch?: typeof fetch;
  /** Told once when AprilAire starts limiting requests; callers need not log rate limits themselves. */
  log?: ClientLogger;
  baseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  /**
   * Total time a settings write may take, sign-in included. HAP-NodeJS gives up on a HomeKit write after 10 seconds,
   * so writes are not retried and must finish well inside that.
   */
  writeTimeoutMs?: number;
}

/** A type alias, not an interface, so it stays assignable to fetch's HeadersInit. */
type RequestHeaders = {
  Accept: string;
  Authorization: string;
  'Content-Type'?: string;
};

interface RequestOptions {
  body?: unknown;
  maxAttempts: number;
  /** Epoch ms after which the request fails instead of waiting or retrying. */
  deadline?: number;
}

/**
 * REST client for `device.aprilaire.io`. After HTTP 429 every request fails with `AprilAireRateLimitError`, without
 * contacting AprilAire, until the cooldown ends, so callers can simply retry later.
 */
export class AprilAireClient {
  private readonly fetch: typeof fetch;
  private readonly log?: ClientLogger;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly writeTimeoutMs: number;
  private rateLimitedUntil = 0;

  constructor(
    private readonly auth: TokenProvider,
    options: AprilAireClientOptions = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.log = options.log;
    this.baseUrl = options.baseUrl ?? DEVICE_API_BASE;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 8000;
  }

  /** How long until requests are allowed again after HTTP 429; 0 when they are allowed now. */
  private rateLimitRemainingMs(): number {
    return Math.max(0, this.rateLimitedUntil - Date.now());
  }

  async getHierarchy(): Promise<Hierarchy> {
    return parseHierarchy(await this.read('/hierarchy'));
  }

  async getDeviceInfo(deviceId: string): Promise<DeviceInfo> {
    return parseDeviceInfo(await this.read(`/${encodeURIComponent(deviceId)}/status`));
  }

  async getDehumidifierStatus(deviceId: string): Promise<DehumidifierStatus> {
    return parseDehumidifierStatus(
      await this.read(`/${encodeURIComponent(deviceId)}/status/dehumidifier`),
    );
  }

  /** Resolves to `undefined` for devices that are not dehumidifiers. */
  async getDehumidifierSettings(deviceId: string): Promise<DehumidifierSettings | undefined> {
    return parseDehumidifierSettings(await this.read(`/${encodeURIComponent(deviceId)}/settings`));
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
      body: { dehumidifier: patch },
      maxAttempts: 1,
      deadline: Date.now() + this.writeTimeoutMs,
    });
  }

  private read(path: string): Promise<unknown> {
    return this.request('GET', path, { maxAttempts: this.maxAttempts });
  }

  private async request(
    method: 'GET' | 'PATCH',
    path: string,
    { body, maxAttempts, deadline }: RequestOptions,
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const remainingMs = () => (deadline === undefined ? Infinity : deadline - Date.now());
    let refreshedAuth = false;
    let attempt = 0;

    for (;;) {
      attempt++;
      this.throwIfRateLimited();
      const tokenPromise = this.auth.getIdToken();
      const token = await (deadline === undefined
        ? tokenPromise
        : withTimeout(tokenPromise, Math.max(0, remainingMs()), `${method} ${path} sign-in`));

      const headers: RequestHeaders = {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      let response: Response;
      try {
        response = await this.fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(0, Math.min(this.timeoutMs, remainingMs()))),
        });
      } catch (error) {
        if (attempt < maxAttempts) {
          await sleep(this.retryDelayMs * attempt);
          continue;
        }
        throw new AprilAireRequestError(
          `${method} ${path} failed after ${attempt} ${attempt === 1 ? 'attempt' : 'attempts'}: ${errorMessage(error)}`,
          undefined,
          { cause: error },
        );
      }

      if (response.status === 401) {
        await discardBody(response);
        if (!refreshedAuth && remainingMs() > 0) {
          refreshedAuth = true;
          attempt--;
          this.auth.invalidate();
          continue;
        }
        throw new AprilAireRequestError(
          refreshedAuth
            ? `${method} ${path} was rejected as unauthorized after signing in again`
            : `${method} ${path} was rejected as unauthorized with no time left to sign in again`,
          response.status,
        );
      }

      if (response.status === 429) {
        const retryAfterMs = rateLimitRetryMs(response);
        if (this.rateLimitRemainingMs() === 0) {
          this.log?.warn(
            `AprilAire limited requests. Pausing cloud requests for ${Math.ceil(retryAfterMs / 1000)} seconds.`,
          );
        }
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + retryAfterMs);
        const text = await response.text();
        const detail = text.trim() === '' ? '' : `: ${text.slice(0, 200)}`;
        throw new AprilAireRateLimitError(
          `${method} ${path} was rate limited${detail}. Pausing cloud requests for ${Math.ceil(retryAfterMs / 1000)} seconds.`,
          retryAfterMs,
        );
      }

      if (response.status >= 500 && attempt < maxAttempts) {
        await discardBody(response);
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
      } catch (error) {
        throw new AprilAireRequestError(
          `${method} ${path} returned a response that is not JSON`,
          response.status,
          { cause: error },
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
      `AprilAire is still rate limiting requests. Pausing cloud requests for ${Math.ceil(remainingMs / 1000)} seconds.`,
      remainingMs,
    );
  }
}
