import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DehumidifierSettings, DehumidifierStatus } from '../../src/aprilaire/types.js';
import {
  activity,
  capabilities,
  clampSetpoint,
  currentHumidity,
  isActive,
  mergeSettings,
  mergeStatus,
  reconcileSettings,
  targetHumidity,
  type PendingWrites,
} from '../../src/dehumidifierState.js';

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
  it('allows full control for managed internal-control units', () => {
    assert.deepEqual(capabilities('manage', settings(), status()), {
      canSetPower: true,
      hasTarget: true,
      canSetTarget: true,
      hasFilter: true,
    });
  });

  it('is read-only without manage access', () => {
    const caps = capabilities('view', settings(), status());
    assert.equal(caps.canSetPower, false);
    assert.equal(caps.canSetTarget, false);
    assert.equal(caps.hasTarget, true);
  });

  it('hides controls the unit does not report', () => {
    assert.deepEqual(
      capabilities(
        'manage',
        settings({ mode: undefined, humiditySetpoint: undefined }),
        status({ filterService: undefined }),
      ),
      {
        canSetPower: false,
        hasTarget: false,
        canSetTarget: false,
        hasFilter: false,
      },
    );
  });
});

describe('reconcileSettings', () => {
  const baseAsOf = '2026-03-24T00:00:01.000Z';
  const now = 1_000_000;
  const pending: PendingWrites = { mode: { value: 'off', baseAsOf, deadline: now + 30_000 } };

  it('keeps the written value while the unit has not reported a newer snapshot', () => {
    const result = reconcileSettings(settings({ asOf: baseAsOf, mode: 'on' }), pending, now);
    assert.equal(result.settings.mode, 'off');
    assert.deepEqual(result.pending, pending);
    assert.deepEqual(result.unapplied, []);
  });

  it('confirms the write once the unit reports the new value', () => {
    const result = reconcileSettings(
      settings({ asOf: '2026-03-24T00:00:09.000Z', mode: 'off' }),
      pending,
      now,
    );
    assert.equal(result.settings.mode, 'off');
    assert.deepEqual(result.pending, {});
    assert.deepEqual(result.unapplied, []);
  });

  it('accepts the reported value when a newer snapshot disagrees', () => {
    const result = reconcileSettings(
      settings({ asOf: '2026-03-24T00:00:09.000Z', mode: 'on' }),
      pending,
      now,
    );
    assert.equal(result.settings.mode, 'on');
    assert.deepEqual(result.pending, {});
    assert.deepEqual(result.unapplied, ['mode']);
  });

  it('gives up on the write after the deadline', () => {
    const result = reconcileSettings(
      settings({ asOf: baseAsOf, mode: 'on' }),
      pending,
      now + 30_000,
    );
    assert.equal(result.settings.mode, 'on');
    assert.deepEqual(result.unapplied, ['mode']);
  });

  it('tracks each field independently', () => {
    const both: PendingWrites = {
      ...pending,
      humiditySetpoint: { value: 45, baseAsOf, deadline: now + 30_000 },
    };
    const result = reconcileSettings(
      settings({ asOf: baseAsOf, mode: 'off', humiditySetpoint: 52 }),
      both,
      now,
    );
    assert.equal(result.settings.mode, 'off');
    assert.equal(result.settings.humiditySetpoint, 45);
    assert.deepEqual(Object.keys(result.pending), ['humiditySetpoint']);
  });

  it('only lets a newer update refute fields it actually reports', () => {
    const incoming = settings({
      asOf: '2026-03-24T00:00:09.000Z',
      mode: 'on',
      humiditySetpoint: 48,
    });
    const result = reconcileSettings(incoming, pending, now, ['humiditySetpoint']);
    assert.equal(result.settings.mode, 'off');
    assert.equal(result.settings.humiditySetpoint, 48);
    assert.deepEqual(result.pending, pending);
    assert.deepEqual(result.unapplied, []);
  });
});

describe('merging push updates', () => {
  it('changes only the fields an update carries', () => {
    assert.deepEqual(
      mergeSettings(settings(), '2026-03-24T00:00:09.000Z', { humiditySetpoint: 48 }),
      {
        asOf: '2026-03-24T00:00:09.000Z',
        mode: 'on',
        humiditySetpoint: 48,
      },
    );
    assert.deepEqual(mergeStatus(status(), '2026-03-24T00:00:09.000Z', { isCompOn: true }), {
      ...status(),
      asOf: '2026-03-24T00:00:09.000Z',
      isCompOn: true,
    });
  });

  it('ignores updates older than the current state', () => {
    assert.equal(mergeSettings(settings(), '2026-03-24T00:00:00.000Z', { mode: 'off' }), undefined);
    assert.equal(mergeStatus(status(), '2026-03-24T00:00:00.000Z', { isCompOn: true }), undefined);
  });
});
