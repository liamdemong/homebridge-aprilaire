import type {
  API,
  Characteristic,
  CharacteristicValue,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import type { AprilAireClient } from './aprilaire/client.js';
import { AprilAireAuthError, AprilAireRateLimitError, errorMessage } from './aprilaire/errors.js';
import { HUMIDITY_SETPOINT_MAX, HUMIDITY_SETPOINT_MIN } from './aprilaire/types.js';
import type { DeviceInfo, DeviceRef, DeviceUpdate } from './aprilaire/types.js';
import { capabilities, reported } from './dehumidifierState.js';
import type { Capabilities, Reported } from './dehumidifierState.js';
import { DehumidifierStore } from './dehumidifierStore.js';
import type {
  DehumidifierSnapshot,
  FieldValues,
  PendingField,
  ShownState,
  StateChange,
} from './dehumidifierStore.js';
import type { LocationFreshness } from './locationFreshness.js';

export type DehumidifierApi = Pick<
  AprilAireClient,
  'getDehumidifierSettings' | 'getDehumidifierStatus' | 'setMode' | 'setHumiditySetpoint'
>;

/** What the accessory keeps in Homebridge's cache, so it survives restarts. */
export interface DehumidifierContext {
  deviceId: string;
  locationId: string;
  displayName: string;
  access: string;
  model: string;
  firmwareRev: string;
}

/** What an earlier run cached. It can come from any plugin version, so each field is checked before use. */
interface CachedContext {
  displayName?: unknown;
  model?: unknown;
  firmwareRev?: unknown;
}

function readCachedContext(device: unknown): CachedContext {
  return typeof device === 'object' && device !== null ? device : {};
}

function cachedText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A full read of one device during discovery. Model information is optional. */
export interface DeviceReading extends DehumidifierSnapshot {
  info?: DeviceInfo;
}

/** What an accessory needs from the platform. */
export interface AccessoryHost {
  readonly log: Logging;
  readonly api: Pick<API, 'hap'>;
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  /** Whether state for devices at the location is current; shared by every device there. */
  freshness(locationId: string): LocationFreshness;
}

/** The name a newly found dehumidifier gets. A cached accessory keeps the name it already has. */
export function dehumidifierName(device: DeviceRef): string {
  return device.roomName ? `${device.roomName} Dehumidifier` : 'AprilAire Dehumidifier';
}

function sameCapabilities(a: Capabilities, b: Capabilities): boolean {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `a` is a Capabilities built from the unit's reports, so its keys are Capabilities'.
  return (Object.keys(a) as Array<keyof Capabilities>).every((key) => a[key] === b[key]);
}

/**
 * Until the cloud has been read, a cached accessory has no handlers: HAP-NodeJS would answer reads with the values saved
 * at shutdown and accept writes without sending them anywhere. This makes it answer "No Response" instead. The platform
 * also uses it once cloud activity has stopped for good, after a rejected sign-in.
 * `AprilAireDehumidifierAccessory` replaces these handlers, so it must bind every characteristic it keeps.
 */
export function markAccessoryUnavailable(accessory: PlatformAccessory, hap: API['hap']): void {
  const { Characteristic, Service, HapStatusError, HAPStatus, Perms } = hap;
  const fail = (): never => {
    throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  };
  const names = new Set([Characteristic.Name.UUID, Characteristic.ConfiguredName.UUID]);
  for (const service of accessory.services) {
    if (service.UUID === Service.AccessoryInformation.UUID) {
      continue;
    }
    for (const characteristic of service.characteristics) {
      if (names.has(characteristic.UUID)) {
        continue;
      }
      characteristic.onGet(fail);
      if (characteristic.props.perms.includes(Perms.PAIRED_WRITE)) {
        characteristic.onSet(fail);
      }
    }
  }
  accessory
    .getService(Service.HumidifierDehumidifier)
    ?.getCharacteristic(Characteristic.Active)
    .updateValue(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
}

/**
 * One AprilAire dehumidifier exposed as a HomeKit HumidifierDehumidifier. `DehumidifierStore` holds the state and
 * carries writes through to confirmation; this class maps its `ShownState` to HomeKit, reads the cloud, and logs.
 * HomeKit reads are answered from the last push update or poll, or with No Response once that is no longer current.
 * The characteristics offered follow the device's access and what the unit reports. A control is added as soon as the
 * unit reports it, but only removed when the accessory is set up again (at startup), so one partial or malformed read
 * cannot take a control and its automations away. Access changes apply both ways at once.
 */
export class AprilAireDehumidifierAccessory {
  private readonly service: Service;
  private filterService?: Service;
  private capabilities!: Capabilities;
  /** What the unit has reported since the accessory was set up; parts only ever turn on. */
  private reports: Reported;
  private readonly device: DehumidifierContext;
  private readonly log: Logging;
  private readonly store: DehumidifierStore;
  private freshness: LocationFreshness;

  private pollFailing = false;

  /** Sets the accessory up from a discovery read, keeping the name and model information it has cached. */
  constructor(
    private readonly host: AccessoryHost,
    private readonly accessory: PlatformAccessory,
    private readonly client: DehumidifierApi,
    device: DeviceRef,
    reading: DeviceReading,
  ) {
    const { Characteristic, Service } = host;
    this.log = host.log;
    const cached = readCachedContext(accessory.context.device);
    this.device = {
      deviceId: device.deviceId,
      locationId: device.locationId,
      displayName: cachedText(cached.displayName) ?? dehumidifierName(device),
      access: device.access,
      model: reading.info?.model || cachedText(cached.model) || '',
      firmwareRev: reading.info?.firmwareRev || cachedText(cached.firmwareRev) || '',
    };
    accessory.context.device = this.device;
    this.freshness = host.freshness(this.device.locationId);
    this.store = new DehumidifierStore(reading, {
      send: (write) =>
        write.field === 'mode'
          ? this.client.setMode(this.device.deviceId, write.value)
          : this.client.setHumiditySetpoint(this.device.deviceId, write.value),
      requestRead: () => void this.poll(),
      isLive: () => this.freshness.live,
    });

    const information =
      this.accessory.getService(Service.AccessoryInformation) ||
      this.accessory.addService(Service.AccessoryInformation);
    information
      .setCharacteristic(Characteristic.Manufacturer, 'AprilAire')
      .setCharacteristic(Characteristic.Model, this.device.model || 'Dehumidifier')
      .setCharacteristic(Characteristic.SerialNumber, this.device.deviceId)
      .setCharacteristic(Characteristic.FirmwareRevision, this.device.firmwareRev || '0');

    this.service =
      this.accessory.getService(Service.HumidifierDehumidifier) ||
      this.accessory.addService(Service.HumidifierDehumidifier);
    this.service.setCharacteristic(Characteristic.Name, this.device.displayName);

    this.service
      .getCharacteristic(Characteristic.Active)
      .onGet(() => this.read(() => this.activeValue(this.store.shown)))
      .onSet((value) => this.setActive(value));

    this.service
      .getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState)
      .setProps({
        validValues: [
          Characteristic.CurrentHumidifierDehumidifierState.INACTIVE,
          Characteristic.CurrentHumidifierDehumidifierState.IDLE,
          Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING,
        ],
      })
      .onGet(() => this.read(() => this.currentStateValue(this.store.shown)));

    const dehumidifierOnly = Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER;
    this.service
      .getCharacteristic(Characteristic.TargetHumidifierDehumidifierState)
      .updateValue(dehumidifierOnly)
      .setProps({ validValues: [dehumidifierOnly] })
      .onGet(() => dehumidifierOnly)
      .onSet((value) => {
        if (value !== dehumidifierOnly) {
          const { HapStatusError, HAPStatus } = this.host.api.hap;
          throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
      });

    this.service
      .getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.read(() => this.store.shown.humidity ?? 0));

    this.reports = reported(this.store.shown);
    this.configure(capabilities(this.device.access, this.reports));
    this.pushCharacteristics();
  }

  get locationId(): string {
    return this.device.locationId;
  }

  /**
   * Applies the account's current listing of this device, which needs no read of its state.
   * Returns whether the cached context changed, so the platform can save it.
   */
  updateDevice(device: DeviceRef): boolean {
    let changed = false;
    if (device.locationId !== this.device.locationId) {
      this.log.info(
        `${this.device.displayName}: moved to ${device.locationName || 'another location'}`,
      );
      this.device.locationId = device.locationId;
      this.freshness = this.host.freshness(device.locationId);
      changed = true;
    }
    if (device.access !== this.device.access) {
      this.log.info(
        `${this.device.displayName}: access changed from ${this.device.access || 'none'} to ${device.access || 'none'}`,
      );
      this.device.access = device.access;
      this.updateCapabilities();
      changed = true;
    }
    return changed;
  }

  /** Reads settings and status from the cloud. Never throws; failures are logged. */
  async poll(): Promise<void> {
    try {
      const [settings, status] = await Promise.all([
        this.client.getDehumidifierSettings(this.device.deviceId),
        this.client.getDehumidifierStatus(this.device.deviceId),
      ]);
      if (settings === undefined) {
        throw new Error('the device no longer reports dehumidifier settings');
      }
      this.applySnapshot({ settings, status });
      if (this.pollFailing) {
        this.pollFailing = false;
        this.log.info(`${this.device.displayName}: reconnected to AprilAire`);
      }
    } catch (error) {
      if (error instanceof AprilAireAuthError || error instanceof AprilAireRateLimitError) {
        // The cloud layer reports these itself, and refuses requests until they are resolved.
        this.log.debug(`${this.device.displayName}: skipped a read: ${errorMessage(error)}`);
        return;
      }
      if (!this.pollFailing) {
        this.pollFailing = true;
        this.log.warn(
          `${this.device.displayName}: could not read state from AprilAire: ${errorMessage(error)}`,
        );
      } else {
        this.log.debug(`${this.device.displayName}: poll failed again: ${errorMessage(error)}`);
      }
      this.pushCharacteristics();
    }
  }

  /** Applies a full read of settings and status. Either part is ignored if a newer push update already arrived. */
  applySnapshot(snapshot: DehumidifierSnapshot): void {
    this.applyChange(this.store.applySnapshot(snapshot));
  }

  /** Applies a push update, which only carries the fields that changed. */
  applyUpdate(update: DeviceUpdate): void {
    this.applyChange(this.store.applyUpdate(update));
  }

  dispose(): void {
    this.store.dispose();
  }

  /**
   * Adds, removes, and sets permissions on characteristics to match `caps`. Every characteristic kept is bound here or
   * in the constructor, replacing the No Response handlers `markAccessoryUnavailable` left on a cached accessory.
   */
  private configure(caps: Capabilities): void {
    const { Characteristic, Service } = this.host;
    this.capabilities = caps;

    this.service
      .getCharacteristic(Characteristic.Active)
      .setProps({ perms: this.perms(caps.canSetPower) });

    if (caps.hasTarget) {
      this.service
        .getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)
        .updateValue(this.targetValue(this.store.shown))
        .setProps({
          minValue: HUMIDITY_SETPOINT_MIN,
          maxValue: HUMIDITY_SETPOINT_MAX,
          minStep: 1,
          perms: this.perms(caps.canSetTarget),
        })
        .onGet(() => this.read(() => this.targetValue(this.store.shown)))
        .onSet((value) => this.setTargetHumidity(value));
    } else if (
      this.service.testCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)
    ) {
      this.service.removeCharacteristic(
        this.service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold),
      );
    }

    const existingFilter = this.accessory.getService(Service.FilterMaintenance);
    if (caps.hasFilter) {
      this.filterService =
        existingFilter ||
        this.accessory.addService(Service.FilterMaintenance, `${this.device.displayName} Filter`);
      this.filterService
        .getCharacteristic(Characteristic.FilterChangeIndication)
        .onGet(() => this.read(() => this.filterChangeValue(this.store.shown)));
      if (!this.service.linkedServices.includes(this.filterService)) {
        this.service.addLinkedService(this.filterService);
      }
    } else if (existingFilter) {
      this.service.removeLinkedService(existingFilter);
      this.accessory.removeService(existingFilter);
      this.filterService = undefined;
    }
  }

  /** Reconfigures characteristics when the access changes or the unit starts reporting something new. */
  private updateCapabilities(): void {
    const now = reported(this.store.shown);
    this.reports = {
      mode: this.reports.mode || now.mode,
      target: this.reports.target || now.target,
      filter: this.reports.filter || now.filter,
    };
    const next = capabilities(this.device.access, this.reports);
    if (sameCapabilities(next, this.capabilities)) {
      return;
    }
    this.log.info(
      `${this.device.displayName}: updating HomeKit controls to match the dehumidifier`,
    );
    this.configure(next);
    this.pushCharacteristics();
  }

  private applyChange(change: StateChange): void {
    const name = this.device.displayName;
    for (const field of change.unapplied) {
      this.log.warn(
        `${name}: the dehumidifier did not apply the ${field} change from HomeKit; showing its reported value instead`,
      );
    }
    if (change.connectivity === 'offline') {
      this.log.warn(`${name}: AprilAire reports the dehumidifier is offline`);
    } else if (change.connectivity === 'online') {
      this.log.info(`${name}: the dehumidifier is back online`);
    }
    this.logObservedChange(change.observed);
    this.updateCapabilities();
    this.pushCharacteristics();
  }

  /** Device-originated changes only. HomeKit commands are logged where they are sent. */
  private logObservedChange(observed: StateChange['observed']): void {
    const name = this.device.displayName;
    if (observed.activity !== undefined) {
      this.log.debug(`${name}: the dehumidifier reported it is ${observed.activity}`);
    }
    if (observed.humidity !== undefined) {
      this.log.debug(`${name}: the dehumidifier reported ${observed.humidity}% relative humidity`);
    }
    if (observed.target !== undefined) {
      this.log.debug(`${name}: the dehumidifier reported a humidity target of ${observed.target}%`);
    }
    if (observed.filterNeedsService !== undefined) {
      const filter = observed.filterNeedsService ? 'needs to be changed' : 'is ok';
      this.log.debug(`${name}: the dehumidifier reported the filter ${filter}`);
    }
  }

  private perms(writable: boolean) {
    const { Perms } = this.host.api.hap;
    return writable
      ? [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY]
      : [Perms.PAIRED_READ, Perms.NOTIFY];
  }

  /** Sends a characteristic value only when HomeKit does not already have it, including after a No Response status. */
  private publish(characteristic: Characteristic, value: CharacteristicValue): void {
    const { HAPStatus } = this.host.api.hap;
    if (characteristic.value === value && characteristic.statusCode === HAPStatus.SUCCESS) {
      return;
    }
    characteristic.updateValue(value);
  }

  /**
   * Marks the primary characteristic so HomeKit shows No Response. An onGet handler is still what a read returns;
   * this records the failure before anything asks.
   */
  private markUnreachable(): void {
    const { HapStatusError, HAPStatus } = this.host.api.hap;
    const active = this.service.getCharacteristic(this.host.Characteristic.Active);
    if (active.statusCode === HAPStatus.SERVICE_COMMUNICATION_FAILURE) {
      return;
    }
    active.updateValue(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
  }

  private pushCharacteristics(): void {
    if (this.unreachable()) {
      this.markUnreachable();
      return;
    }
    const { Characteristic } = this.host;
    const shown = this.store.shown;
    this.publish(this.service.getCharacteristic(Characteristic.Active), this.activeValue(shown));
    this.publish(
      this.service.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState),
      this.currentStateValue(shown),
    );
    if (shown.humidity !== undefined) {
      this.publish(
        this.service.getCharacteristic(Characteristic.CurrentRelativeHumidity),
        shown.humidity,
      );
    }
    if (this.capabilities.hasTarget && shown.target !== undefined) {
      this.publish(
        this.service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold),
        shown.target,
      );
    }
    if (this.filterService && shown.filterNeedsService !== undefined) {
      this.publish(
        this.filterService.getCharacteristic(Characteristic.FilterChangeIndication),
        this.filterChangeValue(shown),
      );
    }
  }

  private activeValue(shown: ShownState): number {
    const { Active } = this.host.Characteristic;
    return shown.activity === 'inactive' ? Active.INACTIVE : Active.ACTIVE;
  }

  private currentStateValue(shown: ShownState): number {
    const { CurrentHumidifierDehumidifierState: State } = this.host.Characteristic;
    switch (shown.activity) {
      case 'dehumidifying':
        return State.DEHUMIDIFYING;
      case 'idle':
        return State.IDLE;
      default:
        return State.INACTIVE;
    }
  }

  private targetValue(shown: ShownState): number {
    return shown.target ?? HUMIDITY_SETPOINT_MIN;
  }

  private filterChangeValue(shown: ShownState): number {
    const { FilterChangeIndication } = this.host.Characteristic;
    return shown.filterNeedsService
      ? FilterChangeIndication.CHANGE_FILTER
      : FilterChangeIndication.FILTER_OK;
  }

  private unreachable(): boolean {
    return this.store.offline || !this.freshness.isCurrent(this.store.lastUpdated);
  }

  /** Answers a HomeKit read, or "No Response" while the state cannot be trusted. */
  private read(value: () => CharacteristicValue): CharacteristicValue {
    if (this.unreachable()) {
      const { HapStatusError, HAPStatus } = this.host.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return value();
  }

  private async setActive(value: CharacteristicValue): Promise<void> {
    const { HapStatusError, HAPStatus } = this.host.api.hap;
    if (!this.capabilities.canSetPower) {
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    const wantActive = value === this.host.Characteristic.Active.ACTIVE;
    if (wantActive === (this.store.shown.activity !== 'inactive')) {
      return;
    }
    const mode = wantActive ? 'on' : 'off';
    this.log.info(`${this.device.displayName}: HomeKit asked to turn the dehumidifier ${mode}`);
    await this.write('mode', mode);
  }

  private async setTargetHumidity(value: CharacteristicValue): Promise<void> {
    const { HapStatusError, HAPStatus } = this.host.api.hap;
    if (!this.capabilities.canSetTarget) {
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    const setpoint = Math.round(Number(value));
    if (
      !Number.isFinite(setpoint) ||
      setpoint < HUMIDITY_SETPOINT_MIN ||
      setpoint > HUMIDITY_SETPOINT_MAX
    ) {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    this.log.info(
      `${this.device.displayName}: HomeKit asked to set the humidity target to ${setpoint}%`,
    );
    await this.write('humiditySetpoint', setpoint);
  }

  /** Shows the value at once; if the cloud refuses it, shows the fallback and reports No Response to HomeKit. */
  private async write<K extends PendingField>(field: K, value: FieldValues[K]): Promise<void> {
    const accepted = this.store.write(field, value);
    this.pushCharacteristics();
    try {
      await accepted;
    } catch (error) {
      this.pushCharacteristics();
      const message = `${this.device.displayName}: could not change ${field}: ${errorMessage(error)}`;
      if (error instanceof AprilAireAuthError || error instanceof AprilAireRateLimitError) {
        // The cloud layer already reported these, once.
        this.log.debug(message);
      } else {
        this.log.error(message);
      }
      const { HapStatusError, HAPStatus } = this.host.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }
}
