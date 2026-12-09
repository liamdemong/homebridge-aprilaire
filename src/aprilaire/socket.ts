import type { TokenProvider } from './client.js';
import { AprilAireAuthError, errorMessage } from './errors.js';
import { parseSocketFrame } from './parse.js';
import { SOCKET_URL } from './types.js';
import type { SocketUpdate } from './types.js';

/** The server closes sockets that send nothing for 10 minutes. */
const PING_INTERVAL_MS = 290_000;
const PONG_TIMEOUT_MS = 10_000;
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 5 * 60_000;
/** Backoff resets only after a connection has stayed up this long, so a server that accepts then drops is not hammered. */
const STABLE_CONNECTION_MS = 60_000;

export interface WebSocketLike {
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'error', listener: (event: { message?: unknown }) => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code: number; reason: string }) => void,
  ): void;
  send(data: string): void;
  close(): void;
}

export interface SocketLogger {
  info(message: string, ...parameters: Array<unknown>): void;
  warn(message: string, ...parameters: Array<unknown>): void;
  debug(message: string, ...parameters: Array<unknown>): void;
}

export interface LocationSocketListener {
  onUpdates(updates: Array<SocketUpdate>): void;
  /** Called when the subscription is acknowledged, and when it is lost or the socket is stopped. */
  onLiveChange(live: boolean): void;
}

export interface LocationSocketOptions {
  connect?: (url: string) => WebSocketLike;
  url?: string;
}

/**
 * Keeps one subscription to AprilAire's push updates for a location, reconnecting with backoff.
 * `live` is true while the subscription is acknowledged; state is current without polling only then.
 * Rejected credentials stop the socket for good; the token provider reports them.
 */
export class LocationSocket {
  private readonly connectSocket: (url: string) => WebSocketLike;
  private readonly url: string;
  private ws?: WebSocketLike;
  private token = '';
  private subscribed = false;
  private resubscribedAfterForbidden = false;
  private failures = 0;
  private reconnectDelayMs = RECONNECT_MIN_MS;
  private stopped = true;
  private subscribeTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private pongTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private stableTimer?: NodeJS.Timeout;

  constructor(
    private readonly locationId: string,
    private readonly locationName: string,
    private readonly auth: TokenProvider,
    private readonly log: SocketLogger,
    private readonly listener: LocationSocketListener,
    options: LocationSocketOptions = {},
  ) {
    this.connectSocket = options.connect ?? ((url) => new WebSocket(url));
    this.url = options.url ?? SOCKET_URL;
  }

  get live(): boolean {
    return this.subscribed;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.setSubscribed(false);
    this.clearConnectionTimers();
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
  }

  private async connect(): Promise<void> {
    const token = await this.currentToken();
    if (token === undefined || this.stopped || this.ws) {
      return;
    }
    this.token = token;
    this.resubscribedAfterForbidden = false;

    let ws: WebSocketLike;
    try {
      ws = this.connectSocket(this.url);
    } catch (error) {
      this.disconnected(errorMessage(error));
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) {
        return;
      }
      this.subscribe(ws);
      this.subscribeTimer = setTimeout(
        () => this.drop(ws, 'the subscription was not acknowledged'),
        SUBSCRIBE_TIMEOUT_MS,
      );
    });
    ws.addEventListener('message', (event) => {
      if (this.ws === ws) {
        void this.handleFrame(ws, String(event.data));
      }
    });
    ws.addEventListener('close', (event) => {
      if (this.ws === ws) {
        this.ws = undefined;
        this.disconnected(
          `connection closed (${event.code}${event.reason ? `: ${event.reason}` : ''})`,
        );
      }
    });
    ws.addEventListener('error', (event) => {
      if (this.ws === ws) {
        const detail =
          typeof event.message === 'string' && event.message ? `: ${event.message}` : '';
        this.log.debug(`${this.locationName}: live updates connection error${detail}`);
      }
    });
  }

  /** Resolves to `undefined` when no token could be obtained; the caller should give up on this attempt. */
  private async currentToken(): Promise<string | undefined> {
    try {
      return await this.auth.getIdToken();
    } catch (error) {
      if (error instanceof AprilAireAuthError) {
        this.stop();
      } else if (!this.stopped) {
        const ws = this.ws;
        if (ws) {
          this.drop(ws, errorMessage(error));
        } else {
          this.disconnected(errorMessage(error));
        }
      }
      return undefined;
    }
  }

  private subscribe(ws: WebSocketLike): void {
    ws.send(
      JSON.stringify({
        action: 'subscribe',
        message: { token: this.token, locationId: this.locationId },
      }),
    );
  }

  private async handleFrame(ws: WebSocketLike, text: string): Promise<void> {
    const frame = parseSocketFrame(text);
    switch (frame.kind) {
      case 'pong':
        clearTimeout(this.pongTimer);
        return;
      case 'subscribed':
        this.markLive(ws);
        return;
      case 'updates':
        this.markLive(ws);
        if (frame.updates.length > 0) {
          this.listener.onUpdates(frame.updates);
        }
        return;
      case 'forbidden': {
        if (this.resubscribedAfterForbidden) {
          this.drop(ws, 'the subscription was refused');
          return;
        }
        this.resubscribedAfterForbidden = true;
        this.auth.invalidate();
        const token = await this.currentToken();
        if (token !== undefined && this.ws === ws) {
          this.token = token;
          this.subscribe(ws);
        }
        return;
      }
      case 'invalid':
        this.log.debug(
          `${this.locationName}: ignoring an unrecognized live update: ${text.slice(0, 200)}`,
        );
        return;
    }
  }

  private markLive(ws: WebSocketLike): void {
    if (this.subscribed) {
      return;
    }
    clearTimeout(this.subscribeTimer);
    this.stableTimer = setTimeout(() => {
      this.reconnectDelayMs = RECONNECT_MIN_MS;
    }, STABLE_CONNECTION_MS);
    if (this.failures > 0) {
      this.log.info(`${this.locationName}: live updates from AprilAire reconnected`);
    } else {
      this.log.debug(`${this.locationName}: subscribed to live updates from AprilAire`);
    }
    this.failures = 0;
    this.pingTimer = setInterval(() => void this.ping(ws), PING_INTERVAL_MS);
    this.setSubscribed(true);
  }

  /** Also renews the subscription when the ID token has been refreshed, since the server checks it per subscription. */
  private async ping(ws: WebSocketLike): Promise<void> {
    const token = await this.currentToken();
    if (token === undefined || this.ws !== ws) {
      return;
    }
    if (token !== this.token) {
      this.token = token;
      this.subscribe(ws);
    }
    ws.send(JSON.stringify({ action: 'ping', message: '' }));
    clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(
      () => this.drop(ws, 'the server stopped answering pings'),
      PONG_TIMEOUT_MS,
    );
  }

  private drop(ws: WebSocketLike, reason: string): void {
    if (this.ws !== ws) {
      return;
    }
    this.ws = undefined;
    ws.close();
    this.disconnected(reason);
  }

  private disconnected(reason: string): void {
    this.clearConnectionTimers();
    const wasLive = this.subscribed;
    this.setSubscribed(false);
    if (this.stopped) {
      return;
    }

    if (wasLive) {
      this.log.debug(`${this.locationName}: live updates disconnected (${reason}), reconnecting`);
    } else if (++this.failures === 1) {
      this.log.warn(
        `${this.locationName}: could not connect to live updates from AprilAire (${reason}). Polling instead until it reconnects.`,
      );
    } else {
      this.log.debug(
        `${this.locationName}: live updates reconnect attempt ${this.failures} failed (${reason})`,
      );
    }

    const delayMs = this.reconnectDelayMs + Math.random() * 1000;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delayMs);
  }

  private setSubscribed(subscribed: boolean): void {
    if (this.subscribed === subscribed) {
      return;
    }
    this.subscribed = subscribed;
    this.listener.onLiveChange(subscribed);
  }

  private clearConnectionTimers(): void {
    clearTimeout(this.subscribeTimer);
    clearTimeout(this.stableTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
  }
}
