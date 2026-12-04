/**
 * Pure delivery state of the control channel (see `FrameMeta` in
 * @sortie/core): events keep their `seq` until acknowledged and are resent on
 * a new connection; a command `seq` is delivered once.
 */
import type { RunnerEvent } from "@sortie/core";

export interface OutboxEntry {
  readonly seq: number;
  readonly event: typeof RunnerEvent.Encoded;
}

export interface Outbox {
  readonly nextSeq: number;
  /** Not yet acknowledged, oldest first. */
  readonly entries: ReadonlyArray<OutboxEntry>;
  /** Highest `seq` written to the current connection. */
  readonly written: number;
  /** Highest command `seq` delivered. */
  readonly lastCommand: number;
}

export const emptyOutbox: Outbox = { nextSeq: 1, entries: [], written: 0, lastCommand: 0 };

const isProgress = ({ event }: OutboxEntry) => event._tag === "Thought" || event._tag === "Action";

/** Over `max`, the oldest progress event goes first; what changes session state is never dropped. */
export const enqueue = (outbox: Outbox, event: OutboxEntry["event"], max: number): Outbox => {
  const entries = [...outbox.entries, { seq: outbox.nextSeq, event }];
  const victim = entries.length > max ? entries.findIndex(isProgress) : -1;
  return {
    ...outbox,
    nextSeq: outbox.nextSeq + 1,
    entries: victim === -1 ? entries : entries.filter((_, index) => index !== victim),
  };
};

export const acknowledge = (outbox: Outbox, ack: number): Outbox => ({
  ...outbox,
  entries: outbox.entries.filter(({ seq }) => seq > ack),
});

/** A new connection: everything unacknowledged is to be written again. */
export const reconnected = (outbox: Outbox): Outbox => ({ ...outbox, written: 0 });

export const nextUnwritten = (outbox: Outbox): OutboxEntry | undefined =>
  outbox.entries.find(({ seq }) => seq > outbox.written);

export const markWritten = (outbox: Outbox, seq: number): Outbox => ({ ...outbox, written: seq });

/** Whether a command is new, and the state after it. */
export const acceptCommand = (outbox: Outbox, seq: number | undefined): readonly [accepted: boolean, Outbox] =>
  seq === undefined
    ? [true, outbox]
    : seq <= outbox.lastCommand
      ? [false, outbox]
      : [true, { ...outbox, lastCommand: seq }];
