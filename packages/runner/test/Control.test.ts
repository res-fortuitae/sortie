import type { ControlCommand, RunnerEvent } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  connectControl,
  ControlClient,
  controlUrlWithToken,
  decodeControlCommand,
  encodeRunnerEvent,
  type WebSocketLike,
} from "../src/Control.ts";

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: Array<string> = [];
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
  ) {}
  send(data: string) {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  receive(data: unknown) {
    this.onmessage?.({ data });
  }
}

const thought = (text: string): RunnerEvent => ({ _tag: "Thought", text, ephemeral: false });
const silent = () => {};

describe("ControlClient", () => {
  test("buffers while disconnected, flushes in order on (re)connect", async () => {
    const sockets: Array<FakeSocket> = [];
    const commands: Array<ControlCommand> = [];
    const client = new ControlClient(
      {
        url: "wss://worker.example/vm/s1/ws",
        token: "tok",
        initialReconnectDelay: "1 millis",
        maxReconnectDelay: "5 millis",
        log: silent,
        webSocket: (url, headers) => {
          const s = new FakeSocket(url, headers);
          sockets.push(s);
          return s;
        },
      },
      (c) => commands.push(c),
    );
    client.start();
    expect(sockets).toHaveLength(1);
    const first = sockets[0]!;
    expect(first.url).toBe("wss://worker.example/vm/s1/ws?token=tok");
    expect(first.headers).toEqual({ Authorization: "Bearer tok" });

    client.send({ _tag: "Hello", runnerVersion: "1" });
    client.send(thought("a"));
    expect(client.buffered).toBe(2);
    first.open();
    expect(first.sent.map((f) => JSON.parse(f)._tag)).toEqual(["Hello", "Thought"]);
    expect(first.sent.map((f) => JSON.parse(f).seq)).toEqual([1, 2]);
    // Kept until acknowledged; an ack drops everything up to it.
    expect(client.buffered).toBe(2);
    first.receive(JSON.stringify({ _tag: "Ack", ack: 1 }));
    expect(client.buffered).toBe(1);

    // "a" (seq 2) was written but never acknowledged: it is resent after the reconnect.
    first.drop();
    client.send(thought("b"));
    client.send(thought("c"));
    expect(client.buffered).toBe(3);
    await Bun.sleep(30);
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.open();
    expect(second.sent.map((f) => [JSON.parse(f).text, JSON.parse(f).seq])).toEqual([
      ["a", 2],
      ["b", 3],
      ["c", 4],
    ]);
    second.receive(JSON.stringify({ _tag: "Ack", ack: 4 }));
    expect(client.buffered).toBe(0);
    expect(client.connections).toBe(2);

    second.receive(JSON.stringify({ _tag: "Prompt", text: "more" }));
    second.receive("garbage");
    second.receive(new TextEncoder().encode(JSON.stringify({ _tag: "Stop" })));
    expect(commands).toEqual([{ _tag: "Prompt", text: "more" }, { _tag: "Stop" }]);
    client.close();
  });

  test("sequenced commands are delivered once and acknowledged", () => {
    let socket: FakeSocket | undefined;
    const commands: Array<ControlCommand> = [];
    const client = new ControlClient(
      { url: "ws://x/ws", token: "t", log: silent, webSocket: (u, h) => (socket = new FakeSocket(u, h)) },
      (c) => commands.push(c),
    );
    client.start();
    socket!.open();
    socket!.receive(JSON.stringify({ _tag: "Prompt", text: "one", seq: 1 }));
    socket!.receive(JSON.stringify({ _tag: "Prompt", text: "one", seq: 1 })); // resent after a reconnect
    socket!.receive(JSON.stringify({ _tag: "Prompt", text: "two", seq: 2 }));
    expect(commands.map((c) => (c._tag === "Prompt" ? c.text : c._tag))).toEqual(["one", "two"]);
    const acks = socket!.sent.map((f) => JSON.parse(f)).filter((f) => f._tag === "Heartbeat").map((f) => f.ack);
    expect(acks).toEqual([1, 1, 2]);
    // An Ack frame is transport-only: never a command (the runner treats unknown commands as Stop).
    socket!.receive(JSON.stringify({ _tag: "Ack", ack: 0 }));
    expect(commands).toHaveLength(2);
    // Later events carry the command ack too.
    client.send(thought("x"));
    expect(JSON.parse(socket!.sent.at(-1)!)).toMatchObject({ _tag: "Thought", seq: 1, ack: 2 });
    client.close();
  });

  test("a silent connection (no frame for deadAfter) is dropped and redialled", async () => {
    const sockets: Array<FakeSocket> = [];
    const logs: Array<string> = [];
    const client = new ControlClient(
      {
        url: "ws://x/ws",
        token: "t",
        heartbeatInterval: "10 millis",
        deadAfter: "35 millis",
        initialReconnectDelay: "1 millis",
        maxReconnectDelay: "2 millis",
        log: (m) => logs.push(m),
        webSocket: (u, h) => {
          const s = new FakeSocket(u, h);
          sockets.push(s);
          return s;
        },
      },
      () => {},
    );
    client.start();
    sockets[0]!.open();
    client.send(thought("in flight"));
    // The control plane answers for a while, then goes silent (partition): the socket still looks open.
    for (let i = 0; i < 3; i++) {
      await Bun.sleep(10);
      sockets[0]!.receive(JSON.stringify({ _tag: "Ack", ack: 0 }));
    }
    expect(sockets).toHaveLength(1);
    await Bun.sleep(80);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(logs.some((m) => m.startsWith("no frame from the control plane"))).toBe(true);
    const next = sockets.at(-1)!;
    next.open();
    // The unacknowledged event is resent on the new connection.
    expect(next.sent.map((f) => JSON.parse(f)).filter((f) => f._tag === "Thought").map((f) => f.text)).toEqual(["in flight"]);
    client.close();
  });

  test("bounded buffer drops the oldest events", () => {
    const client = new ControlClient(
      { url: "ws://x/ws", token: "t", maxBuffered: 2, log: silent, webSocket: (u, h) => new FakeSocket(u, h) },
      () => {},
    );
    client.start();
    client.send(thought("1"));
    client.send(thought("2"));
    client.send(thought("3"));
    expect(client.buffered).toBe(2);
    client.close();
  });

  test("drain resolves when flushed or on timeout", async () => {
    let socket: FakeSocket | undefined;
    const client = new ControlClient(
      {
        url: "ws://x/ws",
        token: "t",
        log: silent,
        webSocket: (u, h) => (socket = new FakeSocket(u, h)),
      },
      () => {},
    );
    client.start();
    client.send(thought("x"));
    const started = Date.now();
    await client.drain(20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    const drained = client.drain(5_000);
    socket!.open();
    socket!.receive(JSON.stringify({ _tag: "Ack", ack: 1 }));
    await drained;
    expect(client.buffered).toBe(0);
    client.close();
  });

  test("codec helpers", () => {
    expect(controlUrlWithToken("wss://h/vm/k/ws?x=1", "a b")).toBe("wss://h/vm/k/ws?x=1&token=a+b");
    expect(JSON.parse(encodeRunnerEvent({ _tag: "NothingToPush" }))).toEqual({ _tag: "NothingToPush" });
    expect(decodeControlCommand('{"_tag":"Nope"}')).toBeUndefined();
    expect(decodeControlCommand(42)).toBeUndefined();
  });
});

describe("connectControl against a real WebSocket server", () => {
  test("auth header + token param, events up, commands down, reconnect", async () => {
    const auth: Array<{ header: string | null; token: string | null }> = [];
    const received: Array<string> = [];
    const sockets: Array<Bun.ServerWebSocket<unknown>> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request, srv) {
        const url = new URL(request.url);
        auth.push({ header: request.headers.get("authorization"), token: url.searchParams.get("token") });
        return srv.upgrade(request) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          sockets.push(ws);
        },
        message(ws, message) {
          const frame = JSON.parse(String(message));
          if (frame._tag === "Heartbeat") return;
          received.push(String(message));
          ws.send(JSON.stringify({ _tag: "Ack", ack: frame.seq }));
        },
      },
    });
    try {
      const program = Effect.scoped(
        Effect.gen(function* () {
          const control = yield* connectControl({
            url: `ws://127.0.0.1:${server.port}/vm/s1/ws`,
            token: "sess",
            initialReconnectDelay: "10 millis",
            log: silent,
          });
          yield* control.send({ _tag: "Hello", runnerVersion: "1" });
          yield* Effect.promise(() => waitFor(() => received.length >= 1));
          sockets[0]!.send(JSON.stringify({ _tag: "Prompt", text: "next" }));
          // Server drops the connection; events sent meanwhile are buffered.
          sockets[0]!.close();
          yield* Effect.promise(() => Bun.sleep(5));
          yield* control.send(thought("while down"));
          yield* Effect.promise(() => waitFor(() => received.length >= 2));
          sockets[1]!.send(JSON.stringify({ _tag: "Stop" }));
          return yield* control.commands.pipe(Stream.take(2), Stream.runCollect);
        }),
      );
      const commands = await Effect.runPromise(program);
      expect(Array.from(commands)).toEqual([{ _tag: "Prompt", text: "next" }, { _tag: "Stop" }]);
      expect(received.map((r) => JSON.parse(r)._tag)).toEqual(["Hello", "Thought"]);
      expect(auth.length).toBe(2);
      for (const a of auth) expect(a).toEqual({ header: "Bearer sess", token: "sess" });
    } finally {
      server.stop(true);
    }
  });
});

const waitFor = async (predicate: () => boolean, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timeout");
    await Bun.sleep(5);
  }
};
