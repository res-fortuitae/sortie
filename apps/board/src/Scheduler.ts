import type { Board } from "@vercel/board";

/** Verified for the pinned @vercel/board 0.64.0; not a custom Scheduler adapter. */
export const boardTimerCapabilities = {
  version: "0.64.0",
  customPostgresScheduler: false,
  supportedExternalScheduler: "@vercel/board/backend-postgres/scheduler-vercel",
  scheduledMessages: "persisted; internal rearm begins on the first normal backend call after restart",
  awaitableRearm: false,
  syncAndWatcherRetryRecovery: "not guaranteed by this adapter",
  workflowTimers: "owned by the durable coordinator, independent of Board timers",
} as const;

/**
 * A public read starts the default backend's catch-up after process restart.
 * It does not await all sends/retries or prove that every process-local retry was recovered.
 * Do not use Board scheduled messages as the feature workflow's job queue.
 */
export const initializeBoardTimers = async (board: Pick<Board, "schedules">): Promise<void> => {
  await board.schedules({});
};

export class UnsupportedBoardScheduler extends Error {
  constructor() {
    super("Board 0.64.0 exposes only its Vercel Queues scheduler factory; a custom Postgres timer adapter requires upstream support. Use durable coordinator jobs for workflow execution.");
    this.name = "UnsupportedBoardScheduler";
  }
}

/** Fail explicitly rather than pass a structurally valid but unusable Scheduler to postgres(). */
export const requireCustomBoardScheduler = (): never => {
  throw new UnsupportedBoardScheduler();
};
