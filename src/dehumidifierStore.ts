import type {
  DehumidifierSettings,
  DehumidifierSettingsUpdate,
  DehumidifierStatus,
  DehumidifierStatusUpdate,
  DeviceUpdate,
} from './aprilaire/types.js';
import { activity, currentHumidity, targetHumidity } from './dehumidifierState.js';
import type { Activity } from './dehumidifierState.js';

export interface DehumidifierSnapshot {
  settings: DehumidifierSettings;
  status: DehumidifierStatus;
}

/** The settings HomeKit can write. */
export type PendingField = 'mode' | 'humiditySetpoint';

const PENDING_FIELDS: ReadonlyArray<PendingField> = ['mode', 'humiditySetpoint'];

export interface FieldValues {
  mode: 'on' | 'off';
  humiditySetpoint: number;
}

/** One write to send to the cloud. */
export type SettingsWrite = {
  [K in PendingField]: { field: K; value: FieldValues[K] };
}[PendingField];

/** How long a written value is shown without the unit confirming it. */
export const PENDING_WRITE_TIMEOUT_MS = 30_000;
/** Without live updates, read once soon after a write and once after the deadline. */
const CONFIRM_DELAYS_MS = [6000, PENDING_WRITE_TIMEOUT_MS + 1000];
/** With live updates the unit's own report confirms a write, so only read if it has not arrived by the deadline. */
const LIVE_CONFIRM_DELAYS_MS = [PENDING_WRITE_TIMEOUT_MS + 1000];

/** What HomeKit shows for the dehumidifier, in plain terms. Unconfirmed HomeKit writes are already applied. */
export interface ShownState {
  activity: Activity;
  /** Whether the unit reports a mode. Without one (external control) power cannot be set. */
  hasMode: boolean;
  humidity?: number;
  target?: number;
  filterNeedsService?: boolean;
}

export interface StateChange {
  /** HomeKit writes that a newer report or the deadline showed the unit did not apply. */
  unapplied: Array<PendingField>;
  /** What the unit's report changed in `ShownState`, new values only. Never includes HomeKit's own writes. */
  observed: Partial<ShownState>;
  /** Set when the unit went offline or came back. */
  connectivity?: 'offline' | 'online';
}

export interface DehumidifierStoreOptions {
  /** Sends one write to the cloud. The store sends writes to the same field one at a time, in order. */
  send(write: SettingsWrite): Promise<void>;
  /** Asks for a full read, to confirm accepted writes that no report has confirmed in time. Must not throw. */
  requestRead(): void;
  /** Whether live updates are connected. Without them, accepted writes are confirmed by reading sooner. */
  isLive(): boolean;
  now?: () => number;
}

interface PendingWrite {
  value: string | number;
  /** Settings `asOf` when the write was made; only a strictly newer report can refute it. */
  baseAsOf: string;
  deadline: number;
  /**
   * The write this one replaced, to fall back to if this one fails. Writes to a field are sent in order, so by then
   * every earlier write has either been accepted or failed (and settled).
   */
  previous?: PendingWrite;
  /** A report confirmed or refuted it, or it failed; never fallen back to. */
  settled: boolean;
}

function isNewer(asOf: string, than: string): boolean {
  const a = Date.parse(asOf);
  const b = Date.parse(than);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

/** The values of the writes `write` replaced that the cloud has not refused, so the unit may still report them. */
function replacedValues(write: PendingWrite): Array<string | number> {
  const values: Array<string | number> = [];
  for (let earlier = write.previous; earlier; earlier = earlier.previous) {
    if (!earlier.settled) {
      values.push(earlier.value);
    }
  }
  return values;
}

/** Returns `undefined` when the update is older than `current`, e.g. a push that arrived after a newer poll. */
function merge<T extends { asOf: string }>(
  current: T,
  asOf: string,
  update: DehumidifierSettingsUpdate | DehumidifierStatusUpdate,
): T | undefined {
  if (isNewer(current.asOf, asOf)) {
    return undefined;
  }
  return { ...current, ...update, asOf: asOf || current.asOf };
}

/** The fields of `after` that differ from `before`, new values only. */
function changes(before: ShownState, after: ShownState): Partial<ShownState> {
  const changed: Partial<ShownState> = {};
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `after` is a ShownState this module built, so its keys are ShownState's.
  for (const key of Object.keys(after) as Array<keyof ShownState>) {
    if (after[key] !== undefined && after[key] !== before[key]) {
      Object.assign(changed, { [key]: after[key] });
    }
  }
  return changed;
}

const NO_CHANGE: StateChange = { unapplied: [], observed: {} };

/**
 * The state of one dehumidifier: what the cloud last reported, HomeKit writes until they are confirmed, and whether
 * the unit is online. It has no HomeKit dependency; the cloud is reached only through `send` and `requestRead`.
 *
 * The cloud accepts a write immediately but the unit applies it a few seconds later, so a read right after a write
 * usually still shows the old value. `write` shows the new value at once, and keeps showing it until a newer report
 * confirms or refutes it or `PENDING_WRITE_TIMEOUT_MS` passes. If no report arrives in time, it asks for a read.
 */
export class DehumidifierStore {
  private reported: DehumidifierSettings;
  private settings: DehumidifierSettings;
  private status: DehumidifierStatus;
  private readonly pending = new Map<PendingField, PendingWrite>();
  /** Per field, the write being sent; the next one waits so the cloud receives them in order. */
  private readonly sending = new Map<PendingField, Promise<void>>();
  private confirmTimers: Array<NodeJS.Timeout> = [];
  private disposed = false;
  private updatedAt: number;
  private offlineSince?: string;
  private connectivityChangedAt = '';
  private readonly now: () => number;

  constructor(
    initial: DehumidifierSnapshot,
    private readonly options: DehumidifierStoreOptions,
  ) {
    this.now = options.now ?? (() => Date.now());
    this.reported = initial.settings;
    this.settings = initial.settings;
    this.status = initial.status;
    this.updatedAt = this.now();
  }

  get shown(): ShownState {
    return {
      activity: activity(this.settings, this.status),
      hasMode: this.settings.mode !== undefined,
      humidity: currentHumidity(this.status),
      target: targetHumidity(this.settings),
      filterNeedsService: this.status.filterService?.needsService,
    };
  }

  /** Whether AprilAire reports the unit offline. */
  get offline(): boolean {
    return this.offlineSince !== undefined;
  }

  /** When a read or push update last arrived, in epoch ms. */
  get lastUpdated(): number {
    return this.updatedAt;
  }

  /** Applies a full read of settings and status. Either part is ignored if a newer push update already arrived. */
  applySnapshot(snapshot: DehumidifierSnapshot): StateChange {
    return this.update(
      isNewer(this.reported.asOf, snapshot.settings.asOf) ? undefined : snapshot.settings,
      PENDING_FIELDS,
      isNewer(this.status.asOf, snapshot.status.asOf) ? undefined : snapshot.status,
    );
  }

  /** Applies a push update, which only carries the fields that changed. */
  applyUpdate(update: DeviceUpdate): StateChange {
    switch (update.type) {
      case 'settings':
        return this.update(
          merge(this.reported, update.asOf, update.settings),
          PENDING_FIELDS.filter((field) => field in update.settings),
          undefined,
        );
      case 'status':
        return this.update(undefined, [], merge(this.status, update.asOf, update.status));
      case 'offline':
        return this.applyConnectivity(update.occurred, update.rescinded);
    }
  }

  /**
   * Shows `value` immediately and sends it after any earlier write to the same field. Resolves once the cloud accepts
   * it, or at once without sending anything if the field already shows exactly that value.
   * Comparing the raw setting matters: a reported setpoint outside what HomeKit can display is still worth replacing. If the cloud refuses, the field falls back to the latest earlier write the cloud accepted and no report has
   * settled, or else to the reported value, and the cloud's error is rethrown.
   */
  write<K extends PendingField>(field: K, value: FieldValues[K]): Promise<void> {
    if (this.settings[field] === value) {
      return Promise.resolve();
    }
    const write: PendingWrite = {
      value,
      baseAsOf: this.reported.asOf,
      deadline: this.now() + PENDING_WRITE_TIMEOUT_MS,
      previous: this.pending.get(field),
      settled: false,
    };
    this.pending.set(field, write);
    this.settings = { ...this.settings, [field]: value };

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- K ties field to value, but TypeScript cannot see that through the union.
    const send = async () => this.options.send({ field, value } as SettingsWrite);
    const earlier = this.sending.get(field);
    const run = earlier ? earlier.then(send) : send();
    const sent = run.then(
      () => undefined,
      () => undefined,
    );
    this.sending.set(field, sent);
    void sent.then(() => {
      if (this.sending.get(field) === sent) {
        this.sending.delete(field);
      }
    });

    return run.then(
      () => this.scheduleConfirm(),
      (error: unknown) => {
        this.fail(field, write);
        throw error;
      },
    );
  }

  /** Stops asking for confirming reads. */
  dispose(): void {
    this.disposed = true;
    this.clearConfirmTimers();
  }

  private fail(field: PendingField, write: PendingWrite): void {
    write.settled = true;
    if (this.pending.get(field) !== write) {
      return;
    }
    let fallback = write.previous;
    while (fallback?.settled) {
      fallback = fallback.previous;
    }
    if (fallback) {
      this.pending.set(field, fallback);
    } else {
      this.pending.delete(field);
    }
    this.reconcile([]);
  }

  private update(
    settings: DehumidifierSettings | undefined,
    observed: ReadonlyArray<PendingField>,
    status: DehumidifierStatus | undefined,
  ): StateChange {
    const before = this.shown;
    if (settings) {
      this.reported = settings;
    }
    if (status) {
      this.status = status;
    }
    const unapplied = this.reconcile(settings ? observed : []);
    this.updatedAt = this.now();

    let connectivity: StateChange['connectivity'];
    if (
      this.offlineSince !== undefined &&
      (isNewer(this.reported.asOf, this.offlineSince) ||
        isNewer(this.status.asOf, this.offlineSince))
    ) {
      this.offlineSince = undefined;
      connectivity = 'online';
    }
    return { unapplied, observed: changes(before, this.shown), connectivity };
  }

  /**
   * Recomputes the shown settings from the reported ones and the pending writes; returns the writes found unapplied.
   * Only fields in `observed` can refute a write: a push update that changes one field says nothing about the other.
   *
   * The unit applies writes in turn, so until the deadline a report of a replaced write does not refute the latest one.
   * Likewise, a report showing the latest write's value confirms it only if no replaced write could explain it: after
   * a change back to an earlier value the old report does not confirm it, and after writes such as 45, 50, 45 a report
   * of 45 may be the first write. Such a write is confirmed by the read at its deadline instead.
   */
  private reconcile(observed: ReadonlyArray<PendingField>): Array<PendingField> {
    const now = this.now();
    const settings: DehumidifierSettings = { ...this.reported };
    const unapplied: Array<PendingField> = [];
    for (const [field, write] of this.pending) {
      const reported = this.reported[field];
      const replaced = replacedValues(write);
      const expired = now >= write.deadline;
      const newer = observed.includes(field) && isNewer(this.reported.asOf, write.baseAsOf);
      const confirmed =
        reported === write.value &&
        (expired ||
          replaced.every((value) => value === write.value) ||
          (newer && !replaced.includes(write.value)));
      const refuted = expired || (newer && !replaced.some((value) => value === reported));
      if (confirmed || refuted) {
        if (!confirmed) {
          unapplied.push(field);
        }
        write.settled = true;
        this.pending.delete(field);
        continue;
      }
      Object.assign(settings, { [field]: write.value });
    }
    this.settings = settings;
    if (this.pending.size === 0) {
      this.clearConfirmTimers();
    }
    return unapplied;
  }

  private scheduleConfirm(): void {
    this.clearConfirmTimers();
    if (this.disposed || this.pending.size === 0) {
      return;
    }
    const delays = this.options.isLive() ? LIVE_CONFIRM_DELAYS_MS : CONFIRM_DELAYS_MS;
    this.confirmTimers = delays.map((delay) => setTimeout(() => this.options.requestRead(), delay));
  }

  private clearConfirmTimers(): void {
    for (const timer of this.confirmTimers) {
      clearTimeout(timer);
    }
    this.confirmTimers = [];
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
}
