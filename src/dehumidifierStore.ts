import type { DehumidifierSettings, DehumidifierStatus, DeviceUpdate } from './aprilaire/types.js';
import {
  activity,
  type Activity,
  currentHumidity,
  isNewer,
  mergeSettings,
  mergeStatus,
  PENDING_FIELDS,
  PENDING_WRITE_TIMEOUT_MS,
  reconcileSettings,
  targetHumidity,
  type PendingField,
  type PendingWrite,
  type PendingWrites,
} from './dehumidifierState.js';

export interface DehumidifierSnapshot {
  settings: DehumidifierSettings;
  status: DehumidifierStatus;
}

export type FieldValue<K extends PendingField> = NonNullable<DehumidifierSettings[K]>;

/** The parts of the state HomeKit shows, in plain terms. */
export interface ShownState {
  activity: Activity;
  humidity?: number;
  target?: number;
  filterNeedsService?: boolean;
}

export interface StateChange {
  /** HomeKit writes that a newer report or the deadline showed the unit did not apply. */
  unapplied: PendingField[];
  /** What the unit's report changed in `ShownState`, new values only. Never includes HomeKit's own writes. */
  observed: Partial<ShownState>;
  /** Set when the unit went offline or came back. */
  connectivity?: 'offline' | 'online';
}

/** The fields of `after` that differ from `before`, new values only. */
function changes(before: ShownState, after: ShownState): Partial<ShownState> {
  const changed: Partial<ShownState> = {};
  for (const key of Object.keys(after) as Array<keyof ShownState>) {
    if (after[key] !== undefined && after[key] !== before[key]) {
      (changed as Record<string, unknown>)[key] = after[key];
    }
  }
  return changed;
}

const NO_CHANGE: StateChange = { unapplied: [], observed: {} };

/**
 * The state of one dehumidifier: what the cloud last reported, HomeKit writes still waiting to be confirmed, and
 * whether the unit is online. Pure state, with no HomeKit, timers, or network, so every rule is testable on its own.
 *
 * The cloud accepts a write immediately but the unit applies it a few seconds later, so a read right after a write
 * usually still shows the old value. `settings` shows written values until a newer report or the deadline decides.
 */
export class DehumidifierStore {
  private reported: DehumidifierSettings;
  private shown: DehumidifierSettings;
  private currentStatus: DehumidifierStatus;
  private pending: PendingWrites = {};
  private updatedAt: number;
  private offlineSince?: string;
  private connectivityChangedAt = '';
  /** The write each write replaced, to fall back along when it fails. */
  private readonly previousWrite = new WeakMap<object, PendingWrite<unknown> | undefined>();
  /** Writes the cloud accepted. */
  private readonly accepted = new WeakSet<object>();
  /** Writes a report confirmed or refuted, or that failed; never fallen back to. */
  private readonly settled = new WeakSet<object>();

  constructor(
    initial: DehumidifierSnapshot,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.reported = initial.settings;
    this.shown = initial.settings;
    this.currentStatus = initial.status;
    this.updatedAt = this.now();
  }

  /** Reported settings with unconfirmed HomeKit writes applied; this is what HomeKit shows. */
  get settings(): DehumidifierSettings {
    return this.shown;
  }

  get status(): DehumidifierStatus {
    return this.currentStatus;
  }

  /** Whether AprilAire reports the unit offline. */
  get offline(): boolean {
    return this.offlineSince !== undefined;
  }

  /** When a read or push update last arrived, in epoch ms. */
  get lastUpdated(): number {
    return this.updatedAt;
  }

  hasPendingWrites(): boolean {
    return PENDING_FIELDS.some((field) => this.pending[field] !== undefined);
  }

  /** Applies a full read of settings and status. Either part is ignored if a newer push update already arrived. */
  applySnapshot(snapshot: DehumidifierSnapshot): StateChange {
    return this.update(
      isNewer(this.reported.asOf, snapshot.settings.asOf) ? undefined : snapshot.settings,
      PENDING_FIELDS,
      isNewer(this.currentStatus.asOf, snapshot.status.asOf) ? undefined : snapshot.status,
    );
  }

  /** Applies a push update, which only carries the fields that changed. */
  applyUpdate(update: DeviceUpdate): StateChange {
    switch (update.type) {
      case 'settings':
        return this.update(
          mergeSettings(this.reported, update.asOf, update.settings),
          Object.keys(update.settings) as PendingField[],
          undefined,
        );
      case 'status':
        return this.update(
          undefined,
          [],
          mergeStatus(this.currentStatus, update.asOf, update.status),
        );
      case 'offline':
        return this.applyConnectivity(update.occurred, update.rescinded);
    }
  }

  /** Shows `value` until the unit confirms it, a newer report refutes it, or the deadline passes. */
  beginWrite<K extends PendingField>(field: K, value: FieldValue<K>): PendingWrite<FieldValue<K>> {
    const write: PendingWrite<FieldValue<K>> = {
      value,
      baseAsOf: this.reported.asOf,
      deadline: this.now() + PENDING_WRITE_TIMEOUT_MS,
    };
    this.previousWrite.set(write, this.pending[field]);
    this.pending = { ...this.pending, [field]: write };
    this.shown = { ...this.shown, [field]: value };
    return write;
  }

  acceptWrite(write: PendingWrite<unknown>): void {
    this.accepted.add(write);
  }

  /**
   * Withdraws a write the cloud refused. If no newer write has replaced it, the field falls back to the latest earlier
   * write the cloud accepted and no report has settled, or else to the reported value.
   * Returns whether what HomeKit shows may have changed.
   */
  failWrite<K extends PendingField>(field: K, write: PendingWrite<FieldValue<K>>): boolean {
    this.settled.add(write);
    if (this.pending[field] !== write) {
      return false;
    }
    let fallback = this.previousWrite.get(write);
    while (fallback && (!this.accepted.has(fallback) || this.settled.has(fallback))) {
      fallback = this.previousWrite.get(fallback);
    }
    this.pending = { ...this.pending, [field]: fallback };
    this.reconcile([]);
    return true;
  }

  private update(
    settings: DehumidifierSettings | undefined,
    observed: readonly PendingField[],
    status: DehumidifierStatus | undefined,
  ): StateChange {
    const before = this.shownState();
    if (settings) {
      this.reported = settings;
    }
    if (status) {
      this.currentStatus = status;
    }
    const unapplied = this.reconcile(settings ? observed : []);
    this.updatedAt = this.now();

    let connectivity: StateChange['connectivity'];
    if (
      this.offlineSince !== undefined &&
      (isNewer(this.reported.asOf, this.offlineSince) ||
        isNewer(this.currentStatus.asOf, this.offlineSince))
    ) {
      this.offlineSince = undefined;
      connectivity = 'online';
    }
    return { unapplied, observed: changes(before, this.shownState()), connectivity };
  }

  /** Recomputes `shown` from `reported` and the pending writes; returns the writes found unapplied. */
  private reconcile(observed: readonly PendingField[]): PendingField[] {
    const result = reconcileSettings(this.reported, this.pending, this.now(), observed);
    for (const field of PENDING_FIELDS) {
      const write = this.pending[field];
      if (write !== undefined && result.pending[field] !== write) {
        this.settled.add(write);
      }
    }
    this.pending = result.pending;
    this.shown = result.settings;
    return result.unapplied;
  }

  private applyConnectivity(occurred: string, rescinded: string | undefined): StateChange {
    const changedAt = rescinded ?? occurred;
    if (isNewer(this.connectivityChangedAt, changedAt)) {
      return NO_CHANGE;
    }
    this.connectivityChangedAt = changedAt;
    if (rescinded !== undefined) {
      if (this.offlineSince === undefined) {
        return NO_CHANGE;
      }
      this.offlineSince = undefined;
      return { ...NO_CHANGE, connectivity: 'online' };
    }
    if (this.offlineSince !== undefined) {
      return NO_CHANGE;
    }
    this.offlineSince = occurred;
    return { ...NO_CHANGE, connectivity: 'offline' };
  }

  private shownState(): ShownState {
    return {
      activity: activity(this.shown, this.currentStatus),
      humidity: currentHumidity(this.currentStatus),
      target: targetHumidity(this.shown),
      filterNeedsService: this.currentStatus.filterService?.needsService,
    };
  }
}
