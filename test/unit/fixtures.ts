// Synthetic payloads shaped like sanitized E100W captures from the AprilAire cloud.

export function hierarchyPayload() {
  return {
    locations: [
      {
        locationId: 'location-001',
        name: 'Synthetic Home',
        timeZone: 'America/New_York',
        rooms: [
          {
            name: 'Basement',
            devices: [
              { deviceId: 'dehum-001', access: 'manage', zone: 1 },
              { deviceId: 'stat-001', access: 'manage', zone: 1 },
            ],
          },
        ],
      },
      {
        locationId: 'location-002',
        name: 'Cabin',
        rooms: [
          {
            name: 'Crawlspace',
            devices: [{ deviceId: 'dehum-002', access: 'view', zone: 1 }],
          },
        ],
      },
    ],
  };
}

export function settingsPayload(
  overrides: Record<string, unknown> = {},
  asOf = '2026-03-24T00:00:01.000Z',
) {
  return {
    _type: 'DeviceSettings',
    deviceId: 'dehum-001',
    asOf,
    dehumidifier: {
      mode: 'on',
      humiditySetpoint: 52,
      alertLimits: { highHum: 65 },
      sensors: [{ uid: 1, dispName: 'Sensor One' }],
      ...overrides,
    },
  };
}

export function externalSettingsPayload() {
  return {
    _type: 'DeviceSettings',
    deviceId: 'dehum-ext',
    asOf: '2026-03-24T00:00:01.000Z',
    dehumidifier: { sensors: [{ uid: 1, dispName: 'Sensor One' }] },
  };
}

export function thermostatSettingsPayload() {
  return {
    _type: 'DeviceSettings',
    deviceId: 'stat-001',
    asOf: '2026-03-24T00:00:01.000Z',
    zones: [{ zone: 1, mode: 'heat' }],
  };
}

export function statusPayload(overrides: Record<string, unknown> = {}) {
  return {
    _type: 'DehumidifierStatus',
    deviceId: 'dehum-001',
    asOf: '2026-03-24T00:00:03.000Z',
    equipmentStatus: 'inactive',
    humSensors: [{ uid: 1, reading: 49, isControlling: true, status: 'reporting' }],
    tempSensors: [{ uid: 1, reading: 21.46, isControlling: true, status: 'reporting' }],
    filterService: { needsService: false, remaining: 100 },
    isCompOn: false,
    isDehumFanOn: false,
    isHvacFanOn: false,
    wifiRSSI: -45,
    ...overrides,
  };
}

/** The burst the socket sends right after subscribing; status messages leave out fields that have not changed. */
export function initialSocketBatch() {
  return [
    {
      _type: 'DeviceStatus',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:00.000Z',
      model: 'E100W',
      firmwareRev: '1.2.3',
    },
    {
      _type: 'DeviceSettings',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:01.000Z',
      dehumidifier: { mode: 'on', humiditySetpoint: 52 },
    },
    {
      _type: 'DeviceSetup',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:02.000Z',
      type: 'dehumidifier',
      dehumidifier: { controlType: 'internal', installation: 'standalone', scale: '%RH' },
    },
    {
      _type: 'DehumidifierStatus',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:03.000Z',
      equipmentStatus: 'inactive',
      humSensors: [{ uid: 1, reading: 49, isControlling: true, status: 'reporting' }],
    },
  ];
}

export function deviceStatusPayload() {
  return {
    deviceId: 'dehum-001',
    asOf: '2026-03-24T00:00:00.000Z',
    hardwareRev: 'B',
    firmwareRev: '1.2.3',
    model: 'E100W',
  };
}
