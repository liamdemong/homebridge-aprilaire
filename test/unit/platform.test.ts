import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { AprilAireAuthError, AprilAireRequestError } from '../../src/aprilaire/errors.js';
import { AprilAirePlatform, type AprilAireConfig } from '../../src/platform.js';
import { createApi, createLog, createPlatformAccessory, FakeClient, hap } from './fakeHomebridge.js';

const { Characteristic, Service, Perms } = hap;

const platforms: AprilAirePlatform[] = [];

afterEach(() => {
  for (const platform of platforms.splice(0)) {
    platform.stop();
  }
});

const config: AprilAireConfig = { platform: 'AprilAire', name: 'AprilAire', username: 'you@example.com', password: 'secret' };

function setUp(client = new FakeClient(), platformConfig: AprilAireConfig = config) {
  const { log, entries } = createLog();
  const { api, registered, unregistered } = createApi();
  const platform = new AprilAirePlatform(log, platformConfig, api, client);
  platforms.push(platform);
  return { client, entries, platform, registered, unregistered };
}

describe('AprilAirePlatform', () => {
  it('registers each dehumidifier and skips other devices', async () => {
    const { platform, registered } = setUp();
    await platform.discoverDevices();

    assert.deepEqual(registered.map((a) => a.displayName), ['Basement Dehumidifier', 'Crawlspace Dehumidifier']);
    assert.deepEqual(registered.map((a) => a.context.device.deviceId), ['dehum-001', 'dehum-002']);
    assert.equal(platform.accessories.size, 2);

    const shared = registered[1].getService(Service.HumidifierDehumidifier)!;
    assert.deepEqual(shared.getCharacteristic(Characteristic.Active).props.perms, [Perms.PAIRED_READ, Perms.NOTIFY]);
  });

  it('restores cached accessories and removes ones no longer on the account', async () => {
    const { platform, registered, unregistered } = setUp();
    const cached = createPlatformAccessory('Old Name', 'dehum-001');
    cached.context.device = { deviceId: 'dehum-001', displayName: 'Old Name' };
    const gone = createPlatformAccessory('Gone Dehumidifier', 'dehum-gone');
    gone.context.device = { deviceId: 'dehum-gone', displayName: 'Gone Dehumidifier' };
    platform.configureAccessory(cached);
    platform.configureAccessory(gone);

    await platform.discoverDevices();

    assert.deepEqual(registered.map((a) => a.context.device.deviceId), ['dehum-002']);
    assert.deepEqual(unregistered.map((a) => a.context.device.deviceId), ['dehum-gone']);
    assert.equal(cached.context.device.displayName, 'Old Name');
    assert.equal(cached.context.device.model, 'E100W');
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
    const client = new FakeClient();
    client.hierarchyError = new AprilAireAuthError('AprilAire sign-in failed (NotAuthorizedException)');
    const { platform, entries } = setUp(client);

    await platform.discoverDevices();
    client.hierarchyError = undefined;
    await platform.discoverDevices();

    assert.equal(platform.accessories.size, 0);
    assert.equal(entries.filter((e) => e.level === 'error').length, 1);
    assert.match(entries.find((e) => e.level === 'error')!.message, /Check the email and password/);
  });

  it('clamps the poll interval and requires credentials', () => {
    assert.equal(setUp(new FakeClient(), { ...config, pollInterval: 1 }).platform.pollIntervalMs, 15_000);
    assert.equal(setUp(new FakeClient(), { ...config, pollInterval: 45 }).platform.pollIntervalMs, 45_000);

    const { log, entries } = createLog();
    const { api } = createApi();
    platforms.push(new AprilAirePlatform(log, { platform: 'AprilAire', name: 'AprilAire' }, api));
    assert.ok(entries.some((e) => e.level === 'error' && e.message.includes('email and password')));
  });
});
