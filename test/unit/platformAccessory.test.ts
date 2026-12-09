import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { AprilAireRateLimitError, AprilAireRequestError } from '../../src/aprilaire/errors.js';
import type {
  DehumidifierSettings,
  DehumidifierStatus,
  DeviceRef,
} from '../../src/aprilaire/types.js';
import { PENDING_WRITE_TIMEOUT_MS } from '../../src/dehumidifierStore.js';
import { AprilAireDehumidifierAccessory } from '../../src/platformAccessory.js';
import { createAccessoryHost, createPlatformAccessory, FakeClient, hap } from './fakeHomebridge.js';

const { Characteristic, Service, HAPStatus, Perms } = hap;

const handlers: Array<AprilAireDehumidifierAccessory> = [];

afterEach(() => {
  for (const handler of handlers.splice(0)) {
    handler.dispose();
  }
  mock.timers.reset();
});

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

function device(access = 'manage'): DeviceRef {
  return {
    deviceId: 'dehum-001',
    access,
    locationId: 'location-001',
    locationName: 'Synthetic Home',
    roomName: 'Basement',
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
  const handler = new AprilAireDehumidifierAccessory(
    host.platform,
    accessory,
    client,
    device(options.access),
    {
      settings: options.settings ?? settings(),
      status: options.status ?? status(),
      info: { deviceId: 'dehum-001', model: 'E100W', firmwareRev: '1.2.3', hardwareRev: 'B' },
    },
  );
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

  it('ignores cached names that are not text', () => {
    const host = createAccessoryHost();
    const accessory = createPlatformAccessory('Basement Dehumidifier', 'dehum-001');
    accessory.context.device = { displayName: 42, model: { name: 'E100W' }, firmwareRev: null };
    handlers.push(
      new AprilAireDehumidifierAccessory(host.platform, accessory, new FakeClient(), device(), {
        settings: settings(),
        status: status(),
      }),
    );

    assert.equal(accessory.context.device.displayName, 'Basement Dehumidifier');
    assert.equal(accessory.context.device.model, '');
    assert.equal(accessory.context.device.firmwareRev, '');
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

  it('sets the humidity target', async () => {
    const { client, entries, service } = setUp();
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );

    await threshold.handleSetRequest(45);
    assert.deepEqual(client.writes, [['dehum-001', 'humiditySetpoint', 45]]);
    assert.equal(threshold.value, 45);
    assert.ok(
      entries.some(
        (e) => e.level === 'info' && e.message.includes('HomeKit asked to set the humidity target'),
      ),
    );
  });

  it('sends a humidity target even when HomeKit already shows it, if the unit stores something else', async () => {
    const { client, service } = setUp({ settings: settings({ humiditySetpoint: 35 }) });
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );
    assert.equal(threshold.value, 40, 'HomeKit cannot show 35');

    await threshold.handleSetRequest(40);
    assert.deepEqual(client.writes, [['dehum-001', 'humiditySetpoint', 40]]);
  });

  it('does not resend a humidity target the unit already has', async () => {
    const { client, service } = setUp();
    await service
      .getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold)
      .handleSetRequest(52);
    assert.deepEqual(client.writes, []);
  });

  it('fails a write refused during a rate limit without logging another error', async () => {
    const { client, entries, service } = setUp();
    client.rateLimit = new AprilAireRateLimitError('AprilAire is still rate limiting', 30_000);
    const active = service.getCharacteristic(Characteristic.Active);

    await assert.rejects(
      active.handleSetRequest(Characteristic.Active.INACTIVE),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    assert.equal(active.value, Characteristic.Active.ACTIVE);
    assert.ok(!entries.some((e) => e.level === 'error' || e.level === 'warn'));
  });

  it('restores the previous value and reports no response when a humidity target write fails', async () => {
    const { client, entries, service } = setUp();
    client.writeError = new AprilAireRequestError('HTTP 500', 500);
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );

    await assert.rejects(
      threshold.handleSetRequest(45),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    assert.equal(threshold.value, 52);
    assert.ok(entries.some((e) => e.level === 'error'));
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

  it('becomes writable when its access changes to manage', async () => {
    const { client, handler, service } = setUp({ access: 'view' });
    const active = service.getCharacteristic(Characteristic.Active);

    assert.equal(handler.updateDevice(device('view')), false);
    assert.equal(handler.updateDevice(device('manage')), true);
    assert.ok(active.props.perms.includes(Perms.PAIRED_WRITE));
    await active.handleSetRequest(Characteristic.Active.INACTIVE);
    assert.deepEqual(client.writes, [['dehum-001', 'mode', 'off']]);
  });

  it('adds the humidity target and power control once the unit starts reporting them', async () => {
    const { client, handler, service } = setUp({
      settings: settings({ mode: undefined, humiditySetpoint: undefined }),
    });
    assert.equal(
      service.testCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold),
      false,
    );

    handler.applyUpdate({
      type: 'settings',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:09.000Z',
      settings: { mode: 'on', humiditySetpoint: 50 },
    });
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );
    assert.equal(threshold.value, 50);
    await threshold.handleSetRequest(45);
    await service
      .getCharacteristic(Characteristic.Active)
      .handleSetRequest(Characteristic.Active.INACTIVE);
    assert.deepEqual(client.writes, [
      ['dehum-001', 'humiditySetpoint', 45],
      ['dehum-001', 'mode', 'off'],
    ]);
  });

  it('keeps its controls when a read leaves them out', async () => {
    const { accessory, client, handler, service } = setUp();
    const filter = accessory.getService(Service.FilterMaintenance)!;

    handler.applySnapshot({
      settings: settings({
        asOf: '2026-03-24T00:00:09.000Z',
        mode: undefined,
        humiditySetpoint: undefined,
      }),
      status: status({ asOf: '2026-03-24T00:00:09.000Z', filterService: undefined }),
    });
    assert.equal(accessory.getService(Service.FilterMaintenance), filter);
    assert.equal(
      filter.getCharacteristic(Characteristic.FilterChangeIndication).value,
      Characteristic.FilterChangeIndication.FILTER_OK,
    );
    const threshold = service.getCharacteristic(
      Characteristic.RelativeHumidityDehumidifierThreshold,
    );
    assert.ok(service.testCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold));
    assert.ok(threshold.props.perms.includes(Perms.PAIRED_WRITE));
    await threshold.handleSetRequest(45);
    assert.deepEqual(client.writes, [['dehum-001', 'humiditySetpoint', 45]]);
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
    const { handler, service } = setUp();

    handler.applyUpdate({
      type: 'status',
      deviceId: 'dehum-001',
      asOf: '2026-03-24T00:00:09.000Z',
      status: { isCompOn: true },
    });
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

  it('reads the cloud to confirm a write once its deadline passes without a push update', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, freshness, service } = setUp();
    freshness.setLive(true);
    const active = service.getCharacteristic(Characteristic.Active);
    client.settings.set('dehum-001', settings({ asOf: '2026-03-24T00:00:09.000Z', mode: 'off' }));

    await active.handleSetRequest(Characteristic.Active.INACTIVE);
    mock.timers.tick(PENDING_WRITE_TIMEOUT_MS - 1);
    assert.deepEqual(client.reads, [], 'live updates get until the deadline to confirm it');
    mock.timers.tick(5000);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(client.reads, ['dehum-001']);
    assert.equal(active.value, Characteristic.Active.INACTIVE);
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
    const { freshness, service } = setUp({ staleAfterMs: 60_000 });
    freshness.setLive(true);

    mock.timers.tick(60 * 60_000);
    assert.equal(
      await service.getCharacteristic(Characteristic.CurrentRelativeHumidity).handleGetRequest(),
      49,
    );
  });

  it('marks no response once polls have failed for longer than the stale period, then clears it when one succeeds', async () => {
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
