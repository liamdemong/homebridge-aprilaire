import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DehumidifierSettings, DehumidifierStatus } from '../../src/aprilaire/types.js';
import { PENDING_WRITE_TIMEOUT_MS } from '../../src/dehumidifierState.js';
import { DehumidifierStore } from '../../src/dehumidifierStore.js';

const T1 = '2026-03-24T00:00:01.000Z';
const T5 = '2026-03-24T00:00:05.000Z';
const T9 = '2026-03-24T00:00:09.000Z';

function settings(overrides: Partial<DehumidifierSettings> = {}): DehumidifierSettings {
  return { asOf: T1, mode: 'on', humiditySetpoint: 52, ...overrides };
}

function status(overrides: Partial<DehumidifierStatus> = {}): DehumidifierStatus {
  return {
    asOf: T1,
    equipmentStatus: 'inactive',
    isCompOn: false,
    isDehumFanOn: false,
    humSensors: [{ uid: 1, reading: 49, isControlling: true, status: 'reporting' }],
    filterService: { needsService: false, remaining: 100 },
    ...overrides,
  };
}

function setUp() {
  const clock = { now: 1_000 };
  const store = new DehumidifierStore({ settings: settings(), status: status() }, () => clock.now);
  return { clock, store };
}

describe('DehumidifierStore', () => {
  it('shows a written value until a newer report confirms it', () => {
    const { store } = setUp();
    store.beginWrite('humiditySetpoint', 45);
    assert.equal(store.settings.humiditySetpoint, 45);
    assert.ok(store.hasPendingWrites());

    const stale = store.applySnapshot({ settings: settings(), status: status() });
    assert.deepEqual(stale.unapplied, []);
    assert.equal(store.settings.humiditySetpoint, 45, 'a report as old as the write says nothing');

    const confirmed = store.applySnapshot({
      settings: settings({ asOf: T9, humiditySetpoint: 45 }),
      status: status(),
    });
    assert.deepEqual(confirmed.unapplied, []);
    assert.equal(store.settings.humiditySetpoint, 45);
    assert.ok(!store.hasPendingWrites());
  });

  it('reports a write the unit did not apply and shows the reported value', () => {
    const { store } = setUp();
    store.beginWrite('mode', 'off');

    const change = store.applySnapshot({ settings: settings({ asOf: T9 }), status: status() });
    assert.deepEqual(change.unapplied, ['mode']);
    assert.equal(store.settings.mode, 'on');
  });

  it('lets a push update refute only the fields it carries', () => {
    const { store } = setUp();
    store.beginWrite('mode', 'off');

    const change = store.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: T9,
      settings: { humiditySetpoint: 50 },
    });
    assert.deepEqual(change.unapplied, []);
    assert.equal(store.settings.mode, 'off');
    assert.equal(store.settings.humiditySetpoint, 50);
  });

  it('gives up on a write once its deadline passes', () => {
    const { clock, store } = setUp();
    store.beginWrite('mode', 'off');

    clock.now += PENDING_WRITE_TIMEOUT_MS;
    const change = store.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: T5,
      status: { isCompOn: true },
    });
    assert.deepEqual(change.unapplied, ['mode']);
    assert.equal(store.settings.mode, 'on');
  });

  it('ignores the parts of a read that are older than a push update', () => {
    const { store } = setUp();
    store.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: T9,
      settings: { humiditySetpoint: 47 },
    });

    store.applySnapshot({
      settings: settings({ asOf: T5 }),
      status: status({ asOf: T5, isCompOn: true }),
    });
    assert.equal(store.settings.humiditySetpoint, 47);
    assert.equal(store.status.isCompOn, true);
  });

  describe('failWrite', () => {
    it('falls back to the reported value', () => {
      const { store } = setUp();
      const write = store.beginWrite('humiditySetpoint', 45);
      assert.equal(store.failWrite('humiditySetpoint', write), true);
      assert.equal(store.settings.humiditySetpoint, 52);
      assert.ok(!store.hasPendingWrites());
    });

    it('leaves a newer write in place', () => {
      const { store } = setUp();
      const first = store.beginWrite('humiditySetpoint', 45);
      store.beginWrite('humiditySetpoint', 47);
      assert.equal(store.failWrite('humiditySetpoint', first), false);
      assert.equal(store.settings.humiditySetpoint, 47);
    });

    it('falls back to an earlier write the cloud accepted', () => {
      const { store } = setUp();
      const first = store.beginWrite('humiditySetpoint', 45);
      store.acceptWrite(first);
      const second = store.beginWrite('humiditySetpoint', 47);
      store.failWrite('humiditySetpoint', second);
      assert.equal(store.settings.humiditySetpoint, 45);
      assert.ok(store.hasPendingWrites());
    });

    it('skips earlier writes that were never sent or that failed', () => {
      const { store } = setUp();
      const accepted = store.beginWrite('humiditySetpoint', 44);
      store.acceptWrite(accepted);
      store.beginWrite('humiditySetpoint', 45);
      const failed = store.beginWrite('humiditySetpoint', 46);
      const last = store.beginWrite('humiditySetpoint', 47);
      store.failWrite('humiditySetpoint', failed);
      store.failWrite('humiditySetpoint', last);
      assert.equal(store.settings.humiditySetpoint, 44);
    });

    it('does not fall back to a write a report already refuted', () => {
      const { store } = setUp();
      const first = store.beginWrite('humiditySetpoint', 45);
      store.acceptWrite(first);
      store.applySnapshot({ settings: settings({ asOf: T5 }), status: status() });
      assert.equal(store.settings.humiditySetpoint, 52);

      const second = store.beginWrite('humiditySetpoint', 47);
      store.failWrite('humiditySetpoint', second);
      assert.equal(store.settings.humiditySetpoint, 52);
    });
  });

  it('reports only changes the unit made, not HomeKit writes', () => {
    const { store } = setUp();
    store.beginWrite('humiditySetpoint', 45);
    assert.deepEqual(store.applySnapshot({ settings: settings(), status: status() }).observed, {});

    const change = store.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: T5,
      status: {
        isCompOn: true,
        humSensors: [{ uid: 1, reading: 60, isControlling: true, status: 'reporting' }],
        filterService: { needsService: true },
      },
    });
    assert.deepEqual(change.observed, {
      activity: 'dehumidifying',
      humidity: 60,
      filterNeedsService: true,
    });
  });

  it('tracks connectivity from offline events and newer data', () => {
    const { store } = setUp();
    const offline = store.applyUpdate({
      type: 'offline',
      deviceId: 'dehum-001',
      occurred: T5,
    });
    assert.equal(offline.connectivity, 'offline');
    assert.equal(store.offline, true);
    assert.equal(
      store.applyUpdate({ type: 'offline', deviceId: 'dehum-001', occurred: T5 }).connectivity,
      undefined,
    );

    const older = store.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: T1,
      status: { isCompOn: false },
    });
    assert.equal(older.connectivity, undefined);
    assert.equal(store.offline, true);

    const newer = store.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: T9,
      status: { isCompOn: false },
    });
    assert.equal(newer.connectivity, 'online');
    assert.equal(store.offline, false);
  });

  it('ignores an offline event older than the last connectivity change', () => {
    const { store } = setUp();
    store.applyUpdate({ type: 'offline', deviceId: 'dehum-001', occurred: T5, rescinded: T9 });
    const late = store.applyUpdate({ type: 'offline', deviceId: 'dehum-001', occurred: T5 });
    assert.equal(late.connectivity, undefined);
    assert.equal(store.offline, false);
  });

  it('counts reads and push updates as fresh data, but not writes or offline events', () => {
    const { clock, store } = setUp();
    assert.equal(store.lastUpdated, 1_000);

    clock.now = 2_000;
    store.beginWrite('mode', 'off');
    store.applyUpdate({ type: 'offline', deviceId: 'dehum-001', occurred: T5 });
    assert.equal(store.lastUpdated, 1_000);

    store.applySnapshot({ settings: settings(), status: status() });
    assert.equal(store.lastUpdated, 2_000);
  });
});
