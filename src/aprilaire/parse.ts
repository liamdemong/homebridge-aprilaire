import { AprilAireRequestError } from './errors.js';
import type {
  DehumidifierSettings,
  DehumidifierSettingsUpdate,
  DehumidifierStatus,
  DehumidifierStatusUpdate,
  DeviceInfo,
  DeviceRef,
  FilterService,
  Hierarchy,
  HumiditySensor,
  SocketFrame,
  SocketUpdate,
} from './types.js';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Json {
  return isObject(value) ? value : {};
}

function asArray(value: unknown): Array<unknown> {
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

/**
 * Throws when the response has no `locations` list. An unrecognized response must not read as an empty account,
 * because the platform removes accessories that are no longer on the account. Missing rooms or devices still parse
 * as empty, so the platform also removes nothing when the list is empty.
 */
export function parseHierarchy(data: unknown): Hierarchy {
  const locations = asObject(data).locations;
  if (!Array.isArray(locations)) {
    throw new AprilAireRequestError('AprilAire returned a device list in an unexpected format');
  }
  const devices: Array<DeviceRef> = [];
  for (const location of locations.map(asObject)) {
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

function parseHumiditySensors(data: unknown): Array<HumiditySensor> {
  return asArray(data)
    .map(parseHumiditySensor)
    .filter((sensor): sensor is HumiditySensor => sensor !== undefined);
}

export function parseDehumidifierStatus(data: unknown): DehumidifierStatus {
  const body = asObject(data);
  return {
    asOf: asString(body.asOf),
    equipmentStatus: asString(body.equipmentStatus),
    isCompOn: body.isCompOn === true,
    isDehumFanOn: body.isDehumFanOn === true,
    humSensors: parseHumiditySensors(body.humSensors),
    filterService: parseFilterService(body.filterService),
  };
}

function parseSettingsUpdate(body: Json): DehumidifierSettingsUpdate | undefined {
  const settings = parseDehumidifierSettings(body);
  if (settings === undefined) {
    return undefined;
  }
  const update: DehumidifierSettingsUpdate = {};
  if (settings.mode !== undefined) {
    update.mode = settings.mode;
  }
  if (settings.humiditySetpoint !== undefined) {
    update.humiditySetpoint = settings.humiditySetpoint;
  }
  return update;
}

function parseStatusUpdate(body: Json): DehumidifierStatusUpdate {
  const update: DehumidifierStatusUpdate = {};
  if (typeof body.equipmentStatus === 'string') {
    update.equipmentStatus = body.equipmentStatus;
  }
  if (typeof body.isCompOn === 'boolean') {
    update.isCompOn = body.isCompOn;
  }
  if (typeof body.isDehumFanOn === 'boolean') {
    update.isDehumFanOn = body.isDehumFanOn;
  }
  if (Array.isArray(body.humSensors)) {
    update.humSensors = parseHumiditySensors(body.humSensors);
  }
  const filterService = parseFilterService(body.filterService);
  if (filterService !== undefined) {
    update.filterService = filterService;
  }
  return update;
}

/** Returns `undefined` for message types this plugin does not use, such as thermostat status. */
export function parseSocketUpdate(data: unknown): SocketUpdate | undefined {
  const body = asObject(data);
  if (body._type === 'RefreshEvent') {
    return { type: 'refresh' };
  }
  const deviceId = asString(body.deviceId);
  if (!deviceId) {
    return undefined;
  }
  const asOf = asString(body.asOf);
  switch (body._type) {
    case 'DeviceSettings': {
      const settings = parseSettingsUpdate(body);
      return settings && { type: 'settings', deviceId, asOf, settings };
    }
    case 'DehumidifierStatus':
      return { type: 'status', deviceId, asOf, status: parseStatusUpdate(body) };
    case 'DeviceEvent': {
      const occurred = asString(body.occurred);
      if (body.type !== 'offline' || !occurred) {
        return undefined;
      }
      const rescinded = asString(body.rescinded);
      return rescinded
        ? { type: 'offline', deviceId, occurred, rescinded }
        : { type: 'offline', deviceId, occurred };
    }
    default:
      return undefined;
  }
}

export function parseSocketFrame(text: string): SocketFrame {
  const trimmed = text.trim();
  if (trimmed === 'pong' || trimmed === '"pong"') {
    return { kind: 'pong' };
  }
  if (trimmed === 'ok' || trimmed === '"ok"' || trimmed === '"Subscribed"') {
    return { kind: 'subscribed' };
  }
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return { kind: 'invalid' };
  }
  if (isObject(data)) {
    if (data.message === 'Forbidden') {
      return { kind: 'forbidden' };
    }
    if (data.message === 'Subscribed') {
      return { kind: 'subscribed' };
    }
  }
  const items = isObject(data) ? [data] : data;
  if (!Array.isArray(items)) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'updates',
    updates: items
      .map(parseSocketUpdate)
      .filter((update): update is SocketUpdate => update !== undefined),
  };
}
