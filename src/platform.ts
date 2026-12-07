import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { CognitoAuth } from './aprilaire/auth.js';
import { AprilAireClient } from './aprilaire/client.js';
import { AprilAireAuthError, AprilAireRateLimitError, errorMessage } from './aprilaire/errors.js';
import { LocationSocket, type LocationSocketListener } from './aprilaire/socket.js';
import type { DeviceInfo, DeviceRef, SocketUpdate } from './aprilaire/types.js';
import {
  AprilAireDehumidifierAccessory,
  type DehumidifierContext,
  type DehumidifierSnapshot,
} from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** How often devices are polled while their location's live updates are disconnected. */
const FALLBACK_POLL_MS = 120_000;
/** Every device is still read this often, in case a live update was missed. */
const SAFETY_POLL_MS = 15 * 60_000;
const RETRY_DISCOVERY_MS = 60_000;
const REDISCOVER_INCOMPLETE_MS = 5 * 60_000;
/** A device change can send several refresh events at once; read the hierarchy once after they settle. */
const REFRESH_EVENT_DELAY_MS = 5_000;

export interface AprilAireConfig extends PlatformConfig {
  username?: string;
  password?: string;
}

export type PlatformClient = Pick<
  AprilAireClient,
  | 'getHierarchy'
  | 'getDeviceInfo'
  | 'getDehumidifierSettings'
  | 'getDehumidifierStatus'
  | 'setMode'
  | 'setHumiditySetpoint'
>;

export interface LiveUpdates {
  readonly live: boolean;
  start(): void;
  stop(): void;
}

export type OpenLiveUpdates = (
  locationId: string,
  locationName: string,
  listener: LocationSocketListener,
) => LiveUpdates;

/**
 * Signs in to the AprilAire Healthy Air cloud, registers every dehumidifier on the account,
 * and keeps them current from AprilAire's live updates, polling only as a fallback.
 */
export class AprilAirePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  /** Without live updates, HomeKit reports "No Response" once the last successful read is older than this. */
  public readonly staleAfterMs = Math.max(3 * FALLBACK_POLL_MS, 5 * 60_000);

  private readonly handlers = new Map<string, AprilAireDehumidifierAccessory>();
  private readonly sockets = new Map<string, LiveUpdates>();
  private readonly client?: PlatformClient;
  private readonly openLiveUpdates?: OpenLiveUpdates;
  private pollTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  private discovering = false;
  private polling = false;
  private stopped = false;
  private rateLimitedUntil = 0;
  private lastSafetyPoll = 0;

  constructor(
    public readonly log: Logging,
    public readonly config: AprilAireConfig,
    public readonly api: API,
    client?: PlatformClient,
    openLiveUpdates?: OpenLiveUpdates,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    if (client) {
      this.client = client;
      this.openLiveUpdates = openLiveUpdates;
    } else if (config.username && config.password) {
      const auth = new CognitoAuth(config.username, config.password, log);
      this.client = new AprilAireClient(auth);
      this.openLiveUpdates = (locationId, locationName, listener) =>
        new LocationSocket(locationId, locationName, auth, log, listener);
    } else {
      this.log.error(
        'Set your AprilAire Healthy Air email and password in the plugin settings, then restart Homebridge.',
      );
      return;
    }

    this.api.on('didFinishLaunching', () => {
      void this.discoverDevices();
    });
    this.api.on('shutdown', () => this.stop());
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.debug('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  /** Stops all cloud activity; retrying with rejected credentials can lock the account. */
  handleAuthFailure(err: AprilAireAuthError): void {
    if (this.stopped) {
      return;
    }
    this.log.error(
      `${err.message}. Check the email and password in the AprilAire plugin settings, then restart Homebridge.`,
    );
    this.stop();
  }

  /** Pauses background cloud reads. The current HomeKit write still fails immediately. */
  handleRateLimit(err: AprilAireRateLimitError): void {
    const until = Date.now() + err.retryAfterMs;
    if (until <= this.rateLimitedUntil) {
      return;
    }
    this.rateLimitedUntil = until;
    this.log.warn(
      `AprilAire limited requests. Pausing cloud reads for ${Math.ceil(err.retryAfterMs / 1000)} seconds.`,
    );
  }

  /** Whether live updates for the location are connected, so its devices' state is current without polling. */
  isLive(locationId: string): boolean {
    return this.sockets.get(locationId)?.live ?? false;
  }

  async discoverDevices(): Promise<void> {
    if (!this.client || this.stopped || this.discovering) {
      return;
    }
    if (this.rateLimitActive()) {
      this.scheduleDiscovery(this.rateLimitedUntil - Date.now());
      return;
    }
    this.discovering = true;
    clearTimeout(this.discoveryTimer);

    try {
      const hierarchy = await this.client.getHierarchy();
      const keep = new Set<string>();
      let complete = true;

      for (const device of hierarchy.devices) {
        const uuid = this.api.hap.uuid.generate(device.deviceId);
        try {
          const settings = await this.client.getDehumidifierSettings(device.deviceId);
          if (settings === undefined) {
            this.log.debug(`Skipping device ${device.deviceId}: it is not a dehumidifier`);
            continue;
          }
          const [status, info] = await Promise.all([
            this.client.getDehumidifierStatus(device.deviceId),
            this.client.getDeviceInfo(device.deviceId).catch((err) => {
              if (err instanceof AprilAireRateLimitError) {
                throw err;
              }
              this.log.debug(
                `Could not read model information for ${device.deviceId}: ${errorMessage(err)}`,
              );
              return undefined;
            }),
          ]);
          keep.add(uuid);
          this.setUpDehumidifier(uuid, device, info, { settings, status });
        } catch (err) {
          if (err instanceof AprilAireAuthError || err instanceof AprilAireRateLimitError) {
            throw err;
          }
          complete = false;
          if (this.accessories.has(uuid)) {
            keep.add(uuid);
          }
          this.log.warn(`Could not read AprilAire device ${device.deviceId}: ${errorMessage(err)}`);
        }
      }

      if (complete) {
        this.removeAccessoriesExcept(keep);
      } else {
        this.scheduleDiscovery(REDISCOVER_INCOMPLETE_MS);
      }
      if (this.handlers.size === 0) {
        this.log.warn('No AprilAire dehumidifiers were found on this account.');
      }
      this.syncLiveUpdates(
        new Map(hierarchy.devices.map((device) => [device.locationId, device.locationName])),
      );
      this.startPolling();
    } catch (err) {
      if (err instanceof AprilAireAuthError) {
        this.handleAuthFailure(err);
      } else if (err instanceof AprilAireRateLimitError) {
        this.handleRateLimit(err);
        this.scheduleDiscovery(err.retryAfterMs);
      } else {
        this.log.warn(
          `Could not reach AprilAire: ${errorMessage(err)}. Retrying in ${RETRY_DISCOVERY_MS / 1000} seconds.`,
        );
        this.scheduleDiscovery(RETRY_DISCOVERY_MS);
      }
    } finally {
      this.discovering = false;
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.discoveryTimer);
    for (const socket of this.sockets.values()) {
      socket.stop();
    }
    this.sockets.clear();
    for (const handler of this.handlers.values()) {
      handler.dispose();
    }
  }

  private setUpDehumidifier(
    uuid: string,
    device: DeviceRef,
    info: DeviceInfo | undefined,
    snapshot: DehumidifierSnapshot,
  ): void {
    const existingHandler = this.handlers.get(uuid);
    if (existingHandler) {
      existingHandler.applySnapshot(snapshot);
      return;
    }

    const context: DehumidifierContext = {
      deviceId: device.deviceId,
      locationId: device.locationId,
      displayName: device.roomName ? `${device.roomName} Dehumidifier` : 'AprilAire Dehumidifier',
      access: device.access,
      model: info?.model ?? '',
      firmwareRev: info?.firmwareRev ?? '',
    };

    const cached = this.accessories.get(uuid);
    if (cached) {
      this.log.info('Restoring AprilAire dehumidifier from cache:', cached.displayName);
      cached.context.device = {
        ...context,
        displayName: cached.context.device?.displayName ?? context.displayName,
      };
      this.handlers.set(
        uuid,
        new AprilAireDehumidifierAccessory(this, cached, this.client!, snapshot),
      );
      this.api.updatePlatformAccessories([cached]);
      return;
    }

    this.log.info('Adding AprilAire dehumidifier:', context.displayName);
    const accessory = new this.api.platformAccessory(context.displayName, uuid);
    accessory.context.device = context;
    this.handlers.set(
      uuid,
      new AprilAireDehumidifierAccessory(this, accessory, this.client!, snapshot),
    );
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.set(uuid, accessory);
  }

  private removeAccessoriesExcept(keep: Set<string>): void {
    for (const [uuid, accessory] of this.accessories) {
      if (keep.has(uuid)) {
        continue;
      }
      this.log.info(
        'Removing AprilAire accessory that is no longer on the account:',
        accessory.displayName,
      );
      this.handlers.get(uuid)?.dispose();
      this.handlers.delete(uuid);
      this.accessories.delete(uuid);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
  }

  private scheduleDiscovery(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.discoveryTimer);
    this.discoveryTimer = setTimeout(() => {
      void this.discoverDevices();
    }, delayMs);
  }

  /** Opens live updates for each location that has a dehumidifier and closes them for locations that no longer do. */
  private syncLiveUpdates(locationNames: Map<string, string>): void {
    if (!this.openLiveUpdates || this.stopped) {
      return;
    }
    const wanted = new Set([...this.handlers.values()].map((handler) => handler.locationId));
    for (const [locationId, socket] of this.sockets) {
      if (!wanted.has(locationId)) {
        socket.stop();
        this.sockets.delete(locationId);
      }
    }
    for (const locationId of wanted) {
      if (this.sockets.has(locationId)) {
        continue;
      }
      const socket = this.openLiveUpdates(
        locationId,
        locationNames.get(locationId) || 'AprilAire',
        {
          onUpdates: (updates) => this.handleUpdates(updates),
          onAuthFailure: (err) => this.handleAuthFailure(err),
        },
      );
      this.sockets.set(locationId, socket);
      socket.start();
    }
  }

  private handleUpdates(updates: SocketUpdate[]): void {
    for (const update of updates) {
      if (update.type === 'refresh') {
        this.log.debug('AprilAire reported an account change; reading the device list again');
        this.scheduleDiscovery(REFRESH_EVENT_DELAY_MS);
        continue;
      }
      this.handlers.get(this.api.hap.uuid.generate(update.deviceId))?.applyUpdate(update);
    }
  }

  private startPolling(): void {
    if (this.pollTimer || this.stopped) {
      return;
    }
    this.lastSafetyPoll = Date.now();
    this.pollTimer = setInterval(() => {
      void this.pollAll();
    }, FALLBACK_POLL_MS);
  }

  private rateLimitActive(): boolean {
    return Date.now() < this.rateLimitedUntil;
  }

  /** Polls devices without live updates every tick, and every device once per safety interval. */
  private async pollAll(): Promise<void> {
    if (this.polling || this.stopped || this.rateLimitActive()) {
      return;
    }
    const safety = Date.now() - this.lastSafetyPoll >= SAFETY_POLL_MS;
    if (safety) {
      this.lastSafetyPoll = Date.now();
    }
    this.polling = true;
    try {
      for (const handler of this.handlers.values()) {
        if (this.stopped || this.rateLimitActive()) {
          break;
        }
        if (safety || !this.isLive(handler.locationId)) {
          await handler.poll();
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
