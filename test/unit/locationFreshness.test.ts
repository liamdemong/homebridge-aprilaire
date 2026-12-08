import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import { LocationFreshness } from '../../src/locationFreshness.js';

const STALE_MS = 60_000;

afterEach(() => {
  mock.timers.reset();
});

describe('LocationFreshness', () => {
  it('counts state as current for a while after the last update, without live updates', () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const freshness = new LocationFreshness(STALE_MS);

    mock.timers.tick(STALE_MS);
    assert.equal(freshness.isCurrent(0), true);
    mock.timers.tick(1);
    assert.equal(freshness.isCurrent(0), false);
    assert.equal(freshness.isCurrent(30_000), true);
  });

  it('counts any state as current while live updates are connected', () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const freshness = new LocationFreshness(STALE_MS);
    freshness.setLive(true);

    mock.timers.tick(60 * 60_000);
    assert.equal(freshness.live, true);
    assert.equal(freshness.isCurrent(0), true);
  });

  it('counts the time until live updates dropped as current, not just the last update', () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const freshness = new LocationFreshness(STALE_MS);
    freshness.setLive(true);
    mock.timers.tick(60 * 60_000);

    freshness.setLive(false);
    assert.equal(freshness.live, false);
    assert.equal(freshness.isCurrent(0), true, 'a quiet unit stays current across a reconnect');

    mock.timers.tick(STALE_MS + 1);
    assert.equal(freshness.isCurrent(0), false, 'a long outage still goes stale');
  });

  it('does not move the drop time when told it is not live again', () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    const freshness = new LocationFreshness(STALE_MS);
    freshness.setLive(true);
    freshness.setLive(false);

    mock.timers.tick(STALE_MS + 1);
    freshness.setLive(false);
    assert.equal(freshness.isCurrent(0), false);
  });
});
