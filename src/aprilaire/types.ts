export const DEVICE_API_BASE = 'https://device.aprilaire.io';
export const SOCKET_URL = 'wss://socket.aprilaire.io/';
export const COGNITO_USER_POOL_ID = 'us-west-2_skfkpmVv6';
export const COGNITO_CLIENT_ID = '3aiakr6qdoqtajv7qgtapecerg';

/** The device accepts setpoints outside this range with HTTP 200 and then never applies them. */
export const HUMIDITY_SETPOINT_MIN = 40;
export const HUMIDITY_SETPOINT_MAX = 80;

export interface DeviceRef {
  deviceId: string;
  access: string;
  locationId: string;
  locationName: string;
  roomName: string;
}

export interface Hierarchy {
  devices: Array<DeviceRef>;
}

export interface DeviceInfo {
  deviceId: string;
  model: string;
  firmwareRev: string;
  hardwareRev: string;
}

export interface HumiditySensor {
  uid: number;
  reading: number;
  isControlling: boolean;
  status: string;
}

export interface FilterService {
  needsService: boolean;
  remaining?: number;
}

export interface DehumidifierStatus {
  asOf: string;
  equipmentStatus: string;
  isCompOn: boolean;
  isDehumFanOn: boolean;
  humSensors: Array<HumiditySensor>;
  filterService?: FilterService;
}

/** `mode` and `humiditySetpoint` are only present when the unit reports them. */
export interface DehumidifierSettings {
  asOf: string;
  mode?: string;
  humiditySetpoint?: number;
}

export interface DehumidifierSettingsPatch {
  mode?: 'on' | 'off';
  humiditySetpoint?: number;
}

/** Push messages only carry the fields that changed; absent fields keep their previous value. */
export type DehumidifierSettingsUpdate = Partial<
  Pick<DehumidifierSettings, 'mode' | 'humiditySetpoint'>
>;
export type DehumidifierStatusUpdate = Partial<Omit<DehumidifierStatus, 'asOf'>>;

export type DeviceUpdate =
  | { type: 'settings'; deviceId: string; asOf: string; settings: DehumidifierSettingsUpdate }
  | { type: 'status'; deviceId: string; asOf: string; status: DehumidifierStatusUpdate }
  /** The device went offline at `occurred`; `rescinded` is set once it is back. */
  | { type: 'offline'; deviceId: string; occurred: string; rescinded?: string };

/** `refresh` asks clients to read the hierarchy again, e.g. after a device is added or renamed. */
export type SocketUpdate = DeviceUpdate | { type: 'refresh' };

export type SocketFrame =
  | { kind: 'pong' }
  | { kind: 'subscribed' }
  | { kind: 'forbidden' }
  | { kind: 'updates'; updates: Array<SocketUpdate> }
  | { kind: 'invalid' };
