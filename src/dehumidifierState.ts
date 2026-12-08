/** What the unit's reported values mean, independent of HomeKit and of pending writes. */
import {
  HUMIDITY_SETPOINT_MAX,
  HUMIDITY_SETPOINT_MIN,
  type DehumidifierSettings,
  type DehumidifierStatus,
} from './aprilaire/types.js';
import type { ShownState } from './dehumidifierStore.js';

export type Activity = 'inactive' | 'idle' | 'dehumidifying';

export interface Capabilities {
  canSetPower: boolean;
  hasTarget: boolean;
  canSetTarget: boolean;
  hasFilter: boolean;
}

/** Which controls HomeKit offers. They follow what the unit reports, so they can change while running. */
export function capabilities(access: string, shown: ShownState): Capabilities {
  const canManage = access === 'manage';
  const hasTarget = shown.target !== undefined;
  return {
    canSetPower: canManage && shown.hasMode,
    hasTarget,
    canSetTarget: canManage && hasTarget,
    hasFilter: shown.filterNeedsService !== undefined,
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
