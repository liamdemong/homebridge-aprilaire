import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { AprilAireRequestError } from '../../src/aprilaire/errors.js';
import type { DehumidifierSettings, DehumidifierStatus } from '../../src/aprilaire/types.js';
import { DehumidifierStore, PENDING_WRITE_TIMEOUT_MS } from '../../src/dehumidifierStore.js';
import type { SettingsWrite } from '../../src/dehumidifierStore.js';

const T1 = '2026-03-24T00:00:01.000Z';
const T5 = '2026-03-24T00:00:05.000Z';
const T7 = '2026-03-24T00:00:07.000Z';
const T9 = '2026-03-24T00:00:09.000Z';
const T40 = '2026-03-24T00:00:40.000Z';

const stores: Array<DehumidifierStore> = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.dispose();
  }
  mock.timers.reset();
});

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

function flush() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface SentWrite {
  write: SettingsWrite;
  accept(): void;
  refuse(err?: Error): void;
}

/** A store whose writes reach a cloud the test answers by hand, one write at a time. */
function setUp() {
  const clock = { now: 1000 };
  const sent: Array<SentWrite> = [];
  const live = { value: false };
  let reads = 0;
  const store = new DehumidifierStore(
    { settings: settings(), status: status() },
    {
      send: (write) =>
        new Promise<void>((resolve, reject) => {
          sent.push({
            write,
            accept: resolve,
            refuse: (err = new AprilAireRequestError('HTTP 500', 500)) => reject(err),
          });
        }),
      requestRead: () => reads++,
      isLive: () => live.value,
      now: () => clock.now,
    },
  );
  stores.push(store);
  return { clock, live, sent, store, reads: () => reads };
}

/** A live update from the unit reporting only its humidity setpoint. */
function reportSetpoint(store: DehumidifierStore, asOf: string, humiditySetpoint: number) {
  return store.applyUpdate({
    type: 'settings',
    deviceId: 'dehum-001',
    asOf,
    settings: { humiditySetpoint },
  });
}

describe('DehumidifierStore', () => {
  it('shows a written value until a newer report confirms it', async () => {
    const { sent, store } = setUp();
    const accepted = store.write('humiditySetpoint', 45);
    assert.equal(store.shown.target, 45);
    sent[0].accept();
    await accepted;

    const stale = store.applySnapshot({ settings: settings(), status: status() });
    assert.deepEqual(stale.unapplied, []);
    assert.equal(store.shown.target, 45, 'a report as old as the write says nothing');

    const confirmed = store.applySnapshot({
      settings: settings({ asOf: T9, humiditySetpoint: 45 }),
      status: status(),
    });
    assert.deepEqual(confirmed.unapplied, []);
    assert.equal(store.shown.target, 45);
  });

  it('reports a write the unit did not apply and shows the reported value', () => {
    const { store } = setUp();
    void store.write('mode', 'off');
    assert.equal(store.shown.activity, 'inactive');

    const change = store.applySnapshot({ settings: settings({ asOf: T9 }), status: status() });
    assert.deepEqual(change.unapplied, ['mode']);
    assert.equal(store.shown.activity, 'idle');
  });

  it('lets a push update refute only the fields it carries', () => {
    const { store } = setUp();
    void store.write('mode', 'off');

    const change = store.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: T9,
      settings: { humiditySetpoint: 50 },
    });
    assert.deepEqual(change.unapplied, []);
    assert.equal(store.shown.activity, 'inactive');
    assert.equal(store.shown.target, 50);
  });

  it('gives up on a write once its deadline passes', () => {
    const { clock, store } = setUp();
    void store.write('mode', 'off');

    clock.now += PENDING_WRITE_TIMEOUT_MS;
    const change = store.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: T5,
      status: { isCompOn: true },
    });
    assert.deepEqual(change.unapplied, ['mode']);
    assert.equal(store.shown.activity, 'dehumidifying');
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
    assert.equal(store.shown.target, 47);
    assert.equal(store.shown.activity, 'dehumidifying');
  });

  describe('quick successive writes', () => {
    it('keeps showing the latest write while the unit reports one it replaced', () => {
      const { store } = setUp();
      void store.write('humiditySetpoint', 50);
      void store.write('humiditySetpoint', 55);
      void store.write('humiditySetpoint', 60);

      for (const [asOf, value] of [
        [T5, 50],
        [T9, 55],
      ] as const) {
        assert.deepEqual(reportSetpoint(store, asOf, value).unapplied, []);
        assert.equal(store.shown.target, 60);
      }
    });

    it('reports the latest write as unapplied if the unit stays at an earlier one', () => {
      const { clock, store } = setUp();
      void store.write('humiditySetpoint', 50);
      void store.write('humiditySetpoint', 55);
      reportSetpoint(store, T5, 50);

      clock.now += PENDING_WRITE_TIMEOUT_MS;
      const change = store.applySnapshot({
        settings: settings({ asOf: T5, humiditySetpoint: 50 }),
        status: status(),
      });
      assert.deepEqual(change.unapplied, ['humiditySetpoint']);
      assert.equal(store.shown.target, 50);
    });

    it('does not take an old report as confirming a change back to it', () => {
      const { store } = setUp();
      void store.write('humiditySetpoint', 45);
      void store.write('humiditySetpoint', 52);

      store.applyUpdate({ type: 'status', deviceId: 'dehum-001', asOf: T5, status: {} });
      assert.deepEqual(reportSetpoint(store, T5, 45).unapplied, []);
      assert.equal(store.shown.target, 52);
      assert.deepEqual(reportSetpoint(store, T9, 52).unapplied, []);
      assert.equal(store.shown.target, 52);
    });

    it('does not take a report of an earlier write with the same value as confirming the latest one', () => {
      const { clock, store } = setUp();
      void store.write('humiditySetpoint', 45);
      void store.write('humiditySetpoint', 50);
      void store.write('humiditySetpoint', 45);

      // The unit applies each write in turn; a report of 45 could be the first write or the last.
      for (const [asOf, value] of [
        [T5, 45],
        [T7, 50],
        [T9, 45],
      ] as const) {
        const change = reportSetpoint(store, asOf, value);
        assert.deepEqual(change.unapplied, []);
        assert.deepEqual(change.observed, {});
        assert.equal(store.shown.target, 45);
      }

      clock.now += PENDING_WRITE_TIMEOUT_MS;
      const change = store.applySnapshot({
        settings: settings({ asOf: T9, humiditySetpoint: 45 }),
        status: status(),
      });
      assert.deepEqual(change.unapplied, []);
      assert.equal(store.shown.target, 45);
      // Nothing is pending any more, so a later report is shown as is.
      reportSetpoint(store, T40, 47);
      assert.equal(store.shown.target, 47);
    });
  });

  describe('write', () => {
    it('sends writes to a field one at a time, in order', async () => {
      const { sent, store } = setUp();
      void store.write('humiditySetpoint', 45);
      void store.write('humiditySetpoint', 47);
      void store.write('mode', 'off');
      await flush();
      assert.deepEqual(
        sent.map((s) => s.write),
        [
          { field: 'humiditySetpoint', value: 45 },
          { field: 'mode', value: 'off' },
        ],
        'the second target waits for the first; another field does not',
      );

      sent[0].accept();
      await flush();
      assert.deepEqual(sent[2].write, { field: 'humiditySetpoint', value: 47 });
    });

    it('does not send a value the field already shows', async () => {
      const { sent, store } = setUp();
      await store.write('humiditySetpoint', 52);
      await store.write('mode', 'on');
      void store.write('humiditySetpoint', 45);
      await store.write('humiditySetpoint', 45);
      assert.deepEqual(
        sent.map((s) => s.write),
        [{ field: 'humiditySetpoint', value: 45 }],
      );
    });

    it('falls back to the reported value and rethrows when the cloud refuses', async () => {
      const { sent, store } = setUp();
      const write = store.write('humiditySetpoint', 45);
      const error = new AprilAireRequestError('HTTP 500', 500);
      sent[0].refuse(error);

      await assert.rejects(write, (err) => err === error);
      assert.equal(store.shown.target, 52);
    });

    it('keeps a newer write when an earlier one fails', async () => {
      const { sent, store } = setUp();
      const first = store.write('humiditySetpoint', 45);
      const second = store.write('humiditySetpoint', 47);

      sent[0].refuse();
      await assert.rejects(first);
      assert.equal(store.shown.target, 47);
      await flush();
      sent[1].accept();
      await second;
      assert.equal(store.shown.target, 47);
    });

    it('falls back to an earlier write the cloud accepted', async () => {
      const { sent, store } = setUp();
      const first = store.write('humiditySetpoint', 45);
      const second = store.write('humiditySetpoint', 47);
      sent[0].accept();
      await first;
      await flush();

      sent[1].refuse();
      await assert.rejects(second);
      assert.equal(store.shown.target, 45);
    });

    it('does not fall back to an earlier write that also failed', async () => {
      const { sent, store } = setUp();
      const first = store.write('humiditySetpoint', 45);
      const second = store.write('humiditySetpoint', 47);
      sent[0].refuse();
      await assert.rejects(first);
      await flush();

      sent[1].refuse();
      await assert.rejects(second);
      assert.equal(store.shown.target, 52);
    });

    it('does not fall back to a write a report already refuted', async () => {
      const { sent, store } = setUp();
      const first = store.write('humiditySetpoint', 45);
      sent[0].accept();
      await first;
      store.applySnapshot({ settings: settings({ asOf: T5 }), status: status() });
      assert.equal(store.shown.target, 52);

      const second = store.write('humiditySetpoint', 47);
      await flush();
      sent[1].refuse();
      await assert.rejects(second);
      assert.equal(store.shown.target, 52);
    });
  });

  describe('confirming reads', () => {
    it('without live updates, reads before an accepted write is due and again after', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const { reads, sent, store } = setUp();
      const write = store.write('mode', 'off');
      sent[0].accept();
      await write;

      mock.timers.tick(PENDING_WRITE_TIMEOUT_MS - 1);
      assert.equal(reads(), 1);
      mock.timers.tick(5000);
      assert.equal(reads(), 2);
    });

    it('only reads after the deadline with live updates, and not once a push update confirms', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const { live, reads, sent, store } = setUp();
      live.value = true;
      const write = store.write('mode', 'off');
      sent[0].accept();
      await write;

      mock.timers.tick(PENDING_WRITE_TIMEOUT_MS - 1);
      assert.equal(reads(), 0);
      store.applyUpdate({
        type: 'settings',
        deviceId: 'dehum-001',
        asOf: T9,
        settings: { humiditySetpoint: 52 },
      });
      mock.timers.tick(5000);
      assert.equal(reads(), 1, 'an update without the mode does not confirm the mode write');

      const again = store.write('mode', 'on');
      await flush();
      sent[1].accept();
      await again;
      store.applyUpdate({
        type: 'settings',
        deviceId: 'dehum-001',
        asOf: '2026-03-24T00:00:10.000Z',
        settings: { mode: 'on' },
      });
      mock.timers.tick(60_000);
      assert.equal(reads(), 1);
    });

    it('does not read for a write the cloud refused', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const { reads, sent, store } = setUp();
      const write = store.write('mode', 'off');
      sent[0].refuse();
      await assert.rejects(write);

      mock.timers.tick(60_000);
      assert.equal(reads(), 0);
    });

    it('stops reading once disposed', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const { reads, sent, store } = setUp();
      const write = store.write('mode', 'off');
      sent[0].accept();
      await write;

      store.dispose();
      mock.timers.tick(60_000);
      assert.equal(reads(), 0);
    });
  });

  it('reports only changes the unit made, not HomeKit writes', () => {
    const { store } = setUp();
    void store.write('humiditySetpoint', 45);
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
    assert.equal(store.lastUpdated, 1000);

    clock.now = 2000;
    void store.write('mode', 'off');
    store.applyUpdate({ type: 'offline', deviceId: 'dehum-001', occurred: T5 });
    assert.equal(store.lastUpdated, 1000);

    store.applySnapshot({ settings: settings(), status: status() });
    assert.equal(store.lastUpdated, 2000);
  });

  it('merges push updates into only the fields they carry', () => {
    const { store } = setUp();
    store.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: T5,
      status: { humSensors: [{ uid: 1, reading: 58, isControlling: true, status: 'reporting' }] },
    });
    assert.deepEqual(store.shown, {
      activity: 'idle',
      hasMode: true,
      humidity: 58,
      target: 52,
      filterNeedsService: false,
    });
  });
});
