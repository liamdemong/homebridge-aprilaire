import type { CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge';

import type { AprilAireClient } from './aprilaire/client.js';
import { AprilAireAuthError, AprilAireRateLimitError, errorMessage } from './aprilaire/errors.js';
import { HUMIDITY_SETPOINT_MAX, HUMIDITY_SETPOINT_MIN, type DehumidifierSettings, type DehumidifierStatus } from './aprilaire/types.js';
import {
  activity,
  capabilities,
  currentHumidity,
  isActive,
  PENDING_WRITE_TIMEOUT_MS,
  reconcileSettings,
  targetHumidity,
  type Capabilities,
  type PendingField,
  type PendingWrites,
} from './dehumidifierState.js';
import type { AprilAirePlatform } from './platform.js';

export type DehumidifierApi = Pick<AprilAireClient, 'getDehumidifierSettings' | 'getDehumidifierStatus' | 'setMode' | 'setHumiditySetpoint'>;

export interface DehumidifierContext {
  deviceId: string;
  displayName: string;
  access: string;
  model: string;
  firmwareRev: string;
}

export interface DehumidifierSnapshot {
  settings: DehumidifierSettings;
  status: DehumidifierStatus;
}

const CONFIRM_DELAYS_MS = [6_000, PENDING_WRITE_TIMEOUT_MS + 1_000];

/**
 * One AprilAire dehumidifier exposed as a HomeKit HumidifierDehumidifier.
 * HomeKit reads are answered from the last poll; writes are applied optimistically and confirmed by later polls.
 */
export class AprilAireDehumidifierAccessory {
  private readonly service: Service;
  private readonly filterService?: Service;
  private readonly capabilities: Capabilities;
  private readonly device: DehumidifierContext;
  private readonly log: Logging;

  private settings: DehumidifierSettings;
  private status: DehumidifierStatus;
  private pending: PendingWrites = {};
  private lastUpdated = Date.now();
  private pollFailing = false;
  private confirmTimers: NodeJS.Timeout[] = [];

  constructor(
    private readonly platform: AprilAirePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly client: DehumidifierApi,
    initial: DehumidifierSnapshot,
  ) {
    const { Characteristic, Service } = platform;
    this.log = platform.log;
    this.device = accessory.context.device as DehumidifierContext;
    this.settings = initial.settings;
    this.status = initial.status;
    this.capabilities = capabilities(this.device.access, this.settings, this.status);

    this.accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'AprilAire')
      .setCharacteristic(Characteristic.Model, this.device.model || 'Dehumidifier')
      .setCharacteristic(Characteristic.SerialNumber, this.device.deviceId)
      .setCharacteristic(Characteristic.FirmwareRevision, this.device.firmwareRev || '0');

    this.service = this.accessory.getService(Service.HumidifierDehumidifier)
      || this.accessory.addService(Service.HumidifierDehumidifier);
    this.service.setCharacteristic(Characteristic.Name, this.device.displayName);

    this.service.getCharacteristic(Characteristic.Active)
      .setProps({ perms: this.perms(this.capabilities.canSetPower) })
      .onGet(() => this.readActive())
      .onSet((value) => this.setActive(value));

    this.service.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState)
      .setProps({
        validValues: [
          Characteristic.CurrentHumidifierDehumidifierState.INACTIVE,
          Characteristic.CurrentHumidifierDehumidifierState.IDLE,
          Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING,
        ],
      })
      .onGet(() => this.readCurrentState());

    const dehumidifierOnly = Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER;
    this.service.getCharacteristic(Characteristic.TargetHumidifierDehumidifierState)
      .updateValue(dehumidifierOnly)
      .setProps({ validValues: [dehumidifierOnly] })
      .onGet(() => dehumidifierOnly)
      .onSet(() => undefined);

    this.service.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.readCurrentHumidity());

    if (this.capabilities.hasTarget) {
      this.service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)
        .updateValue(targetHumidity(this.settings) ?? HUMIDITY_SETPOINT_MIN)
        .setProps({
          minValue: HUMIDITY_SETPOINT_MIN,
          maxValue: HUMIDITY_SETPOINT_MAX,
          minStep: 1,
          perms: this.perms(this.capabilities.canSetTarget),
        })
        .onGet(() => this.readTargetHumidity())
        .onSet((value) => this.setTargetHumidity(value));
    } else if (this.service.testCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)) {
      this.service.removeCharacteristic(this.service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold));
    }

    const existingFilter = this.accessory.getService(Service.FilterMaintenance);
    if (this.capabilities.hasFilter) {
      this.filterService = existingFilter
        || this.accessory.addService(Service.FilterMaintenance, `${this.device.displayName} Filter`);
      this.filterService.getCharacteristic(Characteristic.FilterChangeIndication)
        .onGet(() => this.readFilterChange());
      this.service.addLinkedService(this.filterService);
    } else if (existingFilter) {
      this.accessory.removeService(existingFilter);
    }

    this.pushCharacteristics();
  }

  get deviceId(): string {
    return this.device.deviceId;
  }

  /** Reads settings and status from the cloud. Never throws; failures are logged and reported to the platform. */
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
    } catch (err) {
      if (err instanceof AprilAireAuthError) {
        this.platform.handleAuthFailure(err);
        return;
      }
      if (err instanceof AprilAireRateLimitError) {
        this.platform.handleRateLimit(err);
        return;
      }
      if (!this.pollFailing) {
        this.pollFailing = true;
        this.log.warn(`${this.device.displayName}: could not read state from AprilAire: ${errorMessage(err)}`);
      } else {
        this.log.debug(`${this.device.displayName}: poll failed again: ${errorMessage(err)}`);
      }
    }
  }

  applySnapshot(snapshot: DehumidifierSnapshot): void {
    const result = reconcileSettings(snapshot.settings, this.pending, Date.now());
    for (const field of result.unapplied) {
      this.log.warn(`${this.device.displayName}: the dehumidifier did not apply the ${field} change; showing its reported value instead`);
    }
    this.pending = result.pending;
    this.settings = result.settings;
    this.status = snapshot.status;
    this.lastUpdated = Date.now();
    this.pushCharacteristics();
  }

  dispose(): void {
    this.clearConfirmTimers();
  }

  private perms(writable: boolean) {
    const { Perms } = this.platform.api.hap;
    return writable ? [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY] : [Perms.PAIRED_READ, Perms.NOTIFY];
  }

  private pushCharacteristics(): void {
    const { Characteristic } = this.platform;
    this.service.updateCharacteristic(Characteristic.Active, this.activeValue());
    this.service.updateCharacteristic(Characteristic.CurrentHumidifierDehumidifierState, this.currentStateValue());
    const humidity = currentHumidity(this.status);
    if (humidity !== undefined) {
      this.service.updateCharacteristic(Characteristic.CurrentRelativeHumidity, humidity);
    }
    const target = targetHumidity(this.settings);
    if (this.capabilities.hasTarget && target !== undefined) {
      this.service.updateCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold, target);
    }
    this.filterService?.updateCharacteristic(Characteristic.FilterChangeIndication, this.filterChangeValue());
  }

  private activeValue(): number {
    const { Active } = this.platform.Characteristic;
    return isActive(this.settings, this.status) ? Active.ACTIVE : Active.INACTIVE;
  }

  private currentStateValue(): number {
    const { CurrentHumidifierDehumidifierState: State } = this.platform.Characteristic;
    switch (activity(this.settings, this.status)) {
    case 'dehumidifying':
      return State.DEHUMIDIFYING;
    case 'idle':
      return State.IDLE;
    default:
      return State.INACTIVE;
    }
  }

  private filterChangeValue(): number {
    const { FilterChangeIndication } = this.platform.Characteristic;
    return this.status.filterService?.needsService ? FilterChangeIndication.CHANGE_FILTER : FilterChangeIndication.FILTER_OK;
  }

  private assertFresh(): void {
    if (Date.now() - this.lastUpdated > this.platform.staleAfterMs) {
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private readActive(): CharacteristicValue {
    this.assertFresh();
    return this.activeValue();
  }

  private readCurrentState(): CharacteristicValue {
    this.assertFresh();
    return this.currentStateValue();
  }

  private readCurrentHumidity(): CharacteristicValue {
    this.assertFresh();
    return currentHumidity(this.status) ?? 0;
  }

  private readTargetHumidity(): CharacteristicValue {
    this.assertFresh();
    return targetHumidity(this.settings) ?? HUMIDITY_SETPOINT_MIN;
  }

  private readFilterChange(): CharacteristicValue {
    this.assertFresh();
    return this.filterChangeValue();
  }

  private async setActive(value: CharacteristicValue): Promise<void> {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    if (!this.capabilities.canSetPower) {
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    const wantActive = value === this.platform.Characteristic.Active.ACTIVE;
    if (wantActive === isActive(this.settings, this.status)) {
      return;
    }
    const mode = wantActive ? 'on' : 'off';
    this.log.info(`${this.device.displayName}: turning ${mode}`);
    await this.write('mode', mode, () => this.client.setMode(this.device.deviceId, mode));
  }

  private async setTargetHumidity(value: CharacteristicValue): Promise<void> {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    if (!this.capabilities.canSetTarget) {
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    const setpoint = Math.round(Number(value));
    if (!Number.isFinite(setpoint) || setpoint < HUMIDITY_SETPOINT_MIN || setpoint > HUMIDITY_SETPOINT_MAX) {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    if (setpoint === this.settings.humiditySetpoint) {
      return;
    }
    this.log.info(`${this.device.displayName}: setting humidity target to ${setpoint}%`);
    await this.write('humiditySetpoint', setpoint, () => this.client.setHumiditySetpoint(this.device.deviceId, setpoint));
  }

  private async write<K extends PendingField>(
    field: K,
    value: NonNullable<DehumidifierSettings[K]>,
    send: () => Promise<void>,
  ): Promise<void> {
    const previousValue = this.settings[field];
    const previousPending = this.pending[field];
    this.pending = {
      ...this.pending,
      [field]: { value, baseAsOf: this.settings.asOf, deadline: Date.now() + PENDING_WRITE_TIMEOUT_MS },
    };
    this.settings = { ...this.settings, [field]: value };
    this.pushCharacteristics();

    try {
      await send();
    } catch (err) {
      this.settings = { ...this.settings, [field]: previousValue };
      this.pending = { ...this.pending, [field]: previousPending };
      this.pushCharacteristics();
      if (err instanceof AprilAireAuthError) {
        this.platform.handleAuthFailure(err);
      } else if (err instanceof AprilAireRateLimitError) {
        this.platform.handleRateLimit(err);
      } else {
        this.log.error(`${this.device.displayName}: could not change ${field}: ${errorMessage(err)}`);
      }
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    this.scheduleConfirm();
  }

  private scheduleConfirm(): void {
    this.clearConfirmTimers();
    this.confirmTimers = CONFIRM_DELAYS_MS.map((delay) => setTimeout(() => void this.poll(), delay));
  }

  private clearConfirmTimers(): void {
    for (const timer of this.confirmTimers) {
      clearTimeout(timer);
    }
    this.confirmTimers = [];
  }
}
