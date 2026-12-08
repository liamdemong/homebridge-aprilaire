import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DehumidifierSettings, DehumidifierStatus } from '../../src/aprilaire/types.js';
import {
  activity,
  capabilities,
  clampSetpoint,
  currentHumidity,
  isActive,
  reported,
  targetHumidity,
} from '../../src/dehumidifierState.js';
import type { ShownState } from '../../src/dehumidifierStore.js';

function status(overrides: Partial<DehumidifierStatus> = {}): DehumidifierStatus {
  return {
    asOf: '2026-03-24T00:00:03.000Z',
    equipmentStatus: 'inactive',
    isCompOn: false,
    isDehumFanOn: false,
    humSensors: [{ uid: 1, reading: 49, isControlling: true, status: 'reporting' }],
    filterService: { needsService: false, remaining: 100 },
    ...overrides,
  };
}

function settings(overrides: Partial<DehumidifierSettings> = {}): DehumidifierSettings {
  return { asOf: '2026-03-24T00:00:01.000Z', mode: 'on', humiditySetpoint: 52, ...overrides };
}

describe('activity mapping', () => {
  it('treats on and auto as active and off as inactive', () => {
    assert.equal(isActive(settings({ mode: 'on' }), status()), true);
    assert.equal(isActive(settings({ mode: 'auto' }), status()), true);
    assert.equal(isActive(settings({ mode: 'off' }), status({ isCompOn: true })), false);
  });

  it('reports dehumidifying only while the compressor runs', () => {
    assert.equal(activity(settings(), status({ isCompOn: true })), 'dehumidifying');
    assert.equal(activity(settings(), status({ isCompOn: false, isDehumFanOn: true })), 'idle');
    assert.equal(activity(settings({ mode: 'off' }), status({ isCompOn: true })), 'inactive');
  });

  it('falls back to equipment state when no mode is reported', () => {
    assert.equal(activity(settings({ mode: undefined }), status()), 'inactive');
    assert.equal(
      activity(settings({ mode: undefined }), status({ isCompOn: true })),
      'dehumidifying',
    );
  });
});

describe('humidity values', () => {
  it('prefers the controlling sensor, then a reporting sensor', () => {
    assert.equal(
      currentHumidity(
        status({
          humSensors: [
            { uid: 1, reading: 60, isControlling: false, status: 'reporting' },
            { uid: 2, reading: 47, isControlling: true, status: 'reporting' },
          ],
        }),
      ),
      47,
    );
    assert.equal(
      currentHumidity(
        status({
          humSensors: [
            { uid: 1, reading: 60, isControlling: false, status: 'notReporting' },
            { uid: 2, reading: 51, isControlling: false, status: 'reporting' },
          ],
        }),
      ),
      51,
    );
    assert.equal(currentHumidity(status({ humSensors: [] })), undefined);
  });

  it('clamps setpoints to the range the unit applies', () => {
    assert.equal(clampSetpoint(35), 40);
    assert.equal(clampSetpoint(55.4), 55);
    assert.equal(clampSetpoint(90), 80);
    assert.equal(targetHumidity(settings({ humiditySetpoint: 85 })), 80);
    assert.equal(targetHumidity(settings({ humiditySetpoint: undefined })), undefined);
  });
});

describe('capabilities', () => {
  const everything = { mode: true, target: true, filter: true };

  it('allows full control for managed internal-control units', () => {
    assert.deepEqual(capabilities('manage', everything), {
      canSetPower: true,
      hasTarget: true,
      canSetTarget: true,
      hasFilter: true,
    });
  });

  it('is read-only without manage access', () => {
    const caps = capabilities('view', everything);
    assert.equal(caps.canSetPower, false);
    assert.equal(caps.canSetTarget, false);
    assert.equal(caps.hasTarget, true);
  });

  it('hides controls the unit does not report', () => {
    assert.deepEqual(capabilities('manage', { mode: false, target: false, filter: false }), {
      canSetPower: false,
      hasTarget: false,
      canSetTarget: false,
      hasFilter: false,
    });
  });

  it('reads what the unit reports from the shown state', () => {
    const shown: ShownState = { activity: 'idle', hasMode: true, humidity: 49, target: 52 };
    assert.deepEqual(reported(shown), { mode: true, target: true, filter: false });
  });
});
