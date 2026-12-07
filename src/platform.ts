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
import type { DehumidifierSnapshot } from './dehumidifierStore.js';
import {
  type AccessoryHost,
  AprilAireDehumidifierAccessory,
  type DehumidifierContext,
  markAccessoryUnavailable,
} from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** How often devices are polled while their location's live updates are disconnected. */
const FALLBACK_POLL_MS = 120_000;
/** Every device is still read this often, in case a live update was missed. */
const SAFETY_POLL_MS = 15 * 60_000;
/** The first retry after AprilAire cannot be reached; later ones back off up to `RETRY_DISCOVERY_MAX_MS`. */
const RETRY_DISCOVERY_MS = 60_000;
const RETRY_DISCOVERY_MAX_MS = 15 * 60_000;
const REDISCOVER_INCOMPLETE_MS = 5 * 60_000;
/**
 * An accessory is removed only once its device has been missing from the account for this long, across at least two
 * reads. Removing an accessory loses its HomeKit room, scenes, and automations, so one odd response must not do it.
 */
const CONFIRM_REMOVAL_MS = 5 * 60_000;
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
  | 'rateLimitRemainingMs'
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

interface DeviceReading extends DehumidifierSnapshot {
  info?: DeviceInfo;
}

/**
 * Signs in to the AprilAire Healthy Air cloud, registers every dehumidifier on the account,
 * and keeps them current from AprilAire's live updates, polling only as a fallback.
 */
export class AprilAirePlatform implements DynamicPlatformPlugin, AccessoryHost {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  public readonly staleAfterMs = Math.max(3 * FALLBACK_POLL_MS, 5 * 60_000);

  private readonly handlers = new Map<string, AprilAireDehumidifierAccessory>();
  private readonly sockets = new Map<string, LiveUpdates>();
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
  /** Only to log each rate limit once; the client decides when requests are allowed again. */
  private rateLimitWarnedUntil = 0;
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

  /** Cached accessories answer "No Response" until discovery reads their device and attaches a handler. */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.debug('Loading accessory from cache:', accessory.displayName);
    markAccessoryUnavailable(accessory, this.api.hap);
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

  /** Logs a rate limit once. The client already refuses requests until it ends, which pauses background reads. */
  handleRateLimit(err: AprilAireRateLimitError): void {
    const until = Date.now() + err.retryAfterMs;
    if (until <= this.rateLimitWarnedUntil) {
      return;
    }
    this.rateLimitWarnedUntil = until;
    this.log.warn(
      `AprilAire limited requests. Pausing cloud reads for ${Math.ceil(err.retryAfterMs / 1000)} seconds.`,
    );
  }

  /** Whether live updates for the location are connected, so its devices' state is current without polling. */
  isLive(locationId: string): boolean {
    return this.sockets.get(locationId)?.live ?? false;
  }

  /**
   * Reads the account's device list. Only devices without a handler, or whose access changed, are read in full;
   * the rest are kept current by live updates and polling.
   */
  async discoverDevices(): Promise<void> {
    if (!this.client || this.stopped) {
      return;
    }
    if (this.discovering) {
      this.discoveryRequested = true;
      return;
    }
    const rateLimitMs = this.client.rateLimitRemainingMs();
    if (rateLimitMs > 0) {
      this.scheduleDiscovery(rateLimitMs);
      return;
    }
    this.discovering = true;
    this.discoveryRequested = false;
    this.cancelScheduledDiscovery();

    try {
      const hierarchy = await this.client.getHierarchy();
      if (this.stopped) {
        return;
      }
      const present = new Set<string>();
      let complete = true;

      for (const device of hierarchy.devices) {
        const uuid = this.api.hap.uuid.generate(device.deviceId);
        if (this.handlers.get(uuid)?.access === device.access) {
          present.add(uuid);
          continue;
        }
        if (this.otherDevices.has(device.deviceId)) {
          continue;
        }
        try {
          const reading = await this.readDevice(device.deviceId);
          if (this.stopped) {
            return;
          }
          if (reading === undefined) {
            this.log.debug(`Skipping device ${device.deviceId}: it is not a dehumidifier`);
            if (!this.accessories.has(uuid)) {
              this.otherDevices.add(device.deviceId);
            }
            continue;
          }
          present.add(uuid);
          this.setUpDehumidifier(uuid, device, reading);
        } catch (err) {
          if (err instanceof AprilAireAuthError || err instanceof AprilAireRateLimitError) {
            throw err;
          }
          complete = false;
          if (this.accessories.has(uuid)) {
            present.add(uuid);
          }
          this.log.warn(`Could not read AprilAire device ${device.deviceId}: ${errorMessage(err)}`);
        }
      }

      this.discoveryFailures = 0;
      if (complete) {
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
    } catch (err) {
      if (err instanceof AprilAireAuthError) {
        this.handleAuthFailure(err);
      } else if (err instanceof AprilAireRateLimitError) {
        this.handleRateLimit(err);
        this.scheduleDiscovery(err.retryAfterMs);
      } else {
        const delayMs = Math.min(
          RETRY_DISCOVERY_MS * 2 ** this.discoveryFailures,
          RETRY_DISCOVERY_MAX_MS,
        );
        const message = `Could not reach AprilAire: ${errorMessage(err)}. Retrying in ${Math.round(delayMs / 1000)} seconds.`;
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

  /** Resolves to `undefined` for devices that are not dehumidifiers. Model information is optional. */
  private async readDevice(deviceId: string): Promise<DeviceReading | undefined> {
    const client = this.client!;
    const settings = await client.getDehumidifierSettings(deviceId);
    if (settings === undefined) {
      return undefined;
    }
    const [status, info] = await Promise.all([
      client.getDehumidifierStatus(deviceId),
      client.getDeviceInfo(deviceId).catch((err) => {
        if (err instanceof AprilAireRateLimitError) {
          throw err;
        }
        this.log.debug(`Could not read model information for ${deviceId}: ${errorMessage(err)}`);
        return undefined;
      }),
    ]);
    return { settings, status, info };
  }

  private setUpDehumidifier(uuid: string, device: DeviceRef, reading: DeviceReading): void {
    const context: DehumidifierContext = {
      deviceId: device.deviceId,
      locationId: device.locationId,
      displayName: device.roomName ? `${device.roomName} Dehumidifier` : 'AprilAire Dehumidifier',
      access: device.access,
      model: reading.info?.model ?? '',
      firmwareRev: reading.info?.firmwareRev ?? '',
    };
    const snapshot = { settings: reading.settings, status: reading.status };

    const existing = this.accessories.get(uuid);
    if (existing) {
      const previousHandler = this.handlers.get(uuid);
      if (previousHandler) {
        this.log.info(
          `${existing.displayName}: access changed from ${previousHandler.access || 'none'} to ${device.access || 'none'}`,
        );
        previousHandler.dispose();
      } else {
        this.log.info('Restoring AprilAire dehumidifier from cache:', existing.displayName);
      }
      const cached = existing.context.device as Partial<DehumidifierContext> | undefined;
      existing.context.device = {
        ...context,
        displayName: cached?.displayName ?? context.displayName,
        model: context.model || cached?.model || '',
        firmwareRev: context.firmwareRev || cached?.firmwareRev || '',
      };
      this.handlers.set(
        uuid,
        new AprilAireDehumidifierAccessory(this, existing, this.client!, snapshot),
      );
      this.api.updatePlatformAccessories([existing]);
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

  private rateLimitActive(): boolean {
    return (this.client?.rateLimitRemainingMs() ?? 0) > 0;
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
