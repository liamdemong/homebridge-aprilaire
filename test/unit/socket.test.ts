import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { AprilAireAuthError, AprilAireRequestError } from '../../src/aprilaire/errors.js';
import { LocationSocket } from '../../src/aprilaire/socket.js';
import type { SocketUpdate } from '../../src/aprilaire/types.js';
import { createLog, FakeWebSocket } from './fakeHomebridge.js';
import { initialSocketBatch } from './fixtures.js';

const sockets: Array<LocationSocket> = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    socket.stop();
  }
  mock.timers.reset();
  mock.restoreAll();
});

class FakeAuth {
  tokens = ['token-1'];
  error?: Error;
  invalidated = 0;

  async getIdToken() {
    if (this.error) {
      throw this.error;
    }
    return this.tokens[0];
  }

  invalidate() {
    this.invalidated++;
    this.tokens.shift();
  }
}

function flush() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function setUp() {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  mock.method(Math, 'random', () => 0);
  const auth = new FakeAuth();
  const { log, entries } = createLog();
  const connections: Array<FakeWebSocket> = [];
  const updates: Array<SocketUpdate> = [];
  const liveChanges: Array<boolean> = [];
  const socket = new LocationSocket(
    'location-001',
    'Synthetic Home',
    auth,
    log,
    {
      onUpdates: (batch) => updates.push(...batch),
      onLiveChange: (live) => liveChanges.push(live),
    },
    {
      connect: () => {
        const ws = new FakeWebSocket();
        connections.push(ws);
        return ws;
      },
    },
  );
  sockets.push(socket);
  socket.start();
  await flush();
  return { auth, connections, entries, liveChanges, socket, updates };
}

async function subscribed() {
  const context = await setUp();
  context.connections[0].open();
  context.connections[0].receive({ message: 'Subscribed' });
  return context;
}

describe('LocationSocket', () => {
  it('subscribes to the location with the current ID token', async () => {
    const { connections, socket } = await setUp();
    connections[0].open();

    assert.deepEqual(connections[0].sent, [
      { action: 'subscribe', message: { token: 'token-1', locationId: 'location-001' } },
    ]);
    assert.equal(socket.live, false);

    connections[0].receive({ message: 'Subscribed' });
    assert.equal(socket.live, true);
  });

  it('reports each change in whether it is live', async () => {
    const { connections, liveChanges, socket } = await subscribed();
    connections[0].receive(initialSocketBatch());
    assert.deepEqual(liveChanges, [true]);

    connections[0].serverClose();
    mock.timers.tick(2000);
    await flush();
    connections[1].open();
    connections[1].receive({ message: 'Subscribed' });
    socket.stop();
    assert.deepEqual(liveChanges, [true, false, true, false]);
  });

  it('delivers updates and counts the first batch as subscribed', async () => {
    const { connections, socket, updates } = await setUp();
    connections[0].open();
    connections[0].receive(initialSocketBatch());

    assert.equal(socket.live, true);
    assert.deepEqual(
      updates.map((u) => u.type),
      ['settings', 'status'],
    );
  });

  it('signs in again and resubscribes once when the subscription is refused', async () => {
    const { auth, connections, socket } = await subscribed();
    auth.tokens = ['token-1', 'token-2'];

    connections[0].receive({ message: 'Forbidden' });
    await flush();
    assert.equal(auth.invalidated, 1);
    assert.deepEqual(connections[0].sent.at(-1), {
      action: 'subscribe',
      message: { token: 'token-2', locationId: 'location-001' },
    });
    assert.equal(connections.length, 1);

    connections[0].receive({ message: 'Forbidden' });
    await flush();
    assert.equal(connections[0].closed, true);
    assert.equal(socket.live, false);
  });

  it('reconnects quietly after a routine disconnect', async () => {
    const { connections, entries, socket } = await subscribed();

    connections[0].serverClose();
    assert.equal(socket.live, false);
    mock.timers.tick(2000);
    await flush();
    assert.equal(connections.length, 2);
    assert.ok(!entries.some((e) => e.level === 'warn'));
  });

  it('warns once while reconnecting fails, backs off, and reports recovery', async () => {
    const { connections, entries } = await subscribed();
    connections[0].serverClose();

    for (const delay of [1000, 2000, 4000]) {
      const count = connections.length;
      mock.timers.tick(delay - 1);
      await flush();
      assert.equal(connections.length, count);
      mock.timers.tick(1);
      await flush();
      assert.equal(connections.length, count + 1);
      connections.at(-1)!.serverClose(1006, '');
    }
    assert.equal(entries.filter((e) => e.level === 'warn').length, 1);
    assert.match(entries.find((e) => e.level === 'warn')!.message, /Polling instead/);

    mock.timers.tick(10_000);
    await flush();
    connections.at(-1)!.open();
    connections.at(-1)!.receive('"Subscribed"');
    assert.ok(entries.some((e) => e.level === 'info' && e.message.includes('reconnected')));
  });

  it('keeps backing off while connections drop soon after subscribing', async () => {
    const { connections } = await subscribed();
    const reconnectAfter = async (delayMs: number) => {
      const count = connections.length;
      mock.timers.tick(delayMs - 1);
      await flush();
      assert.equal(connections.length, count, `no reconnect before ${delayMs} ms`);
      mock.timers.tick(1);
      await flush();
      assert.equal(connections.length, count + 1, `reconnects after ${delayMs} ms`);
      connections.at(-1)!.open();
      connections.at(-1)!.receive({ message: 'Subscribed' });
    };

    connections[0].serverClose();
    await reconnectAfter(1000);
    connections.at(-1)!.serverClose();
    await reconnectAfter(2000);

    mock.timers.tick(60_000);
    connections.at(-1)!.serverClose();
    await reconnectAfter(1000);
  });

  it('pings to keep the connection open and renews the subscription when the token changes', async () => {
    const { auth, connections } = await subscribed();
    auth.tokens = ['token-2'];

    mock.timers.tick(290_000);
    await flush();
    assert.deepEqual(connections[0].sent.slice(1), [
      { action: 'subscribe', message: { token: 'token-2', locationId: 'location-001' } },
      { action: 'ping', message: '' },
    ]);

    connections[0].receive('pong');
    mock.timers.tick(10_000);
    assert.equal(connections[0].closed, false);
  });

  it('reconnects when a ping goes unanswered', async () => {
    const { connections, socket } = await subscribed();

    mock.timers.tick(290_000);
    await flush();
    mock.timers.tick(10_000);
    assert.equal(connections[0].closed, true);
    assert.equal(socket.live, false);
  });

  it('reconnects when the subscription is never acknowledged', async () => {
    const { connections } = await setUp();
    connections[0].open();

    mock.timers.tick(10_000);
    assert.equal(connections[0].closed, true);
  });

  it('retries after a sign-in request fails', async () => {
    const { auth, connections } = await subscribed();
    auth.error = new AprilAireRequestError('fetch failed');
    connections[0].serverClose();

    mock.timers.tick(2000);
    await flush();
    assert.equal(connections.length, 1);

    auth.error = undefined;
    mock.timers.tick(3000);
    await flush();
    assert.equal(connections.length, 2);
  });

  it('stops for good when the credentials are rejected', async () => {
    const { auth, connections, socket } = await subscribed();
    auth.error = new AprilAireAuthError('bad password');
    connections[0].serverClose();

    mock.timers.tick(2000);
    await flush();
    mock.timers.tick(10 * 60_000);
    await flush();
    assert.equal(connections.length, 1);
    assert.equal(socket.live, false);
  });

  it('closes the connection when stopped', async () => {
    const { connections, socket } = await subscribed();
    socket.stop();

    assert.equal(connections[0].closed, true);
    assert.equal(socket.live, false);
    mock.timers.tick(10 * 60_000);
    await flush();
    assert.equal(connections.length, 1);
  });
});
