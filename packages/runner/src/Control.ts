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
 * Delivery (see `FrameMeta` in @sortie/core): every event except `Heartbeat`
 * carries a `seq` and stays queued until the control plane acknowledges it
 * (`{"_tag":"Ack","ack":n}`), so frames written into a connection that died
 * silently are resent after the reconnect — exactly once, because the DO
 * drops a `seq` it has already processed. Commands carry a `seq` too; the
 * client delivers each once and acknowledges it (`ack` on heartbeats).
 *
 * Liveness: a `Heartbeat` is sent every `heartbeatInterval` (20s) and the DO
 * acks every frame, so `deadAfter` (2.5 heartbeats) without any frame from
 * the control plane means the connection is dead even if TCP has not noticed
 * (e.g. a network partition): the socket is dropped and redialled with capped
 * exponential backoff with jitter.
 */
import { ACK_TAG, ControlCommandJson, FrameMetaJson, RunnerEvent, RunnerEventJson, type ControlCommand } from "@sortie/core";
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
const encodeRunnerEventObject = Schema.encodeSync(RunnerEvent);
const decodeCommandSync = Schema.decodeUnknownSync(ControlCommandJson);
const decodeMeta = Schema.decodeUnknownOption(FrameMetaJson);

const frameText = (data: unknown): string | undefined =>
  typeof data === "string"
    ? data
    : data instanceof ArrayBuffer
      ? new TextDecoder().decode(data)
      : ArrayBuffer.isView(data)
        ? new TextDecoder().decode(data)
        : undefined;

export const decodeControlCommand = (data: unknown): ControlCommand | undefined => {
  const text = frameText(data);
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
  /** No frame from the control plane for this long → drop and redial. @default 2.5 × heartbeatInterval */
  readonly deadAfter?: Duration.Input;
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
  /** Sequenced events not yet acknowledged, oldest first. */
  private readonly buffer: Array<{ readonly seq: number; readonly event: unknown }> = [];
  /** How many of `buffer` were written to the current socket. */
  private sentOnSocket = 0;
  private nextSeq = 0;
  /** Highest command `seq` delivered (the ack sent back). */
  private lastCommandSeq = 0;
  private lastFrameAt = 0;
  private readonly deadAfterMs: number;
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
    this.deadAfterMs = options.deadAfter
      ? Duration.toMillis(Duration.fromInputUnsafe(options.deadAfter))
      : Math.round(this.heartbeatMs * 2.5);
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
    this.heartbeatTimer = setInterval(() => this.tick(), this.heartbeatMs);
    (this.heartbeatTimer as { unref?: () => void }).unref?.();
  }

  /** Queue an event; sent immediately when connected, kept until acknowledged. */
  send(event: RunnerEvent): void {
    if (this.closed) return;
    this.nextSeq += 1;
    this.buffer.push({ seq: this.nextSeq, event: encodeRunnerEventObject(event) });
    if (this.buffer.length > this.maxBuffered) {
      const dropped = this.buffer.length - this.maxBuffered;
      this.buffer.splice(0, dropped);
      this.sentOnSocket = Math.max(0, this.sentOnSocket - dropped);
    }
    this.flush();
  }

  /** Heartbeat (carries the command ack) or, past `deadAfter` of silence, drop the socket. */
  private tick(): void {
    if (!this.isConnected) return;
    const silent = Date.now() - this.lastFrameAt;
    if (silent > this.deadAfterMs) {
      this.log(`no frame from the control plane for ${Math.round(silent / 1000)}s; dropping the connection`);
      const socket = this.socket;
      this.socket = undefined;
      this.opened = false;
      try {
        socket?.close(4001, "control plane unresponsive");
      } catch {
        // ignore
      }
      this.scheduleReconnect();
      return;
    }
    this.sendAck();
  }

  private sendAck(): void {
    this.trySend(JSON.stringify({ _tag: "Heartbeat", ack: this.lastCommandSeq }));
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

  /** Write every queued event not yet written to the current socket (they stay queued until acked). */
  private flush(): void {
    while (this.sentOnSocket < this.buffer.length) {
      const entry = this.buffer[this.sentOnSocket];
      if (entry === undefined) return;
      const frame = JSON.stringify({ ...(entry.event as object), seq: entry.seq, ack: this.lastCommandSeq });
      if (!this.trySend(frame)) return;
      this.sentOnSocket += 1;
    }
  }

  private acknowledge(ack: number): void {
    let n = 0;
    while (n < this.buffer.length && this.buffer[n]!.seq <= ack) n += 1;
    if (n === 0) return;
    this.buffer.splice(0, n);
    this.sentOnSocket = Math.max(0, this.sentOnSocket - n);
    if (this.buffer.length === 0) for (const waiter of this.drainWaiters.splice(0)) waiter();
  }

  private receive(data: unknown): void {
    this.lastFrameAt = Date.now();
    const text = frameText(data);
    const meta = text === undefined ? undefined : decodeMeta(text);
    const fields = meta && meta._tag === "Some" ? meta.value : {};
    if (fields.ack !== undefined) this.acknowledge(fields.ack);
    if (fields._tag === ACK_TAG) return;
    const command = decodeControlCommand(data);
    if (!command) {
      this.log(`ignored invalid control frame`);
      return;
    }
    if (fields.seq !== undefined) {
      if (fields.seq <= this.lastCommandSeq) {
        this.sendAck(); // a resend of a command already delivered
        return;
      }
      this.lastCommandSeq = fields.seq;
    }
    this.onCommand(command);
    if (fields.seq !== undefined) this.sendAck();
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
      this.lastFrameAt = Date.now();
      this.sentOnSocket = 0; // resend everything not yet acknowledged
      this.log(`connected (#${this.connections}); ${this.buffer.length} unacknowledged event(s) to send`);
      this.flush();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.receive(event.data);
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

