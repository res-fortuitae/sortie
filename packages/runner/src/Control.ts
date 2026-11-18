/**
 * Control channel client: the runner dials the SessionDO over a WebSocket,
 * streams `RunnerEvent`s up and receives `ControlCommand`s.
 *
 * Auth: BOTH an `Authorization: Bearer <sessionToken>` header and a
 * `?token=<sessionToken>` query parameter are sent. Node 24's global
 * WebSocket (undici) and Bun accept a non-standard `{ headers }` init as the
 * second constructor argument (verified on Node 24.16 and Bun 1.4); the query
 * parameter is the fallback for runtimes that ignore it. The server should
 * accept either.
 *
 * Delivery: events are buffered while disconnected (bounded) and flushed in
 * order on (re)connect. Reconnects use capped exponential backoff with
 * jitter. A `Heartbeat` is sent every 20s while connected (not buffered).
 * Delivery is at-most-once for a frame handed to a socket that dies before
 * transmitting it.
 */
import { ControlCommandJson, RunnerEventJson, type ControlCommand, type RunnerEvent } from "@lca/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** The subset of the WHATWG WebSocket the client uses. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
}

export type WebSocketFactory = (url: string, headers: Readonly<Record<string, string>>) => WebSocketLike;

const OPEN = 1;

/** `new WebSocket(url, { headers })` — honoured by Node 24 (undici) and Bun. */
export const defaultWebSocketFactory: WebSocketFactory = (url, headers) => {
  const Ctor = globalThis.WebSocket as unknown as new (url: string, init: unknown) => WebSocketLike;
  return new Ctor(url, { headers });
};

/** Append `token=<token>` to the control URL (the header-less fallback). */
export const controlUrlWithToken = (controlUrl: string, token: string): string => {
  const url = new URL(controlUrl);
  url.searchParams.set("token", token);
  return url.toString();
};

export const encodeRunnerEvent: (event: RunnerEvent) => string = Schema.encodeSync(RunnerEventJson);
const decodeCommandSync = Schema.decodeUnknownSync(ControlCommandJson);

export const decodeControlCommand = (data: unknown): ControlCommand | undefined => {
  const text =
    typeof data === "string"
      ? data
      : data instanceof ArrayBuffer
        ? new TextDecoder().decode(data)
        : ArrayBuffer.isView(data)
          ? new TextDecoder().decode(data)
          : undefined;
  if (text === undefined) return undefined;
  try {
    return decodeCommandSync(text);
  } catch {
    return undefined;
  }
};

export interface ControlOptions {
  readonly url: string;
  readonly token: string;
  /** @default 20 seconds */
  readonly heartbeatInterval?: Duration.Input;
  /** @default 500 ms */
  readonly initialReconnectDelay?: Duration.Input;
  /** @default 15 seconds */
  readonly maxReconnectDelay?: Duration.Input;
  /** Max events kept while disconnected; the oldest are dropped. @default 10000 */
  readonly maxBuffered?: number;
  readonly webSocket?: WebSocketFactory;
  readonly log?: (message: string) => void;
}

/**
 * The imperative connection core (timers + socket callbacks). Exposed for
 * tests; use {@link connectControl} from Effect code.
 */
export class ControlClient {
  private readonly buffer: Array<string> = [];
  private socket: WebSocketLike | undefined;
  private opened = false;
  private closed = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private drainWaiters: Array<() => void> = [];
  private readonly factory: WebSocketFactory;
  private readonly initialDelay: number;
  private readonly maxDelay: number;
  private readonly heartbeatMs: number;
  private readonly maxBuffered: number;
  private readonly log: (message: string) => void;
  /** Number of successful connections so far. */
  connections = 0;

  constructor(
    private readonly options: ControlOptions,
    private readonly onCommand: (command: ControlCommand) => void,
  ) {
    this.factory = options.webSocket ?? defaultWebSocketFactory;
    this.initialDelay = Duration.toMillis(Duration.fromInputUnsafe(options.initialReconnectDelay ?? "500 millis"));
    this.maxDelay = Duration.toMillis(Duration.fromInputUnsafe(options.maxReconnectDelay ?? "15 seconds"));
    this.heartbeatMs = Duration.toMillis(Duration.fromInputUnsafe(options.heartbeatInterval ?? "20 seconds"));
    this.maxBuffered = options.maxBuffered ?? 10_000;
    this.log = options.log ?? ((m) => console.log(`[control] ${m}`));
  }

  get isConnected(): boolean {
    return this.opened && this.socket?.readyState === OPEN;
  }

  get buffered(): number {
    return this.buffer.length;
  }

  start(): void {
    if (this.closed || this.socket) return;
    this.connect();
    this.heartbeatTimer = setInterval(() => {
      if (this.isConnected) this.trySend(encodeRunnerEvent({ _tag: "Heartbeat" }));
    }, this.heartbeatMs);
    (this.heartbeatTimer as { unref?: () => void }).unref?.();
  }

  /** Queue an event; sent immediately when connected, else on reconnect. */
  send(event: RunnerEvent): void {
    if (this.closed) return;
    this.buffer.push(encodeRunnerEvent(event));
    if (this.buffer.length > this.maxBuffered) this.buffer.splice(0, this.buffer.length - this.maxBuffered);
    this.flush();
  }

  /** Resolves once the buffer is empty (or after `timeoutMs`). */
  drain(timeoutMs: number): Promise<void> {
    if (this.buffer.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.drainWaiters = self.drainWaiters.filter((w) => w !== done);
        resolve();
      }
      this.drainWaiters.push(done);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const socket = this.socket;
    this.socket = undefined;
    this.opened = false;
    try {
      socket?.close(1000, "runner done");
    } catch {
      // ignore
    }
    for (const waiter of this.drainWaiters.splice(0)) waiter();
  }

  private trySend(frame: string): boolean {
    const socket = this.socket;
    if (!this.opened || !socket || socket.readyState !== OPEN) return false;
    try {
      socket.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private flush(): void {
    while (this.buffer.length > 0) {
      const frame = this.buffer[0];
      if (frame === undefined || !this.trySend(frame)) return;
      this.buffer.shift();
    }
    for (const waiter of this.drainWaiters.splice(0)) waiter();
  }

  private connect(): void {
    if (this.closed) return;
    this.reconnectTimer = undefined;
    let socket: WebSocketLike;
    try {
      socket = this.factory(controlUrlWithToken(this.options.url, this.options.token), {
        Authorization: `Bearer ${this.options.token}`,
      });
    } catch (cause) {
      this.log(`connect failed: ${String(cause)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.opened = true;
      this.attempts = 0;
      this.connections += 1;
      this.log(`connected (#${this.connections})`);
      this.flush();
    };
    socket.onmessage = (event) => {
      const command = decodeControlCommand(event.data);
      if (command) this.onCommand(command);
      else this.log(`ignored invalid control frame`);
    };
    socket.onerror = () => {
      // `close` follows; reconnect is handled there.
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.opened = false;
      if (!this.closed) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const exp = Math.min(this.maxDelay, this.initialDelay * 2 ** this.attempts);
    const delay = Math.round(exp / 2 + Math.random() * (exp / 2));
    this.attempts += 1;
    this.log(`disconnected; reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}

export interface ControlChannel {
  /** Send (or buffer) an event. Never fails. */
  readonly send: (event: RunnerEvent) => Effect.Effect<void>;
  /** Commands from the control plane, in order. Single consumer. */
  readonly commands: Stream.Stream<ControlCommand>;
  readonly isConnected: Effect.Effect<boolean>;
  /** Wait until every buffered event was handed to the socket (bounded). */
  readonly drain: (timeout: Duration.Input) => Effect.Effect<void>;
}

/**
 * Open the control channel for the lifetime of the scope. Closing the scope
 * drains buffered events (up to 10s) and closes the socket.
 */
export const connectControl = (options: ControlOptions): Effect.Effect<ControlChannel, never, Scope.Scope> =>
  Effect.gen(function* () {
    const commands = yield* Queue.unbounded<ControlCommand>();
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const client = new ControlClient(options, (command) => {
          Queue.offerUnsafe(commands, command);
        });
        client.start();
        return client;
      }),
      (client) =>
        Effect.promise(() => client.drain(10_000)).pipe(
          Effect.ensuring(
            Effect.sync(() => client.close()).pipe(Effect.andThen(Queue.shutdown(commands))),
          ),
        ),
    );
    const drain = (timeout: Duration.Input) =>
      Effect.promise(() => client.drain(Duration.toMillis(Duration.fromInputUnsafe(timeout))));
    return {
      send: (event) => Effect.sync(() => client.send(event)),
      commands: Stream.fromQueue(commands),
      isConnected: Effect.sync(() => client.isConnected),
      drain,
    } satisfies ControlChannel;
  });

