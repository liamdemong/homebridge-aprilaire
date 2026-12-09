/** What the unit's reported values mean, independent of HomeKit and of pending writes. */
import { HUMIDITY_SETPOINT_MAX, HUMIDITY_SETPOINT_MIN } from './aprilaire/types.js';
import type { DehumidifierSettings, DehumidifierStatus } from './aprilaire/types.js';
import type { ShownState } from './dehumidifierStore.js';

export type Activity = 'inactive' | 'idle' | 'dehumidifying';

export interface Capabilities {
  canSetPower: boolean;
  hasTarget: boolean;
  canSetTarget: boolean;
  hasFilter: boolean;
}

/** Which optional values the unit reports. Units under external control report no mode or setpoint. */
export interface Reported {
  mode: boolean;
  target: boolean;
  filter: boolean;
}

export function reported(shown: ShownState): Reported {
  return {
    mode: shown.hasMode,
    target: shown.target !== undefined,
    filter: shown.filterNeedsService !== undefined,
  };
}

/** Which controls HomeKit offers, given the device's access and what the unit reports. */
export function capabilities(access: string, reports: Reported): Capabilities {
  const canManage = access === 'manage';
  return {
    canSetPower: canManage && reports.mode,
    hasTarget: reports.target,
    canSetTarget: canManage && reports.target,
    hasFilter: reports.filter,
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
