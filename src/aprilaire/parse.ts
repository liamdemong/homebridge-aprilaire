import type {
  DehumidifierSettings,
  DehumidifierStatus,
  DeviceInfo,
  DeviceRef,
  FilterService,
  Hierarchy,
  HumiditySensor,
} from './types.js';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Json {
  return isObject(value) ? value : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

export function parseHierarchy(data: unknown): Hierarchy {
  const devices: DeviceRef[] = [];
  for (const location of asArray(asObject(data).locations).map(asObject)) {
    for (const room of asArray(location.rooms).map(asObject)) {
      for (const device of asArray(room.devices).map(asObject)) {
        const deviceId = asString(device.deviceId);
        if (!deviceId) {
          continue;
        }
        devices.push({
          deviceId,
          access: asString(device.access),
          locationId: asString(location.locationId),
          locationName: asString(location.name),
          roomName: asString(room.name),
        });
      }
    }
  }
  return { devices };
}

export function parseDeviceInfo(data: unknown): DeviceInfo {
  const body = asObject(data);
  return {
    deviceId: asString(body.deviceId),
    model: asString(body.model),
    firmwareRev: asString(body.firmwareRev),
    hardwareRev: asString(body.hardwareRev),
  };
}

/** Returns `undefined` when the device has no `dehumidifier` settings section, i.e. it is not a dehumidifier. */
export function parseDehumidifierSettings(data: unknown): DehumidifierSettings | undefined {
  const body = asObject(data);
  if (!isObject(body.dehumidifier)) {
    return undefined;
  }
  const dehumidifier = body.dehumidifier;
  const settings: DehumidifierSettings = { asOf: asString(body.asOf) };
  if (typeof dehumidifier.mode === 'string' && dehumidifier.mode !== '') {
    settings.mode = dehumidifier.mode;
  }
  const setpoint = asNumber(dehumidifier.humiditySetpoint);
  if (setpoint !== undefined) {
    settings.humiditySetpoint = setpoint;
  }
  return settings;
}

function parseHumiditySensor(data: unknown): HumiditySensor | undefined {
  const sensor = asObject(data);
  const reading = asNumber(sensor.reading);
  if (reading === undefined) {
    return undefined;
  }
  return {
    uid: asNumber(sensor.uid) ?? 0,
    reading,
    isControlling: sensor.isControlling === true,
    status: asString(sensor.status),
  };
}

function parseFilterService(data: unknown): FilterService | undefined {
  if (!isObject(data) || typeof data.needsService !== 'boolean') {
    return undefined;
  }
  return { needsService: data.needsService, remaining: asNumber(data.remaining) };
}

export function parseDehumidifierStatus(data: unknown): DehumidifierStatus {
  const body = asObject(data);
  return {
    asOf: asString(body.asOf),
    equipmentStatus: asString(body.equipmentStatus),
    isCompOn: body.isCompOn === true,
    isDehumFanOn: body.isDehumFanOn === true,
    humSensors: asArray(body.humSensors)
      .map(parseHumiditySensor)
      .filter((sensor): sensor is HumiditySensor => sensor !== undefined),
    filterService: parseFilterService(body.filterService),
  };
}
