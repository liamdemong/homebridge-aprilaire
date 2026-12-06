export const DEVICE_API_BASE = 'https://device.aprilaire.io';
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
  devices: DeviceRef[];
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
  humSensors: HumiditySensor[];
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
