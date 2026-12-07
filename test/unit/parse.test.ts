import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AprilAireRequestError } from '../../src/aprilaire/errors.js';
import {
  parseDehumidifierSettings,
  parseDehumidifierStatus,
  parseDeviceInfo,
  parseHierarchy,
  parseSocketFrame,
} from '../../src/aprilaire/parse.js';
import {
  deviceStatusPayload,
  externalSettingsPayload,
  hierarchyPayload,
  initialSocketBatch,
  settingsPayload,
  statusPayload,
  thermostatSettingsPayload,
} from './fixtures.js';

describe('parseHierarchy', () => {
  it('flattens devices across locations and rooms', () => {
    assert.deepEqual(parseHierarchy(hierarchyPayload()).devices, [
      {
        deviceId: 'dehum-001',
        access: 'manage',
        locationId: 'location-001',
        locationName: 'Synthetic Home',
        roomName: 'Basement',
      },
      {
        deviceId: 'stat-001',
        access: 'manage',
        locationId: 'location-001',
        locationName: 'Synthetic Home',
        roomName: 'Basement',
      },
      {
        deviceId: 'dehum-002',
        access: 'view',
        locationId: 'location-002',
        locationName: 'Cabin',
        roomName: 'Crawlspace',
      },
    ]);
  });

  it('tolerates missing or malformed sections', () => {
    assert.deepEqual(parseHierarchy({ locations: [] }).devices, []);
    assert.deepEqual(
      parseHierarchy({ locations: [{ rooms: [{ devices: [{ access: 'manage' }] }] }] }).devices,
      [],
    );
  });

  it('rejects a response without a locations list instead of reading it as an empty account', () => {
    assert.throws(() => parseHierarchy(undefined), AprilAireRequestError);
    assert.throws(() => parseHierarchy({}), AprilAireRequestError);
    assert.throws(() => parseHierarchy({ locations: 'nope' }), AprilAireRequestError);
  });
});

describe('parseDehumidifierSettings', () => {
  it('reads mode and humidity setpoint', () => {
    assert.deepEqual(parseDehumidifierSettings(settingsPayload()), {
      asOf: '2026-03-24T00:00:01.000Z',
      mode: 'on',
      humiditySetpoint: 52,
    });
  });

  it('returns undefined for devices without a dehumidifier section', () => {
    assert.equal(parseDehumidifierSettings(thermostatSettingsPayload()), undefined);
    assert.equal(parseDehumidifierSettings({ dehumidifier: null }), undefined);
  });

  it('omits mode and setpoint when the unit does not report them', () => {
    assert.deepEqual(parseDehumidifierSettings(externalSettingsPayload()), {
      asOf: '2026-03-24T00:00:01.000Z',
    });
  });
});

describe('parseDehumidifierStatus', () => {
  it('reads sensors, compressor state, and filter service', () => {
    assert.deepEqual(parseDehumidifierStatus(statusPayload({ isCompOn: true })), {
      asOf: '2026-03-24T00:00:03.000Z',
      equipmentStatus: 'inactive',
      isCompOn: true,
      isDehumFanOn: false,
      humSensors: [{ uid: 1, reading: 49, isControlling: true, status: 'reporting' }],
      filterService: { needsService: false, remaining: 100 },
    });
  });

  it('drops sensors without a reading and a malformed filter section', () => {
    const status = parseDehumidifierStatus(
      statusPayload({
        humSensors: [
          { uid: 1, status: 'notReporting' },
          { uid: 2, reading: '55', status: 'reporting' },
        ],
        filterService: { remaining: 10 },
      }),
    );
    assert.deepEqual(status.humSensors, [
      { uid: 2, reading: 55, isControlling: false, status: 'reporting' },
    ]);
    assert.equal(status.filterService, undefined);
  });
});

describe('parseSocketFrame', () => {
  it('recognizes acknowledgements', () => {
    assert.deepEqual(parseSocketFrame('pong'), { kind: 'pong' });
    assert.deepEqual(parseSocketFrame('"Subscribed"'), { kind: 'subscribed' });
    assert.deepEqual(parseSocketFrame('{"message":"Subscribed"}'), { kind: 'subscribed' });
    assert.deepEqual(parseSocketFrame('{"message":"Forbidden","connectionId":"abc"}'), {
      kind: 'forbidden',
    });
    assert.deepEqual(parseSocketFrame('not json'), { kind: 'invalid' });
    assert.deepEqual(parseSocketFrame('42'), { kind: 'invalid' });
  });

  it('reads only the fields each update carries', () => {
    assert.deepEqual(parseSocketFrame(JSON.stringify(initialSocketBatch())), {
      kind: 'updates',
      updates: [
        {
          type: 'settings',
          deviceId: 'dehum-001',
          asOf: '2026-03-24T00:00:01.000Z',
          settings: { mode: 'on', humiditySetpoint: 52 },
        },
        {
          type: 'status',
          deviceId: 'dehum-001',
          asOf: '2026-03-24T00:00:03.000Z',
          status: {
            equipmentStatus: 'inactive',
            humSensors: [{ uid: 1, reading: 49, isControlling: true, status: 'reporting' }],
          },
        },
      ],
    });
  });

  it('accepts an empty batch and a single update object', () => {
    assert.deepEqual(parseSocketFrame('[]'), { kind: 'updates', updates: [] });
    assert.deepEqual(
      parseSocketFrame(JSON.stringify(settingsPayload({ humiditySetpoint: 48, mode: undefined }))),
      {
        kind: 'updates',
        updates: [
          {
            type: 'settings',
            deviceId: 'dehum-001',
            asOf: '2026-03-24T00:00:01.000Z',
            settings: { humiditySetpoint: 48 },
          },
        ],
      },
    );
  });

  it('reads offline events and refresh requests and skips other devices', () => {
    const frame = parseSocketFrame(
      JSON.stringify([
        {
          _type: 'DeviceEvent',
          deviceId: 'dehum-001',
          type: 'offline',
          occurred: '2026-03-24T00:05:00.000Z',
        },
        {
          _type: 'DeviceEvent',
          deviceId: 'dehum-001',
          type: 'offline',
          occurred: '2026-03-24T00:05:00.000Z',
          rescinded: '2026-03-24T00:06:00.000Z',
        },
        { _type: 'RefreshEvent' },
        thermostatSettingsPayload(),
        { _type: 'ThermostatStatus', deviceId: 'stat-001', asOf: '2026-03-24T00:00:03.000Z' },
      ]),
    );
    assert.deepEqual(frame, {
      kind: 'updates',
      updates: [
        { type: 'offline', deviceId: 'dehum-001', occurred: '2026-03-24T00:05:00.000Z' },
        {
          type: 'offline',
          deviceId: 'dehum-001',
          occurred: '2026-03-24T00:05:00.000Z',
          rescinded: '2026-03-24T00:06:00.000Z',
        },
        { type: 'refresh' },
      ],
    });
  });
});

describe('parseDeviceInfo', () => {
  it('reads model and firmware', () => {
    assert.deepEqual(parseDeviceInfo(deviceStatusPayload()), {
      deviceId: 'dehum-001',
      model: 'E100W',
      firmwareRev: '1.2.3',
      hardwareRev: 'B',
    });
  });
});
