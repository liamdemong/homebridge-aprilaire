import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { AprilAireClient } from '../../src/aprilaire/client.js';
import type { TokenProvider } from '../../src/aprilaire/client.js';
import { AprilAireRateLimitError, AprilAireRequestError } from '../../src/aprilaire/errors.js';
import { createLog } from './fakeHomebridge.js';
import { settingsPayload, statusPayload } from './fixtures.js';

afterEach(() => {
  mock.timers.reset();
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

class FakeAuth implements TokenProvider {
  token = 'token-1';
  invalidations = 0;

  async getIdToken() {
    return this.token;
  }

  invalidate() {
    this.invalidations++;
    this.token = `token-${this.invalidations + 1}`;
  }
}

function jsonResponse(status: number, body?: unknown, headers?: Record<string, string>): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers });
}

function setUp(
  responses: Array<Response | Error | 'hang'>,
  options: { writeTimeoutMs?: number } = {},
) {
  const auth = new FakeAuth();
  const requests: Array<RecordedRequest> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (next === undefined) {
      throw new Error('unexpected request');
    }
    if (next instanceof Error) {
      throw next;
    }
    if (next === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    }
    return next;
  }) as typeof globalThis.fetch;
  const { log, entries } = createLog();
  const client = new AprilAireClient(auth, { fetch, log, retryDelayMs: 0, ...options });
  return { auth, client, entries, requests };
}

describe('AprilAireClient', () => {
  it('reads settings with the ID token as a bearer token', async () => {
    const { client, requests } = setUp([jsonResponse(200, settingsPayload())]);
    const settings = await client.getDehumidifierSettings('dehum-001');

    assert.equal(settings?.mode, 'on');
    assert.equal(requests[0].url, 'https://device.aprilaire.io/dehum-001/settings');
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].headers.Authorization, 'Bearer token-1');
  });

  it('reads dehumidifier status from the status/dehumidifier route', async () => {
    const { client, requests } = setUp([jsonResponse(200, statusPayload())]);
    const status = await client.getDehumidifierStatus('dehum-001');

    assert.equal(status.humSensors[0].reading, 49);
    assert.equal(requests[0].url, 'https://device.aprilaire.io/dehum-001/status/dehumidifier');
  });

  it('patches mode and setpoint under the dehumidifier key', async () => {
    const { client, requests } = setUp([jsonResponse(200), jsonResponse(200, {})]);
    await client.setMode('dehum-001', 'off');
    await client.setHumiditySetpoint('dehum-001', 45);

    assert.deepEqual(
      requests.map((r) => [r.method, r.url, r.body]),
      [
        [
          'PATCH',
          'https://device.aprilaire.io/dehum-001/settings',
          { dehumidifier: { mode: 'off' } },
        ],
        [
          'PATCH',
          'https://device.aprilaire.io/dehum-001/settings',
          { dehumidifier: { humiditySetpoint: 45 } },
        ],
      ],
    );
    assert.equal(requests[0].headers['Content-Type'], 'application/json');
  });

  it('rejects setpoints the unit would ignore without sending them', async () => {
    const { client, requests } = setUp([]);
    await assert.rejects(client.setHumiditySetpoint('dehum-001', 39), RangeError);
    await assert.rejects(client.setHumiditySetpoint('dehum-001', 81), RangeError);
    await assert.rejects(client.setHumiditySetpoint('dehum-001', 50.5), RangeError);
    assert.equal(requests.length, 0);
  });

  it('refreshes the token once after a 401 and retries', async () => {
    const { auth, client, requests } = setUp([
      jsonResponse(401),
      jsonResponse(200, settingsPayload()),
    ]);
    await client.getDehumidifierSettings('dehum-001');

    assert.equal(auth.invalidations, 1);
    assert.deepEqual(
      requests.map((r) => r.headers.Authorization),
      ['Bearer token-1', 'Bearer token-2'],
    );
  });

  it('fails when the API still rejects a fresh token', async () => {
    const { client } = setUp([jsonResponse(401), jsonResponse(401)]);
    await assert.rejects(
      client.getHierarchy(),
      (err) => err instanceof AprilAireRequestError && err.status === 401,
    );
  });

  it('retries network errors and server errors', async () => {
    const { client, requests } = setUp([
      new TypeError('fetch failed'),
      jsonResponse(503),
      jsonResponse(200, { locations: [] }),
    ]);
    const hierarchy = await client.getHierarchy();

    assert.deepEqual(hierarchy.devices, []);
    assert.equal(requests.length, 3);
  });

  it('releases the connection of a response it retries', async () => {
    const failed = jsonResponse(503, { message: 'unavailable' });
    const { client } = setUp([failed, jsonResponse(200, { locations: [] })]);
    await client.getHierarchy();
    assert.equal(failed.bodyUsed, true);
  });

  it('does not retry a settings write', async () => {
    const { client, requests } = setUp([new TypeError('fetch failed'), jsonResponse(200)]);
    await assert.rejects(client.setMode('dehum-001', 'off'), AprilAireRequestError);
    assert.equal(requests.length, 1);

    const { client: client2, requests: requests2 } = setUp([jsonResponse(503), jsonResponse(200)]);
    await assert.rejects(
      client2.setMode('dehum-001', 'off'),
      (err) => err instanceof AprilAireRequestError && err.status === 503,
    );
    assert.equal(requests2.length, 1);
  });

  it('fails a settings write that outlasts its deadline', async () => {
    const { client } = setUp(['hang'], { writeTimeoutMs: 20 });
    // AbortSignal.timeout does not keep Node running; Homebridge always does, so the test must too.
    const keepAlive = setTimeout(() => undefined, 5000);
    const started = Date.now();
    try {
      await assert.rejects(client.setHumiditySetpoint('dehum-001', 45), AprilAireRequestError);
    } finally {
      clearTimeout(keepAlive);
    }
    assert.ok(Date.now() - started < 1000);
  });

  it('fails a settings write whose sign-in outlasts its deadline', async () => {
    const auth: TokenProvider = {
      getIdToken: () => new Promise<string>(() => undefined),
      invalidate: () => undefined,
    };
    const client = new AprilAireClient(auth, {
      fetch: (() => assert.fail('no request without a token')) as typeof fetch,
      writeTimeoutMs: 20,
    });
    await assert.rejects(client.setMode('dehum-001', 'on'), AprilAireRequestError);
  });

  it('sends requests again once the Retry-After cooldown ends', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const { client, requests } = setUp([
      jsonResponse(429, undefined, { 'retry-after': '90' }),
      jsonResponse(200, { locations: [] }),
    ]);
    await assert.rejects(client.getHierarchy(), AprilAireRateLimitError);

    mock.timers.tick(89_999);
    await assert.rejects(client.getHierarchy(), AprilAireRateLimitError);
    assert.equal(requests.length, 1);
    mock.timers.tick(1);
    await client.getHierarchy();
    assert.equal(requests.length, 2);
  });

  it('gives up after the last attempt', async () => {
    const { client } = setUp([
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
    ]);
    await assert.rejects(client.getHierarchy(), AprilAireRequestError);
  });

  it('fails a rate limit immediately and does not send another request during the cooldown', async () => {
    const { client, requests } = setUp([
      jsonResponse(429, { message: 'slow down' }, { 'retry-after': '90' }),
    ]);

    await assert.rejects(
      client.getHierarchy(),
      (err) =>
        err instanceof AprilAireRateLimitError && err.retryAfterMs === 90_000 && err.status === 429,
    );
    await assert.rejects(client.getDehumidifierSettings('dehum-001'), AprilAireRateLimitError);
    assert.equal(requests.length, 1);
  });

  it('warns once when a rate limit starts, however many requests it refuses', async () => {
    const { client, entries } = setUp([
      jsonResponse(429, undefined, { 'retry-after': '90' }),
      jsonResponse(429, undefined, { 'retry-after': '90' }),
    ]);

    await Promise.all([
      assert.rejects(client.getHierarchy(), AprilAireRateLimitError),
      assert.rejects(client.getHierarchy(), AprilAireRateLimitError),
    ]);
    await assert.rejects(client.getHierarchy(), AprilAireRateLimitError);
    await assert.rejects(client.setMode('dehum-001', 'off'), AprilAireRateLimitError);
    const warnings = entries.filter((e) => e.level === 'warn');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /90 seconds/);
  });

  it('waits 60 seconds without a usable Retry-After, and between 1 second and 5 minutes with one', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const cases: Array<[string | undefined, number]> = [
      // First, while the mocked clock is still at the epoch the date is relative to.
      ['Thu, 01 Jan 1970 00:00:45 GMT', 45_000],
      [undefined, 60_000],
      ['soon', 60_000],
      ['30', 30_000],
      ['0', 1000],
      ['9999', 5 * 60_000],
    ];
    for (const [retryAfter, cooldownMs] of cases) {
      const headers: Record<string, string> = retryAfter ? { 'retry-after': retryAfter } : {};
      const { client, requests } = setUp([
        jsonResponse(429, undefined, headers),
        jsonResponse(200, { locations: [] }),
      ]);
      await assert.rejects(client.getHierarchy(), AprilAireRateLimitError);
      mock.timers.tick(cooldownMs - 1);
      await assert.rejects(client.getHierarchy(), AprilAireRateLimitError, `${retryAfter}`);
      mock.timers.tick(1);
      await client.getHierarchy();
      assert.equal(requests.length, 2, `${retryAfter}`);
    }
  });

  it('does not retry client errors', async () => {
    const { client, requests } = setUp([jsonResponse(404, { message: 'not found' })]);
    await assert.rejects(
      client.getDeviceInfo('missing'),
      (err) => err instanceof AprilAireRequestError && err.status === 404,
    );
    assert.equal(requests.length, 1);
  });

  it('escapes device IDs in the path', async () => {
    const { client, requests } = setUp([jsonResponse(200, {})]);
    await client.getDeviceInfo('a/b');
    assert.equal(requests[0].url, 'https://device.aprilaire.io/a%2Fb/status');
  });
});
