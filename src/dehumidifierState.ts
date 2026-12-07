import {
  HUMIDITY_SETPOINT_MAX,
  HUMIDITY_SETPOINT_MIN,
  type DehumidifierSettings,
  type DehumidifierSettingsUpdate,
  type DehumidifierStatus,
  type DehumidifierStatusUpdate,
} from './aprilaire/types.js';

export type Activity = 'inactive' | 'idle' | 'dehumidifying';

export interface Capabilities {
  canSetPower: boolean;
  hasTarget: boolean;
  canSetTarget: boolean;
  hasFilter: boolean;
}

export function capabilities(
  access: string,
  settings: DehumidifierSettings,
  status: DehumidifierStatus,
): Capabilities {
  const canManage = access === 'manage';
  const hasTarget = settings.humiditySetpoint !== undefined;
  return {
    canSetPower: canManage && settings.mode !== undefined,
    hasTarget,
    canSetTarget: canManage && hasTarget,
    hasFilter: status.filterService !== undefined,
  };
}

/** Without a reported mode (external control), the unit counts as active while it is running. */
export function isActive(settings: DehumidifierSettings, status: DehumidifierStatus): boolean {
  if (settings.mode === undefined) {
    return status.isCompOn || status.isDehumFanOn;
  }
  return settings.mode !== 'off';
}

export function activity(settings: DehumidifierSettings, status: DehumidifierStatus): Activity {
  if (!isActive(settings, status)) {
    return 'inactive';
  }
  return status.isCompOn ? 'dehumidifying' : 'idle';
}

export function currentHumidity(status: DehumidifierStatus): number | undefined {
  const sensor =
    status.humSensors.find((s) => s.isControlling) ??
    status.humSensors.find((s) => s.status === 'reporting') ??
    status.humSensors[0];
  if (sensor === undefined) {
    return undefined;
  }
  return Math.min(100, Math.max(0, sensor.reading));
}

export function clampSetpoint(value: number): number {
  return Math.min(HUMIDITY_SETPOINT_MAX, Math.max(HUMIDITY_SETPOINT_MIN, Math.round(value)));
}

export function targetHumidity(settings: DehumidifierSettings): number | undefined {
  return settings.humiditySetpoint === undefined
    ? undefined
    : clampSetpoint(settings.humiditySetpoint);
}

export const PENDING_WRITE_TIMEOUT_MS = 30_000;

export type PendingField = 'mode' | 'humiditySetpoint';

export const PENDING_FIELDS: readonly PendingField[] = ['mode', 'humiditySetpoint'];

export interface PendingWrite<T> {
  value: T;
  /** Settings `asOf` when the write was sent; only a strictly newer snapshot can confirm or refute it. */
  baseAsOf: string;
  deadline: number;
}

export type PendingWrites = {
  [K in PendingField]?: PendingWrite<NonNullable<DehumidifierSettings[K]>>;
};

export interface Reconciled {
  settings: DehumidifierSettings;
  pending: PendingWrites;
  unapplied: PendingField[];
}

export function isNewer(asOf: string, than: string): boolean {
  const a = Date.parse(asOf);
  const b = Date.parse(than);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

/** Returns `undefined` when the update is older than `current`, e.g. a push that arrived after a newer poll. */
export function mergeSettings(
  current: DehumidifierSettings,
  asOf: string,
  update: DehumidifierSettingsUpdate,
): DehumidifierSettings | undefined {
  if (isNewer(current.asOf, asOf)) {
    return undefined;
  }
  return { ...current, ...update, asOf: asOf || current.asOf };
}

export function mergeStatus(
  current: DehumidifierStatus,
  asOf: string,
  update: DehumidifierStatusUpdate,
): DehumidifierStatus | undefined {
  if (isNewer(current.asOf, asOf)) {
    return undefined;
  }
  return { ...current, ...update, asOf: asOf || current.asOf };
}

/**
 * The cloud accepts a PATCH immediately but the unit applies it a few seconds later, so a read right after a
 * write usually still shows the old value. Keep the written value until a newer snapshot or the deadline decides.
 * Only fields in `observed` can refute a write: a push update that changes one field says nothing about the other.
 */
export function reconcileSettings(
  incoming: DehumidifierSettings,
  pending: PendingWrites,
  now: number,
  observed: readonly PendingField[] = PENDING_FIELDS,
): Reconciled {
  const settings: DehumidifierSettings = { ...incoming };
  const stillPending: PendingWrites = {};
  const unapplied: PendingField[] = [];

  const reconcile = <K extends PendingField>(field: K) => {
    const write = pending[field] as PendingWrite<NonNullable<DehumidifierSettings[K]>> | undefined;
    if (write === undefined || incoming[field] === write.value) {
      return;
    }
    if (
      (observed.includes(field) && isNewer(incoming.asOf, write.baseAsOf)) ||
      now >= write.deadline
    ) {
      unapplied.push(field);
      return;
    }
    settings[field] = write.value;
    (stillPending as Record<K, typeof write>)[field] = write;
  };

  reconcile('mode');
  reconcile('humiditySetpoint');
  return { settings, pending: stillPending, unapplied };
}
