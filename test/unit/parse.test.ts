import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseDehumidifierSettings, parseDehumidifierStatus, parseDeviceInfo, parseHierarchy } from '../../src/aprilaire/parse.js';
import {
  deviceStatusPayload,
  externalSettingsPayload,
  hierarchyPayload,
  settingsPayload,
  statusPayload,
  thermostatSettingsPayload,
} from './fixtures.js';

describe('parseHierarchy', () => {
  it('flattens devices across locations and rooms', () => {
    assert.deepEqual(parseHierarchy(hierarchyPayload()).devices, [
      { deviceId: 'dehum-001', access: 'manage', locationId: 'location-001', locationName: 'Synthetic Home', roomName: 'Basement' },
      { deviceId: 'stat-001', access: 'manage', locationId: 'location-001', locationName: 'Synthetic Home', roomName: 'Basement' },
      { deviceId: 'dehum-002', access: 'view', locationId: 'location-002', locationName: 'Cabin', roomName: 'Crawlspace' },
    ]);
  });

  it('tolerates missing or malformed sections', () => {
    assert.deepEqual(parseHierarchy(undefined).devices, []);
    assert.deepEqual(parseHierarchy({ locations: 'nope' }).devices, []);
    assert.deepEqual(parseHierarchy({ locations: [{ rooms: [{ devices: [{ access: 'manage' }] }] }] }).devices, []);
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
    assert.deepEqual(parseDehumidifierSettings(externalSettingsPayload()), { asOf: '2026-03-24T00:00:01.000Z' });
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
    const status = parseDehumidifierStatus(statusPayload({
      humSensors: [{ uid: 1, status: 'notReporting' }, { uid: 2, reading: '55', status: 'reporting' }],
      filterService: { remaining: 10 },
    }));
    assert.deepEqual(status.humSensors, [{ uid: 2, reading: 55, isControlling: false, status: 'reporting' }]);
    assert.equal(status.filterService, undefined);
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
