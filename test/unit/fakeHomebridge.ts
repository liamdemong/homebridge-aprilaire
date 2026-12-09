import hapNodejs from '@homebridge/hap-nodejs';
import type { API, Logging, PlatformAccessory } from 'homebridge';

import type { AprilAireAuthError, AprilAireRateLimitError } from '../../src/aprilaire/errors.js';
import {
  parseDehumidifierSettings,
  parseDehumidifierStatus,
  parseDeviceInfo,
  parseHierarchy,
} from '../../src/aprilaire/parse.js';
import type { LocationSocketListener, WebSocketLike } from '../../src/aprilaire/socket.js';
import type {
  DehumidifierSettings,
  DehumidifierStatus,
  DeviceInfo,
  Hierarchy,
} from '../../src/aprilaire/types.js';
import { LocationFreshness } from '../../src/locationFreshness.js';
import type { LiveUpdates, PlatformClient } from '../../src/platform.js';
import type { AccessoryHost } from '../../src/platformAccessory.js';
import {
  deviceStatusPayload,
  hierarchyPayload,
  settingsPayload,
  statusPayload,
} from './fixtures.js';

/** Typed as Homebridge's HAP so tests type-check against the version Homebridge pins. */
export const hap = hapNodejs as unknown as API['hap'];

export class FakePlatformAccessory extends hapNodejs.Accessory {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: Record<string, any> = {};
}

export interface LogEntry {
  level: string;
  message: string;
}

export function createLog() {
  const entries: Array<LogEntry> = [];
  const record =
    (level: string) =>
    (message: string, ...parameters: Array<unknown>) => {
      entries.push({ level, message: [message, ...parameters].join(' ') });
    };
  const log = Object.assign(record('info'), {
    prefix: 'AprilAire',
    info: record('info'),
    success: record('success'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    log: (level: string, message: string, ...parameters: Array<unknown>) =>
      record(level)(message, ...parameters),
  });
  return { log: log as unknown as Logging, entries };
}

export function createApi() {
  const registered: Array<PlatformAccessory> = [];
  const unregistered: Array<PlatformAccessory> = [];
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    on: () => api,
    registerPlatformAccessories: (
      _plugin: string,
      _platform: string,
      accessories: Array<PlatformAccessory>,
    ) => {
      registered.push(...accessories);
    },
    unregisterPlatformAccessories: (
      _plugin: string,
      _platform: string,
      accessories: Array<PlatformAccessory>,
    ) => {
      unregistered.push(...accessories);
    },
    updatePlatformAccessories: () => undefined,
  };
  return { api: api as unknown as API, registered, unregistered };
}

/** The subset of the platform that an accessory uses, with a real `LocationFreshness` the test drives. */
export function createAccessoryHost(staleAfterMs = 5 * 60_000) {
  const { log, entries } = createLog();
  const freshness = new LocationFreshness(staleAfterMs);
  const platform: AccessoryHost = {
    log,
    api: { hap },
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    freshness: () => freshness,
  };
  return { platform, freshness, entries };
}

export class FakeLiveUpdates implements LiveUpdates {
  live = false;
  started = false;
  stopped = false;

  constructor(
    readonly locationId: string,
    readonly locationName: string,
    readonly listener: LocationSocketListener,
  ) {}

  start() {
    this.started = true;
  }

  stop() {
    this.stopped = true;
    this.setLive(false);
  }

  /** Plays the server acknowledging or losing the subscription. */
  setLive(live: boolean) {
    if (this.live !== live) {
      this.live = live;
      this.listener.onLiveChange(live);
    }
  }
}

/** The events `WebSocketLike` listeners receive; `open` carries none. */
type SocketEvent = { data: unknown } | { code: number; reason: string } | { message?: unknown };

/** A WebSocket the test drives by hand: `open()`, `receive()`, and `serverClose()` play the server's part. */
export class FakeWebSocket implements WebSocketLike {
  readonly sent: Array<unknown> = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: never) => void>>();

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.emit('open', {});
  }

  receive(data: unknown): void {
    this.emit('message', { data: typeof data === 'string' ? data : JSON.stringify(data) });
  }

  serverClose(code = 1001, reason = 'Going away'): void {
    this.emit('close', { code, reason });
  }

  private emit(type: string, event: SocketEvent): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event as never);
    }
  }
}

export function createPlatformAccessory(name: string, deviceId: string): PlatformAccessory {
  return new FakePlatformAccessory(
    name,
    hap.uuid.generate(deviceId),
  ) as unknown as PlatformAccessory;
}

/**
 * The cloud as the platform sees it, including the account state the real cloud layer owns: a rejected sign-in is
 * reported once through `onAuthRejected`, and rejected and rate-limited requests fail without reaching the cloud.
 */
export class FakeClient implements PlatformClient {
  hierarchy: Hierarchy = parseHierarchy(hierarchyPayload());
  settings = new Map<string, DehumidifierSettings | undefined | Error>([
    ['dehum-001', parseDehumidifierSettings(settingsPayload())],
    ['stat-001', undefined],
    ['dehum-002', parseDehumidifierSettings(settingsPayload({ mode: 'off' }))],
  ]);
  status: DehumidifierStatus = parseDehumidifierStatus(statusPayload());
  info: DeviceInfo = parseDeviceInfo(deviceStatusPayload());
  hierarchyError?: Error;
  writeError?: Error;
  /** Errors for the next writes, in order; after they run out, `writeError` applies. */
  writeErrors: Array<Error | undefined> = [];
  /** When set, writes wait for it after being recorded. */
  writeGate?: Promise<void>;
  /** When set, requests fail as if AprilAire rejected the credentials. The first one reports it. */
  signInError?: AprilAireAuthError;
  /** When set, requests fail with it without reaching the cloud, as the real client does during a cooldown. */
  rateLimit?: AprilAireRateLimitError;
  onAuthRejected?: (err: AprilAireAuthError) => void;
  private authReported = false;
  writes: Array<[string, string, unknown]> = [];
  /** Device IDs whose status was read, i.e. polls and full discovery reads. */
  reads: Array<string> = [];
  settingsReads: Array<string> = [];
  infoReads: Array<string> = [];
  hierarchyReads = 0;
  /** When set, `getHierarchy` waits for it, so a test can act while discovery is in progress. */
  hierarchyGate?: Promise<void>;

  async getHierarchy() {
    this.refuseIfBlocked();
    this.hierarchyReads++;
    await this.hierarchyGate;
    if (this.hierarchyError) {
      throw this.hierarchyError;
    }
    return this.hierarchy;
  }

  async getDeviceInfo(deviceId: string) {
    this.refuseIfBlocked();
    this.infoReads.push(deviceId);
    return this.info;
  }

  async getDehumidifierSettings(deviceId: string) {
    this.refuseIfBlocked();
    this.settingsReads.push(deviceId);
    const settings = this.settings.get(deviceId);
    if (settings instanceof Error) {
      throw settings;
    }
    return settings;
  }

  async getDehumidifierStatus(deviceId: string) {
    this.refuseIfBlocked();
    this.reads.push(deviceId);
    return this.status;
  }

  async setMode(deviceId: string, mode: 'on' | 'off') {
    await this.write([deviceId, 'mode', mode]);
  }

  async setHumiditySetpoint(deviceId: string, setpoint: number) {
    await this.write([deviceId, 'humiditySetpoint', setpoint]);
  }

  private refuseIfBlocked() {
    if (this.signInError) {
      if (!this.authReported) {
        this.authReported = true;
        this.onAuthRejected?.(this.signInError);
      }
      throw this.signInError;
    }
    if (this.rateLimit) {
      throw this.rateLimit;
    }
  }

  private async write(write: [string, string, unknown]) {
    this.refuseIfBlocked();
    this.writes.push(write);
    const error = this.writeErrors.length > 0 ? this.writeErrors.shift() : this.writeError;
    await this.writeGate;
    if (error) {
      throw error;
    }
  }
}
