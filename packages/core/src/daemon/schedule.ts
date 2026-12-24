export const INTERVALS = {
  tickMs: 1_000,
  flushMs: 30_000,
  /** One upload batch runs for at most this long before the loop yields. */
  uploadBudgetMs: 20_000,
  /** Pause between upload batches so pull, flush, and scan can use the connection pool. */
  uploadLoopGapMs: 100,
  /** One tick indexes queued inbox files for at most this long. The rest wait for the next tick. */
  inboxBudgetMs: 15_000,
  heartbeatMs: 5 * 60_000,
  pullMs: 60_000,
  fastPullMs: 5_000,
  fullScanMs: 10 * 60_000,
  /**
   * A capture worker that is still running after this long is killed. A healthy
   * scan finishes well inside it; the cap only stops a scan from holding the
   * daemon forever.
   */
  captureWorkerMs: 30 * 60_000,
  /**
   * Kill the worker when its CPU time stops moving for this long. The hang we
   * have seen is an idle event loop, not a slow parse, so this fires first.
   */
  captureStallMs: 3 * 60_000,
  /** How often the parent samples the worker's CPU time. */
  captureStallPollMs: 15_000,
  /** First wait after a failed scan. Doubles until {@link captureRetryMaxMs}. */
  captureRetryMinMs: 60_000,
  /** Longest wait before the next scan after repeated failures. */
  captureRetryMaxMs: 10 * 60_000,
  reminderMs: 10 * 60_000,
  consolidationMs: 10 * 60_000,
  portraitMs: 24 * 60 * 60_000,
  searchMs: 60_000,
  /**
   * How often new chunks get vectors. Each pass starts the embedding worker (about
   * 0.6–1 GB) and it stays up for two idle minutes; on the one-minute search clock a
   * busy machine never let it exit. Keyword search covers fresh chunks in between.
   */
  vectorMs: 10 * 60_000,
  /** 邮箱收件箱的轮询间隔；支持推送的服务器会更早通知。 */
  mailMs: 60_000,
  /** 邮箱跨设备共享：和云盘对一遍的间隔。 */
  mailShareMs: 5 * 60_000,
  /** 知识库已经跟上时的轮询间隔。首次导入不走这个间隔,见 notionBackfillMs。 */
  notionMs: 5 * 60_000,
  /** 还有正文没拉完时,下一轮隔这么久再继续,把 tick 让给上传和同步。 */
  notionBackfillMs: 1_000,
  outputDebounceMs: 10_000,
  watchDebounceMs: 250,
  /**
   * Shortest gap between scans that file changes trigger. A running agent writes its
   * session file every few seconds; with the debounce alone every write started a new
   * capture worker (a fresh process, 100-200 MB), fourteen a minute.
   */
  watchMinGapMs: 15_000,
  /** Quiet period after the last topic-book change before Drive topic files sync. */
  topicFilesDebounceMs: 5 * 60_000,
  /** How often the web-session processor looks for idle `inbox/web-` sessions. */
  webSessionsMs: 60_000,
  /**
   * A subscription CLI that answers nothing twice in a row is paused for this long
   * before the next attempt, doubling on each further stall up to {@link cliStallMaxMs}.
   */
  cliStallMinMs: 10 * 60_000,
  cliStallMaxMs: 60 * 60_000,
  /** Sessions refined per pass. Calls run one after another, so this only sets how
   * often the pass pauses for `refineBackfillMs` between batches. */
  refineBackfillBatch: 8,
  /** Pause between backfill passes so the normal tick work keeps running. */
  refineBackfillMs: 15_000,
} as const;

/** `last === null` means the job has never run and is due immediately. */
export function intervalDue(last: number | null, now: number, everyMs: number): boolean {
  if (last === null) return true;
  return now - last >= everyMs;
}

/** SSE subscribers pull every 5 seconds. Otherwise the poll stays at 60 seconds. */
export function pullInterval(subscribers: number): number {
  return subscribers > 0 ? INTERVALS.fastPullMs : INTERVALS.pullMs;
}

/**
 * When a scan for a file change should run: after the debounce, but no sooner than
 * `watchMinGapMs` after the previous watch-triggered scan. Changes arriving meanwhile are
 * picked up by that scan, since a scan reads every file that changed.
 */
export function watchScanDelay(now: number, lastScanAt: number | null): number {
  const gapLeft = lastScanAt === null ? 0 : lastScanAt + INTERVALS.watchMinGapMs - now;
  return Math.max(INTERVALS.watchDebounceMs, gapLeft);
}
