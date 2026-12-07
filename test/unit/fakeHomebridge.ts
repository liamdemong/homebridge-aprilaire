import hapNodejs from '@homebridge/hap-nodejs';
import type { API, Logging, PlatformAccessory } from 'homebridge';

import type { AprilAireAuthError } from '../../src/aprilaire/errors.js';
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
import type { AprilAirePlatform, LiveUpdates, PlatformClient } from '../../src/platform.js';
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
  const entries: LogEntry[] = [];
  const record =
    (level: string) =>
    (message: string, ...parameters: unknown[]) => {
      entries.push({ level, message: [message, ...parameters].join(' ') });
    };
  const log = Object.assign(record('info'), {
    prefix: 'AprilAire',
    info: record('info'),
    success: record('success'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    log: (level: string, message: string, ...parameters: unknown[]) =>
      record(level)(message, ...parameters),
  });
  return { log: log as unknown as Logging, entries };
}

export function createApi() {
  const registered: PlatformAccessory[] = [];
  const unregistered: PlatformAccessory[] = [];
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    on: () => api,
    registerPlatformAccessories: (
      _plugin: string,
      _platform: string,
      accessories: PlatformAccessory[],
    ) => {
      registered.push(...accessories);
    },
    unregisterPlatformAccessories: (
      _plugin: string,
      _platform: string,
      accessories: PlatformAccessory[],
    ) => {
      unregistered.push(...accessories);
    },
    updatePlatformAccessories: () => undefined,
  };
  return { api: api as unknown as API, registered, unregistered };
}

/** The subset of the platform that an accessory uses. */
export function createAccessoryHost(staleAfterMs = 5 * 60_000) {
  const { log, entries } = createLog();
  const authFailures: AprilAireAuthError[] = [];
  const host = {
    log,
    api: { hap },
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    staleAfterMs,
    live: false,
    isLive: () => host.live,
    handleAuthFailure: (err: AprilAireAuthError) => {
      authFailures.push(err);
    },
    handleRateLimit: () => undefined,
  };
  return { platform: host as unknown as AprilAirePlatform, host, entries, authFailures };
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
    this.live = false;
  }
}

/** A WebSocket the test drives by hand: `open()`, `receive()`, and `serverClose()` play the server's part. */
export class FakeWebSocket implements WebSocketLike {
  readonly sent: unknown[] = [];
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

  private emit(type: string, event: object): void {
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
  writes: Array<[string, string, unknown]> = [];
  reads: string[] = [];

  async getHierarchy() {
    if (this.hierarchyError) {
      throw this.hierarchyError;
    }
    return this.hierarchy;
  }

  async getDeviceInfo() {
    return this.info;
  }

  async getDehumidifierSettings(deviceId: string) {
    const settings = this.settings.get(deviceId);
    if (settings instanceof Error) {
      throw settings;
    }
    return settings;
  }

  async getDehumidifierStatus(deviceId: string) {
    this.reads.push(deviceId);
    return this.status;
  }

  async setMode(deviceId: string, mode: 'on' | 'off') {
    this.writes.push([deviceId, 'mode', mode]);
    if (this.writeError) {
      throw this.writeError;
    }
  }

  async setHumiditySetpoint(deviceId: string, setpoint: number) {
    this.writes.push([deviceId, 'humiditySetpoint', setpoint]);
    if (this.writeError) {
      throw this.writeError;
    }
  }
}
