import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import type { PlatformAccessory } from 'homebridge';

import {
  AprilAireAuthError,
  AprilAireRateLimitError,
  AprilAireRequestError,
} from '../../src/aprilaire/errors.js';
import { AprilAirePlatform } from '../../src/platform.js';
import type { AprilAireConfig } from '../../src/platform.js';
import {
  createApi,
  createLog,
  createPlatformAccessory,
  FakeClient,
  FakeLiveUpdates,
  hap,
} from './fakeHomebridge.js';

const { Characteristic, Service, Perms, HAPStatus } = hap;

const platforms: Array<AprilAirePlatform> = [];

afterEach(() => {
  for (const platform of platforms.splice(0)) {
    platform.stop();
  }
  mock.timers.reset();
});

const config: AprilAireConfig = {
  platform: 'AprilAire',
  name: 'AprilAire',
  username: 'you@example.com',
  password: 'secret',
};

function setUp(client = new FakeClient(), platformConfig: AprilAireConfig = config) {
  const { log, entries } = createLog();
  const { api, registered, unregistered } = createApi();
  const sockets: Array<FakeLiveUpdates> = [];
  const platform = new AprilAirePlatform(
    log,
    platformConfig,
    api,
    (_log, _credentials, onAuthRejected) => {
      client.onAuthRejected = onAuthRejected;
      return {
        client,
        openLiveUpdates: (locationId, locationName, listener) => {
          const socket = new FakeLiveUpdates(locationId, locationName, listener);
          sockets.push(socket);
          return socket;
        },
      };
    },
  );
  platforms.push(platform);
  return { client, entries, platform, registered, unregistered, sockets };
}

function characteristic(accessory: PlatformAccessory, type: typeof Characteristic.Name) {
  return accessory.getService(Service.HumidifierDehumidifier)!.getCharacteristic(type);
}

function info(accessory: PlatformAccessory, type: typeof Characteristic.Model) {
  return accessory.getService(Service.AccessoryInformation)!.getCharacteristic(type).value;
}

/** Lets awaited fake reads finish after a mocked timer fires. */
function settle() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe('AprilAirePlatform', () => {
  it('registers each dehumidifier and skips other devices', async () => {
    const { platform, registered } = setUp();
    await platform.discoverDevices();

    assert.deepEqual(
      registered.map((a) => a.displayName),
      ['Basement Dehumidifier', 'Crawlspace Dehumidifier'],
    );
    assert.deepEqual(
      registered.map((a) => info(a, Characteristic.SerialNumber)),
      ['dehum-001', 'dehum-002'],
    );

    const shared = registered[1].getService(Service.HumidifierDehumidifier)!;
    assert.deepEqual(shared.getCharacteristic(Characteristic.Active).props.perms, [
      Perms.PAIRED_READ,
      Perms.NOTIFY,
    ]);
  });

  it('restores cached accessories and removes ones still missing five minutes later', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const { platform, registered, unregistered } = setUp();
    const cached = createPlatformAccessory('Old Name', 'dehum-001');
    cached.context.device = { deviceId: 'dehum-001', displayName: 'Old Name' };
    const gone = createPlatformAccessory('Gone Dehumidifier', 'dehum-gone');
    gone.context.device = { deviceId: 'dehum-gone', displayName: 'Gone Dehumidifier' };
    platform.configureAccessory(cached);
    platform.configureAccessory(gone);

    await platform.discoverDevices();

    assert.deepEqual(
      registered.map((a) => a.displayName),
      ['Crawlspace Dehumidifier'],
    );
    assert.equal(unregistered.length, 0, 'one read is not enough to remove an accessory');
    assert.equal(characteristic(cached, Characteristic.Name).value, 'Old Name');
    assert.equal(info(cached, Characteristic.Model), 'E100W');

    mock.timers.tick(5 * 60_000 - 1);
    await settle();
    assert.equal(unregistered.length, 0);
    mock.timers.tick(1);
    await settle();
    assert.deepEqual(
      unregistered.map((a) => a.displayName),
      ['Gone Dehumidifier'],
    );
  });

  it('keeps accessories when the account briefly comes back empty', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const client = new FakeClient();
    const { platform, unregistered } = setUp(client);
    await platform.discoverDevices();

    const devices = client.hierarchy.devices;
    client.hierarchy = { devices: [] };
    mock.timers.tick(10_000);
    await platform.discoverDevices();
    assert.deepEqual(unregistered, []);

    client.hierarchy = { devices };
    mock.timers.tick(5 * 60_000);
    await settle();
    assert.deepEqual(unregistered, []);
    assert.equal(platform.accessories.size, 2);
  });

  it('never removes accessories while the device list stays empty', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const client = new FakeClient();
    const { entries, platform, unregistered } = setUp(client);
    await platform.discoverDevices();

    // An unrecognized response parses as an empty list, so it must not read as an emptied account.
    client.hierarchy = { devices: [] };
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(5 * 60_000);
      await platform.discoverDevices();
    }
    assert.deepEqual(unregistered, []);
    assert.equal(platform.accessories.size, 2);
    assert.ok(entries.some((e) => e.level === 'warn' && e.message.includes('listed no devices')));
  });

  it('warns about a cached accessory that no longer reads as a dehumidifier and holds removals', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const client = new FakeClient();
    client.settings.set('dehum-002', undefined);
    const { entries, platform, unregistered } = setUp(client);
    const cached = createPlatformAccessory('Crawlspace Dehumidifier', 'dehum-002');
    cached.context.device = { deviceId: 'dehum-002', displayName: 'Crawlspace Dehumidifier' };
    const gone = createPlatformAccessory('Gone Dehumidifier', 'dehum-gone');
    gone.context.device = { deviceId: 'dehum-gone', displayName: 'Gone Dehumidifier' };
    platform.configureAccessory(cached);
    platform.configureAccessory(gone);

    await platform.discoverDevices();
    assert.ok(
      entries.some(
        (e) =>
          e.level === 'warn' && e.message.includes('dehum-002') && e.message.includes('settings'),
      ),
    );

    // While a listed device cannot be read, the device list is not trusted to remove others.
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(5 * 60_000);
      await settle();
    }
    assert.equal(unregistered.length, 0);

    client.settings.set('dehum-002', client.settings.get('dehum-001'));
    mock.timers.tick(5 * 60_000);
    await settle();
    assert.equal(unregistered.length, 0);
    mock.timers.tick(5 * 60_000);
    await settle();
    assert.deepEqual(
      unregistered.map((a) => a.displayName),
      ['Gone Dehumidifier'],
    );
  });

  it('keeps a cached accessory that reads as not a dehumidifier once', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const client = new FakeClient();
    client.settings.set('dehum-002', undefined);
    const { platform, unregistered } = setUp(client);
    const cached = createPlatformAccessory('Crawlspace Dehumidifier', 'dehum-002');
    cached.context.device = { deviceId: 'dehum-002', displayName: 'Crawlspace Dehumidifier' };
    platform.configureAccessory(cached);

    await platform.discoverDevices();
    assert.deepEqual(unregistered, []);

    client.settings.set('dehum-002', client.settings.get('dehum-001'));
    mock.timers.tick(5 * 60_000);
    await settle();
    assert.deepEqual(unregistered, []);
    assert.equal(
      await cached
        .getService(Service.HumidifierDehumidifier)!
        .getCharacteristic(Characteristic.Active)
        .handleGetRequest(),
      Characteristic.Active.ACTIVE,
    );
  });

  it('never removes a listed device, and keeps reading it until it answers', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const client = new FakeClient();
    client.settings.set('dehum-002', undefined);
    const { platform, unregistered } = setUp(client);
    const cached = createPlatformAccessory('Crawlspace Dehumidifier', 'dehum-002');
    cached.context.device = { deviceId: 'dehum-002', displayName: 'Crawlspace Dehumidifier' };
    platform.configureAccessory(cached);

    await platform.discoverDevices();
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(5 * 60_000);
      await settle();
    }
    assert.deepEqual(unregistered, []);

    client.settings.set('dehum-002', client.settings.get('dehum-001'));
    mock.timers.tick(5 * 60_000);
    await settle();
    assert.equal(
      await cached
        .getService(Service.HumidifierDehumidifier)!
        .getCharacteristic(Characteristic.Active)
        .handleGetRequest(),
      Characteristic.Active.ACTIVE,
    );
  });

  it('answers no response for cached accessories until the cloud has been read', async () => {
    const client = new FakeClient();
    client.hierarchyError = new AprilAireRequestError('fetch failed');
    const { platform } = setUp(client);
    const cached = createPlatformAccessory('Basement Dehumidifier', 'dehum-001');
    cached.context.device = { deviceId: 'dehum-001', displayName: 'Basement Dehumidifier' };
    const service = cached.addService(Service.HumidifierDehumidifier);
    const active = service.getCharacteristic(Characteristic.Active);
    active.updateValue(Characteristic.Active.ACTIVE);

    platform.configureAccessory(cached);
    await platform.discoverDevices();

    assert.equal(active.statusCode, HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await assert.rejects(
      active.handleGetRequest(),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    await assert.rejects(
      active.handleSetRequest(Characteristic.Active.INACTIVE),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    assert.deepEqual(client.writes, []);

    client.hierarchyError = undefined;
    await platform.discoverDevices();
    assert.equal(active.statusCode, HAPStatus.SUCCESS);
    await active.handleSetRequest(Characteristic.Active.INACTIVE);
    assert.deepEqual(client.writes, [['dehum-001', 'mode', 'off']]);
  });

  it('does not read devices it already handles again', async () => {
    const { client, platform } = setUp();
    await platform.discoverDevices();
    assert.deepEqual(client.settingsReads, ['dehum-001', 'stat-001', 'dehum-002']);
    client.settingsReads = [];
    client.infoReads = [];
    client.reads = [];

    await platform.discoverDevices();
    assert.deepEqual(client.settingsReads, []);
    assert.deepEqual(client.infoReads, []);
    assert.deepEqual(client.reads, []);
  });

  it('updates the accessory in place when its access changes, without reading it again', async () => {
    const { client, platform, registered } = setUp();
    await platform.discoverDevices();
    const active = registered[1]
      .getService(Service.HumidifierDehumidifier)!
      .getCharacteristic(Characteristic.Active);
    assert.ok(!active.props.perms.includes(Perms.PAIRED_WRITE));

    client.hierarchy = {
      devices: client.hierarchy.devices.map((device) =>
        device.deviceId === 'dehum-002' ? { ...device, access: 'manage' } : device,
      ),
    };
    client.settingsReads = [];
    await platform.discoverDevices();

    assert.ok(active.props.perms.includes(Perms.PAIRED_WRITE));
    await active.handleSetRequest(Characteristic.Active.ACTIVE);
    assert.deepEqual(client.writes, [['dehum-002', 'mode', 'on']]);
    assert.equal(registered.length, 2);
    assert.deepEqual(client.settingsReads, []);
  });

  it('follows a device to its new location for live updates', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
    const { client, platform, registered, sockets } = setUp();
    await platform.discoverDevices();
    client.hierarchy = {
      devices: client.hierarchy.devices.map((device) =>
        device.deviceId === 'dehum-001'
          ? { ...device, locationId: 'location-002', locationName: 'Cabin' }
          : device,
      ),
    };

    await platform.discoverDevices();
    assert.deepEqual(
      sockets.filter((s) => !s.stopped).map((s) => s.locationId),
      ['location-002'],
      'the old location no longer has a dehumidifier',
    );

    sockets[1].setLive(true);
    client.reads = [];
    mock.timers.tick(2 * 60_000);
    await settle();
    assert.deepEqual(client.reads, [], "the new location's live updates keep it current");

    mock.timers.tick(60 * 60_000);
    assert.equal(
      await characteristic(
        registered[0],
        Characteristic.CurrentRelativeHumidity,
      ).handleGetRequest(),
      49,
      'a quiet unit stays responsive while its new location is live',
    );
  });

  it('reads the device list again when asked during a discovery', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const client = new FakeClient();
    let release!: () => void;
    client.hierarchyGate = new Promise((resolve) => {
      release = resolve;
    });
    const { platform } = setUp(client);

    const first = platform.discoverDevices();
    await platform.discoverDevices();
    release();
    await first;
    client.hierarchyGate = undefined;
    assert.equal(client.hierarchyReads, 1);

    mock.timers.tick(5000);
    await settle();
    assert.equal(client.hierarchyReads, 2);
  });

  it('does not add accessories after being stopped during a discovery', async () => {
    const client = new FakeClient();
    let release!: () => void;
    client.hierarchyGate = new Promise((resolve) => {
      release = resolve;
    });
    const { platform, registered, sockets } = setUp(client);

    const discovery = platform.discoverDevices();
    platform.stop();
    release();
    await discovery;

    assert.deepEqual(registered, []);
    assert.deepEqual(sockets, []);
  });

  it('backs off retries while AprilAire is unreachable and warns once', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const client = new FakeClient();
    client.hierarchyError = new AprilAireRequestError('fetch failed');
    const { entries, platform } = setUp(client);

    await platform.discoverDevices();
    mock.timers.tick(60_000);
    await settle();
    assert.equal(client.hierarchyReads, 2);

    mock.timers.tick(119_999);
    await settle();
    assert.equal(client.hierarchyReads, 2);
    mock.timers.tick(1);
    await settle();
    assert.equal(client.hierarchyReads, 3);
    assert.equal(entries.filter((e) => e.level === 'warn').length, 1);
  });

  it('waits out a rate limit before reading the device list again', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const client = new FakeClient();
    client.rateLimit = new AprilAireRateLimitError('rate limited', 30_000);
    const { platform } = setUp(client);

    await platform.discoverDevices();
    client.rateLimit = undefined;
    mock.timers.tick(29_999);
    await settle();
    assert.equal(client.hierarchyReads, 0, 'no retry before the cooldown ends');
    mock.timers.tick(1);
    await settle();
    assert.equal(client.hierarchyReads, 1);
  });

  it('keeps cached accessories when a device cannot be read', async () => {
    const client = new FakeClient();
    client.settings.set('dehum-002', new AprilAireRequestError('HTTP 503', 503));
    const { platform, unregistered, entries } = setUp(client);
    const cached = createPlatformAccessory('Crawlspace Dehumidifier', 'dehum-002');
    cached.context.device = { deviceId: 'dehum-002', displayName: 'Crawlspace Dehumidifier' };
    platform.configureAccessory(cached);

    await platform.discoverDevices();

    assert.deepEqual(unregistered, []);
    assert.ok(entries.some((e) => e.level === 'warn' && e.message.includes('dehum-002')));
  });

  it('keeps cached accessories and retries when AprilAire is unreachable', async () => {
    const client = new FakeClient();
    client.hierarchyError = new AprilAireRequestError('fetch failed');
    const { platform, registered, unregistered, entries } = setUp(client);
    platform.configureAccessory(createPlatformAccessory('Basement Dehumidifier', 'dehum-001'));

    await platform.discoverDevices();

    assert.deepEqual(registered, []);
    assert.deepEqual(unregistered, []);
    assert.ok(entries.some((e) => e.level === 'warn' && e.message.includes('Retrying')));
  });

  it('stops after a sign-in failure instead of retrying', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const client = new FakeClient();
    client.signInError = new AprilAireAuthError(
      'AprilAire sign-in failed (NotAuthorizedException)',
    );
    const { platform, entries, registered } = setUp(client);

    await platform.discoverDevices();
    // Even if requests would now succeed, the platform must not try again on its own.
    client.signInError = undefined;
    mock.timers.tick(60 * 60_000);
    await settle();
    await platform.discoverDevices();

    assert.equal(client.hierarchyReads, 0);
    assert.deepEqual(registered, []);
    assert.equal(entries.filter((e) => e.level === 'error').length, 1);
    assert.match(entries.find((e) => e.level === 'error')!.message, /Check the email and password/);
  });

  it('opens live updates for each location with a dehumidifier', async () => {
    const { platform, sockets } = setUp();
    await platform.discoverDevices();

    assert.deepEqual(
      sockets.map((s) => [s.locationId, s.locationName, s.started]),
      [
        ['location-001', 'Synthetic Home', true],
        ['location-002', 'Cabin', true],
      ],
    );

    await platform.discoverDevices();
    assert.equal(sockets.length, 2);

    platform.stop();
    assert.ok(sockets.every((s) => s.stopped));
  });

  it('routes live updates to the matching accessory', async () => {
    const { platform, registered, sockets } = setUp();
    await platform.discoverDevices();

    const asOf = '2026-03-24T00:00:09.000Z';
    sockets[0].listener.onUpdates([
      {
        type: 'status',
        deviceId: 'dehum-001',
        asOf,
        status: { humSensors: [{ uid: 1, reading: 63, isControlling: true, status: 'reporting' }] },
      },
      { type: 'status', deviceId: 'stat-001', asOf, status: { isCompOn: true } },
    ]);

    const service = registered[0].getService(Service.HumidifierDehumidifier)!;
    assert.equal(service.getCharacteristic(Characteristic.CurrentRelativeHumidity).value, 63);
  });

  it('polls only locations without live updates, and every device at the safety interval', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
    const { client, platform, sockets } = setUp();
    await platform.discoverDevices();
    sockets[0].setLive(true);
    client.reads = [];

    mock.timers.tick(2 * 60_000);
    await settle();
    assert.deepEqual(client.reads, ['dehum-002']);

    sockets[1].setLive(true);
    client.reads = [];
    mock.timers.tick(12 * 60_000);
    await settle();
    assert.deepEqual(client.reads, []);

    mock.timers.tick(2 * 60_000);
    await settle();
    assert.deepEqual(client.reads, ['dehum-001', 'dehum-002']);
  });

  it('reads the device list again when AprilAire reports an account change', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { client, platform, registered, sockets } = setUp();
    await platform.discoverDevices();
    client.hierarchy = {
      devices: [
        ...client.hierarchy.devices,
        {
          deviceId: 'dehum-003',
          access: 'manage',
          locationId: 'location-001',
          locationName: 'Synthetic Home',
          roomName: 'Attic',
        },
      ],
    };
    client.settings.set('dehum-003', client.settings.get('dehum-001'));

    sockets[0].listener.onUpdates([{ type: 'refresh' }, { type: 'refresh' }]);
    mock.timers.tick(5000);
    await settle();

    assert.deepEqual(
      registered.map((a) => a.displayName),
      ['Basement Dehumidifier', 'Crawlspace Dehumidifier', 'Attic Dehumidifier'],
    );
  });

  it('stops everything when a HomeKit write finds the credentials rejected', async () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const { client, entries, platform, registered, sockets } = setUp();
    await platform.discoverDevices();
    sockets[0].setLive(true);
    client.signInError = new AprilAireAuthError(
      'AprilAire sign-in failed (NotAuthorizedException)',
    );

    await assert.rejects(
      registered[0]
        .getService(Service.HumidifierDehumidifier)!
        .getCharacteristic(Characteristic.Active)
        .handleSetRequest(Characteristic.Active.INACTIVE),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
    assert.ok(sockets.every((s) => s.stopped));
    assert.match(
      entries.find((e) => e.level === 'error' && e.message.includes('Check the email'))!.message,
      /NotAuthorizedException/,
    );
    for (const accessory of registered) {
      assert.equal(
        characteristic(accessory, Characteristic.Active).statusCode,
        HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        'nothing will update it again, so HomeKit sees No Response at once',
      );
      await assert.rejects(
        characteristic(accessory, Characteristic.CurrentRelativeHumidity).handleGetRequest(),
        (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    // Even if requests would now succeed, the platform must not poll again on its own.
    client.signInError = undefined;
    client.reads = [];
    mock.timers.tick(15 * 60_000);
    await settle();
    assert.deepEqual(client.reads, []);
  });

  it('stays quiet while rate limited and polls again once the limit ends', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
    const { client, entries, platform } = setUp();
    await platform.discoverDevices();
    client.rateLimit = new AprilAireRateLimitError('rate limited', 60_000);
    client.reads = [];

    mock.timers.tick(2 * 60_000);
    await settle();
    assert.deepEqual(client.reads, []);
    assert.ok(!entries.some((e) => e.level === 'warn' || e.level === 'error'));

    client.rateLimit = undefined;
    mock.timers.tick(2 * 60_000);
    await settle();
    assert.deepEqual(client.reads, ['dehum-001', 'dehum-002']);
  });

  it('keeps a quiet unit responsive when its live updates drop', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const { platform, registered, sockets } = setUp();
    await platform.discoverDevices();
    sockets[0].setLive(true);
    const humidity = registered[0]
      .getService(Service.HumidifierDehumidifier)!
      .getCharacteristic(Characteristic.CurrentRelativeHumidity);

    mock.timers.tick(60 * 60_000);
    sockets[0].setLive(false);
    assert.equal(await humidity.handleGetRequest(), 49);

    mock.timers.tick(6 * 60_000 + 1);
    await assert.rejects(
      humidity.handleGetRequest(),
      (err) => err === HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  });

  it('requires credentials', () => {
    const { log, entries } = createLog();
    const { api } = createApi();
    platforms.push(new AprilAirePlatform(log, { platform: 'AprilAire', name: 'AprilAire' }, api));
    assert.ok(entries.some((e) => e.level === 'error' && e.message.includes('email and password')));
  });
});
