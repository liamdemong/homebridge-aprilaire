import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { CognitoAuth } from './aprilaire/auth.js';
import { AprilAireClient } from './aprilaire/client.js';
import { AprilAireAuthError, errorMessage } from './aprilaire/errors.js';
import type { DeviceInfo, DeviceRef } from './aprilaire/types.js';
import { AprilAireDehumidifierAccessory, type DehumidifierContext, type DehumidifierSnapshot } from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

const DEFAULT_POLL_INTERVAL_S = 30;
const MIN_POLL_INTERVAL_S = 15;
const MAX_POLL_INTERVAL_S = 3600;
const RETRY_DISCOVERY_MS = 60_000;
const REDISCOVER_INCOMPLETE_MS = 5 * 60_000;

export interface AprilAireConfig extends PlatformConfig {
  username?: string;
  password?: string;
  pollInterval?: number;
}

export type PlatformClient = Pick<
  AprilAireClient,
  'getHierarchy' | 'getDeviceInfo' | 'getDehumidifierSettings' | 'getDehumidifierStatus' | 'setMode' | 'setHumiditySetpoint'
>;

/**
 * Signs in to the AprilAire Healthy Air cloud, registers every dehumidifier on the account,
 * and polls each one on a fixed interval.
 */
export class AprilAirePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  public readonly pollIntervalMs: number;
  /** HomeKit reports "No Response" once the last successful poll is older than this. */
  public readonly staleAfterMs: number;

  private readonly handlers = new Map<string, AprilAireDehumidifierAccessory>();
  private readonly client?: PlatformClient;
  private pollTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  private discovering = false;
  private polling = false;
  private stopped = false;

  constructor(
    public readonly log: Logging,
    public readonly config: AprilAireConfig,
    public readonly api: API,
    client?: PlatformClient,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    const pollInterval = Number(config.pollInterval ?? DEFAULT_POLL_INTERVAL_S);
    const pollIntervalS = Number.isFinite(pollInterval)
      ? Math.min(MAX_POLL_INTERVAL_S, Math.max(MIN_POLL_INTERVAL_S, Math.round(pollInterval)))
      : DEFAULT_POLL_INTERVAL_S;
    this.pollIntervalMs = pollIntervalS * 1000;
    this.staleAfterMs = Math.max(3 * this.pollIntervalMs, 5 * 60_000);

    if (client) {
      this.client = client;
    } else if (config.username && config.password) {
      this.client = new AprilAireClient(new CognitoAuth(config.username, config.password, log));
    } else {
      this.log.error('Set your AprilAire Healthy Air email and password in the plugin settings, then restart Homebridge.');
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
    this.log.error(`${err.message}. Check the email and password in the AprilAire plugin settings, then restart Homebridge.`);
    this.stop();
  }

  async discoverDevices(): Promise<void> {
    if (!this.client || this.stopped || this.discovering) {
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
              this.log.debug(`Could not read model information for ${device.deviceId}: ${errorMessage(err)}`);
              return undefined;
            }),
          ]);
          keep.add(uuid);
          this.setUpDehumidifier(uuid, device, info, { settings, status });
        } catch (err) {
          if (err instanceof AprilAireAuthError) {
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
      this.startPolling();
    } catch (err) {
      if (err instanceof AprilAireAuthError) {
        this.handleAuthFailure(err);
      } else {
        this.log.warn(`Could not reach AprilAire: ${errorMessage(err)}. Retrying in ${RETRY_DISCOVERY_MS / 1000} seconds.`);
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
    for (const handler of this.handlers.values()) {
      handler.dispose();
    }
  }

  private setUpDehumidifier(uuid: string, device: DeviceRef, info: DeviceInfo | undefined, snapshot: DehumidifierSnapshot): void {
    const existingHandler = this.handlers.get(uuid);
    if (existingHandler) {
      existingHandler.applySnapshot(snapshot);
      return;
    }

    const context: DehumidifierContext = {
      deviceId: device.deviceId,
      displayName: device.roomName ? `${device.roomName} Dehumidifier` : 'AprilAire Dehumidifier',
      access: device.access,
      model: info?.model ?? '',
      firmwareRev: info?.firmwareRev ?? '',
    };

    const cached = this.accessories.get(uuid);
    if (cached) {
      this.log.info('Restoring AprilAire dehumidifier from cache:', cached.displayName);
      cached.context.device = { ...context, displayName: cached.context.device?.displayName ?? context.displayName };
      this.handlers.set(uuid, new AprilAireDehumidifierAccessory(this, cached, this.client!, snapshot));
      this.api.updatePlatformAccessories([cached]);
      return;
    }

    this.log.info('Adding AprilAire dehumidifier:', context.displayName);
    const accessory = new this.api.platformAccessory(context.displayName, uuid);
    accessory.context.device = context;
    this.handlers.set(uuid, new AprilAireDehumidifierAccessory(this, accessory, this.client!, snapshot));
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.set(uuid, accessory);
  }

  private removeAccessoriesExcept(keep: Set<string>): void {
    for (const [uuid, accessory] of this.accessories) {
      if (keep.has(uuid)) {
        continue;
      }
      this.log.info('Removing AprilAire accessory that is no longer on the account:', accessory.displayName);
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

  private startPolling(): void {
    if (this.pollTimer || this.stopped) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.pollAll();
    }, this.pollIntervalMs);
  }

  private async pollAll(): Promise<void> {
    if (this.polling || this.stopped) {
      return;
    }
    this.polling = true;
    try {
      for (const handler of this.handlers.values()) {
        if (this.stopped) {
          break;
        }
        await handler.poll();
      }
    } finally {
      this.polling = false;
    }
  }
}
