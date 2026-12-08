/**
 * Whether the device state shown for one location can still be trusted.
 *
 * While live updates are connected, silence means nothing changed, so state stays current however old the last report
 * is. Once they drop, state is current until `staleAfterMs` past the later of the device's last report and the moment
 * live updates were lost. Only then does HomeKit see No Response. A routine reconnect therefore never makes a quiet
 * unit look unreachable, while a long outage still does.
 */
export class LocationFreshness {
  private connected = false;
  /** When live updates were last lost, in epoch ms; state was known current up to then. */
  private liveUntil = -Infinity;

  constructor(private readonly staleAfterMs: number) {}

  /** Whether live updates are connected now, so the location's devices need no fallback polls. */
  get live(): boolean {
    return this.connected;
  }

  setLive(live: boolean): void {
    if (this.connected && !live) {
      this.liveUntil = Date.now();
    }
    this.connected = live;
  }

  /** Whether state last read or pushed at `updatedAt` (epoch ms) is still current enough to show. */
  isCurrent(updatedAt: number): boolean {
    return this.connected || Date.now() - Math.max(updatedAt, this.liveUntil) <= this.staleAfterMs;
  }
}
