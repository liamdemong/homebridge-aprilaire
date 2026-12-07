import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { AprilAireAuthError, AprilAireRequestError } from '../../src/aprilaire/errors.js';
import type { DehumidifierSettings, DehumidifierStatus } from '../../src/aprilaire/types.js';
import {
  AprilAireDehumidifierAccessory,
  type DehumidifierContext,
  SETPOINT_DEBOUNCE_MS,
} from '../../src/platformAccessory.js';
import { createAccessoryHost, createPlatformAccessory, FakeClient, hap } from './fakeHomebridge.js';

const { Characteristic, Service, HAPStatus, Perms } = hap;

const handlers: AprilAireDehumidifierAccessory[] = [];

afterEach(() => {
  for (const handler of handlers.splice(0)) {
    handler.dispose();
  }
  mock.timers.reset();
});

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function settings(overrides: Partial<DehumidifierSettings> = {}): DehumidifierSettings {
  return { asOf: '2026-03-24T00:00:01.000Z', mode: 'on', humiditySetpoint: 52, ...overrides };
}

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

function setUp(
  options: {
    access?: string;
    settings?: DehumidifierSettings;
    status?: DehumidifierStatus;
    staleAfterMs?: number;
  } = {},
) {
  const host = createAccessoryHost(options.staleAfterMs);
  const client = new FakeClient();
  const accessory = createPlatformAccessory('Basement Dehumidifier', 'dehum-001');
  const device: DehumidifierContext = {
    deviceId: 'dehum-001',
    locationId: 'location-001',
    displayName: 'Basement Dehumidifier',
    access: options.access ?? 'manage',
    model: 'E100W',
    firmwareRev: '1.2.3',
  };
  accessory.context.device = device;
  const handler = new AprilAireDehumidifierAccessory(host.platform, accessory, client, {
    settings: options.settings ?? settings(),
    status: options.status ?? status(),
  });
  handlers.push(handler);
  const service = accessory.getService(Service.HumidifierDehumidifier)!;
  return { ...host, client, accessory, handler, service };
}

describe('AprilAireDehumidifierAccessory', () => {
  it('exposes a dehumidifier with current state from the cloud', async () => {
    const { accessory, service } = setUp({ status: status({ isCompOn: true }) });

    assert.equal(
      await service.getCharacteristic(Characteristic.Active).handleGetRequest(),
      Characteristic.Active.ACTIVE,
    );
    assert.equal(
      await service
        .getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState)
        .handleGetRequest(),
      Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING,
    );
    assert.equal(
      await service
        .getCharacteristic(Characteristic.TargetHumidifierDehumidifierState)
        .handleGetRequest(),
      Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
    );
    assert.equal(
      await service.getCharacteristic(Characteristic.CurrentRelativeHumidity).handleGetRequest(),
      49,
    );

    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );
    assert.equal(await threshold.handleGetRequest(), 52);
    assert.equal(threshold.props.minValue, 40);
    assert.equal(threshold.props.maxValue, 80);

    const filter = accessory.getService(Service.FilterMaintenance)!;
    assert.equal(
      await filter.getCharacteristic(Characteristic.FilterChangeIndication).handleGetRequest(),
      Characteristic.FilterChangeIndication.FILTER_OK,
    );

    const info = accessory.getService(Service.AccessoryInformation)!;
    assert.equal(info.getCharacteristic(Characteristic.Model).value, 'E100W');
    assert.equal(info.getCharacteristic(Characteristic.SerialNumber).value, 'dehum-001');
  });

  it('turns the unit off and keeps the new state until the unit reports back', async () => {
    const { client, entries, handler, service } = setUp();
    const active = service.getCharacteristic(Characteristic.Active);

    await active.handleSetRequest(Characteristic.Active.INACTIVE);
    assert.deepEqual(client.writes, [['dehum-001', 'mode', 'off']]);
    assert.ok(
      entries.some(
        (e) =>
          e.level === 'info' && e.message.includes('HomeKit asked to turn the dehumidifier off'),
      ),
    );
    assert.equal(active.value, Characteristic.Active.INACTIVE);
    assert.equal(
      service.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState).value,
      Characteristic.CurrentHumidifierDehumidifierState.INACTIVE,
    );

    handler.applySnapshot({ settings: settings(), status: status() });
    assert.equal(active.value, Characteristic.Active.INACTIVE);

    handler.applySnapshot({
      settings: settings({ asOf: '2026-03-24T00:00:09.000Z', mode: 'off' }),
      status: status(),
    });
    assert.equal(active.value, Characteristic.Active.INACTIVE);
  });

  it('reverts and warns when the unit reports it did not apply a change', async () => {
    const { entries, handler, service } = setUp();
    const active = service.getCharacteristic(Characteristic.Active);

    await active.handleSetRequest(Characteristic.Active.INACTIVE);
    handler.applySnapshot({
      settings: settings({ asOf: '2026-03-24T00:00:09.000Z', mode: 'on' }),
      status: status(),
    });

    assert.equal(active.value, Characteristic.Active.ACTIVE);
    assert.ok(
      entries.some(
        (e) => e.level === 'warn' && e.message.includes('did not apply the mode change'),
      ),
    );
  });

  it('does not resend power when HomeKit asks for the current state', async () => {
    const { client, service } = setUp({ settings: settings({ mode: 'auto' }) });
    await service
      .getCharacteristic(Characteristic.Active)
      .handleSetRequest(Characteristic.Active.ACTIVE);
    assert.deepEqual(client.writes, []);
  });

  it('sets the humidity target once the slider rests', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, service } = setUp();
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );

    await threshold.handleSetRequest(45);
    assert.equal(threshold.value, 45);
    assert.deepEqual(client.writes, []);

    mock.timers.tick(SETPOINT_DEBOUNCE_MS);
    await flush();
    assert.deepEqual(client.writes, [['dehum-001', 'humiditySetpoint', 45]]);
    assert.equal(threshold.value, 45);
  });

  it('sends only the last humidity target while the slider moves', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, entries, service } = setUp();
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );

    for (const value of [50, 48, 46, 45]) {
      await threshold.handleSetRequest(value);
      mock.timers.tick(SETPOINT_DEBOUNCE_MS - 1);
    }
    assert.deepEqual(client.writes, []);
    mock.timers.tick(1);
    await flush();
    assert.deepEqual(client.writes, [['dehum-001', 'humiditySetpoint', 45]]);
    assert.equal(
      entries.filter((e) => e.message.includes('HomeKit asked to set the humidity target')).length,
      1,
    );
  });

  it('restores the reported value when a humidity target write fails', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, entries, service } = setUp();
    client.writeError = new AprilAireRequestError('HTTP 500', 500);
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );

    await threshold.handleSetRequest(45);
    mock.timers.tick(SETPOINT_DEBOUNCE_MS);
    await flush();
    assert.equal(threshold.value, 52);
    assert.ok(entries.some((e) => e.level === 'error' && e.message.includes('humiditySetpoint')));
  });

  it('restores the previous value and reports no response when a power write fails', async () => {
    const { client, entries, service } = setUp();
    client.writeError = new AprilAireRequestError('HTTP 500', 500);
    const active = service.getCharacteristic(Characteristic.Active);

    await assert.rejects(
      active.handleSetRequest(Characteristic.Active.INACTIVE),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    assert.equal(active.value, Characteristic.Active.ACTIVE);
    assert.ok(entries.some((e) => e.level === 'error'));
  });

  it('keeps a newer humidity target when an earlier write fails, and sends them in order', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, service } = setUp();
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );
    let release!: () => void;
    client.writeGate = new Promise((resolve) => (release = resolve));
    client.writeErrors = [new AprilAireRequestError('HTTP 500', 500)];

    await threshold.handleSetRequest(45);
    mock.timers.tick(SETPOINT_DEBOUNCE_MS);
    await flush();
    await threshold.handleSetRequest(47);
    mock.timers.tick(SETPOINT_DEBOUNCE_MS);
    await flush();
    assert.deepEqual(
      client.writes.map(([, , value]) => value),
      [45],
      'the second write waits for the first',
    );

    release();
    await flush();
    await flush();
    assert.deepEqual(
      client.writes.map(([, , value]) => value),
      [45, 47],
    );
    assert.equal(threshold.value, 47);
  });

  it('does not fall back to an earlier write that also failed', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, service } = setUp();
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );
    let release!: () => void;
    client.writeGate = new Promise((resolve) => (release = resolve));
    client.writeError = new AprilAireRequestError('HTTP 500', 500);

    await threshold.handleSetRequest(45);
    mock.timers.tick(SETPOINT_DEBOUNCE_MS);
    await flush();
    await threshold.handleSetRequest(47);
    mock.timers.tick(SETPOINT_DEBOUNCE_MS);
    release();
    await flush();
    await flush();
    assert.equal(threshold.value, 52);
  });

  it('hands sign-in failures during a write to the platform', async () => {
    const { authFailures, client, service } = setUp();
    client.writeError = new AprilAireAuthError('bad password');

    await assert.rejects(
      service
        .getCharacteristic(Characteristic.Active)
        .handleSetRequest(Characteristic.Active.INACTIVE),
    );
    assert.equal(authFailures.length, 1);
  });

  it('is read-only without manage access', async () => {
    const { client, service } = setUp({ access: 'view' });
    const active = service.getCharacteristic(Characteristic.Active);
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );

    assert.deepEqual(active.props.perms, [Perms.PAIRED_READ, Perms.NOTIFY]);
    assert.deepEqual(threshold.props.perms, [Perms.PAIRED_READ, Perms.NOTIFY]);
    await assert.rejects(
      active.handleSetRequest(Characteristic.Active.INACTIVE),
      (err) => err === HAPStatus.READ_ONLY_CHARACTERISTIC,
    );
    assert.deepEqual(client.writes, []);
  });

  it('hides the target and power control for externally controlled units', () => {
    const { accessory, service } = setUp({
      settings: settings({ mode: undefined, humiditySetpoint: undefined }),
      status: status({ filterService: undefined }),
    });

    assert.equal(
      service.testCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold),
      false,
    );
    assert.deepEqual(service.getCharacteristic(Characteristic.Active).props.perms, [
      Perms.PAIRED_READ,
      Perms.NOTIFY,
    ]);
    assert.equal(accessory.getService(Service.FilterMaintenance), undefined);
  });

  it('reports the filter change indicator', () => {
    const { accessory } = setUp({ status: status({ filterService: { needsService: true } }) });
    const filter = accessory.getService(Service.FilterMaintenance)!;
    assert.equal(
      filter.getCharacteristic(Characteristic.FilterChangeIndication).value,
      Characteristic.FilterChangeIndication.CHANGE_FILTER,
    );
  });

  it('polls the cloud and updates characteristics', async () => {
    const { client, handler, service } = setUp();
    client.status = status({
      humSensors: [{ uid: 1, reading: 61, isControlling: true, status: 'reporting' }],
      isCompOn: true,
    });

    await handler.poll();
    assert.equal(service.getCharacteristic(Characteristic.CurrentRelativeHumidity).value, 61);
    assert.equal(
      service.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState).value,
      Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING,
    );
  });

  it('logs a failed poll once and recovers', async () => {
    const { client, entries, handler } = setUp();
    client.settings.set('dehum-001', new AprilAireRequestError('fetch failed'));

    await handler.poll();
    await handler.poll();
    assert.equal(entries.filter((e) => e.level === 'warn').length, 1);

    client.settings.set('dehum-001', settings());
    await handler.poll();
    assert.ok(entries.some((e) => e.level === 'info' && e.message.includes('reconnected')));
  });

  it('applies push updates without touching fields they leave out', () => {
    const { entries, handler, service } = setUp();

    handler.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:09.000Z',
      status: { isCompOn: true },
    });
    assert.ok(
      entries.some(
        (e) =>
          e.level === 'debug' &&
          e.message.includes('the dehumidifier reported it is dehumidifying'),
      ),
    );
    assert.equal(
      service.getCharacteristic(Characteristic.CurrentHumidifierDehumidifierState).value,
      Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING,
    );
    assert.equal(service.getCharacteristic(Characteristic.CurrentRelativeHumidity).value, 49);

    handler.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:09.000Z',
      settings: { humiditySetpoint: 47 },
    });
    assert.equal(
      service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold).value,
      47,
    );
    assert.equal(
      service.getCharacteristic(Characteristic.Active).value,
      Characteristic.Active.ACTIVE,
    );
  });

  it('ignores a poll result older than a push update', () => {
    const { handler, service } = setUp();
    handler.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:09.000Z',
      settings: { humiditySetpoint: 47 },
    });

    handler.applySnapshot({ settings: settings(), status: status() });
    assert.equal(
      service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold).value,
      47,
    );
  });

  it('confirms a write from a push update and skips the confirmation polls', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, entries, handler, host, service } = setUp();
    host.live = true;
    const active = service.getCharacteristic(Characteristic.Active);

    await active.handleSetRequest(Characteristic.Active.INACTIVE);
    handler.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:09.000Z',
      settings: { humiditySetpoint: 52 },
    });
    assert.equal(
      active.value,
      Characteristic.Active.INACTIVE,
      'an update without the mode says nothing about the mode write',
    );

    handler.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:10.000Z',
      settings: { mode: 'off' },
    });
    mock.timers.tick(60_000);
    assert.equal(active.value, Characteristic.Active.INACTIVE);
    assert.deepEqual(client.reads, []);
    assert.ok(!entries.some((e) => e.level === 'warn'));
  });

  it('polls to confirm a write when no push update arrives', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, host, service } = setUp();
    host.live = true;

    await service
      .getCharacteristic(Characteristic.Active)
      .handleSetRequest(Characteristic.Active.INACTIVE);
    mock.timers.tick(30_000);
    assert.deepEqual(client.reads, []);
    mock.timers.tick(1_000);
    assert.deepEqual(client.reads, ['dehum-001']);
  });

  it('reports no response while AprilAire says the unit is offline', async () => {
    const { entries, handler, service } = setUp();
    const humidity = service.getCharacteristic(Characteristic.CurrentRelativeHumidity);

    handler.applyUpdate({
      type: 'offline',
      deviceId: 'dehum-001',
      occurred: '2026-03-24T00:05:00.000Z',
    });
    assert.equal(
      service.getCharacteristic(Characteristic.Active).statusCode,
      HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    await assert.rejects(
      humidity.handleGetRequest(),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    assert.ok(entries.some((e) => e.level === 'warn' && e.message.includes('offline')));

    handler.applyUpdate({
      type: 'offline',
      deviceId: 'dehum-001',
      occurred: '2026-03-24T00:05:00.000Z',
      rescinded: '2026-03-24T00:06:00.000Z',
    });
    assert.equal(service.getCharacteristic(Characteristic.Active).statusCode, HAPStatus.SUCCESS);
    assert.equal(await humidity.handleGetRequest(), 49);
  });

  it('treats newer data from the unit as back online', async () => {
    const { handler, service } = setUp();
    handler.applyUpdate({
      type: 'offline',
      deviceId: 'dehum-001',
      occurred: '2026-03-24T00:05:00.000Z',
    });

    handler.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:04:00.000Z',
      status: { isCompOn: false },
    });
    await assert.rejects(
      service.getCharacteristic(Characteristic.CurrentRelativeHumidity).handleGetRequest(),
    );

    handler.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:07:00.000Z',
      status: { isCompOn: false },
    });
    assert.equal(
      await service.getCharacteristic(Characteristic.CurrentRelativeHumidity).handleGetRequest(),
      49,
    );
  });

  it('stays responsive without updates while live updates are connected', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const { host, service } = setUp({ staleAfterMs: 60_000 });
    host.live = true;

    mock.timers.tick(60 * 60_000);
    assert.equal(
      await service.getCharacteristic(Characteristic.CurrentRelativeHumidity).handleGetRequest(),
      49,
    );
  });

  it('marks no response after repeated poll failures, then clears it when a read succeeds', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const { client, handler, service } = setUp({ staleAfterMs: 60_000 });
    const active = service.getCharacteristic(Characteristic.Active);
    client.settings.set('dehum-001', new AprilAireRequestError('fetch failed'));

    await handler.poll();
    assert.equal(active.statusCode, HAPStatus.SUCCESS);
    mock.timers.tick(60_001);
    await handler.poll();
    assert.equal(active.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE);

    client.settings.set('dehum-001', settings());
    await handler.poll();
    assert.equal(active.statusCode, HAPStatus.SUCCESS);
    assert.equal(active.value, Characteristic.Active.ACTIVE);
  });

  it('rejects a request to run as a humidifier', async () => {
    const { service } = setUp();
    const target = service.getCharacteristic(Characteristic.TargetHumidifierDehumidifierState);
    await assert.rejects(
      target.handleSetRequest(Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER),
      (err) => err === HAPStatus.INVALID_VALUE_IN_REQUEST,
    );
  });

  it('reports no response once the last successful poll is too old', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const { service } = setUp({ staleAfterMs: 60_000 });
    const humidity = service.getCharacteristic(Characteristic.CurrentRelativeHumidity);

    assert.equal(await humidity.handleGetRequest(), 49);
    mock.timers.tick(60_001);
    await assert.rejects(
      humidity.handleGetRequest(),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  });
});
