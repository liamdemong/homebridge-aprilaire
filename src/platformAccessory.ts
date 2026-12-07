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
import {
  HUMIDITY_SETPOINT_MAX,
  HUMIDITY_SETPOINT_MIN,
  type DehumidifierSettings,
  type DehumidifierStatus,
  type DeviceUpdate,
} from './aprilaire/types.js';
import {
  activity,
  type Activity,
  capabilities,
  currentHumidity,
  isActive,
  isNewer,
  mergeSettings,
  mergeStatus,
  PENDING_FIELDS,
  PENDING_WRITE_TIMEOUT_MS,
  reconcileSettings,
  targetHumidity,
  type Capabilities,
  type PendingField,
  type PendingWrite,
  type PendingWrites,
} from './dehumidifierState.js';

export type DehumidifierApi = Pick<
  AprilAireClient,
  'getDehumidifierSettings' | 'getDehumidifierStatus' | 'setMode' | 'setHumiditySetpoint'
>;

export interface DehumidifierContext {
  deviceId: string;
  locationId: string;
  displayName: string;
  access: string;
  model: string;
  firmwareRev: string;
}

export interface DehumidifierSnapshot {
  settings: DehumidifierSettings;
  status: DehumidifierStatus;
}

/** What an accessory needs from the platform. */
export interface AccessoryHost {
  readonly log: Logging;
  readonly api: Pick<API, 'hap'>;
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  /** Without live updates, HomeKit reports "No Response" once the last successful read is older than this. */
  readonly staleAfterMs: number;
  isLive(locationId: string): boolean;
  handleAuthFailure(err: AprilAireAuthError): void;
  handleRateLimit(err: AprilAireRateLimitError): void;
}

const CONFIRM_DELAYS_MS = [6_000, PENDING_WRITE_TIMEOUT_MS + 1_000];
const LIVE_CONFIRM_DELAYS_MS = [PENDING_WRITE_TIMEOUT_MS + 1_000];
/**
 * Dragging the HomeKit slider sends a write for each step. HomeKit is answered at once, and only the last value is sent
 * once the slider has rested this long.
 */
export const SETPOINT_DEBOUNCE_MS = 750;

type FieldValue<K extends PendingField> = NonNullable<DehumidifierSettings[K]>;

/**
 * Until the cloud has been read, a cached accessory has no handlers: HAP-NodeJS would answer reads with the values saved
 * at shutdown and accept writes without sending them anywhere. This makes it answer "No Response" instead.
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
 * One AprilAire dehumidifier exposed as a HomeKit HumidifierDehumidifier.
 * HomeKit reads are answered from the last push update or poll. Writes are applied optimistically and confirmed by
 * a push update, or by a later poll when none arrives in time.
 */
export class AprilAireDehumidifierAccessory {
  private readonly service: Service;
  private readonly filterService?: Service;
  private readonly capabilities: Capabilities;
  private readonly device: DehumidifierContext;
  private readonly log: Logging;

  /** Settings as last reported by the cloud. */
  private reported: DehumidifierSettings;
  /** `reported` with in-flight writes applied; this is what HomeKit sees. */
  private settings: DehumidifierSettings;
  private status: DehumidifierStatus;
  private pending: PendingWrites = {};
  private lastUpdated = Date.now();
  private pollFailing = false;
  private confirmTimers: NodeJS.Timeout[] = [];
  /** Per field, the write being sent; the next one waits so the cloud receives them in order. */
  private sending: { [K in PendingField]?: Promise<void> } = {};
  /** Writes the cloud accepted. A failed write only falls back to one of these. */
  private readonly accepted = new WeakSet<PendingWrite<unknown>>();
  /** A setpoint HomeKit has been answered for, waiting for the slider to rest. */
  private queuedSetpoint?: { previous?: PendingWrite<number>; timer: NodeJS.Timeout };
  private offlineSince?: string;
  private connectivityChangedAt = '';

  constructor(
    private readonly host: AccessoryHost,
    private readonly accessory: PlatformAccessory,
    private readonly client: DehumidifierApi,
    initial: DehumidifierSnapshot,
  ) {
    const { Characteristic, Service } = host;
    this.log = host.log;
    this.device = accessory.context.device as DehumidifierContext;
    this.reported = initial.settings;
    this.settings = initial.settings;
    this.status = initial.status;
    this.capabilities = capabilities(this.device.access, this.settings, this.status);

    this.accessory
      .getService(Service.AccessoryInformation)!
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
      .setProps({ perms: this.perms(this.capabilities.canSetPower) })
      .onGet(() => this.readActive())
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
      .onGet(() => this.readCurrentState());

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
      .onGet(() => this.readCurrentHumidity());

    if (this.capabilities.hasTarget) {
      this.service
        .getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)
        .updateValue(targetHumidity(this.settings) ?? HUMIDITY_SETPOINT_MIN)
        .setProps({
          minValue: HUMIDITY_SETPOINT_MIN,
          maxValue: HUMIDITY_SETPOINT_MAX,
          minStep: 1,
          perms: this.perms(this.capabilities.canSetTarget),
        })
        .onGet(() => this.readTargetHumidity())
        .onSet((value) => this.setTargetHumidity(value));
    } else if (
      this.service.testCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)
    ) {
      this.service.removeCharacteristic(
        this.service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold),
      );
    }

    const existingFilter = this.accessory.getService(Service.FilterMaintenance);
    if (this.capabilities.hasFilter) {
      this.filterService =
        existingFilter ||
        this.accessory.addService(Service.FilterMaintenance, `${this.device.displayName} Filter`);
      this.filterService
        .getCharacteristic(Characteristic.FilterChangeIndication)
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

  get locationId(): string {
    return this.device.locationId;
  }

  get access(): string {
    return this.device.access;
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
        this.host.handleAuthFailure(err);
        return;
      }
      if (err instanceof AprilAireRateLimitError) {
        this.host.handleRateLimit(err);
        return;
      }
      if (!this.pollFailing) {
        this.pollFailing = true;
        this.log.warn(
          `${this.device.displayName}: could not read state from AprilAire: ${errorMessage(err)}`,
        );
      } else {
        this.log.debug(`${this.device.displayName}: poll failed again: ${errorMessage(err)}`);
      }
      this.pushCharacteristics();
    }
  }

  /** Applies a full read of settings and status. Either part is ignored if a newer push update already arrived. */
  applySnapshot(snapshot: DehumidifierSnapshot): void {
    this.update(
      isNewer(this.reported.asOf, snapshot.settings.asOf) ? undefined : snapshot.settings,
      PENDING_FIELDS,
      isNewer(this.status.asOf, snapshot.status.asOf) ? undefined : snapshot.status,
    );
  }

  /** Applies a push update, which only carries the fields that changed. */
  applyUpdate(update: DeviceUpdate): void {
    switch (update.type) {
      case 'settings':
        this.update(
          mergeSettings(this.reported, update.asOf, update.settings),
          Object.keys(update.settings) as PendingField[],
          undefined,
        );
        return;
      case 'status':
        this.update(undefined, [], mergeStatus(this.status, update.asOf, update.status));
        return;
      case 'offline':
        this.applyConnectivity(update.occurred, update.rescinded);
        return;
    }
  }

  private update(
    settings: DehumidifierSettings | undefined,
    observed: readonly PendingField[],
    status: DehumidifierStatus | undefined,
  ): void {
    const before = this.homeKitView();
    if (settings) {
      this.reported = settings;
    }
    if (status) {
      this.status = status;
    }
    const result = reconcileSettings(
      this.reported,
      this.pending,
      Date.now(),
      settings ? observed : [],
    );
    for (const field of result.unapplied) {
      this.log.warn(
        `${this.device.displayName}: the dehumidifier did not apply the ${field} change from HomeKit; showing its reported value instead`,
      );
    }
    this.pending = result.pending;
    this.settings = result.settings;
    this.lastUpdated = Date.now();
    if (!this.hasPendingWrites()) {
      this.clearConfirmTimers();
    }
    if (
      this.offlineSince !== undefined &&
      (isNewer(this.reported.asOf, this.offlineSince) ||
        isNewer(this.status.asOf, this.offlineSince))
    ) {
      this.setOnline();
    }
    this.logObservedChange(before, this.homeKitView());
    this.pushCharacteristics();
  }

  private applyConnectivity(occurred: string, rescinded: string | undefined): void {
    const changedAt = rescinded ?? occurred;
    if (isNewer(this.connectivityChangedAt, changedAt)) {
      return;
    }
    this.connectivityChangedAt = changedAt;
    if (rescinded !== undefined) {
      const wasOffline = this.offlineSince !== undefined;
      this.setOnline();
      if (wasOffline) {
        this.pushCharacteristics();
      }
    } else if (this.offlineSince === undefined) {
      this.offlineSince = occurred;
      this.log.warn(`${this.device.displayName}: AprilAire reports the dehumidifier is offline`);
      this.pushCharacteristics();
    }
  }

  private setOnline(): void {
    if (this.offlineSince !== undefined) {
      this.offlineSince = undefined;
      this.log.info(`${this.device.displayName}: the dehumidifier is back online`);
    }
  }

  dispose(): void {
    this.clearConfirmTimers();
    clearTimeout(this.queuedSetpoint?.timer);
    this.queuedSetpoint = undefined;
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
    this.publish(this.service.getCharacteristic(Characteristic.Active), this.activeValue());
    this.publish(
      this.service.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState),
      this.currentStateValue(),
    );
    const humidity = currentHumidity(this.status);
    if (humidity !== undefined) {
      this.publish(
        this.service.getCharacteristic(Characteristic.CurrentRelativeHumidity),
        humidity,
      );
    }
    const target = targetHumidity(this.settings);
    if (this.capabilities.hasTarget && target !== undefined) {
      this.publish(
        this.service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold),
        target,
      );
    }
    if (this.filterService) {
      this.publish(
        this.filterService.getCharacteristic(Characteristic.FilterChangeIndication),
        this.filterChangeValue(),
      );
    }
  }

  private homeKitView(): {
    activity: Activity;
    humidity?: number;
    target?: number;
    filter?: number;
  } {
    return {
      activity: activity(this.settings, this.status),
      humidity: currentHumidity(this.status),
      target: this.capabilities.hasTarget ? targetHumidity(this.settings) : undefined,
      filter: this.capabilities.hasFilter ? this.filterChangeValue() : undefined,
    };
  }

  /** Device-originated changes only. HomeKit commands are logged where they are sent. */
  private logObservedChange(
    before: { activity: Activity; humidity?: number; target?: number; filter?: number },
    after: { activity: Activity; humidity?: number; target?: number; filter?: number },
  ): void {
    const name = this.device.displayName;
    if (before.activity !== after.activity) {
      this.log.debug(`${name}: the dehumidifier reported it is ${after.activity}`);
    }
    if (before.humidity !== after.humidity && after.humidity !== undefined) {
      this.log.debug(`${name}: the dehumidifier reported ${after.humidity}% relative humidity`);
    }
    if (before.target !== after.target && after.target !== undefined) {
      this.log.debug(`${name}: the dehumidifier reported a humidity target of ${after.target}%`);
    }
    if (before.filter !== after.filter && after.filter !== undefined) {
      const { FilterChangeIndication } = this.host.Characteristic;
      const filter =
        after.filter === FilterChangeIndication.CHANGE_FILTER ? 'needs to be changed' : 'is ok';
      this.log.debug(`${name}: the dehumidifier reported the filter ${filter}`);
    }
  }

  private activeValue(): number {
    const { Active } = this.host.Characteristic;
    return isActive(this.settings, this.status) ? Active.ACTIVE : Active.INACTIVE;
  }

  private currentStateValue(): number {
    const { CurrentHumidifierDehumidifierState: State } = this.host.Characteristic;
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
    const { FilterChangeIndication } = this.host.Characteristic;
    return this.status.filterService?.needsService
      ? FilterChangeIndication.CHANGE_FILTER
      : FilterChangeIndication.FILTER_OK;
  }

  /** While live updates are connected, silence means nothing changed, so the last value is still current. */
  private unreachable(): boolean {
    const stale =
      !this.host.isLive(this.device.locationId) &&
      Date.now() - this.lastUpdated > this.host.staleAfterMs;
    return stale || this.offlineSince !== undefined;
  }

  private assertFresh(): void {
    if (this.unreachable()) {
      const { HapStatusError, HAPStatus } = this.host.api.hap;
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
    const { HapStatusError, HAPStatus } = this.host.api.hap;
    if (!this.capabilities.canSetPower) {
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    const wantActive = value === this.host.Characteristic.Active.ACTIVE;
    if (wantActive === isActive(this.settings, this.status)) {
      return;
    }
    const mode = wantActive ? 'on' : 'off';
    this.log.info(`${this.device.displayName}: HomeKit asked to turn the dehumidifier ${mode}`);
    const previous = this.pending.mode;
    const write = this.beginWrite('mode', mode);
    await this.send('mode', write, previous, () => this.client.setMode(this.device.deviceId, mode));
  }

  /** Answers HomeKit right away and sends the value once the slider rests; a failure reverts it afterwards. */
  private setTargetHumidity(value: CharacteristicValue): void {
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
    if (setpoint === this.settings.humiditySetpoint) {
      return;
    }
    const previous = this.queuedSetpoint
      ? this.queuedSetpoint.previous
      : this.pending.humiditySetpoint;
    clearTimeout(this.queuedSetpoint?.timer);
    const write = this.beginWrite('humiditySetpoint', setpoint);
    const timer = setTimeout(() => {
      this.queuedSetpoint = undefined;
      this.log.info(
        `${this.device.displayName}: HomeKit asked to set the humidity target to ${setpoint}%`,
      );
      this.send('humiditySetpoint', write, previous, () =>
        this.client.setHumiditySetpoint(this.device.deviceId, setpoint),
      ).catch(() => undefined);
    }, SETPOINT_DEBOUNCE_MS);
    this.queuedSetpoint = { previous, timer };
  }

  /** Shows the written value in HomeKit until the unit reports it, or a newer report or the deadline refutes it. */
  private beginWrite<K extends PendingField>(
    field: K,
    value: FieldValue<K>,
  ): PendingWrite<FieldValue<K>> {
    const write: PendingWrite<FieldValue<K>> = {
      value,
      baseAsOf: this.reported.asOf,
      deadline: Date.now() + PENDING_WRITE_TIMEOUT_MS,
    };
    this.pending = { ...this.pending, [field]: write };
    this.settings = { ...this.settings, [field]: value };
    this.pushCharacteristics();
    return write;
  }

  /**
   * Sends a write after any earlier write to the same field. On failure the field goes back to `previous` (if the cloud
   * accepted it) only when no newer write has replaced this one in the meantime.
   */
  private async send<K extends PendingField>(
    field: K,
    write: PendingWrite<FieldValue<K>>,
    previous: PendingWrite<FieldValue<K>> | undefined,
    request: () => Promise<void>,
  ): Promise<void> {
    const run = (this.sending[field] ?? Promise.resolve()).then(request);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.sending[field] = settled;
    void settled.then(() => {
      if (this.sending[field] === settled) {
        this.sending[field] = undefined;
      }
    });

    try {
      await run;
    } catch (err) {
      if (this.pending[field] === write) {
        const fallback = previous && this.accepted.has(previous) ? previous : undefined;
        this.pending = { ...this.pending, [field]: fallback };
        this.refreshView();
      }
      if (err instanceof AprilAireAuthError) {
        this.host.handleAuthFailure(err);
      } else if (err instanceof AprilAireRateLimitError) {
        this.host.handleRateLimit(err);
      } else {
        this.log.error(
          `${this.device.displayName}: could not change ${field}: ${errorMessage(err)}`,
        );
      }
      const { HapStatusError, HAPStatus } = this.host.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    this.accepted.add(write);
    this.scheduleConfirm();
  }

  /** Recomputes what HomeKit sees after a write is withdrawn. Not a cloud read, so freshness is unchanged. */
  private refreshView(): void {
    const result = reconcileSettings(this.reported, this.pending, Date.now(), []);
    this.pending = result.pending;
    this.settings = result.settings;
    this.pushCharacteristics();
  }

  /** With live updates the device's own report confirms the write, so only poll if it has not arrived by the deadline. */
  private scheduleConfirm(): void {
    this.clearConfirmTimers();
    if (!this.hasPendingWrites()) {
      return;
    }
    const delays = this.host.isLive(this.device.locationId)
      ? LIVE_CONFIRM_DELAYS_MS
      : CONFIRM_DELAYS_MS;
    this.confirmTimers = delays.map((delay) => setTimeout(() => void this.poll(), delay));
  }

  private hasPendingWrites(): boolean {
    return Object.values(this.pending).some((write) => write !== undefined);
  }

  private clearConfirmTimers(): void {
    for (const timer of this.confirmTimers) {
      clearTimeout(timer);
    }
    this.confirmTimers = [];
  }
}
