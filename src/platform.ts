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
import { LocationSocket } from './aprilaire/socket.js';
import type { LocationSocketListener } from './aprilaire/socket.js';
import type { DeviceRef, SocketUpdate } from './aprilaire/types.js';
import { LocationFreshness } from './locationFreshness.js';
import {
  AprilAireDehumidifierAccessory,
  dehumidifierName,
  markAccessoryUnavailable,
} from './platformAccessory.js';
import type { AccessoryHost, DeviceReading } from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** How often devices are polled while their location's live updates are disconnected. */
const FALLBACK_POLL_MS = 120_000;
/** Without live updates, HomeKit shows No Response once state is this old: a few fallback polls have failed. */
const STALE_AFTER_MS = Math.max(3 * FALLBACK_POLL_MS, 5 * 60_000);
/** Every device is still read this often, in case a live update was missed. */
const SAFETY_POLL_MS = 15 * 60_000;
/** The first retry after AprilAire cannot be reached; later ones back off up to `RETRY_DISCOVERY_MAX_MS`. */
const RETRY_DISCOVERY_MS = 60_000;
const RETRY_DISCOVERY_MAX_MS = 15 * 60_000;
const REDISCOVER_INCOMPLETE_MS = 5 * 60_000;
/**
 * An accessory is removed only once its device has been missing from the account's device list for this long, across at least two
 * reads. Removing an accessory loses its HomeKit room, scenes, and automations, so one odd response must not do it.
 */
const CONFIRM_REMOVAL_MS = 5 * 60_000;
/** A device change can send several refresh events at once; read the hierarchy once after they settle. */
const REFRESH_EVENT_DELAY_MS = 5000;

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
  start(): void;
  stop(): void;
}

export type OpenLiveUpdates = (
  locationId: string,
  locationName: string,
  listener: LocationSocketListener,
) => LiveUpdates;

/**
 * The AprilAire cloud, signed in to one account. It owns the account's state: once AprilAire rejects the credentials
 * it calls `onAuthRejected` once and fails every later request without contacting AprilAire, and while AprilAire is
 * rate limiting it fails requests without sending them and logs the limit once. Callers only need to give up or retry.
 */
export interface Cloud {
  client: PlatformClient;
  openLiveUpdates: OpenLiveUpdates;
}

export type CreateCloud = (
  log: Logging,
  credentials: { username: string; password: string },
  onAuthRejected: (err: AprilAireAuthError) => void,
) => Cloud;

export const createAprilAireCloud: CreateCloud = (log, { username, password }, onAuthRejected) => {
  const auth = new CognitoAuth(username, password, log, { onRejected: onAuthRejected });
  return {
    client: new AprilAireClient(auth, { log }),
    openLiveUpdates: (locationId, locationName, listener) =>
      new LocationSocket(locationId, locationName, auth, log, listener),
  };
};

/**
 * Signs in to the AprilAire Healthy Air cloud, registers every dehumidifier on the account,
 * and keeps them current from AprilAire's live updates, polling only as a fallback.
 */
export class AprilAirePlatform implements DynamicPlatformPlugin, AccessoryHost {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();

  private readonly handlers = new Map<string, AprilAireDehumidifierAccessory>();
  private readonly sockets = new Map<string, LiveUpdates>();
  private readonly freshnessByLocation = new Map<string, LocationFreshness>();
  /** Devices on the account that are not dehumidifiers, so discovery does not read them again. */
  private readonly otherDevices = new Set<string>();
  /** When each accessory was first found missing from the account. */
  private readonly missingSince = new Map<string, number>();
  private readonly client?: PlatformClient;
  private readonly openLiveUpdates?: OpenLiveUpdates;
  private pollTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  private discoveryAt = 0;
  private discovering = false;
  /** Set when discovery is asked for while it is already running, so the change is read once it finishes. */
  private discoveryRequested = false;
  private discoveryFailures = 0;
  private polling = false;
  private stopped = false;
  private lastSafetyPoll = 0;

  constructor(
    public readonly log: Logging,
    public readonly config: AprilAireConfig,
    public readonly api: API,
    createCloud: CreateCloud = createAprilAireCloud,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    if (config.username && config.password) {
      const cloud = createCloud(
        log,
        { username: config.username, password: config.password },
        (err) => this.stopAfterAuthFailure(err),
      );
      this.client = cloud.client;
      this.openLiveUpdates = cloud.openLiveUpdates;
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

  /** Cached accessories answer "No Response" until discovery reads their device and attaches a handler. */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.debug('Loading accessory from cache:', accessory.displayName);
    markAccessoryUnavailable(accessory, this.api.hap);
    this.accessories.set(accessory.UUID, accessory);
  }

  freshness(locationId: string): LocationFreshness {
    let freshness = this.freshnessByLocation.get(locationId);
    if (!freshness) {
      freshness = new LocationFreshness(STALE_AFTER_MS);
      this.freshnessByLocation.set(locationId, freshness);
    }
    return freshness;
  }

  /**
   * Reads the account's device list. Only devices without a handler are read in full; the rest are kept current by
   * live updates and polling.
   */
  async discoverDevices(): Promise<void> {
    const client = this.client;
    if (!client || this.stopped) {
      return;
    }
    if (this.discovering) {
      this.discoveryRequested = true;
      return;
    }
    this.discovering = true;
    this.discoveryRequested = false;
    this.cancelScheduledDiscovery();

    try {
      const hierarchy = await client.getHierarchy();
      if (this.stopped) {
        return;
      }
      const present = new Set<string>();
      let complete = true;

      for (const device of hierarchy.devices) {
        const uuid = this.api.hap.uuid.generate(device.deviceId);
        // A listed device keeps its accessory, whatever reading it returns.
        present.add(uuid);
        const handler = this.handlers.get(uuid);
        if (handler) {
          const accessory = this.accessories.get(uuid);
          if (handler.updateDevice(device) && accessory) {
            this.api.updatePlatformAccessories([accessory]);
          }
          continue;
        }
        if (this.otherDevices.has(device.deviceId)) {
          continue;
        }
        try {
          const reading = await this.readDevice(client, device.deviceId);
          if (this.stopped) {
            return;
          }
          if (reading === undefined) {
            if (this.accessories.has(uuid)) {
              // It was a dehumidifier before: keep it and read it again later, as for a failed read.
              complete = false;
              this.log.warn(
                `AprilAire device ${device.deviceId} no longer reports dehumidifier settings. It will show No Response until it does.`,
              );
            } else {
              this.log.debug(`Skipping device ${device.deviceId}: it is not a dehumidifier`);
              this.otherDevices.add(device.deviceId);
            }
            continue;
          }
          this.setUpDehumidifier(client, uuid, device, reading);
        } catch (error) {
          if (error instanceof AprilAireAuthError || error instanceof AprilAireRateLimitError) {
            throw error;
          }
          complete = false;
          this.log.warn(
            `Could not read AprilAire device ${device.deviceId}: ${errorMessage(error)}`,
          );
        }
      }

      this.discoveryFailures = 0;
      if (hierarchy.devices.length === 0 && this.accessories.size > 0) {
        // An unrecognized response parses as an empty list, which must not remove every accessory.
        this.log.warn(
          'AprilAire listed no devices, so no accessories were removed. If you removed your dehumidifier from the account, remove its accessory in Homebridge.',
        );
      } else if (complete) {
        const confirmInMs = this.removeMissingAccessories(present);
        if (confirmInMs !== undefined) {
          this.scheduleDiscovery(confirmInMs);
        }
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
    } catch (error) {
      if (error instanceof AprilAireAuthError) {
        // The cloud has already reported it, which stopped the platform.
      } else if (error instanceof AprilAireRateLimitError) {
        this.scheduleDiscovery(error.retryAfterMs);
      } else {
        const delayMs = Math.min(
          RETRY_DISCOVERY_MS * 2 ** this.discoveryFailures,
          RETRY_DISCOVERY_MAX_MS,
        );
        const message = `Could not reach AprilAire: ${errorMessage(error)}. Retrying in ${Math.round(delayMs / 1000)} seconds.`;
        if (++this.discoveryFailures === 1) {
          this.log.warn(message);
        } else {
          this.log.debug(message);
        }
        this.scheduleDiscovery(delayMs);
      }
    } finally {
      this.discovering = false;
      if (this.discoveryRequested) {
        this.discoveryRequested = false;
        this.scheduleDiscovery(REFRESH_EVENT_DELAY_MS);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.pollTimer);
    this.cancelScheduledDiscovery();
    for (const socket of this.sockets.values()) {
      socket.stop();
    }
    this.sockets.clear();
    for (const handler of this.handlers.values()) {
      handler.dispose();
    }
  }

  /**
   * Stops all cloud activity; retrying with rejected credentials can lock the account. Nothing will update the
   * accessories again until a restart, so they answer No Response from now on.
   */
  private stopAfterAuthFailure(err: AprilAireAuthError): void {
    if (this.stopped) {
      return;
    }
    this.log.error(
      `${err.message}. Check the email and password in the AprilAire plugin settings, then restart Homebridge.`,
    );
    this.stop();
    for (const accessory of this.accessories.values()) {
      markAccessoryUnavailable(accessory, this.api.hap);
    }
  }

  /** Resolves to `undefined` for devices that are not dehumidifiers. Model information is optional. */
  private async readDevice(
    client: PlatformClient,
    deviceId: string,
  ): Promise<DeviceReading | undefined> {
    const settings = await client.getDehumidifierSettings(deviceId);
    if (settings === undefined) {
      return undefined;
    }
    const [status, info] = await Promise.all([
      client.getDehumidifierStatus(deviceId),
      client.getDeviceInfo(deviceId).catch((error: unknown) => {
        if (error instanceof AprilAireRateLimitError) {
          throw error;
        }
        this.log.debug(`Could not read model information for ${deviceId}: ${errorMessage(error)}`);
        return undefined;
      }),
    ]);
    return { settings, status, info };
  }

  private setUpDehumidifier(
    client: PlatformClient,
    uuid: string,
    device: DeviceRef,
    reading: DeviceReading,
  ): void {
    const existing = this.accessories.get(uuid);
    const accessory = existing ?? new this.api.platformAccessory(dehumidifierName(device), uuid);
    this.handlers.set(
      uuid,
      new AprilAireDehumidifierAccessory(this, accessory, client, device, reading),
    );
    if (existing) {
      this.log.info('Restoring AprilAire dehumidifier from cache:', existing.displayName);
      this.api.updatePlatformAccessories([existing]);
      return;
    }
    this.log.info('Adding AprilAire dehumidifier:', accessory.displayName);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.set(uuid, accessory);
  }

  /**
   * Removes accessories whose device has been missing from the account for `CONFIRM_REMOVAL_MS`.
   * Returns how long until the next one is due, if any are still waiting.
   */
  private removeMissingAccessories(present: Set<string>): number | undefined {
    const now = Date.now();
    let nextDueMs: number | undefined;
    for (const uuid of this.missingSince.keys()) {
      if (present.has(uuid) || !this.accessories.has(uuid)) {
        this.missingSince.delete(uuid);
      }
    }
    for (const [uuid, accessory] of this.accessories) {
      if (present.has(uuid)) {
        continue;
      }
      const since = this.missingSince.get(uuid);
      if (since === undefined) {
        this.missingSince.set(uuid, now);
        this.log.info(
          `${accessory.displayName} is no longer on the AprilAire account. It will be removed if it is still missing in ${CONFIRM_REMOVAL_MS / 60_000} minutes.`,
        );
      }
      const dueMs = (since ?? now) + CONFIRM_REMOVAL_MS - now;
      if (dueMs > 0) {
        nextDueMs = Math.min(nextDueMs ?? dueMs, dueMs);
        continue;
      }
      this.log.info(
        'Removing AprilAire accessory that is no longer on the account:',
        accessory.displayName,
      );
      this.missingSince.delete(uuid);
      this.handlers.get(uuid)?.dispose();
      this.handlers.delete(uuid);
      this.accessories.delete(uuid);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
    return nextDueMs;
  }

  /** Runs discovery after `delayMs`, unless one is already scheduled sooner. */
  private scheduleDiscovery(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    const at = Date.now() + delayMs;
    if (this.discoveryTimer && this.discoveryAt <= at) {
      return;
    }
    clearTimeout(this.discoveryTimer);
    this.discoveryAt = at;
    this.discoveryTimer = setTimeout(() => {
      this.discoveryTimer = undefined;
      void this.discoverDevices();
    }, delayMs);
  }

  private cancelScheduledDiscovery(): void {
    clearTimeout(this.discoveryTimer);
    this.discoveryTimer = undefined;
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
          onLiveChange: (live) => this.freshness(locationId).setLive(live),
        },
      );
      this.sockets.set(locationId, socket);
      socket.start();
    }
  }

  private handleUpdates(updates: Array<SocketUpdate>): void {
    for (const update of updates) {
      if (update.type === 'refresh') {
        this.log.debug('AprilAire reported an account change; reading the device list again');
        this.otherDevices.clear();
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

  /**
   * Polls devices without live updates every tick, and every device once per safety interval. While AprilAire is
   * rate limiting, the client fails these reads without sending them.
   */
  private async pollAll(): Promise<void> {
    if (this.polling || this.stopped) {
      return;
    }
    const safety = Date.now() - this.lastSafetyPoll >= SAFETY_POLL_MS;
    if (safety) {
      this.lastSafetyPoll = Date.now();
    }
    this.polling = true;
    try {
      for (const handler of this.handlers.values()) {
        if (this.stopped) {
          break;
        }
        if (safety || !this.freshness(handler.locationId).live) {
          await handler.poll();
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
