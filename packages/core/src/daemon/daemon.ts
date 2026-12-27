import { createHash, randomUUID } from "node:crypto";
import { planSleep, prepareSleep, type SleepMode, type SleepStatus } from "../memory/sleep.js";
import { watch, type FSWatcher } from "node:fs";
import { foldEventsCached } from "../topics/book-cache.js";
import { access, chmod, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

import { Database } from "bun:sqlite";
import {
  DRIVE_PATHS,
  ulid,
  DEFAULT_UPLOAD_ACTIVE_INTERVAL_MINUTES,
  PROTOCOL_FEATURES,
  PROTOCOL_VERSION,
  conversationKey,
  createDefaultRoles,
  createDefaultSharedConfig,
  resolveWebProcessor,
  type Event,
  type EventOf,
  type EventType,
  type Roles,
  type SharedConfig,
} from "@you-brain/protocol";

import {
  allowCapturePath,
  captureSourceFilters,
  dshSessionsRoot,
  getAdapter,
  parseSourceFile,
} from "../adapters/index.js";
import {
  clearGoogleConnection,
  clearUserOAuthCredentials,
  createConfigSecretStore,
  createNamedSecretStore,
  createOAuthClientSecretStore,
  getLlmApiKey,
  isUsableOfficialOAuthClient,
  resolveOfficialOAuthClient,
  resolveSecretBackend,
  saveUserOAuthCredentials,
  setLlmApiKey,
  getSearchKey,
  setSearchKey,
  type SearchProvider,
  updateUserOAuthClientId,
  type SecretBackend,
} from "../auth/index.js";
import { applyCaptureRedaction } from "../capture/redact.js";
import { renderSessionMarkdown } from "../capture/normalize.js";
import {
  SESSION_SOURCES,
  YouBrainError,
  assertSupportedPlatform,
  loadLocalConfig,
  portraitFile,
  writeLocalConfig,
  type DeviceRole,
  type LocalConfig,
  type NormalizedSession,
  type SessionSource,
  type YouBrainPaths,
} from "../domain/index.js";
import type { DriveEntry, DrivePort } from "../drive/drive-port.js";
import { isInboxSessionFile } from "../drive/inbox-file.js";
import { readInboxSession } from "../mcp/local.js";
import { createDispatchHttpPort, HttpError, referencePortsFromDeps, handleApi, errorResponse } from "../http/handlers.js";
import { acpgwEnv, createAcpgwService, locateAcpgw, type AcpgwService } from "../acpgw/service.js";
import {
  RemoteTaskQueue,
  RemoteWebhookDispatcher,
  createToolHandlers,
  createLocalMcpServices,
  startRemoteMcpServer,
  type RemoteMcpServerHandle,
  type RemoteWorkerTask,
} from "../mcp/index.js";
import { resolveReference } from "../reference/index.js";
import { ChangeHub } from "../http/hub.js";
import {
  listPortraitSnapshots,
  readPortraitFile,
} from "../http/portrait-files.js";
import { createStoreReaders } from "../http/queries.js";
import { portraitCorrectionViews } from "../portrait/corrections.js";
import { UiPrefsStore } from "../ui-prefs/store.js";
import { startDaemonHttp, type DaemonHttpServer } from "../http/server.js";
import type {
  HttpDeps,
  DeckHttpPort,
  DispatchHttpPort,
} from "../http/deps.js";
import type {
  LlmKeyPutBody,
  SearchActivePutBody,
  SearchKeyPutBody,
  SearchSettings,
  LlmTestBody,
  GoogleLoginResult,
  GoogleLogoutResult,
  LlmTestResult,
  MorningDigestRegenerateResult,
  OAuthClientPublic,
  PortraitEvalView,
  OAuthClientPutBody,
  SearchRequest,
  StatusResponse,
  SyncActionResult,
  UploadActionInput,
  UploadActionResult,
  ZoneSettings,
} from "../http/types.js";
import { isCliNoOutputTimeout } from "../llm/cli/exec.js";
import {
  LLM_PRESETS,
  LlmAbortError,
  createLlmBackend,
  describeLlmSetupFailure,
  isCliProvider,
  LlmRequestError,
  LlmRetryQueue,
  type LlmRetryStatus,
  type LlmBackend,
  type LlmSetupWarning,
} from "../llm/index.js";
import { cliUnresponsiveWarning } from "../llm/setup-status.js";
import { OutputService } from "../output/service.js";
import { ProxyService } from "../proxy/index.js";
import {
  ConsolidationRejected,
  createDrivePortrait,
  emptyConsolidationState,
  consolidationSteps,
  executeConsolidation,
  mergeSuggestionLines,
  parseMergeSuggestions,
  parseTurnCursor,
  planTopicReorganization,
  PORTRAIT_TURNS_CURSOR,
  readTopicTranscripts,
  readTwinSessions,
  reorganizeEvents,
  reorganizeTopics,
  ReorganizeJob,
  reviewCodingProposals,
  reviewProbes,
  canAdoptFix,
  dropScoredProbe,
  DROPPED_PROBES_KEPT,
  formatEvalReport,
  markFixAdopted,
  withLiveProposals,
  type ConsolidationPortrait,
  type TwinEvalReport,
  saveTwinEdit,
  TWIN_LAYERS,
  TwinEditConflictError,
  TwinEditRejectedError,
  type ConsolidationEventInput,
  readConsolidateLease,
  writeConsolidateLease,
  MERGE_SUGGESTIONS_CURSOR,
  type ConsolidationState,
} from "../consolidate/index.js";
import { reminderDetailResponse } from "../reminders/detail.js";
import { foldEvents } from "../topics/fold.js";
import { compareEvents } from "../topics/order.js";
import { topicIsMuted } from "../reminders/due.js";
import { foldReminders } from "../reminders/fold.js";
import {
  REMINDER_REPLY_TEXT_MAX,
  createReminderReplyLog,
  readReminderReplies,
  type ReminderReplyRecord,
} from "../reminders/replies.js";
import {
  dueRemindersForDevice,
  regenerateMorningDigestForDevice,
  reminderActions,
  type DueDeviceInput,
} from "../reminders/run.js";
import {
  QuotaService,
  detectLocalAgents,
  readAntigravityQuota,
  readClaudeAccessToken,
  readClaudeUsage,
  readGrokQuota,
  readMagpieAccounts,
  readMagpieUsageLog,
} from "../quota/index.js";
import {
  RECALL_FRESH_MS,
  RECALL_HISTORY_CHARS,
  RECALL_HISTORY_SESSIONS,
  RECALL_QUERY_CHARS,
  RECALL_VOTE_HITS,
  RecallService,
  createRecallLog,
  recallHistoryId,
  stripRecallBoilerplate,
  type RecallDialogueTurn,
  type RecallHistoryItem,
  type RecallLogEntry,
} from "../recall/index.js";
import { localDayKey, MAX_CATCH_UP_DAYS, shiftDateKey } from "../consolidate/schedule.js";
import { resolveMergedTopic } from "../topics/zones.js";
import { timeZoneOffsetMinutes } from "../reminders/time.js";

import { CodingInjection, portraitConsentIds } from "../portrait/injection.js";
import { FilePortraitConsentStore, portraitConsentPath } from "../portrait/consent.js";
import { lookupProjectPortrait, syncSplitProjectFilesFromLocal } from "../portrait/projects-split.js";
import { PortraitService } from "../portrait/service.js";
import {
  createRefineEventFactory,
  defaultRefineIds,
  refineSession,
} from "../refine/index.js";
import type { CandidateTopic, OpenTodo, PreviousRefine } from "../refine/types.js";
import {
  E5_SMALL,
  ModelDownloadError,
  ProcessEmbedder,
  SearchService,
  assertSearchRange,
  embedWorkerCommand,
  ensureModelFiles,
  inScope,
  inboxScopePrefixes,
  missingModelFiles,
  type Embedder,
  type SearchDrive,
} from "../search/index.js";
import { RECENT_SESSION_MS, RecentSessions } from "../search/recent-sessions.js";
import { withSessionCounts } from "./topic-session-count.js";
import { SqliteStore } from "../store/sqlite-store.js";
import { zonedDayRange } from "../store/time.js";
import { EventLog } from "../sync/event-log.js";
import { readOutboxQueue, writeOutboxQueue } from "../sync/queue.js";
import { ProtocolSync } from "../sync/service.js";
import type { DeviceIdentity } from "../sync/types.js";
import {
  applyEvents,
  partitionTopics,
  persistTopicBook,
  recentSessionTitles,
  type ZonedTopic,
} from "../topics/index.js";
import {
  decideUpload,
  emptySchedule,
  noteActivity,
  noteUpload,
  type ScheduleState,
} from "../upload/schedule.js";
import { UploadService } from "../upload/upload-service.js";
import type { UploadIndex } from "../upload/types.js";
import { MailService } from "../mail/service.js";
import { PHONE_ID_PREFIX } from "../deck/phone-files.js";
import { MailShare } from "../mail/share.js";
import { MailTriage } from "../mail/triage.js";
import { handlePhoneMail } from "../mail/phone.js";
import { NotionService } from "../notion/service.js";
import {
  DEFAULT_CLIENT_ICE_SERVERS,
  DeckService,
  ProcessRemoteDesktopPort,
  type DeckServiceOptions,
} from "../deck/index.js";
import {
  dispatchIdentityStore,
  telegramRelayKeyStore,
  telegramRelayTokenStore,
  telegramTokenStore,
} from "../auth/telegram-secrets.js";
import {
  DeviceIdentity as DispatchDeviceIdentity,
  DispatchExecutor,
  DispatchHub,
  RelayMembersCache,
  type DispatchReadResult,
  type DispatchSender,
  type OutboxEntry,
} from "../dispatch/index.js";
import { writeFileAtomic } from "../domain/atomic.js";
import { repoOfCwd } from "../domain/session.js";
import { WIKI_TOPICS_DIR, readTopicPage } from "../wiki/index.js";
import { RelayAutoJoin, type TelegramDispatchNotice } from "../deck/telegram/index.js";
import { DEFAULT_T3_URL, normalizeT3Url } from "../deck/t3/index.js";
import { T3Automation } from "../deck/t3/automation.js";
import { T3ThreadWatcher } from "../deck/t3/watch.js";
import { createLlmTaskClassifier } from "../tasks/classify.js";
import { createDingTalkChat } from "../tasks/dingtalk-chat.js";
import { createDingTalkMinutes } from "../tasks/dingtalk-minutes.js";
import { createDingTalkSetup } from "../tasks/dingtalk-setup.js";
import { TaskGit } from "../tasks/git.js";
import { TaskService } from "../tasks/service.js";
import { TERMINAL_NOTIFY_PREF_KEY } from "../deck/session-notices.js";
import { createTty7TunnelHostHandler } from "../deck/tty7-tunnel.js";
import { SEARCH_CONFIG_FILE } from "../deck/dsh/runtime.js";
import { readSearchActive, writeSearchActive } from "../deck/dsh/search-config.js";
import { fetchMagpieModels } from "../deck/dsh/magpie.js";
import {
  captureGeneration,
  captureWorkerBinary,
  collectCaptureHits,
  sessionHash,
  waitCaptureChild,
  type CaptureCursorInput,
  type CaptureHit,
  type CaptureMeta,
  type CaptureScanRequest,
} from "./capture-scan.js";
import {
  type DaemonClock,
  systemDaemonClock,
} from "./clock.js";
import { ACTIVITY_EPOCH, decideDelivery } from "../reminders/delivery.js";
import { allocateCopied, appendCopied } from "./events.js";
import { moveStateAside, takeGoogleCredential } from "./account-switch.js";
import { openGoogleDrive } from "./google.js";
import { acquireDaemonLock } from "./lock.js";
import { startKeepAwake, type KeepAwakeHandle } from "./keep-awake.js";
import { libraryExcerpts } from "../harness/catalog.js";
import { isDispatchConnectionError } from "../dispatch/hub.js";
import { missionDevices } from "../harness/devices.js";
import { searchPublicWeb } from "../harness/network-tools.js";
import { phoneMission } from "../harness/phone.js";
import { MissionModels } from "../harness/models.js";
import { AlmaRuntime } from "../harness/alma.js";
import { MissionHarness } from "../harness/service.js";
import { UnifiedModelRegistry } from "../llm/registry.js";
import { MEMORY_FOLD_EVENT_TYPES, foldMemoryItems } from "../memory/index.js";
import { redactText } from "../capture/redact.js";
import { startMemoryTrace, traceStage } from "./memory-trace.js";
import { createStartupLog, type StartupLog } from "./startup-log.js";
import {
  keepLocalLlm,
  readRolesFile,
  readSharedFile,
  sharedWithoutLlm,
  writeJsonFile,
} from "./local-state.js";
import {
  TOPIC_FILES_MANIFEST,
  TOPIC_FILES_SWEPT_AT,
  emptyTopicFilesResult,
  syncTopicFiles,
  type TopicFilesResult,
} from "../topic-files/sync.js";
import { INTERVALS, intervalDue, pullInterval, watchScanDelay } from "./schedule.js";
import {
  WEB_SESSION_BATCH,
  WEB_SESSION_CONCURRENCY,
  countUnrefinedWebSessions,
  isWebInboxPath,
  listWebInbox,
  pendingWebSessions,
  rememberWebInbox,
} from "../web-sessions/index.js";
import { frontmatter, parseWebSession } from "../web-sessions/parse.js";
import { describeSyncFailure, isDriveUnreachable } from "./sync-error.js";
import type { SecretStore } from "../auth/index.js";

const APP_VERSION = "0.1.0";
const BACKFILL_CURSOR = "capture.backfill";
const PORTRAIT_PULLED_AT_CURSOR = "portrait.pulled_at";
/** Twin layers the user may edit by hand in the app. */
const EDITABLE_TWIN_LAYERS = TWIN_LAYERS;
/** A stuck Drive read must not hold `/api/status` longer than the shell's read timeout. */
const STATUS_DRIVE_WAIT_MS = 1_000;
/** 本机记录的最近一次沉淀完成时间（供 /api/status 在 Drive 慢或未就绪时 SWR 降级）。 */
const CONSOLIDATION_LAST_FINISHED_CURSOR = "consolidate.last_finished_at";
/** `/api/status` 聚合是秒级操作;这个窗口内的重复调用共享同一份结果。 */
const STATUS_CACHE_MS = 1_000;
/** 沉淀租约文件一天才写一次;读它是 Drive 网络往返,不必每次状态都打。 */
const CONSOLIDATION_CACHE_MS = 30_000;
/** Inbox files downloaded at the same time while draining the index queue. */
const INBOX_READ_CONCURRENCY = 8;
/**
 * How far back the refine backfill reaches.
 *
 * Every session in the window costs one model call, and history deeper than a week
 * mostly adds noise: a library can hold hundreds of short image-generation sessions that
 * would each become a topic of their own without saying anything about the user. The
 * original transcripts are uploaded and searchable regardless — this only limits what
 * gets turned into topics and portrait material.
 */
const REFINE_BACKFILL_WINDOW_DAYS = 7;
/** HTTP 后端提炼单次调用的超时（后端默认 60 秒对长会话不够）。 */
const REFINE_HTTP_TIMEOUT_MS = 180_000;
/**
 * 沉淀单次调用的超时。沉淀的概要和分身请求更长，且 magpie 上游延迟波动大
 * （实测 4～212 秒），60 秒默认会让 topic_summaries 和 portrait 反复超时。
 */
const CONSOLIDATE_HTTP_TIMEOUT_MS = 300_000;
/** 沉淀 SSE 流式首包超时（实测 magpie 约 3s 首事件，留足大请求思考时间）。 */
const CONSOLIDATE_FIRST_CHUNK_TIMEOUT_MS = 120_000;
/** 沉淀 SSE 流式空闲超时（实测事件间隔 ≤2s，代理静默断流 60s 内快速重试）。 */
const CONSOLIDATE_IDLE_TIMEOUT_MS = 60_000;
/** 提炼连续失败这么多次才在状态页报错；之前的失败交给自动重试。 */
const REFINE_ERROR_MIN_ATTEMPTS = 3;

function isPersistentRefineFailure(job: LlmRetryStatus): boolean {
  return job.exhausted || !job.retryable || job.attempts >= REFINE_ERROR_MIN_ATTEMPTS;
}

/** 传给记忆判断的回复条数上限；服务侧再按时效过滤并截到 RECALL_REPLIES。 */
const RECALL_REPLY_PORT_LIMIT = 20;

/**
 * Cursor key holding the file fingerprint of the last capture scan.
 *
 * Without it, every restart forgets which files were already parsed and re-reads the
 * whole library: a 9,000-file scan takes minutes, and a scan that long starves the
 * upload pass that shares the tick. The fingerprints let a restart skip straight to
 * the files that changed.
 */
const CAPTURE_FILES_CURSOR = "capture.files";

/**
 * Cursor key set when a pull saw `inbox/web-*` files. A device that is not the web
 * processor does not download them, so the status warning about a missing processor
 * cannot rely on the local index.
 */
const WEB_INBOX_SEEN_CURSOR = "webinbox.seen";

/** Cursor key remembering the modified time at which an inbox file was last indexed. */
function inboxIndexedKey(fileId: string): string {
  return `inbox.indexed.${fileId}`;
}

/**
 * Inbox files still waiting to be indexed. Pull advances `sync.drive` before these
 * are read, so the queue has to live in the store or a restart would skip them.
 */
const INBOX_PENDING_CURSOR = "inbox.pending";
const ANALYSIS_INBOX_CURSOR = "inbox.analysis.v1";

interface InboxPendingFile {
  id: string;
  path: string;
  modifiedTime: string;
  mimeType?: string;
}

function readInboxPending(store: SqliteStore): InboxPendingFile[] {
  const raw = store.getCursor(INBOX_PENDING_CURSOR);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const files: InboxPendingFile[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || row.id.length === 0) continue;
      if (typeof row.path !== "string" || typeof row.modifiedTime !== "string") continue;
      const file: InboxPendingFile = {
        id: row.id,
        path: row.path,
        modifiedTime: row.modifiedTime,
      };
      if (typeof row.mimeType === "string") file.mimeType = row.mimeType;
      files.push(file);
    }
    return files;
  } catch {
    return [];
  }
}

function writeInboxPending(store: SqliteStore, files: readonly InboxPendingFile[]): void {
  const body = files.map((file) => {
    const row: InboxPendingFile = {
      id: file.id,
      path: file.path,
      modifiedTime: file.modifiedTime,
    };
    if (file.mimeType !== undefined) row.mimeType = file.mimeType;
    return row;
  });
  store.setCursor(INBOX_PENDING_CURSOR, JSON.stringify(body));
}

function inboxPendingEntry(file: InboxPendingFile): DriveEntry {
  return {
    id: file.id,
    path: file.path,
    mimeType: file.mimeType ?? "text/markdown",
    size: 0,
    createdTime: file.modifiedTime,
    modifiedTime: file.modifiedTime,
    etag: "",
    md5Checksum: "",
    appProperties: {},
  };
}

/** Cursor holding the Google account this device's local data belongs to, set at sign-out. */
const DRIVE_ACCOUNT_CURSOR = "account.drive";
/** How long a reachability check waits before Drive counts as unreachable. */
const DRIVE_PROBE_MS = 5_000;
/** A failed sync does not probe again until this long after the last check. */
const DRIVE_PROBE_GAP_MS = 15_000;
/** Stop proceeds even if Drive or the model probe is still hanging. */
const BACKGROUND_STOP_MS = 3_000;
/**
 * How often the subscription allowances are re-read. A busy agent burns through a lot in
 * minutes, so once a minute; a read takes about ten seconds and never overlaps another.
 */
const QUOTA_REFRESH_MS = 60_000;

export interface DaemonOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  hostname?: string;
  /** 首次创建配置时的角色。已存在的 config.toml 以文件里的 role 为准。 */
  role?: DeviceRole;
  clock?: DaemonClock;
  /** `undefined` tries Google Drive. `null` stays unauthorized without touching the keychain. */
  drive?: DrivePort | null;
  /** `undefined` builds a backend from config. `null` skips refine. */
  llm?: LlmBackend | null;
  embedder?: Embedder;
  sourceRoots?: Partial<Record<SessionSource, string[]>>;
  staticDir?: string;
  /** Listen for SIGINT and SIGTERM. Default false so tests can call stop(). */
  signals?: boolean;
  /** Test injection. Shortens subscription CLI calls so a silent hang fails quickly. */
  llmTimeoutMs?: number;
  /** Test seam: override per-step timeout budget for consolidation. */
  consolidationStepBudgetMs?: number;
  /** Test seam: override how long `/api/status` waits for Drive lease reads before returning SWR fallback. */
  statusDriveWaitMs?: number;
  /** Test injection. Widens the refine window so a test can set up older history. */
  refineBackfillWindowDays?: number;
  secrets?: SecretStore;
  appVersion?: string;
  /** Default true. Tests set false so discovery is driven only by scan() and the 10 minute timer. */
  watch?: boolean;
  port?: number;
  /** Test injection. Defaults to openGoogleDrive. Tests must not open a browser. */  googleOpen?: typeof openGoogleDrive;
  /** Test injection. Defaults to the global fetch. Tests must not reach Google. */
  revokeFetch?: typeof fetch;
  /** macOS 下是否阻止系统空闲休眠（默认 true，也可通过 YOU_BRAIN_KEEP_AWAKE=0 关闭）。 */
  keepAwake?: boolean;
}

interface LiveSession {
  source: SessionSource;
  conversationId: string;
  device: string;
  startedAt: string;
  updatedAt: string;
  sourcePath: string;
  turnCount: number;
  hash: string;
  schedule: ScheduleState;
  includeSubagents: boolean;
  keepToolCalls: boolean;
  redact: boolean;
}

/** How much of a transcript is read to find its working directory. */
const REPO_HEAD_BYTES = 64 * 1024;

interface CaptureFileCursor {
  stamp: string;
  key: string | null;
  generation: string;
  /**
   * Session metadata recorded with the fingerprint. Restoring it puts the session back
   * in the live map after a restart, so an unchanged file is neither re-parsed nor
   * uploaded again.
   */
  meta?: CaptureMeta;
}

/** Session metadata as stored in a fingerprint. Anything unexpected is dropped. */
function readCaptureMeta(value: unknown): CaptureMeta | null {
  if (!value || typeof value !== "object") return null;
  const meta = value as Record<string, unknown>;
  const text = (key: string): string | null =>
    typeof meta[key] === "string" && (meta[key] as string).length > 0 ? (meta[key] as string) : null;
  const num = (key: string): number | null =>
    typeof meta[key] === "number" && Number.isFinite(meta[key] as number)
      ? (meta[key] as number)
      : null;
  const source = text("source");
  const conversationId = text("conversationId");
  const device = text("device");
  const startedAt = text("startedAt");
  const updatedAt = text("updatedAt");
  const sourcePath = text("sourcePath");
  const hash = text("hash");
  const turnCount = num("turnCount");
  if (
    !source ||
    !conversationId ||
    !device ||
    !startedAt ||
    !updatedAt ||
    !sourcePath ||
    !hash ||
    turnCount === null
  ) {
    return null;
  }
  return {
    source: source as CaptureMeta["source"],
    conversationId,
    device,
    startedAt,
    updatedAt,
    sourcePath,
    turnCount,
    hash,
    includeSubagents: meta.includeSubagents === true,
    keepToolCalls: meta.keepToolCalls === true,
    redact: meta.redact !== false,
  };
}

/** One stored fingerprint, or null when it is malformed. */
function readCaptureFile(value: unknown): CaptureFileCursor | null {
  if (!value || typeof value !== "object") return null;
  const cursor = value as {
    stamp?: unknown;
    key?: unknown;
    generation?: unknown;
    meta?: unknown;
  };
  if (typeof cursor.stamp !== "string" || typeof cursor.generation !== "string") return null;
  if (cursor.key !== null && typeof cursor.key !== "string") return null;
  const meta = readCaptureMeta(cursor.meta);
  return {
    stamp: cursor.stamp,
    key: cursor.key as string | null,
    generation: cursor.generation,
    ...(meta ? { meta } : {}),
  };
}

/**
 * Reads back the fingerprints written by {@link YouBrainDaemon#rememberCaptureFiles}. A
 * malformed row is skipped and its path returned in `bad`, so it can be dropped; at worst
 * that file is parsed again.
 */
function readCaptureFileRows(
  rows: ReadonlyArray<{ path: string; value: string }>,
): { files: Map<string, CaptureFileCursor>; bad: string[] } {
  const files = new Map<string, CaptureFileCursor>();
  const bad: string[] = [];
  for (const row of rows) {
    let cursor: CaptureFileCursor | null = null;
    try {
      cursor = readCaptureFile(JSON.parse(row.value) as unknown);
    } catch {
      cursor = null;
    }
    if (cursor && row.path.length > 0) files.set(row.path, cursor);
    else bad.push(row.path);
  }
  return { files, bad };
}

/**
 * Reads the single `capture.files` cursor that held every fingerprint before they had a
 * table. Unreadable or malformed data yields an empty map, which only costs one full scan.
 */
function readLegacyCaptureFiles(raw: string | null): Map<string, CaptureFileCursor> {
  const files = new Map<string, CaptureFileCursor>();
  if (!raw) return files;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return files;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [path, value] = entry as [unknown, unknown];
      if (typeof path !== "string" || path.length === 0) continue;
      const cursor = readCaptureFile(value);
      if (cursor) files.set(path, cursor);
    }
  } catch {
    return new Map();
  }
  return files;
}

/**
 * Starts the embed worker on first use. A missing model is downloaded here, in
 * the background, and callers are refused until it is on disk: the worker only
 * ever loads local files, and no embed call waits on a download.
 */
class LazyEmbedder implements Embedder {
  readonly model = E5_SMALL.model;
  readonly revision = E5_SMALL.revision;
  readonly dimensions = E5_SMALL.dimensions;
  #inner: Embedder | null = null;
  #close: (() => Promise<void>) | null = null;
  #loading: Promise<Embedder> | null = null;
  #closed = false;
  #filesReady = false;
  #download: Promise<void> | null = null;
  readonly #abortDownload = new AbortController();

  constructor(private readonly cacheDir: string) {}

  embedQuery(text: string): Promise<number[]> {
    return this.#run((inner) => inner.embedQuery(text));
  }

  embedPassages(texts: string[]): Promise<number[][]> {
    return this.#run((inner) => inner.embedPassages(texts));
  }

  reset(): void {
    this.#inner?.reset?.();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#abortDownload.abort();
    try {
      await this.#loading;
    } catch {
      // A failed load has nothing to stop.
    }
    await this.#close?.();
  }

  async #run<T>(call: (inner: Embedder) => Promise<T>): Promise<T> {
    try {
      return await call(await this.#load());
    } catch (error) {
      // The worker deletes damaged files. Look at the disk again next time.
      this.#filesReady = false;
      throw error;
    }
  }

  async #load(): Promise<Embedder> {
    if (this.#closed) throw new Error("embed worker is closed");
    await this.#requireModelFiles();
    if (this.#inner) return this.#inner;
    this.#loading ??= this.#open().then((inner) => {
      this.#inner = inner;
      return inner;
    });
    return this.#loading;
  }

  async #requireModelFiles(): Promise<void> {
    if (this.#filesReady) return;
    if (!this.#download) {
      if ((await missingModelFiles(this.cacheDir, this)).length === 0) {
        this.#filesReady = true;
        return;
      }
      // A failure is not kept: the next call checks the disk and starts over.
      this.#download ??= ensureModelFiles(this.cacheDir, this, {
        signal: this.#abortDownload.signal,
      })
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          this.#download = null;
        });
    }
    throw new ModelDownloadError("embedding model is downloading");
  }

  async #open(): Promise<Embedder> {
    const inner = new ProcessEmbedder({
      model: this.model,
      revision: this.revision,
      dimensions: this.dimensions,
      cacheDir: this.cacheDir,
      command: embedWorkerCommand(),
    });
    this.#close = () => inner.close();
    if (this.#closed) await inner.close();
    return inner;
  }
}

/** Semantic off never constructs an embedder, including an injected one. */
export function resolveDaemonEmbedder(options: {
  semantic: boolean;
  injected?: Embedder;
  openDefault: () => Embedder;
}): Embedder | null {
  if (!options.semantic) return null;
  return options.injected ?? options.openDefault();
}

const DISPATCH_DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const DISPATCH_SUMMARY_LIMIT = 1_500;
const DISPATCH_DEDUP_LIMIT = 500;

/** 解析本机稳定的派活/中转设备 ID：优先沿用 telegram.json 的 relay.deviceId，再读 dispatch/device-id，否则新生成并写入（0600）。 */
export async function resolveDispatchDeviceId(dataDir: string): Promise<string> {
  const idFile = join(dataDir, "dispatch", "device-id");
  let fromTelegram: string | null = null;
  try {
    const raw = JSON.parse(await readFile(join(dataDir, "deck", "telegram.json"), "utf8")) as {
      relay?: { deviceId?: unknown } | null;
    };
    const candidate = typeof raw?.relay?.deviceId === "string" ? raw.relay.deviceId.trim() : "";
    if (DISPATCH_DEVICE_ID_PATTERN.test(candidate)) fromTelegram = candidate;
  } catch {
    // telegram.json 不存在或损坏时回落到 device-id 文件。
  }
  if (fromTelegram) {
    try {
      await access(idFile);
    } catch {
      await writeFileAtomic(idFile, `${fromTelegram}\n`, { mode: 0o600 });
      await chmod(idFile, 0o600);
    }
    return fromTelegram;
  }
  try {
    const saved = (await readFile(idFile, "utf8")).trim();
    if (DISPATCH_DEVICE_ID_PATTERN.test(saved)) return saved;
  } catch {
    // 文件不存在或不可读时新生成。
  }
  const generated = randomUUID();
  await writeFileAtomic(idFile, `${generated}\n`, { mode: 0o600 });
  await chmod(idFile, 0o600);
  return generated;
}

/** 构造 DispatchHub.onEvent 处理器：去重（dispatchId + 状态 + latestRun），拉摘要并截到 1500 字后推 Telegram。 */
export function createDispatchEventHandler(deps: {
  read(dispatchId: string): Promise<DispatchReadResult>;
  push(notice: TelegramDispatchNotice): void;
  onChange?(): void;
}): {
  onEvent(entry: OutboxEntry, event: { kind: string; data: unknown }): Promise<void>;
  reset(dispatchId: string): void;
} {
  const lastNotice = new Map<string, string>();
  const pushedWithRun = new Set<string>();

  return {
    reset(dispatchId: string) {
      lastNotice.delete(dispatchId);
    },
    async onEvent(entry: OutboxEntry, event: { kind: string; data: unknown }) {
      deps.onChange?.();
      if (event.kind !== "thread.status") return;
      const data =
        event.data && typeof event.data === "object" && !Array.isArray(event.data)
          ? (event.data as Record<string, unknown>)
          : {};
      const rawStatus = typeof data.status === "string" ? data.status : "";
      if (
        rawStatus === "preparing" ||
        rawStatus === "queued" ||
        rawStatus === "starting" ||
        rawStatus === "running" ||
        rawStatus === "planning"
      ) {
        lastNotice.delete(entry.dispatchId);
        return;
      }
      const kind: "done" | "waiting" | "failed" | null =
        rawStatus === "completed" || rawStatus === "ready" || rawStatus === "done"
          ? "done"
          : rawStatus === "waiting"
            ? "waiting"
            : rawStatus === "failed"
              ? "failed"
              : null;
      if (kind === null) return;

      const latestRun =
        typeof data.latestRunId === "string"
          ? data.latestRunId
          : typeof data.latestRun === "string"
            ? data.latestRun
            : "";
      const dedupKey = `${entry.dispatchId}\0${kind}\0${latestRun}`;
      if (latestRun !== "") {
        if (pushedWithRun.has(dedupKey)) return;
        pushedWithRun.add(dedupKey);
        if (pushedWithRun.size > DISPATCH_DEDUP_LIMIT) {
          pushedWithRun.delete(pushedWithRun.values().next().value!);
        }
      } else if (lastNotice.get(entry.dispatchId) === dedupKey) {
        return;
      }
      lastNotice.set(entry.dispatchId, dedupKey);

      const eventTitle = typeof data.title === "string" && data.title.trim() !== "" ? data.title : entry.title;
      const eventLink = typeof data.link === "string" && data.link.trim() !== "" ? data.link : null;

      let rawBody = "";
      let link = eventLink ?? entry.threadUrl ?? null;
      const read = await deps.read(entry.dispatchId).catch(() => null);
      if (read?.ok) {
        rawBody = read.summary.trim();
        if (kind === "failed" && rawBody === "" && read.error) rawBody = read.error.trim();
        if (read.link) link = read.link;
      }
      const body =
        rawBody.length > DISPATCH_SUMMARY_LIMIT ? `${rawBody.slice(0, DISPATCH_SUMMARY_LIMIT)}…` : rawBody;
      deps.push({
        dispatchId: entry.dispatchId,
        deviceName: entry.deviceName,
        title: eventTitle,
        kind,
        ...(body !== "" ? { body } : {}),
        link,
      });
    },
  };
}

export async function startDaemon(options: DaemonOptions = {}): Promise<YouBrainDaemon> {
  if (process.env.YOU_BRAIN_CAPTURE_WORKER === "1") {
    const { runCaptureWorker } = await import("./capture-scan.js");
    await runCaptureWorker();
    process.exit(0);
  }
  const daemon = new YouBrainDaemon(options);
  try {
    await daemon.start();
  } catch (error) {
    await daemon.stop();
    throw error;
  }
  return daemon;
}

/**
 * Background Drive push for one config file. Pushes run one at a time. A value that
 * arrives during a push replaces the one still waiting, so only the newest is sent.
 * A failed value stays waiting until `retry()`.
 */
class ConfigPush<T> {
  #waiting: { value: T } | null = null;
  #running: Promise<void> | null = null;

  constructor(
    private readonly send: (value: T) => Promise<void>,
    private readonly outcome: (failure: { error: unknown } | null) => void,
  ) {}

  submit(value: T): void {
    this.#waiting = { value };
    this.retry();
  }

  /** Starts a push only when a value is waiting and none is running. */
  retry(): void {
    if (!this.#waiting || this.#running) return;
    this.#running = this.#drain().finally(() => {
      this.#running = null;
    });
  }

  settled(): Promise<void> {
    return this.#running ?? Promise.resolve();
  }

  async #drain(): Promise<void> {
    for (let job = this.#waiting; job; job = this.#waiting) {
      try {
        await this.send(job.value);
      } catch (error) {
        this.outcome({ error });
        return;
      }
      // A newer value may have arrived during the push. Keep it for the next loop turn.
      if (this.#waiting === job) this.#waiting = null;
      this.outcome(null);
    }
  }
}

export class YouBrainDaemon {
  #missions: MissionHarness | null = null;
  #models: UnifiedModelRegistry | null = null;
  #syncingFromLegacy = false;
  readonly changes = new ChangeHub();
  readonly closed: Promise<void>;
  port = 0;
  token = "";
  baseUrl = "";

  readonly #options: DaemonOptions;
  readonly #clock: DaemonClock;
  readonly #homeDir: string;
  readonly #platform: "darwin" | "linux";
  readonly #env: NodeJS.ProcessEnv;
  readonly #appVersion: string;
  /** acpgw 阶段设置；模型列表的缓存跟着它走，所以整个 daemon 只建一个。 */
  #acpgw: AcpgwService | null = null;
  readonly #watchEnabled: boolean;
  #local!: LocalConfig;
  #paths!: YouBrainPaths;
  #configFile = "";
  /** 无界面服务器上钥匙串不可用，改用文件后端。 */
  #secretBackend: SecretBackend = {};
  #shared: SharedConfig = createDefaultSharedConfig();
  #roles: Roles = createDefaultRoles();
  #zone: ZoneSettings = {
    timeZone: createDefaultRoles().timezone,
    activeLimit: createDefaultSharedConfig().topics.activeLimit,
    historyDays: createDefaultSharedConfig().topics.historyDays,
  };
  #store: SqliteStore | null = null;
  #drive: DrivePort | null = null;
  #driveReachable = false;
  #driveProbe: Promise<void> | null = null;
  #driveProbedAt = 0;
  #sync: ProtocolSync | null = null;
  #log: EventLog | null = null;
  #search: SearchService | null = null;
  #searchDb: Database | null = null;
  #searchSemantic: boolean | null = null;
  #memoryEmbedder: Embedder | null = null;
  #embedderClose: (() => Promise<void>) | null = null;
  #notion: NotionService | null = null;
  #mail: MailService | null = null;
  #mailTriage: MailTriage | null = null;
  #mailShare: MailShare | null = null;
  #deck: DeckService | null = null;
  #cachedHttpDeps: HttpDeps | null = null;
  #remoteTasks: RemoteTaskQueue | null = null;
  #remoteMcp: RemoteMcpServerHandle | null = null;
  #relayAutoJoin: RelayAutoJoin | null = null;
  #tasks: TaskService | null = null;
  #taskAutomation: T3Automation | null = null;
  #proxy: ProxyService | null = null;
  /** T3 会话监视：Telegram 已绑定时把「做完一轮 / 等你处理」推到手机。 */
  #t3Watch: T3ThreadWatcher | null = null;
  /** 跨设备派活（稳定设备 ID、令牌、Ed25519 身份、执行器与中枢）。 */
  #dispatchDeviceId: string | null = null;
  #dispatchRelayToken: SecretStore | null = null;
  #dispatchIdentity: DispatchDeviceIdentity | null = null;
  #dispatchExecutor: DispatchExecutor | null = null;
  /** 云盘里登记的入网设备（不含本机），信任入网设备时用来验签；一分钟内复用，读不到时沿用旧缓存或本地持久化缓存。 */
  #dispatchMembers: { accountKey: string; list: DispatchSender[]; at: number } | null = null;
  #dispatchMembersRefreshing: Promise<DispatchSender[]> | null = null;
  #dispatchMembersCache: RelayMembersCache | null = null;
  #dispatchProjectsCache: Array<{ id: string; name: string }> = [];
  #dispatchProjectsRefreshing: Promise<Array<{ id: string; name: string }>> | null = null;
  /** 本机派活身份已登记进云盘（本次进程内）。 */
  #dispatchMemberPublished: string | null = null;
  #dispatchTrustRunning: Promise<void> | null = null;
  #dispatchHub: DispatchHub | null = null;
  #dispatchPort: DispatchHttpPort | null = null;
  #dispatchEvents: ReturnType<typeof createDispatchEventHandler> | null = null;
  #uiPrefs: UiPrefsStore | null = null;
  #uploader: UploadService | null = null;
  #portrait: PortraitService | null = null;
  #coding: CodingInjection | null = null;
  #consent: FilePortraitConsentStore | null = null;
  #output: OutputService | null = null;
  #llm: LlmBackend | null = null;
  readonly #reorganizeJob = new ReorganizeJob({ now: () => this.#clock.now().toISOString() });
  #llmWarning: LlmSetupWarning | null = null;
  #llmOverride: LlmBackend | null | undefined;
  /** Consecutive timeouts that produced no stdout and no stderr. */
  #cliSilentStreak = 0;
  /** How many stalls so far. Drives the backoff, so a long outage keeps backing off. */
  #cliStalls = 0;
  /**
   * A silent CLI pauses refine until this moment instead of disabling it forever.
   * Two silent timeouts usually mean the CLI is signed out or the network dropped,
   * and both can be fixed while the process keeps running.
   */
  #cliPausedUntilMs = 0;
  #retry: LlmRetryQueue<string>;

  /** True while a stalled CLI is being waited out. */
  #cliPaused(): boolean {
    return this.#clock.nowMs() < this.#cliPausedUntilMs;
  }
  #http: DaemonHttpServer | null = null;
  #lockRelease: (() => Promise<void>) | null = null;
  #live = new Map<string, LiveSession>();
  readonly #recentSessions = new RecentSessions();
  #pendingDsh = new Map<string, CaptureMeta>();
  #dshCheckedAt = 0;
  #dshChanged = true;
  #dshCheck: Promise<void> | null = null;
  #files = new Map<string, CaptureFileCursor>();
  /** Working directory name per session key: read from file heads once, then kept up to date. */
  readonly #repos = new Map<string, string>();
  #reposRead: Promise<void> | null = null;
  /** Fingerprints changed or dropped since they were last written, so a scan writes only those. */
  #filesDirty = new Set<string>();
  #filesRemoved = new Set<string>();
  /** The pre-table `capture.files` cursor is still there, to delete once its rows are written. */
  #legacyFilesCursor = false;
  #watchers: FSWatcher[] = [];
  #watchTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the last scan a file change triggered started; spaces the next by watchMinGapMs. */
  #lastWatchScanAt: number | null = null;
  /** A watch-triggered scan sits in the work chain and has not started yet. */
  #watchScanQueued = false;
  #stopMemoryTrace: (() => void) | null = null;
  #keepAwake: KeepAwakeHandle | null = null;
  #memoryTracePath: string | null = null;

  /** Runs a background stage; with YOU_BRAIN_MEMORY_TRACE=1 also records what it allocated. */
  #traced<T>(name: string, run: () => Promise<T>): Promise<T> {
    return this.#memoryTracePath === null ? run() : traceStage(this.#memoryTracePath, name, run);
  }
  #timer: { cancel(): void } | null = null;
  #chain: Promise<void> = Promise.resolve();
  #stopped = false;
  #abort = new AbortController();
  #started = false;
  /** False until Drive open/register has finished. Status reports reachable `null`. */
  #driveKnown = false;
  /** Set while an interactive Google login waits for the browser. Only one runs at a time. */
  #loginFlow: Promise<string> | null = null;
  /** 无界面登录时拿到的授权链接，等 #googleLogin 返回时一并交给界面。 */
  #pendingAuthorization: { url: string; tunnel: string | null } | undefined;
  /** Set once a switch has signed out. Stop then moves the state database aside. */
  #resetStateOnStop = false;
  /** False until LLM setup has finished. Status omits the setup warning. */
  #llmKnown = false;
  /** Drive and model setup. Stop does not wait on this past {@link BACKGROUND_STOP_MS}. */
  #online: Promise<void> = Promise.resolve();
  /** `#online` plus the first scan. `settled()` waits for this. */
  #services: Promise<void> = Promise.resolve();
  #stopPromise: Promise<void> | null = null;
  #resolveClosed: () => void = () => undefined;
  #onSignal: (() => void) | null = null;
  #lastFullScan: number | null = null;
  /** Earliest time a scan may start after a worker failure. */
  #scanNotBefore = 0;
  #scanFailures = 0;
  #lastFlush: number | null = null;
  #lastHeartbeat: number | null = null;
  #lastPull: number | null = null;
  #lastPortrait: number | null = null;
  #lastSearch: number | null = null;
  #lastVector: number | null = null;
  #lastNotionSync: number | null = null;
  #lastMail: number | null = null;
  #lastReminders: number | null = null;
  #lastConsolidation: number | null = null;
  #lastWebSessions: number | null = null;
  #lastRefineBackfill: number | null = null;
  /** Sessions uploaded after this process started are the live path's job, not the backfill's. */
  #bootedAtMs: number | null = null;
  #consolidationState: ConsolidationState = emptyConsolidationState();
  /** Latest keyboard, pointer, or captured-session time. Not the heartbeat clock. */
  #lastActivityAt: string | null = null;
  /** Device-table activity from before this process wrote a row. */
  #preservedActivityAt: string | null = null;
  #preservedLoaded = false;
  #lastSyncAt: string | null = null;
  #lastSyncError: { message: string; at: string } | null = null;
  #statusCache: { at: number; value: StatusResponse } | null = null;
  #statusInFlight: Promise<StatusResponse> | null = null;
  /** Bumps when account state changes, so a status read already in flight cannot refill a stale cache. */
  #statusEpoch = 0;
  #statusInFlightEpoch = 0;
  #consolidationCache: { at: number; lastFinishedAt: string | null } | null = null;
  #consolidationLeaseFlight: Promise<void> | null = null;
  /** Config push failures per file. A success clears `#lastSyncError` only when it is this push's error. */
  #configPushErrors: Record<"shared" | "roles", { message: string; at: string } | null> = {
    shared: null,
    roles: null,
  };
  #sharedPush = new ConfigPush<SharedConfig>(
    async (config) => {
      await this.#sync?.updateShared(sharedWithoutLlm(config));
    },
    (failure) => this.#onConfigPush("shared", failure),
  );
  #rolesPush = new ConfigPush<Roles>(
    async (roles) => {
      await this.#sync?.updateRoles(roles);
    },
    (failure) => this.#onConfigPush("roles", failure),
  );
  /** The search index still has documents to index. Cleared only when a text pass finishes. */
  #searchTextDirty = false;
  /** Vector backfill filled holes on the last pass, so the next tick continues it. */
  #vectorDirty = false;
  #searchWarmed = false;
  /** `inbox.pending` still has files to index. Cleared only when that queue is empty. */
  #inboxDirty = false;
  #portraitSoon = false;
  /** Topic book changed while this device is allowed to publish topic files. */
  #topicFilesDirty = false;
  /** Epoch bumps on each change so an in-flight sync does not clear a newer edit. */
  #topicFilesEpoch = 0;
  #topicFilesQuietUntil: number | null = null;
  #topicFilesLock: Promise<void> = Promise.resolve();
  #scannedOnce = false;
  /**
   * Refine is the only tick work that waits on a model, and a model call can run for
   * minutes. It runs detached so the serial tick keeps uploading, pulling, and scanning
   * meanwhile. Both passes are idempotent and guard their own writes.
   */
  #webJob: Promise<void> | null = null;
  #backfillJob: Promise<void> | null = null;
  #notionJob: Promise<void> | null = null;
  #mailJob: Promise<void> | null = null;
  /** 重要邮件判断与推送：服务端推到手机，桌面端推到本机提醒。 */
  #mailTriageJob: Promise<void> | null = null;
  #mailShareJob: Promise<void> | null = null;
  /** 启动后先等一会儿（中转、云盘都连上）再第一次对邮箱。 */
  #lastMailShare: number | null = null;
  #recallJob: Promise<void> | null = null;
  #consolidationJob: { promise: Promise<void>; abort: AbortController } | null = null;
  #topicFilesJob: Promise<void> | null = null;
  /** Sessions whose user messages are being read for recall, one at a time. */
  #recallScan: Promise<void> = Promise.resolve();
  /** Turn count last read for a session, so a rewrite with no new turn costs no parse. */
  readonly #recallSeen = new Map<string, number>();
  #recallLogWriter: ((entry: RecallLogEntry) => void) | null = null;
  /** 弹框提醒的回复落盘；只在本机，重启后仍能显示与参与下一次记忆判断。 */
  #replyLogWriter: ((record: ReminderReplyRecord) => void) | null = null;
  readonly #recall: RecallService = this.#createRecall();
  readonly #quota: QuotaService = new QuotaService({
    read: () => readMagpieAccounts({ env: this.#env, homeDir: this.#homeDir, signal: this.#abort.signal }),
    readTokens: () => readMagpieUsageLog({ env: this.#env, homeDir: this.#homeDir }),
    readAntigravity: () => readAntigravityQuota({ env: this.#env, homeDir: this.#homeDir, signal: this.#abort.signal }),
    readGrok: () => readGrokQuota({ env: this.#env, homeDir: this.#homeDir, signal: this.#abort.signal }),
    readClaudeLive: () => readClaudeAccessToken(this.#env).then((token) => readClaudeUsage(token, this.#abort.signal)),
    nowMs: () => this.#clock.nowMs(),
  });
  /**
   * Uploading runs on its own loop, not inside the tick.
   *
   * Each upload is a handful of Drive round trips, so a tick that could only afford a
   * few of them left a 2,800 session backlog crawling: the queue was throttled by the
   * tick period rather than by Drive. The loop keeps going while sessions are due and
   * stops as soon as none are left, which is what the idle gate does for a live session.
   */
  #uploadJob: Promise<void> | null = null;
  /**
   * Set while the tick is pulling, flushing, or indexing from Drive. The upload loop
   * waits for these windows, so a long upload backlog cannot delay the change feed.
   */
  #syncBusy = false;
  /**
   * Where the next upload pass starts. Without it every pass began at the first entry,
   * so one slow session could spend the whole budget and the rest never ran.
   */
  #uploadCursor = 0;
  #uploadSlowestMs = 0;
  #uploadFailures = 0;
  #uploadLastError: string | null = null;
  /** Files the last scan had to parse, for the status view and the fingerprint tests. */
  #lastScanParsed = 0;

  constructor(options: DaemonOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemDaemonClock();
    this.#homeDir = options.homeDir ?? homedir();
    this.#env = options.env ?? process.env;
    this.#appVersion = options.appVersion ?? APP_VERSION;
    this.#watchEnabled = options.watch !== false;
    this.#llmOverride = options.llm;
    const platform = options.platform ?? process.platform;
    assertSupportedPlatform(platform);
    if (platform !== "darwin" && platform !== "linux") {
      throw new YouBrainError("PLATFORM_UNSUPPORTED", "you-brain supports macOS and Linux");
    }
    this.#platform = platform;
    this.#zone.now = () => this.#clock.now();
    this.#retry = new LlmRetryQueue<string>({ clock: { now: () => this.#clock.nowMs() } });
    this.closed = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });
  }

  async start(): Promise<void> {
    const log = createStartupLog();
    const loaded = await log.time("loadLocalConfig", () =>
      loadLocalConfig({
        homeDir: this.#homeDir,
        platform: this.#platform,
        env: this.#env,
        ...(this.#options.hostname ? { hostname: this.#options.hostname } : {}),
        ...(this.#options.role ? { role: this.#options.role } : {}),
      }),
    );
    this.#local = loaded.config;
    this.#paths = loaded.paths;
    this.#configFile = loaded.configFile;
    this.#secretBackend = resolveSecretBackend({
      env: this.#env,
      dataDir: this.#paths.dataDir,
      role: this.#local.role,
    });
    const lock = await log.time("acquireDaemonLock", () => acquireDaemonLock(this.#paths.lockFile));
    this.#lockRelease = lock.release;
    this.#shared = await log.time("readShared", () =>
      readSharedFile(join(this.#paths.dataDir, "shared.json"), createDefaultSharedConfig()),
    );
    await log.time("loadModels", () => this.#ensureModels().ensureLoaded());
    this.#roles = await log.time("readRoles", () =>
      readRolesFile(join(this.#paths.dataDir, "roles.json"), createDefaultRoles()),
    );
    this.#applyZone();
    this.#store = await log.time("openStore", () => new SqliteStore(this.#paths.stateFile));
    this.#log = new EventLog(this.#store, this.#local.deviceId, {
      now: () => this.#clock.now(),
    });
    this.#loadCaptureFiles(this.#store);
    this.#restoreLiveFromFiles();
    const consent = new FilePortraitConsentStore(portraitConsentPath(this.#paths.dataDir));
    this.#consent = consent;
    const managedStatePath = join(this.#paths.dataDir, "managed-blocks.json");
    this.#coding = new CodingInjection({
      homeDir: this.#homeDir,
      managedStatePath,
      consent,
      codingPath: () => this.#codingVariantPath(),
      codingFilePath: portraitFile(this.#paths, "coding"),
    });
    if (this.#llmOverride !== undefined) {
      this.#llm = this.#llmOverride;
      this.#llmKnown = true;
    }
    await log.time("mountOutput", () => {
      this.#mountOutput();
    });
    this.#rememberDevice();
    this.#proxy = new ProxyService({
      dataDir: this.#paths.dataDir,
      legacyDir: join(this.#homeDir, ".config", "sing-box"),
    });
    await log.time("initDispatch", () => this.#initDispatch());
    const http = await log.time("http", () =>
      startDaemonHttp({
        dataDir: this.#paths.dataDir,
        deps: this.#deps(),
        hub: this.changes,
        trace: (name, run) => this.#traced(name, run),
        ...(this.#options.port !== undefined ? { port: this.#options.port } : {}),
        ...(this.#options.staticDir ? { staticDir: this.#options.staticDir } : {}),
      }),
    );
    this.#http = http;
    this.#proxy.startMonitoring();
    this.port = http.port;
    this.token = http.token;
    this.baseUrl = http.baseUrl;
    this.#startRemoteMcp();
    const startedAt = this.#clock.nowMs();
    this.#lastFullScan = startedAt;
    this.#lastFlush = startedAt;
    this.#lastHeartbeat = startedAt;
    this.#lastPull = startedAt;
    this.#lastWebSessions = startedAt;
    this.#lastRefineBackfill = startedAt;
    this.#bootedAtMs = startedAt;
    const savedPortraitAt = Number(this.#store.getCursor(PORTRAIT_PULLED_AT_CURSOR));
    this.#lastPortrait =
      Number.isFinite(savedPortraitAt) && savedPortraitAt > 0
        ? savedPortraitAt
        : this.#store.getPortrait("full") !== null
          ? null
          : startedAt;
    this.#lastSearch = startedAt;
    this.#lastVector = startedAt;
    this.#started = true;
    this.#keepAwake = startKeepAwake({
      platform: this.#platform,
      env: this.#env,
      ...(this.#options.keepAwake !== undefined ? { enabled: this.#options.keepAwake } : {}),
    });
    if (this.#options.signals === true) {
      this.#onSignal = () => {
        void this.stop();
      };
      process.on("SIGINT", this.#onSignal);
      process.on("SIGTERM", this.#onSignal);
    }
    this.#online = this.#openServices(log, consent, managedStatePath);
    this.#services = this.#online.then(async () => {
      if (this.#stopped) return;
      this.#arm();
      if (process.env.YOU_BRAIN_MEMORY_TRACE === "1") {
        this.#memoryTracePath = join(this.#paths.dataDir, "memory-trace.jsonl");
        this.#stopMemoryTrace = startMemoryTrace(this.#memoryTracePath);
      }
      if (this.#stopped) return;
      await log.time("scan", () => this.scan().catch(() => undefined));
    });
  }

  /**
   * Drive, search, model probe, watchers, and coding injection.
   * Failures are logged and do not stop the HTTP server.
   */
  async #openServices(
    log: StartupLog,
    consent: FilePortraitConsentStore,
    managedStatePath: string,
  ): Promise<void> {
    try {
      if (this.#stopped) return;
      await log.time("openDrive", () => this.#openDrive());
      if (this.#stopped) return;
      if (this.#drive && this.#store) {
        await this.#connectDrive(log, consent, managedStatePath);
      } else {
        this.#setDriveReachable(false);
      }
    } catch (error) {
      this.#setDriveReachable(false);
      const message = error instanceof Error ? error.message : "failed";
      console.error(`startup: background ${message}`);
    } finally {
      this.#driveKnown = true;
      // The status read during startup cached `reachable: null`. Drop it before telling pages to refresh.
      this.#statusChanged(this.#clock.now().toISOString());
    }
    if (this.#stopped) return;
    if (!this.#llmKnown) {
      try {
        this.#llm = await log.time("createLlm", () => this.#createLlm());
      } catch {
        this.#llm = null;
      }
      this.#llmKnown = true;
      void this.#missions?.refreshAlmaModels();
    }
    if (this.#stopped) return;
    try {
      await log.time("rewatch", () => this.#rewatch());
    } catch {
      // A missing source directory is skipped inside #rewatch.
    }
    if (this.#stopped) return;
    await log.time("ensureCoding", () => this.#ensureCoding());
    // Model warnings and the search index settle after Drive, so status changes again here.
    this.#statusChanged(this.#clock.now().toISOString());
    // 知识库挂载是纯内存工作;钥匙串探测和首次同步留给后台 tick,
    // 启动路径既不等待网络也不等待 security CLI。
    if (this.#paths) {
      try {
        await log.time("mountNotion", () => this.#mountNotion());
      } catch (error) {
        const message = error instanceof Error ? error.message : "failed";
        console.error(`startup: notion ${message}`);
      }
    }
  }

  async #mountNotion(): Promise<void> {
    if (!this.#notion) return;
    // 首次同步交给后台的 5 分钟任务,启动路径不等待 Notion 网络。
    await this.#notion.hasToken();
  }

  #requireNotion(): NotionService {
    if (!this.#notion) {
      throw new HttpError(503, "NOTION_UNAVAILABLE", "知识库服务未就绪");
    }
    return this.#notion;
  }

  /**
   * Starts the Drive-backed services. Startup calls it after openDrive. A successful
   * interactive Google login calls it too, so Drive comes up without a restart.
   */
  async #connectDrive(
    log: StartupLog,
    consent: FilePortraitConsentStore,
    managedStatePath: string,
  ): Promise<void> {
    const drive = this.#drive;
    const store = this.#store;
    if (!drive || !store) return;
    this.#sync = new ProtocolSync({
      drive,
      store,
      device: this.#identity(),
      listener: {
        onTopicsChanged: () => {
          this.#onTopicsChanged();
        },
        onInboxChanged: (files) => {
          this.#enqueueInbox(files);
        },
        onDigitalTwinChanged: () => {
          this.#portraitSoon = true;
        },
        onConfigChanged: (update) => this.#onConfigChanged(update),
      },
      now: () => this.#clock.now(),
    });
    if (readInboxPending(store).length > 0) this.#inboxDirty = true;
    this.#uploader = new UploadService({
      drive,
      index: this.#uploadIndex(),
      deviceId: this.#local.deviceId,
      clock: { now: () => this.#clock.nowMs() },
    });
    this.#portrait = new PortraitService({
      drive,
      store,
      paths: this.#paths,
      config: {
        variants: this.#shared.portrait.variants,
        snapshotPattern: this.#shared.portrait.snapshotPattern,
      },
      driveRoot: this.#local.driveRoot,
      consent,
      homeDir: this.#homeDir,
      managedStatePath,
    });
    const sync = this.#sync;
    if (sync) {
      try {
        await log.time("syncRegister", () =>
          sync.register({ lastActiveAt: this.#activityForDevice() }),
        );
        if (!this.#stopped) this.#setDriveReachable(true);
      } catch {
        // Registration writes protocol and device files. Check Drive itself before saying it is down.
        if (!this.#stopped) await this.#confirmDrive();
      }
      if (!this.#stopped) this.#rememberDevice();
    }
    if (!this.#stopped) {
      try {
        await log.time("mountSearch", () => this.#mountSearch());
      } catch {
        this.#search = null;
      }
    }
  }

  scan(extra?: { includeSubagents?: boolean; force?: boolean }): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    return this.#run(async () => {
      await this.#scanBody(extra);
    });
  }

  async settled(): Promise<void> {
    await this.#services;
    await this.#chain;
    // A detached refine pass belongs to "settled" too: tests and shutdown both want to
    // know that nothing is still writing. A pass can be started by the tick it overlaps,
    // so keep draining until none is left.
    for (let round = 0; round < 8; round += 1) {
      await this.#recallScan;
      const jobs = [
        this.#webJob,
        this.#backfillJob,
        this.#uploadJob,
        this.#notionJob,
        this.#mailJob,
        this.#mailTriageJob,
        this.#mailShareJob,
        this.#recallJob,
        this.#consolidationJob?.promise ?? null,
        this.#topicFilesJob,
      ].filter(
        (job): job is Promise<void> => job !== null,
      );
      if (jobs.length === 0) break;
      await Promise.all(jobs);
      await this.#chain;
    }
    await this.#output?.whenIdle();
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stopBody();
    return this.#stopPromise;
  }

  async #stopBody(): Promise<void> {
    this.#stopped = true;
    this.#abort.abort();
    this.#abortConsolidation();
    this.#missions?.stop();
    this.#missions = null;
    this.#t3Watch?.stop();
    this.#t3Watch = null;
    this.#dispatchExecutor?.stop();
    this.#dispatchExecutor = null;
    this.#dispatchHub?.shutdown();
    this.#dispatchHub = null;
    this.#dispatchPort = null;
    this.#dispatchEvents = null;
    this.#dispatchMembers = null;
    this.#dispatchMembersRefreshing = null;
    this.#dispatchMembersCache = null;
    this.#dispatchProjectsCache = [];
    this.#dispatchProjectsRefreshing = null;
    this.#deck?.telegram?.attachT3(null);
    const backgroundConsolidation = [
      this.#consolidationJob?.promise,
      this.#topicFilesJob,
    ].filter((job): job is Promise<void> => job !== undefined && job !== null);
    if (backgroundConsolidation.length > 0) {
      await Promise.race([Promise.allSettled(backgroundConsolidation), delay(BACKGROUND_STOP_MS)]);
    }
    this.#deck?.stop();
    await this.#tasks?.stop();
    await this.#taskAutomation?.close();
    await this.#proxy?.close();
    this.#tasks = null;
    this.#taskAutomation = null;
    this.#proxy = null;
    await Promise.race([
      this.#online.catch(() => undefined),
      delay(BACKGROUND_STOP_MS),
    ]);
    this.#timer?.cancel();
    this.#timer = null;
    if (this.#watchTimer) {
      clearTimeout(this.#watchTimer);
      this.#watchTimer = null;
    }
    this.#stopMemoryTrace?.();
    this.#stopMemoryTrace = null;
    this.#keepAwake?.stop();
    this.#keepAwake = null;
    if (this.#onSignal) {
      process.off("SIGINT", this.#onSignal);
      process.off("SIGTERM", this.#onSignal);
      this.#onSignal = null;
    }
    // A config value saved locally but not yet on Drive gets one last push before exit.
    this.#retryConfigPush();
    await Promise.race([this.settleConfigPush(), delay(FLUSH_DEADLINE_MS)]);
    try {
      await this.#run(async () => {
        this.#closeWatchers();
        if (this.#sync) {
          // A stuck Drive call must not keep the process up. The outbox retries next start.
          await Promise.race([
            this.#sync.flush().catch(() => undefined),
            delay(FLUSH_DEADLINE_MS),
          ]);
        }
        try {
          await this.#output?.flush();
        } catch {
          // Local markdown is derived and can be rebuilt.
        }
        this.#output?.close();
        this.#output = null;
        if (this.#embedderClose) {
          await this.#embedderClose().catch(() => undefined);
          this.#embedderClose = null;
        }
        this.#searchDb?.close();
        this.#searchDb = null;
        this.#search = null;
        this.#searchSemantic = null;
        this.#notion?.close();
        this.#notion = null;
        // 先等手上的邮件判断完、队列写完盘，再关邮箱。
        if (this.#mailTriage) await Promise.race([this.#mailTriage.close(), delay(BACKGROUND_STOP_MS)]);
        // 用户刚移除的邮箱要先记到盘上，不然重启后会被别的设备“同步回来”。
        if (this.#mailShare) await Promise.race([this.#mailShare.close(), delay(BACKGROUND_STOP_MS)]);
        await this.#mail?.close();
        this.#mail = null;
        this.#mailTriage = null;
        this.#mailShare = null;
        this.#store?.close();
        this.#store = null;
        if (this.#resetStateOnStop && this.#paths) {
          try {
            await moveStateAside({
              dataDir: this.#paths.dataDir,
              stateFile: this.#paths.stateFile,
              now: this.#clock.now(),
            });
            await new RelayMembersCache(this.#paths.dataDir).clear();
          } catch (error) {
            console.error(`switch: backup ${error instanceof Error ? error.message : "failed"}`);
          }
        }
        this.#remoteMcp?.stop();
        this.#remoteMcp = null;
        this.#remoteTasks = null;
        await this.#http?.stop();
        this.#http = null;
      }, "shutdown");
    } finally {
      this.#closeWatchers();
      if (this.#remoteMcp) {
        this.#remoteMcp.stop();
        this.#remoteMcp = null;
      }
      this.#remoteTasks = null;
      if (this.#http) {
        await this.#http.stop().catch(() => undefined);
        this.#http = null;
      }
      if (this.#lockRelease) {
        await this.#lockRelease().catch(() => undefined);
        this.#lockRelease = null;
      }
      this.#resolveClosed();
    }
  }

  #arm(): void {
    if (this.#stopped) return;
    this.#timer?.cancel();
    this.#timer = this.#clock.schedule(INTERVALS.tickMs, () => this.#tick());
  }

  async #tick(): Promise<void> {
    if (this.#stopped) return;
    try {
      await this.#run(async () => {
        if (this.#stopped) return;
        await this.#runDue();
      });
    } catch {
      // One bad tick must not stop the loop.
    }
    if (!this.#stopped) this.#arm();
  }

  /**
   * Runs the Drive-facing tick steps while the upload loop stands down, so a large
   * upload backlog cannot delay the change feed or the outbox flush.
   */
  async #withSyncWindow(run: () => Promise<void>): Promise<void> {
    this.#syncBusy = true;
    try {
      await run();
    } finally {
      this.#syncBusy = false;
    }
  }

  /**
   * 首次导入一次跑完当前积压,预算 5 分钟。跟上之后回到 5 分钟轮询。
   * 请求速度由并行度和 Notion 的 429 退避一起守着。
   */
  #notionInterval(): number {
    return this.#notion?.hasPending() ? INTERVALS.notionBackfillMs : INTERVALS.notionMs;
  }

  async #syncNotion(): Promise<void> {
    if (!this.#notion || !(await this.#notion.hasToken())) return;
    const summary = await this.#notion.sync(5 * 60_000);
    if (
      summary.pagesSynced > 0 ||
      summary.databasesSynced > 0 ||
      summary.removed > 0 ||
      summary.pending > 0
    ) {
      this.changes.publish("notion", this.#clock.now().toISOString());
    }
    if (summary.pending > 0) this.#lastNotionSync = this.#clock.nowMs();
  }

  /** Text sync runs on the interval, or right away while documents are still queued. */
  #searchTextDue(now: number): boolean {
    return this.#searchTextDirty || intervalDue(this.#lastSearch, now, INTERVALS.searchMs);
  }

  /**
   * Backfill runs on its own clock: once per interval, or again on the next tick while the
   * last pass made progress. It must not pull the change feed, which is what text sync does.
   */
  #vectorDue(now: number): boolean {
    return this.#vectorDirty || intervalDue(this.#lastVector, now, INTERVALS.vectorMs);
  }

  async #runDue(): Promise<void> {
    if (this.#stopped) return;
    const now = this.#clock.nowMs();
    if (
      intervalDue(this.#lastFullScan, now, INTERVALS.fullScanMs) &&
      now >= this.#scanNotBefore
    ) {
      try {
        await this.#traced("scan", () => this.#scanBody());
        this.#lastFullScan = this.#clock.nowMs();
      } catch {
        // A failed scan must not skip sync. Backoff is recorded in #scanBody.
        if (this.#stopped) return;
      }
    }
    this.#startUploadLoop();
    await this.#withSyncWindow(async () => {
      if (this.#sync && intervalDue(this.#lastFlush, now, INTERVALS.flushMs)) {
        try {
          await this.#traced("flush", () => this.#sync!.flush());
          this.#setDriveReachable(true);
        } catch (error) {
          await this.#reviewDrive(error);
        }
        this.#lastFlush = this.#clock.nowMs();
      }
      if (intervalDue(this.#lastHeartbeat, now, INTERVALS.heartbeatMs)) {
        await this.#heartbeat();
        this.#lastHeartbeat = this.#clock.nowMs();
      }
      if (
        this.#sync &&
        (intervalDue(this.#lastPull, now, pullInterval(this.changes.subscriberCount())) ||
          (this.#isAnalysisMain() && this.#lastSyncAt === null && this.#lastSyncError === null))
      ) {
        const analysisWasReady = this.#analysisInboxReady(7);
        try {
          await this.#traced("pull", () => this.#sync!.pull());
          this.#rememberSyncSuccess();
          if (!analysisWasReady && this.#isAnalysisMain()) this.#lastReminders = null;
        } catch (error) {
          this.#rememberSyncFailure(error);
          await this.#reviewDrive(error);
        }
        this.#restoreLocalActivity();
        this.#lastPull = this.#clock.nowMs();
      }
      try {
        await this.#seedAnalysisInbox();
        if (this.#inboxDirty) {
          await this.#traced("inbox", () => this.#drainInbox({ budgetMs: INTERVALS.inboxBudgetMs }));
        }
      } catch {
        // One bad pass must not stop the loop. The queue stays for the next tick.
      }
    });
    if (intervalDue(this.#lastWebSessions, now, INTERVALS.webSessionsMs)) {
      this.#lastWebSessions = this.#clock.nowMs();
      this.#webJob ??= this.#traced("webSessions", () => this.#processWebSessions())
        .catch(() => {
          // One bad pass must not stop the loop.
        })
        .finally(() => {
          this.#webJob = null;
        });
    }
    this.#quota.refreshIfOlder(QUOTA_REFRESH_MS);
    if (this.#recallEnabled()) {
      this.#recallJob ??= this.#traced("recall", () => this.#recall.tick())
        .catch(() => {
          // A reminder failure must not stop the loop.
        })
        .finally(() => {
          this.#recallJob = null;
        });
    }
    if (intervalDue(this.#lastRefineBackfill, now, INTERVALS.refineBackfillMs)) {
      this.#lastRefineBackfill = this.#clock.nowMs();
      this.#backfillJob ??= this.#traced("refineBackfill", () => this.#refineBackfill())
        .catch(() => {
          // One bad pass must not stop the loop.
        })
        .finally(() => {
          this.#backfillJob = null;
        });
    }
    if (this.#notion && this.#notionJob === null && intervalDue(this.#lastNotionSync, now, this.#notionInterval())) {
      this.#lastNotionSync = this.#clock.nowMs();
      this.#notionJob = this.#traced("notion", () => this.#syncNotion())
        .catch(() => {
          // 限流或令牌失效都不是致命的;状态里能看到 lastError。
        })
        .finally(() => {
          this.#notionJob = null;
        });
    }
    if (this.#mail && this.#mailJob === null && intervalDue(this.#lastMail, now, INTERVALS.mailMs)) {
      this.#lastMail = this.#clock.nowMs();
      this.#mailJob = this.#traced("mail", () => this.#mail!.poll())
        .catch(() => {
          // 单个邮箱的错误记在它自己的状态里。
        })
        .finally(() => {
          this.#mailJob = null;
        });
    }
    if (this.#mailShare && this.#mailShareJob === null && this.#sync && this.#dispatchHub) {
      this.#lastMailShare ??= this.#clock.nowMs() - INTERVALS.mailShareMs + 30_000;
      if (intervalDue(this.#lastMailShare, now, INTERVALS.mailShareMs)) {
        this.#lastMailShare = this.#clock.nowMs();
        this.#mailShareJob = this.#traced("mailShare", async () => {
          const report = await this.#mailShare!.reconcile();
          const changed = [report.imported, report.updated, report.removed].some((list) => list.length > 0);
          if (changed) console.log(`[mail] 跨设备共享：接入 ${report.imported.length}、更新 ${report.updated.length}、移除 ${report.removed.length}`);
        })
          .catch((error: unknown) => {
            console.warn(`[mail] 跨设备共享没对上，下一轮再试：${error instanceof Error ? error.message : String(error)}`);
          })
          .finally(() => {
            this.#mailShareJob = null;
          });
      }
    }
    if (this.#mailTriage && this.#mailTriageJob === null && this.#mailTriage.due()) {
      this.#mailTriageJob = this.#traced("mailTriage", () => this.#mailTriage!.run())
        .catch(() => {
          // 单封邮件的失败记在队列里，到点再试。
        })
        .finally(() => {
          this.#mailTriageJob = null;
        });
    }
    if (
      this.#portrait &&
      (this.#portraitSoon || intervalDue(this.#lastPortrait, now, INTERVALS.portraitMs))
    ) {
      let pulledOk = false;
      try {
        await this.#traced("portrait", () => this.#portrait!.pull());
        pulledOk = true;
      } catch {
        // A missing twin file is not fatal.
      }
      this.#portraitSoon = false;
      const pulledAt = this.#clock.nowMs();
      this.#lastPortrait = pulledAt;
      if (pulledOk) {
        this.#store?.setCursor(PORTRAIT_PULLED_AT_CURSOR, String(pulledAt));
      }
    }
    if (this.#search) {
      if (this.#searchTextDue(now)) {
        try {
          const result = await this.#traced("searchSync", () => this.#search!.sync({ budgetMs: 20_000, embed: false }));
          // Unfinished text sync stays dirty so the next tick continues it.
          // Freshly indexed chunks wait for the vector clock (INTERVALS.vectorMs).
          this.#searchTextDirty = !result.done;
        } catch {
          // Keyword search keeps the last successful index.
          this.#searchTextDirty = false;
        }
        this.#lastSearch = this.#clock.nowMs();
      }
      // Text sync comes first: vectors for a document that is not indexed yet are wasted work.
      if (!this.#searchTextDirty && this.#vectorDue(now)) {
        try {
          const filled = await this.#traced("vectorBackfill", () => this.#search!.backfillVectors({ budgetMs: 10_000 }));
          // One tick embeds at most once. Progress with holes continues next tick;
          // no progress means a missing model or a spent retry window, so wait for the interval.
          this.#vectorDirty = filled.remaining > 0 && filled.embedded > 0;
        } catch {
          // A failed backfill must not stop the loop. The next interval retries.
          this.#vectorDirty = false;
        }
        this.#lastVector = this.#clock.nowMs();
      }
      // Once per process: build the vector cache and load the query model now, so the
      // user's first search after a start does not wait ten seconds for both.
      if (!this.#searchWarmed) {
        this.#searchWarmed = true;
        void this.#search.warm().catch(() => undefined);
      }
    }
    if (this.#isAnalysisMain() && intervalDue(this.#lastReminders, now, INTERVALS.reminderMs) && this.#analysisInboxReady(7)) {
      try {
        await this.#traced("reminders", () => this.#issueReminders());
      } catch {
        // Keep the loop alive. The next interval tries again.
      }
      this.#lastReminders = this.#clock.nowMs();
    }
    if (
      this.#consolidationJob === null &&
      intervalDue(this.#lastConsolidation, now, INTERVALS.consolidationMs)
    ) {
      this.#lastConsolidation = now;
      this.#startScheduledConsolidation();
    }
    if (
      this.#topicFilesJob === null &&
      this.#topicFilesDirty &&
      this.#topicFilesQuietUntil !== null &&
      now >= this.#topicFilesQuietUntil &&
      this.#canWriteTopicFiles()
    ) {
      this.#topicFilesJob = this.#traced("topicFiles", () => this.#writeTopicFiles())
        .then(() => undefined)
        .catch(() => {
          this.#topicFilesDirty = true;
          this.#topicFilesQuietUntil = this.#clock.nowMs() + INTERVALS.topicFilesDebounceMs;
        })
        .finally(() => {
          this.#topicFilesJob = null;
        });
    }
  }

  /** Starts the upload loop when anything is queued and it is not already running. */
  #startUploadLoop(): void {
    if (this.#uploadJob || this.#stopped) return;
    let queued = false;
    for (const live of this.#live.values()) {
      if (live.schedule.dirtySince !== null) {
        queued = true;
        break;
      }
    }
    if (!queued) return;
    this.#uploadJob = this.#uploadLoop()
      .catch(() => {
        // One bad pass must not stop the loop; the next tick starts a new one.
      })
      .finally(() => {
        this.#uploadJob = null;
      });
  }

  /**
   * Uploads until nothing is due. A session that is still active stays queued and is
   * picked up by a later tick, which is the idle gate working as intended.
   */
  async #uploadLoop(): Promise<void> {
    for (;;) {
      if (this.#stopped) return;
      // Give the change feed and the outbox flush a clear window first.
      while (this.#syncBusy && !this.#stopped) await delay(INTERVALS.uploadLoopGapMs);
      if (this.#stopped) return;
      const result = await this.#processDue({ budgetMs: INTERVALS.uploadBudgetMs });
      if (this.#stopped) return;
      // Nothing moved: every remaining session is waiting for its idle window, or the
      // writes failed and the next tick should try again.
      if (result.uploaded === 0) return;
      // Yield between batches. Uploading without a pause fills the Drive connection pool
      // and the pull and flush in the tick starve behind it.
      await delay(INTERVALS.uploadLoopGapMs);
    }
  }

  async #processDue(options?: {
    forceIdle?: boolean;
    sources?: readonly string[];
    /** Stop starting new sessions after this long. The rest stay due for the next tick. */
    budgetMs?: number;
  }): Promise<{ scanned: number; uploaded: number }> {
    const now = this.#clock.nowMs();
    const backfill =
      options?.forceIdle === true || this.#store?.getCursor(BACKFILL_CURSOR) === "pending";
    const idleMs = backfill ? 0 : this.#shared.refine.idleMinutes * 60_000;
    const activeIntervalMs = DEFAULT_UPLOAD_ACTIVE_INTERVAL_MINUTES * 60_000;
    let uploaded = 0;
    const sessions = [...this.#live.entries()].filter(([, live]) =>
      options?.sources ? options.sources.includes(live.source) : true,
    );
    // Rotate the starting point so a slow or failing session cannot starve the rest
    // when the budget runs out mid-pass.
    const total = sessions.length;
    const start = total === 0 ? 0 : this.#uploadCursor % total;
    for (let offset = 0; offset < total; offset += 1) {
      const entry = sessions[(start + offset) % total];
      if (!entry) continue;
      const [key, live] = entry;
      if (this.#stopped) return { scanned: total, uploaded };
      if (options?.budgetMs !== undefined && this.#clock.nowMs() - now >= options.budgetMs) {
        this.#uploadCursor = (start + offset) % total;
        return { scanned: total, uploaded };
      }
      const decision = decideUpload(live.schedule, now, { idleMs, activeIntervalMs });
      if (!decision.due) {
        if (this.#isIdle(live, now, idleMs)) await this.#retryIfDue(key, live, now);
        continue;
      }
      const startedAt = this.#clock.nowMs();
      try {
        const did = await this.#uploadOne(key, live);
        if (did) uploaded += 1;
        this.#uploadFailures = 0;
        this.#uploadLastError = null;
        this.#uploadSlowestMs = Math.max(this.#uploadSlowestMs, this.#clock.nowMs() - startedAt);
      } catch (error) {
        // Leave the session dirty so the next tick retries the upload, but say so:
        // a pass that keeps failing otherwise looks like an idle daemon.
        this.#uploadFailures += 1;
        this.#uploadLastError = error instanceof Error ? error.message : String(error);
      }
    }
    this.#uploadCursor = 0;
    if (this.#store?.getCursor(BACKFILL_CURSOR) === "pending" && this.#scannedOnce) {
      this.#store.setCursor(BACKFILL_CURSOR, "done");
    }
    return { scanned: sessions.length, uploaded };
  }

  async #uploadOne(key: string, live: LiveSession): Promise<boolean> {
    if (!this.#uploader) return false;
    const before = live.hash;
    const session = await this.#materialize(live);
    if (!session) return false;
    const hash = sessionHash(session);
    if (hash !== live.hash) {
      live.hash = hash;
      live.turnCount = session.turns.length;
      live.startedAt = session.startedAt;
      live.updatedAt = session.updatedAt;
    }
    const result = await this.#uploader.upload(this.#renderUpload(live, session));
    this.#rememberUpload(live, result.fileId, result.key);
    this.#searchTextDirty = true;
    const now = this.#clock.nowMs();
    const current = this.#live.get(key) ?? live;
    // Uploading is a sync step, nothing more: waiting for a model here made a 2,800
    // session backlog take a day and a half, because every write queued behind a
    // 30-60 second refine call. Refining runs on its own schedule (`#refineBackfill`),
    // which reads the session back from Drive.
    current.schedule = {
      lastActivityAt: current.hash === before ? current.schedule.lastActivityAt : now,
      lastUploadAt: now,
      dirtySince: null,
    };
    return true;
  }

  async #refine(
    key: string,
    live: LiveSession,
    fileId: string,
    known?: NormalizedSession,
  ): Promise<void> {
    if (!this.#llm || !this.#store || fileId.length === 0) return;
    const session = known ?? (await this.#materialize(live));
    if (!session) return;
    await this.#runRefine({
      key,
      source: live.source,
      fileId,
      sourceUpdatedAt: session.updatedAt,
      turns: session.turns.map((turn) => ({ role: turn.role, text: turn.text })),
    });
  }

  /** Model call, copied events, and the shared retry / CLI-stall guard. */
  async #runRefine(input: {
    key: string;
    source: string;
    fileId: string;
    sourceUpdatedAt: string;
    turns: readonly { role: string; text: string }[];
  }): Promise<void> {
    const store = this.#store;
    if (!this.#canRefine() || !this.#llm || !store || input.fileId.length === 0) return;
    const stored = store.getSession(input.key);
    const refinedUpTo = stored?.refinedUpTo ?? 0;
    const messages = input.turns.slice(refinedUpTo).map((turn) => ({
      role: turn.role,
      text: turn.text,
    }));
    if (messages.length === 0) {
      this.#retry.succeed(input.key);
      return;
    }
    if (this.#cliPaused()) return;
    try {
      const result = await refineSession(
        this.#llm,
        {
          sessionKey: input.key,
          fileId: input.fileId,
          source: input.source,
          ...(Number.isFinite(Date.parse(input.sourceUpdatedAt))
            ? { sourceUpdatedAt: new Date(input.sourceUpdatedAt).toISOString() }
            : {}),
          refinedUpTo,
          messages,
          previous: this.#previous(input.key, stored),
          topics: this.#candidateTopics(),
          openTodos: this.#openTodos(),
        },
        {
          eventFactory: createRefineEventFactory({
            device: this.#local.deviceId,
            ts: () => this.#clock.now().toISOString(),
            startSeq: 1,
          }),
          ids: defaultRefineIds(this.#clock.nowMs()),
          ...this.#refineTimeout(),
        },
      );
      if (result.status === "skipped") {
        this.#cliSilentStreak = 0;
        this.#cliStalls = 0;
        if (result.reason === "no_new_messages") this.#retry.succeed(input.key);
        else this.#retry.fail(input.key, input.key, new Error(result.detail));
        return;
      }
      if (!this.#canRefine() || this.#store !== store || this.#stopped) return;
      for (const event of result.events) await this.#emitCopied(event);
      this.#cliSilentStreak = 0;
      this.#cliStalls = 0;
      this.#retry.succeed(input.key);
    } catch (error) {
      if (isCliNoOutputTimeout(error)) this.#cliSilentStreak += 1;
      else this.#cliSilentStreak = 0;
      if (this.#cliSilentStreak >= 2) {
        this.#cliSilentStreak = 0;
        this.#cliStalls += 1;
        const wait = Math.min(
          INTERVALS.cliStallMinMs * 2 ** (this.#cliStalls - 1),
          INTERVALS.cliStallMaxMs,
        );
        this.#cliPausedUntilMs = this.#clock.nowMs() + wait;
      }
      this.#retry.fail(input.key, input.key, error);
      this.#statusChanged(this.#clock.now().toISOString());
    }
  }

  /**
   * 提炼要按 JSON Schema 输出整段结构，长会话经网关常超过 HTTP 后端默认的 60 秒。
   * CLI 后端有自己更长的默认值，不覆盖；测试显式设了 llmTimeoutMs 时以它为准。
   */
  #refineTimeout(): { timeoutMs?: number } {
    if (this.#options.llmTimeoutMs !== undefined) return {};
    if (isCliProvider(this.#shared.llm.provider)) return {};
    return { timeoutMs: REFINE_HTTP_TIMEOUT_MS };
  }

  #canProcessWebSessions(): boolean {
    if (this.#cliPaused() || !this.#llm || !this.#drive || !this.#store) return false;
    return this.#webProcessor() === this.#local.deviceId;
  }

  #isAnalysisMain(): boolean {
    return this.#roles.mainDevice === this.#local.deviceId;
  }

  #canRefine(): boolean {
    return this.#roles.mainDevice === null || this.#isAnalysisMain();
  }

  #webProcessor(): string | null {
    return this.#roles.mainDevice ?? resolveWebProcessor(this.#roles);
  }

  #webRetryBlocked(key: string, now: number): boolean {
    const job = this.#retry.get(key);
    if (!job) return false;
    return job.exhausted || job.nextAttemptAt > now;
  }

  async #processWebSessions(): Promise<void> {
    if (!this.#canProcessWebSessions()) return;
    if (this.#isAnalysisMain() && !this.#analysisInboxReady(REFINE_BACKFILL_WINDOW_DAYS)) return;
    if (this.#llm?.descriptor.kind === "cli" && this.#backfillJob !== null) return;
    const store = this.#store;
    const drive = this.#drive;
    if (!store || !drive) return;
    const now = this.#clock.nowMs();
    const pending = pendingWebSessions({
      indexed: listWebInbox(store),
      sessions: store.listSessions(),
      nowMs: now,
      idleMs: this.#shared.refine.idleMinutes * 60_000,
      blocked: (key) => this.#webRetryBlocked(key, now),
    }).slice(0, WEB_SESSION_BATCH);
    // Two refine calls at once drain a backlog twice as fast. A subscription CLI shares
    // one work directory per call, so its queue stays sequential.
    const concurrency =
      this.#llm?.descriptor.kind === "cli" ? 1 : Math.min(WEB_SESSION_CONCURRENCY, pending.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!this.#stopped && this.#canProcessWebSessions()) {
        const item = pending[next];
        if (item === undefined) return;
        next += 1;
        try {
          await this.#refineWebSession(item);
        } catch {
          // One bad session must not stop the batch.
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  /**
   * Refines uploaded sessions, newest first. With a main device, it handles every device.
   *
   * This is the only place a captured session is handed to the model. Uploading does not
   * wait for it: a library that was captured while signed out holds thousands of
   * sessions, and queueing each write behind a 30-60 second model call left the backlog
   * growing for days. Keeping the two apart lets Drive fill up fast and the topics catch
   * up afterwards.
   *
   * Only sessions updated in the last {@link REFINE_BACKFILL_WINDOW_DAYS} days are
   * refined, because that is the window the topic list shows and every call costs money.
   * Newest first means a conversation the user just finished is refined before history.
   */
  async #refineBackfill(): Promise<void> {
    const drive = this.#drive;
    const store = this.#store;
    if (!drive || !store || !this.#llm || !this.#canRefine()) return;
    if (this.#isAnalysisMain() && !this.#analysisInboxReady(REFINE_BACKFILL_WINDOW_DAYS)) return;
    if (this.#llm.descriptor.kind === "cli") await this.#webJob;
    if (this.#cliPaused()) return;
    const web = listWebInbox(store);
    if (!this.#isAnalysisMain() && countUnrefinedWebSessions(web, store.listSessions()) > 0) return;
    const webKeys = new Set(web.map((item) => item.sessionKey));
    const idleBefore = this.#clock.nowMs() - this.#shared.refine.idleMinutes * 60_000;
    const windowDays = this.#options.refineBackfillWindowDays ?? REFINE_BACKFILL_WINDOW_DAYS;
    const since = new Date(this.#clock.nowMs() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const pending = store
      .listSessions({ unrefinedOnly: true, updatedSince: since })
      .filter((session) => !webKeys.has(session.sessionKey))
      .filter((session) => session.device !== "" && (this.#isAnalysisMain() || session.device === this.#local.displayName))
      .filter((session) => session.fileId !== null && (!this.#isAnalysisMain() || Date.parse(session.updatedAt ?? "") <= idleBefore))
      .filter((session) => !this.#webRetryBlocked(session.sessionKey, this.#clock.nowMs()))
      .slice(0, INTERVALS.refineBackfillBatch);
    for (const session of pending) {
      if (this.#stopped || !this.#llm || !this.#canRefine() || this.#store !== store) return;
      try {
        await this.#refineStoredSession(session);
      } catch (error) {
        this.#retry.fail(session.sessionKey, session.sessionKey, error);
      }
    }
  }

  /** One stored session: read its markdown from Drive and run the refine step. */
  async #refineStoredSession(session: {
    sessionKey: string;
    source: string;
    fileId: string | null;
    msgCount: number;
  }): Promise<void> {
    const drive = this.#drive;
    const store = this.#store;
    if (!drive || !store || session.fileId === null) return;
    const object = await drive.read(session.fileId);
    const parsed = parseWebSession(object.bytes.toString("utf8"));
    if (!parsed) {
      this.#retry.fail(
        session.sessionKey,
        session.sessionKey,
        new LlmRequestError("client", "会话原文无法解析"),
      );
      return;
    }
    await this.#runRefine({
      key: session.sessionKey,
      source: session.source,
      fileId: session.fileId,
      sourceUpdatedAt: parsed.updatedAt,
      turns: parsed.turns,
    });
  }

  async #refineWebSession(item: { sessionKey: string; fileId: string }): Promise<void> {
    const drive = this.#drive;
    const store = this.#store;
    if (!drive || !store) return;
    let markdown: string;
    try {
      const object = await drive.read(item.fileId);
      markdown = object.bytes.toString("utf8");
    } catch (error) {
      this.#retry.fail(item.sessionKey, item.sessionKey, error);
      this.#statusChanged(this.#clock.now().toISOString());
      return;
    }
    const parsed = parseWebSession(markdown);
    if (!parsed) {
      this.#retry.fail(
        item.sessionKey,
        item.sessionKey,
        new LlmRequestError("client", "网页会话无法解析"),
      );
      this.#statusChanged(this.#clock.now().toISOString());
      return;
    }
    const stored = store.getSession(item.sessionKey);
    const refinedUpTo = stored?.refinedUpTo ?? 0;
    if (parsed.turns.length <= refinedUpTo) {
      this.#retry.succeed(item.sessionKey);
      store.upsertSession({
        sessionKey: item.sessionKey,
        source: parsed.source,
        device: parsed.device || stored?.device || this.#local.displayName,
        startedAt: parsed.startedAt,
        updatedAt: parsed.updatedAt,
        fileId: item.fileId,
        msgCount: parsed.turns.length,
      });
      return;
    }
    await this.#runRefine({
      key: item.sessionKey,
      source: parsed.source,
      fileId: item.fileId,
      sourceUpdatedAt: parsed.updatedAt,
      turns: parsed.turns,
    });
  }

  async #retryIfDue(key: string, live: LiveSession, now: number): Promise<void> {
    if (this.#roles.mainDevice !== null) return;
    if (this.#cliPaused()) return;
    const job = this.#retry.get(key);
    if (!job || job.exhausted || job.nextAttemptAt > now || !this.#llm || !this.#store) return;
    const fileId = this.#store.getSession(key)?.fileId;
    if (!fileId) return;
    await this.#refine(key, live, fileId);
  }

  async #scanBody(extra?: { includeSubagents?: boolean; force?: boolean }): Promise<void> {
    if (this.#stopped || this.#abort.signal.aborted) {
      this.#scannedOnce = true;
      return;
    }
    if (!extra?.force && this.#clock.nowMs() < this.#scanNotBefore) return;
    const roots = this.#roots();
    const sources = SESSION_SOURCES.filter((id) => roots[id].length > 0);
    if (sources.length === 0) {
      this.#scannedOnce = true;
      return;
    }
    const capture = this.#shared.capture;
    const includeSubagents = extra?.includeSubagents ?? capture.includeSubagents;
    const keepToolCalls = capture.keepToolCalls;
    const redact = capture.redact;
    const generation = captureGeneration({ includeSubagents, keepToolCalls, redact });
    const request: CaptureScanRequest = {
      device: this.#local.displayName,
      includeSubagents,
      keepToolCalls,
      redact,
      generation,
      sources,
      sourceFilters: captureSourceFilters(capture.sources),
      paths: {
        claude: roots["claude-code"],
        codex: roots.codex,
        grok: roots["grok-build"],
        cursor: roots.cursor,
        gemini: roots["gemini-cli"],
        pi: roots.pi,
      t3: roots["t3-code"],
      zcode: roots.zcode,
      grokBot: roots["grok-bot"],
      dsh: roots.dsh,
      deck: roots.deck,
    },
      cursors: this.#captureCursors(),
    };
    let hits: CaptureHit[];
    try {
      hits = captureWorkerBinary()
        ? await this.#scanInWorker(request)
        : await collectCaptureHits(request, this.#abort.signal);
    } catch (error) {
      if (this.#stopped || this.#abort.signal.aborted) {
        this.#scannedOnce = true;
        return;
      }
      this.#noteScanFailure();
      throw error;
    }
    if (this.#stopped || this.#abort.signal.aborted) {
      this.#scannedOnce = true;
      return;
    }
    const snapshots = new Map<string, CaptureMeta>();
    for (const hit of hits) {
      if (!hit.unchanged || !hit.key) continue;
      const existing = this.#live.get(hit.key);
      if (existing && existing.sourcePath === hit.path) snapshots.set(hit.path, metaFrom(existing));
    }
    const seen = new Set<string>();
    const now = this.#clock.nowMs();
    const ordered = hits
      .map((hit) => {
        const meta = hit.meta ?? snapshots.get(hit.path) ?? null;
        return meta && hit.key ? { ...hit, key: hit.key, meta } : null;
      })
      .filter((hit): hit is CaptureHit & { key: string; meta: CaptureMeta } => hit !== null)
      .sort(
        (left, right) =>
          left.meta.updatedAt.localeCompare(right.meta.updatedAt) || left.index - right.index,
      );
    let sessionActivity: string | null = null;
    const recallKeys: string[] = [];
    for (const hit of ordered) {
      seen.add(hit.key);
      const previous = this.#live.get(hit.key);
      if (previous && previous.hash === hit.meta.hash) {
        assignMeta(previous, hit.meta);
        continue;
      }
      const updatedAt = hit.meta.updatedAt;
      if (updatedAt && this.#recentEnough(updatedAt, now)) recallKeys.push(hit.key);
      if (
        updatedAt &&
        (sessionActivity === null || Date.parse(updatedAt) > Date.parse(sessionActivity))
      ) {
        sessionActivity = updatedAt;
      }
      this.#live.set(hit.key, {
        ...hit.meta,
        schedule: noteActivity(previous?.schedule ?? emptySchedule(), now),
      });
    }
    if (sessionActivity) this.#noteActivity(sessionActivity);
    for (const key of this.#live.keys()) {
      if (!seen.has(key)) this.#live.delete(key);
    }
    this.#considerLocalSessions(recallKeys);
    const visited = new Set(hits.map((hit) => hit.path));
    for (const hit of hits) {
      // An unchanged hit carries no metadata. Keep what the file earned on an earlier
      // scan, or the next restart would have fingerprints but nothing to restore.
      const before = this.#files.get(hit.path);
      const known = hit.meta ?? before?.meta;
      const next: CaptureFileCursor = {
        stamp: hit.stamp,
        key: hit.key,
        generation,
        ...(known ? { meta: known } : {}),
      };
      if (
        !before ||
        before.stamp !== next.stamp ||
        before.key !== next.key ||
        before.generation !== next.generation ||
        before.meta !== next.meta
      ) {
        this.#filesDirty.add(hit.path);
        this.#filesRemoved.delete(hit.path);
      }
      this.#files.set(hit.path, next);
    }
    for (const path of this.#files.keys()) {
      if (visited.has(path)) continue;
      this.#files.delete(path);
      this.#filesDirty.delete(path);
      this.#filesRemoved.add(path);
    }
    this.#lastScanParsed = hits.filter((hit) => !hit.unchanged).length;
    this.#rememberCaptureFiles();
    this.#scanFailures = 0;
    this.#scanNotBefore = 0;
    this.#scannedOnce = true;
  }

  #recallEnabled(): boolean {
    return this.#shared.reminders.notifications && this.#store !== null && !this.#stopped;
  }

  #recentEnough(updatedAt: string, nowMs: number): boolean {
    const at = Date.parse(updatedAt);
    return !Number.isNaN(at) && nowMs - at <= RECALL_FRESH_MS;
  }

  /**
   * Reads the user's messages of sessions that just changed and hands them to recall.
   * Runs detached and one session at a time: a reminder must never slow capture down.
   */
  #considerLocalSessions(keys: readonly string[]): void {
    if (!this.#recallEnabled() || keys.length === 0) return;
    for (const key of keys) {
      const live = this.#live.get(key);
      if (!live || this.#recallSeen.get(key) === live.turnCount) continue;
      this.#recallSeen.set(key, live.turnCount);
      this.#recallScan = this.#recallScan
        .then(async () => {
          if (!this.#recallEnabled()) return;
          const session = await this.#materialize(live);
          if (!session) return;
          if (session.repo) this.#repos.set(key, session.repo);
          const dialogue: RecallDialogueTurn[] = [];
          const userTurns: string[] = [];
          for (const turn of session.turns) {
            if (turn.role !== "user" && turn.role !== "assistant") continue;
            const cleaned = stripRecallBoilerplate(turn.text);
            if (cleaned === "") continue;
            dialogue.push({ role: turn.role, text: cleaned });
            if (turn.role === "user") userTurns.push(cleaned);
          }
          this.#recall.consider({ sessionKey: key, userTurns, dialogue });
        })
        .catch(() => {
          // Reading for recall is optional; capture carries on.
        });
    }
  }

  #createRecall(): RecallService {
    return new RecallService({
      llm: () => (this.#cliPaused() ? null : this.#llm),
      book: () => foldEventsCached(this.#store?.listEvents() ?? []),
      candidateTopics: () => this.#candidateTopics(),
      sessionUpdatedAt: () => this.#sessionUpdatedAt(),
      reminders: () => foldReminders(this.#store?.listEvents() ?? []),
      topicMuted: (topicId) => {
        const events = this.#store?.listEvents() ?? [];
        return topicIsMuted(topicId, {
          book: foldEventsCached(events),
          sessionUpdatedAt: this.#sessionUpdatedAt(),
          actions: reminderActions(events),
        });
      },
      history: async ({ sessionKeys }) => {
        const timeZone = this.#roles.timezone;
        const updated = this.#sessionUpdatedAt();
        const items: RecallHistoryItem[] = [];
        for (const key of sessionKeys) {
          if (items.length >= RECALL_HISTORY_SESSIONS) break;
          const live = this.#live.get(key);
          if (!live) continue;
          try {
            const session = await this.#materialize(live);
            if (!session) continue;
            const turns = session.turns
              .filter((turn) => turn.role === "user")
              .map((turn) => stripRecallBoilerplate(turn.text))
              .filter((text) => text !== "");
            if (turns.length === 0) continue;
            const at = updated[key] ?? session.updatedAt;
            items.push({
              id: recallHistoryId(key),
              sessionKey: key,
              day: localDayKey(new Date(Date.parse(at) || this.#clock.nowMs()), timeZone),
              title:
                this.#store?.getSession(key)?.title?.trim() ||
                `${live.source} 会话`,
              text: turns.join("\n").slice(-RECALL_HISTORY_CHARS),
            });
          } catch {
            // A session that fails to parse just contributes no excerpt.
          }
        }
        return items;
      },
      repoSessions: async (sessionKey) => {
        await this.#readRepos();
        const repo = this.#repos.get(sessionKey);
        if (!repo) return [];
        const out: string[] = [];
        for (const [key, value] of this.#repos) if (value === repo) out.push(key);
        return out;
      },
      similarSessions: async (text) => {
        const search = this.#search;
        if (!search) return [];
        const found = await search.query({
          query: text.slice(-RECALL_QUERY_CHARS),
          limit: RECALL_VOTE_HITS + 1,
          remote: false,
        });
        return found.results.map((hit) => conversationKey(hit.source, hit.conversationId));
      },
      replies: (topicId) => {
        const events = this.#store?.listEvents() ?? [];
        const book = foldEventsCached(events);
        const wanted = resolveMergedTopic(book, topicId);
        const timeZone = this.#roles.timezone;
        const replies = readReminderReplies(this.#replyLogPath())
          .filter((reply) => reply.topicId !== null && resolveMergedTopic(book, reply.topicId) === wanted)
          .map((reply) => {
            const ms = Date.parse(reply.ts);
            return {
              day: Number.isNaN(ms) ? null : localDayKey(new Date(ms), timeZone),
              text: reply.text,
            };
          });
        return replies.slice(-RECALL_REPLY_PORT_LIMIT).reverse();
      },
      emit: async (data) => {
        if (this.#stopped) throw new Error("daemon 已停止");
        await this.#emitUser("reminder.issued", data);
      },
      resolve: async (data) => {
        if (this.#stopped) throw new Error("daemon 已停止");
        await this.#emitUser("reminder.action", { ...data, action: "done", until: null });
      },
      cursors: {
        get: (key) => this.#store?.getCursor(key) ?? null,
        set: (key, value) => this.#store?.setCursor(key, value),
      },
      log: (entry) => {
        this.#recallLogWriter ??= createRecallLog(join(this.#paths.dataDir, "recall-log.jsonl"));
        this.#recallLogWriter(entry);
      },
      nowMs: () => this.#clock.nowMs(),
      timeZone: () => this.#roles.timezone,
    });
  }

  #replyLogPath(): string {
    return join(this.#paths.dataDir, "reminder-replies.jsonl");
  }

  #replyLog(): (record: ReminderReplyRecord) => void {
    this.#replyLogWriter ??= createReminderReplyLog(this.#replyLogPath());
    return this.#replyLogWriter;
  }

  #sessionUpdatedAt(sourceOnly = false): Record<string, string> {
    const updated: Record<string, string> = {};
    for (const session of this.#store?.listSessions() ?? []) {
      if (session.updatedAt !== null && (!sourceOnly || session.device !== "")) {
        updated[session.sessionKey] = session.updatedAt;
      }
    }
    return updated;
  }

  /** A wedged scan retries later. The wait grows so the tick can still sync. */
  #noteScanFailure(): void {
    this.#scanFailures += 1;
    const exponent = Math.min(this.#scanFailures - 1, 6);
    const wait = Math.min(
      INTERVALS.captureRetryMinMs * 2 ** exponent,
      INTERVALS.captureRetryMaxMs,
    );
    this.#scanNotBefore = this.#clock.nowMs() + wait;
  }

  /**
   * Puts the sessions from the stored fingerprints back into the live map.
   *
   * A session the store has no `file_id` for is queued for upload: it was captured but
   * never reached Drive, which is the normal state after a long offline or signed-out
   * period. Everything else is marked as already uploaded, so a restart does not push
   * every session again; a file that changed still gets a new hash on the next scan,
   * which is what marks it dirty.
   */
  #restoreLiveFromFiles(): void {
    for (const cursor of this.#files.values()) {
      if (!cursor.key || !cursor.meta) continue;
      const at = Date.parse(cursor.meta.updatedAt);
      const stamp = Number.isNaN(at) ? this.#clock.nowMs() : at;
      const uploaded = (this.#store?.getSession(cursor.key)?.fileId ?? null) !== null;
      this.#live.set(cursor.key, {
        ...cursor.meta,
        schedule: uploaded
          ? { lastActivityAt: stamp, lastUploadAt: stamp, dirtySince: null }
          : { lastActivityAt: stamp, lastUploadAt: null, dirtySince: stamp },
      });
    }
  }

  #loadCaptureFiles(store: SqliteStore): void {
    const legacy = store.getCursor(CAPTURE_FILES_CURSOR);
    const rows = store.listCaptureFiles();
    if (rows.length === 0 && legacy !== null) {
      // Fingerprints from before the table: the next scan writes them all as rows.
      this.#files = readLegacyCaptureFiles(legacy);
      for (const path of this.#files.keys()) this.#filesDirty.add(path);
      this.#legacyFilesCursor = true;
      return;
    }
    const read = readCaptureFileRows(rows);
    this.#files = read.files;
    for (const path of read.bad) this.#filesRemoved.add(path);
    // Left behind if a move to rows stopped between its two writes.
    if (legacy !== null) this.#legacyFilesCursor = true;
  }

  /**
   * Persists the fingerprints so a restart does not re-parse the whole library. Only rows
   * a scan changed are written: the whole set is about 4 MB, and rewriting it each scan
   * took about 0.2 s on the daemon's thread.
   */
  #rememberCaptureFiles(): void {
    if (!this.#store) return;
    const put: Array<[string, string]> = [];
    for (const path of this.#filesDirty) {
      const cursor = this.#files.get(path);
      if (cursor) put.push([path, JSON.stringify(cursor)]);
    }
    try {
      this.#store.writeCaptureFiles(put, [...this.#filesRemoved]);
      this.#filesDirty.clear();
      this.#filesRemoved.clear();
      if (this.#legacyFilesCursor) {
        this.#store.deleteCursor(CAPTURE_FILES_CURSOR);
        this.#legacyFilesCursor = false;
      }
    } catch {
      // Kept for the next scan; at worst a restart re-parses the files not yet written.
    }
  }

  #captureCursors(source?: SessionSource): Record<string, CaptureCursorInput> {
    const cursors: Record<string, CaptureCursorInput> = {};
    for (const [path, cursor] of this.#files) {
      if (source && cursor.meta?.source !== source) continue;
      const live = cursor.key ? this.#live.get(cursor.key) : undefined;
      cursors[path] = {
        stamp: cursor.stamp,
        key: cursor.key,
        generation: cursor.generation,
        sourcePath: live?.sourcePath ?? null,
      };
    }
    return cursors;
  }

  /**
   * Fills `#repos` for sessions captured before this run, once: the working directory is
   * near the top of Claude Code and Codex transcripts. Other sources are learned as their
   * sessions are read for recall.
   */
  #readRepos(): Promise<void> {
    this.#reposRead ??= (async () => {
      for (const [path, cursor] of [...this.#files]) {
        if (!cursor.key || this.#repos.has(cursor.key)) continue;
        try {
          const head = await Bun.file(path).slice(0, REPO_HEAD_BYTES).text();
          const cwd = /"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/u.exec(head)?.[1];
          const repo = repoOfCwd(cwd ? (JSON.parse(`"${cwd}"`) as string) : undefined);
          if (repo) this.#repos.set(cursor.key, repo);
        } catch {
          // A file that moved or cannot be read just has no directory.
        }
      }
    })();
    return this.#reposRead;
  }

  async #scanInWorker(request: CaptureScanRequest): Promise<CaptureHit[]> {
    const directory = this.#paths.dataDir;
    const quick = request.modifiedAfter !== undefined;
    const prefix = quick ? `capture-${randomUUID()}` : "capture";
    const requestPath = join(directory, `${prefix}-request.json`);
    const resultPath = join(directory, `${prefix}-result.json`);
    await Bun.write(requestPath, JSON.stringify(request));
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      child = Bun.spawn([process.execPath, "daemon"], {
        env: {
          ...this.#env,
          YOU_BRAIN_CAPTURE_WORKER: "1",
          YOU_BRAIN_CAPTURE_REQUEST: requestPath,
          YOU_BRAIN_CAPTURE_RESULT: resultPath,
        },
        stdin: "ignore",
        stdout: quick ? "pipe" : "ignore",
        stderr: "pipe",
        signal: this.#abort.signal,
      });
      const output = quick && child.stdout && typeof child.stdout !== "number"
        ? new Response(child.stdout).text().catch(() => "") : null;
      const waited = await waitCaptureChild(child, {
        timeoutMs: quick ? 1_200 : INTERVALS.captureWorkerMs,
        stallMs: INTERVALS.captureStallMs,
        pollMs: INTERVALS.captureStallPollMs,
      });
      if (waited.code !== 0) {
        throw new Error(waited.stderr.trim() || `capture worker exited ${waited.code}`);
      }
      return JSON.parse(await (output ?? Bun.file(resultPath).text())) as CaptureHit[];
    } finally {
      await unlink(requestPath).catch(() => undefined);
      await unlink(resultPath).catch(() => undefined);
    }
  }

  async #materialize(live: CaptureMeta): Promise<NormalizedSession | null> {
    const parsed = await parseSourceFile(live.source, live.sourcePath, {
      device: live.device,
      includeSubagents: live.includeSubagents,
      keepToolCalls: live.keepToolCalls,
      signal: this.#abort.signal,
    });
    if (!parsed.session) return null;
    return applyCaptureRedaction(parsed.session, {
      redact: live.redact,
      redaction: {},
    }).session;
  }

  /**
   * Records inbox files to index and returns. Downloads happen later in `#drainInbox`,
   * so a pull can publish `lastSyncAt` without waiting on the whole inbox.
   */
  #enqueueInbox(files: readonly DriveEntry[]): void {
    const store = this.#store;
    if (!store || files.length === 0) return;
    // Recorded before the scope filter: a device that is not the web processor never
    // downloads these files, but the status page still has to say they are waiting.
    const sawWeb = files.some((file) => isWebInboxPath(file.path));
    if (sawWeb !== (store.getCursor(WEB_INBOX_SEEN_CURSOR) === "1")) {
      store.setCursor(WEB_INBOX_SEEN_CURSOR, sawWeb ? "1" : "0");
    }
    const scope = this.#inboxScope();
    const queued = readInboxPending(store).filter((item) => inScope(item.path, scope));
    const indexById = new Map(queued.map((item, index) => [item.id, index]));
    let changed = false;
    for (const file of files) {
      if (!isInboxSessionFile(file)) continue;
      if (!inScope(file.path, scope)) continue;
      if (store.getCursor(inboxIndexedKey(file.id)) === file.modifiedTime) continue;
      const next: InboxPendingFile = {
        id: file.id,
        path: file.path,
        modifiedTime: file.modifiedTime,
      };
      if (file.mimeType) next.mimeType = file.mimeType;
      const at = indexById.get(file.id);
      if (at === undefined) {
        indexById.set(file.id, queued.length);
        queued.push(next);
        changed = true;
        continue;
      }
      const current = queued[at];
      if (!current || next.modifiedTime < current.modifiedTime) continue;
      if (
        current.modifiedTime === next.modifiedTime &&
        current.path === next.path &&
        current.mimeType === next.mimeType
      ) {
        continue;
      }
      queued[at] = next;
      changed = true;
    }
    if (!changed) return;
    writeInboxPending(store, queued);
    this.#inboxDirty = true;
  }

  /**
   * Indexes a slice of `inbox.pending`. Each file is tried at most once per call.
   * A read that throws stays queued. The clock budget stops the pass after a batch.
   */
  async #drainInbox(options: { budgetMs: number }): Promise<void> {
    const drive = this.#drive;
    const store = this.#store;
    if (!drive || !store) return;
    const started = this.#clock.nowMs();
    const scope = this.#inboxScope();
    let rest = readInboxPending(store).filter(
      (file) =>
        inScope(file.path, scope) &&
        store.getCursor(inboxIndexedKey(file.id)) !== file.modifiedTime,
    );
    if (this.#isAnalysisMain()) {
      rest.sort((left, right) => right.modifiedTime.localeCompare(left.modifiedTime));
    }
    const failed: InboxPendingFile[] = [];
    let progressed = false;
    try {
      while (rest.length > 0) {
        if (this.#stopped || this.#drive !== drive) break;
        const batch = rest.slice(0, INBOX_READ_CONCURRENCY);
        rest = rest.slice(batch.length);
        // Downloads run together; rows are written one by one in listing order.
        const results = await Promise.all(
          batch.map(async (file) => {
            try {
              const object = await drive.read(file.id);
              return { file, text: object.bytes.toString("utf8"), ok: true as const };
            } catch {
              return { file, text: "", ok: false as const };
            }
          }),
        );
        for (const result of results) {
          if (!result.ok) {
            failed.push(result.file);
            continue;
          }
          this.#indexInboxFile(store, inboxPendingEntry(result.file), result.text);
          if (result.file.modifiedTime) {
            store.setCursor(inboxIndexedKey(result.file.id), result.file.modifiedTime);
          }
          progressed = true;
        }
        if (this.#clock.nowMs() - started >= options.budgetMs) break;
      }
    } finally {
      const pending = [...failed, ...rest];
      try {
        writeInboxPending(store, pending);
        this.#inboxDirty = pending.length > 0;
      } catch {
        this.#inboxDirty = true;
      }
      if (progressed) {
        this.#output?.schedule();
        this.changes.publish("today", this.#clock.now().toISOString());
      }
    }
  }

  /** A device that just became the web processor never downloaded the plugin files. Queue them once. */
  async #catchUpWebInbox(): Promise<void> {
    const drive = this.#drive;
    if (!drive) return;
    try {
      const entries = await drive.list({ prefix: "inbox/" });
      this.#enqueueInbox(entries.filter((entry) => isWebInboxPath(entry.path)));
    } catch {
      // The next role change or a re-listed change feed queues them again.
    }
  }

  async #seedAnalysisInbox(): Promise<void> {
    const drive = this.#drive;
    const store = this.#store;
    if (!this.#isAnalysisMain() || !drive || !store || store.getCursor(ANALYSIS_INBOX_CURSOR) === "1") return;
    const entries = await drive.list({ prefix: `${DRIVE_PATHS.inbox}/` });
    if (this.#stopped || this.#drive !== drive || this.#store !== store || !this.#isAnalysisMain()) return;
    this.#enqueueInbox(entries);
    store.setCursor(ANALYSIS_INBOX_CURSOR, "1");
  }

  #analysisInboxReady(days: number): boolean {
    const store = this.#store;
    if (!store || !this.#sync || !this.#lastSyncAt || this.#lastSyncError || store.getCursor(ANALYSIS_INBOX_CURSOR) !== "1") {
      return false;
    }
    const { startMs } = zonedDayRange(this.#clock.now(), this.#roles.timezone);
    const since = startMs - (days * 24 + 2) * 3_600_000;
    return !this.#inboxDirty || !readInboxPending(store).some((file) => {
      const modifiedMs = Date.parse(file.modifiedTime);
      return !Number.isFinite(modifiedMs) || modifiedMs >= since;
    });
  }

  async #pullAnalysisInbox(): Promise<void> {
    await this.#withSyncWindow(async () => {
      if (!this.#sync) return;
      try {
        await this.#sync.pull();
        this.#rememberSyncSuccess();
        this.#lastPull = this.#clock.nowMs();
        await this.#seedAnalysisInbox();
        if (this.#inboxDirty) await this.#drainInbox({ budgetMs: INTERVALS.inboxBudgetMs });
      } catch (error) {
        this.#rememberSyncFailure(error);
        await this.#reviewDrive(error);
        return;
      }
    });
  }

  #inboxScope(): string[] {
    return this.#isAnalysisMain() ? [`${DRIVE_PATHS.inbox}/`] : this.#searchInboxScope();
  }

  #searchInboxScope(): string[] {
    return inboxScopePrefixes({
      device: this.#local.displayName,
      includeWeb: this.#webProcessor() === this.#local.deviceId,
    });
  }

  /** Writes one inbox file into the sessions table. A malformed file is skipped. */
  #indexInboxFile(store: SqliteStore, file: DriveEntry, text: string): void {
    try {
      const fields = frontmatter(text);
      const source = fields.get("source");
      const conversationId = fields.get("conversation_id");
      const startedAt = fields.get("started_at");
      const web = isWebInboxPath(file.path);
      const updatedAt = fields.get("updated_at") || (web ? file.modifiedTime : "");
      if (!source || !conversationId || !startedAt || !updatedAt) return;
      const declared = Number(fields.get("turn_count") ?? "");
      // A browser plugin may omit turn_count. Count turns from the body so the session is not stuck at 0.
      const turnCount =
        Number.isInteger(declared) && declared >= 0 && fields.has("turn_count")
          ? declared
          : web
            ? (parseWebSession(text)?.turnCount ?? 0)
            : 0;
      const sessionKey = conversationKey(source, conversationId);
      const before = store.getSession(sessionKey);
      store.upsertSession({
        sessionKey,
        source,
        device: fields.get("device") || this.#local.displayName,
        startedAt,
        updatedAt,
        fileId: file.id,
        msgCount: Number.isInteger(turnCount) && turnCount >= 0 ? turnCount : 0,
      });
      if (!web) return;
      const after = store.getSession(sessionKey);
      const identityChanged = rememberWebInbox(store, sessionKey, {
        fileId: file.id,
        path: file.path,
      });
      const bytesChanged =
        before !== null &&
        after !== null &&
        (before.msgCount !== after.msgCount || before.updatedAt !== after.updatedAt);
      if (identityChanged || bytesChanged) this.#retry.succeed(sessionKey);
      if (
        (before === null || bytesChanged) &&
        this.#recallEnabled() &&
        this.#canProcessWebSessions() &&
        this.#recentEnough(updatedAt, this.#clock.nowMs())
      ) {
        const parsedTurns = parseWebSession(text)?.turns ?? [];
        const dialogue: RecallDialogueTurn[] = [];
        const userTurns: string[] = [];
        for (const turn of parsedTurns) {
          if (turn.role !== "user" && turn.role !== "assistant") continue;
          const cleaned = stripRecallBoilerplate(turn.text);
          if (cleaned === "") continue;
          dialogue.push({ role: turn.role, text: cleaned });
          if (turn.role === "user") userTurns.push(cleaned);
        }
        this.#recall.consider({ sessionKey, userTurns, dialogue });
      }
    } catch {
      // Skip a malformed inbox file and keep pulling.
    }
  }

  async #emitCopied(event: Event): Promise<void> {
    if (this.#sync) {
      await appendCopied(this.#sync, event);
      return;
    }
    if (!this.#log || !this.#store) return;
    const allocated = allocateCopied(this.#log, event);
    this.#enqueueLocal(allocated);
    persistTopicBook(this.#store, applyEvents(foldEventsCached(this.#store.listEvents()), [allocated]));
    this.#onTopicsChanged();
  }

  async #emitUser<T extends EventType>(type: T, data: EventOf<T>["data"]): Promise<void> {
    if (this.#sync) {
      await this.#sync.append(type, data);
      if (type === "reminder.issued") this.#notifyMobileReminder(data as EventOf<"reminder.issued">["data"]);
      return;
    }
    if (!this.#log || !this.#store) return;
    const event = this.#log.allocate(type, data);
    this.#enqueueLocal(event);
    persistTopicBook(this.#store, applyEvents(foldEventsCached(this.#store.listEvents()), [event]));
    this.#onTopicsChanged();
    if (type === "reminder.issued") this.#notifyMobileReminder(data as EventOf<"reminder.issued">["data"]);
  }

  /** Same as `#emitUser` for many events, written and applied together. */
  async #emitUserBatch(items: readonly ConsolidationEventInput[]): Promise<void> {
    if (items.length === 0) return;
    if (this.#sync) {
      await this.#sync.appendMany(items);
      return;
    }
    if (!this.#log || !this.#store) return;
    const log = this.#log;
    const events = items.map((item) => log.allocate(item.type, item.data));
    for (const event of events) this.#enqueueLocal(event);
    persistTopicBook(this.#store, applyEvents(foldEventsCached(this.#store.listEvents()), events));
    this.#onTopicsChanged();
  }

  #notifyMobileReminder(data: EventOf<"reminder.issued">["data"]): void {
    const telegram = this.#deck?.telegram;
    if (!telegram) return;
    const topicName =
      data.topicId && this.#store
        ? (foldEventsCached(this.#store.listEvents()).memory.topics.get(data.topicId)?.name ?? null)
        : null;
    telegram.pushReminder({
      reminderId: data.reminderId,
      kind: data.kind,
      topicName,
      text: data.text,
    });
  }

  /** Drive may still be closed. Queue the event so the first flush replicates it. */
  #enqueueLocal(event: Event): void {
    const store = this.#store;
    if (!store) return;
    const queue = readOutboxQueue(store, this.#local.deviceId);
    queue.push(event);
    writeOutboxQueue(store, this.#local.deviceId, queue);
    store.enqueueOutbox({
      id: event.id,
      kind: "event",
      payload: event,
      createdAt: event.ts,
    });
  }

  #onTopicsChanged(): void {
    this.#output?.schedule();
    const at = this.#clock.now().toISOString();
    this.changes.publish("topics", at);
    this.changes.publish("today", at);
    this.#statusChanged(at);
    this.#markTopicFilesDirty();
  }

  #canWriteTopicFiles(): boolean {
    return (
      this.#drive !== null &&
      this.#roles.consolidation.enabled &&
      this.#roles.mainDevice === this.#local.deviceId
    );
  }

  #markTopicFilesDirty(): void {
    if (!this.#canWriteTopicFiles()) return;
    this.#topicFilesDirty = true;
    this.#topicFilesEpoch += 1;
    this.#topicFilesQuietUntil = this.#clock.nowMs() + INTERVALS.topicFilesDebounceMs;
  }

  /** One topic-file sync at a time. A later caller waits, then runs against the latest book. */
  async #writeTopicFiles(): Promise<TopicFilesResult> {
    const previous = this.#topicFilesLock;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#topicFilesLock = gate;
    await previous;
    try {
      return await this.#writeTopicFilesBody();
    } finally {
      release();
    }
  }

  async #writeTopicFilesBody(): Promise<TopicFilesResult> {
    const drive = this.#drive;
    const store = this.#store;
    if (!drive || !store || !this.#canWriteTopicFiles()) return emptyTopicFilesResult();
    const epoch = this.#topicFilesEpoch;
    const view = this.#consolidationView();
    const result = await syncTopicFiles({
      drive,
      book: view.book,
      language: this.#shared.ui.language,
      timeZone: this.#roles.timezone,
      zone: {
        now: this.#clock.now().toISOString(),
        activeLimit: this.#shared.topics.activeLimit,
        historyDays: this.#shared.topics.historyDays,
        ...(Object.keys(view.sessionUpdatedAt).length > 0
          ? { sessionUpdatedAt: view.sessionUpdatedAt }
          : {}),
      },
      manifest: {
        get: () => store.getCursor(TOPIC_FILES_MANIFEST),
        set: (value) => {
          store.setCursor(TOPIC_FILES_MANIFEST, value);
        },
      },
      sweptAt: {
        get: () => store.getCursor(TOPIC_FILES_SWEPT_AT),
        set: (value) => {
          store.setCursor(TOPIC_FILES_SWEPT_AT, value);
        },
      },
    });
    if (result.failed > 0) {
      this.#topicFilesDirty = true;
      this.#topicFilesQuietUntil = this.#clock.nowMs() + INTERVALS.topicFilesDebounceMs;
      return result;
    }
    if (this.#topicFilesEpoch === epoch) {
      this.#topicFilesDirty = false;
      this.#topicFilesQuietUntil = null;
    }
    return result;
  }

  async #issueReminders(): Promise<void> {
    if (this.#stopped || !this.#store || !this.#log) return;
    if (!this.#isAnalysisMain()) return;
    const due = dueRemindersForDevice(this.#reminderInput(this.#store));
    for (const item of due) {
      if (this.#stopped) return;
      await this.#emitUser("reminder.issued", item);
    }
  }

  /** 按当前数据重算今天的早报并用原 id 再发一次,各设备折叠时覆盖旧正文。 */
  async #regenerateMorningDigest(): Promise<MorningDigestRegenerateResult> {
    return this.#run(async () => this.#regenerateMorningDigestFromDrive());
  }

  async #regenerateMorningDigestFromDrive(): Promise<MorningDigestRegenerateResult> {
    const store = this.#store;
    if (this.#stopped || !store || !this.#log) {
      throw new HttpError(503, "NOT_READY", "daemon 还没准备好");
    }
    if (!this.#isAnalysisMain()) {
      throw new HttpError(409, "NOT_MAIN_DEVICE", "早报只在主设备生成，请在主设备上重新生成");
    }
    await this.#pullAnalysisInbox();
    if (!this.#isAnalysisMain()) throw new HttpError(409, "NOT_MAIN_DEVICE", "主设备已变更，请在新主设备重试");
    if (this.#store !== store || !this.#analysisInboxReady(1)) {
      throw new HttpError(503, "ANALYSIS_INBOX_PENDING", "Drive 会话尚未同步完成，暂未覆盖早报，请稍后重试");
    }
    const item = regenerateMorningDigestForDevice(this.#reminderInput(store));
    if (!item) throw new HttpError(409, "NOT_DUE", "还没到今天的早报时间");
    await this.#emitUser("reminder.issued", item);
    return { reminderId: item.reminderId, text: item.text };
  }

  #reminderInput(store: SqliteStore): DueDeviceInput {
    const now = this.#clock.now();
    const sessionUpdatedAt: Record<string, string> = {};
    const sourceSessionUpdatedAt: Record<string, string> = {};
    const yesterday = shiftDateKey(localDayKey(now, this.#roles.timezone), -1);
    let pendingMorningRefine = false;
    for (const session of store.listSessions()) {
      if (session.updatedAt === null) continue;
      sessionUpdatedAt[session.sessionKey] = session.updatedAt;
      if (session.device === "") continue;
      sourceSessionUpdatedAt[session.sessionKey] = session.updatedAt;
      if (session.refinedUpTo < session.msgCount && localDayKey(new Date(session.updatedAt), this.#roles.timezone) === yesterday) {
        pendingMorningRefine = true;
      }
    }
    const events = store.listEvents();
    return {
      deviceId: this.#local.deviceId,
      mainDevice: this.#roles.mainDevice,
      notifications: this.#shared.reminders.notifications,
      events,
      sessionUpdatedAt,
      sourceSessionUpdatedAt,
      pendingMorningRefine,
      activeLimit: this.#shared.topics.activeLimit,
      historyDays: this.#shared.topics.historyDays,
      morningDigestTime: this.#shared.reminders.morningDigestTime,
      weeklyReviewDay: this.#shared.reminders.weeklyReviewDay,
      weeklyReviewTime: this.#shared.reminders.weeklyReviewTime,
      now: now.toISOString(),
      timeZoneOffsetMinutes: timeZoneOffsetMinutes(this.#roles.timezone, now),
      mergeLines: mergeSuggestionLines(
        parseMergeSuggestions(store.getCursor(MERGE_SUGGESTIONS_CURSOR)),
        foldEventsCached(events).topics,
      ),
    };
  }

  async #onConfigChanged(update: {
    shared?: SharedConfig;
    roles?: Roles;
    removedDevices?: string[];
  }): Promise<void> {
    if (update.shared) {
      const prevLlm = this.#shared.llm;
      const prevPortraitClients = this.#shared.integrations.codingPortraitClients;
      this.#shared = keepLocalLlm(update.shared, this.#shared);
      this.#clearCliStall();
      await writeJsonFile(join(this.#paths.dataDir, "shared.json"), this.#shared);
      this.#applyZone();
      this.#mountOutput();
      this.#portrait?.setConfig({
        variants: this.#shared.portrait.variants,
        snapshotPattern: this.#shared.portrait.snapshotPattern,
      });
      if (this.#llmOverride === undefined) {
        this.#llm = await this.#createLlm();
      }
      if (JSON.stringify(prevLlm) !== JSON.stringify(this.#shared.llm)) {
        this.#resetConsolidationBackoff();
      }
      await this.#rewatch();
      if (
        JSON.stringify(prevPortraitClients) !==
        JSON.stringify(this.#shared.integrations.codingPortraitClients)
      ) {
        await this.#coding
          ?.syncSelectedClients(this.#shared.integrations.codingPortraitClients)
          .catch(() => undefined);
      } else {
        await this.#ensureCoding();
      }
      await this.#mountSearch();
    }
    if (update.roles) {
      const wasWebProcessor = this.#webProcessor() === this.#local.deviceId;
      const wasConsolidationEnabled = this.#roles.consolidation.enabled;
      const prevMainDevice = this.#roles.mainDevice;
      this.#roles = update.roles;
      if (prevMainDevice === this.#local.deviceId && !this.#isAnalysisMain()) {
        this.#store?.setCursor(ANALYSIS_INBOX_CURSOR, "0");
      }
      if (prevMainDevice !== this.#roles.mainDevice && this.#isAnalysisMain()) this.#lastReminders = null;
      await writeJsonFile(join(this.#paths.dataDir, "roles.json"), this.#roles);
      this.#applyZone();
      this.#mountOutput();
      if (
        (wasConsolidationEnabled && !this.#roles.consolidation.enabled) ||
        prevMainDevice !== this.#roles.mainDevice
      ) {
        this.#abortConsolidation();
      }
      if (!wasConsolidationEnabled && this.#roles.consolidation.enabled) {
        this.#resetConsolidationBackoff();
      }
      if (!wasWebProcessor && this.#webProcessor() === this.#local.deviceId && !this.#isAnalysisMain()) {
        await this.#catchUpWebInbox();
      }
    }
    this.#statusChanged(this.#clock.now().toISOString());
    if (update.removedDevices?.length) this.changes.publish("devices", this.#clock.now().toISOString());
  }

  /**
   * 同一个云盘账号下的设备自动入网：已入网的设备把一次性邀请码放进云盘，没入网的读到就兑换，不用人填。
   * 失败一律吞掉，下次心跳再试。
   */
  #runRelayAutoJoin(): void {
    const sync = this.#sync;
    const telegram = this.#deck?.telegram;
    if (!sync || !telegram || this.#stopped) return;
    this.#relayAutoJoin ??= new RelayAutoJoin({
      readInvite: () => sync.readRelayInvite(),
      writeInvite: (invite) => sync.writeRelayInvite(invite),
      deviceId: () => this.#local.deviceId,
      enrolledUrl: async () => (await telegram.enrolledRelay())?.url ?? null,
      requestInvite: async () => {
        const invite = await telegram.requestInvite();
        if (!invite) throw new Error("这台设备还没有入网");
        return invite;
      },
      canJoin: () => telegram.canAutoJoin(),
      join: (url, code) => telegram.joinRelay(url, code),
      now: () => this.#clock.now().getTime(),
      log: (message) => console.error(`[relay] ${message}`),
    });
    void this.#relayAutoJoin
      .run()
      .then((result) => {
        // 刚入网就登记身份并按「互相信任」配置，不用等下一次心跳。
        if (result === "joined") this.#runDispatchTrust();
      })
      .catch(() => undefined);
  }

  /** 当前 Google 账号对应的本地成员缓存键（换号隔离，Drive 暂时失效时仍能命中同账号缓存）。 */
  #relayMembersAccountKey(): string {
    return (
      this.#local.account.permissionId ||
      this.#local.driveRootId ||
      this.#store?.getCursor(DRIVE_ACCOUNT_CURSOR) ||
      ""
    );
  }

  /** 云盘里的入网设备（不含本机），一分钟内复用；读不到时沿用内存或本地持久化缓存。 */
  async #relayMembers(options?: { force?: boolean }): Promise<DispatchSender[]> {
    const force = options?.force === true;
    const accountKey = this.#relayMembersAccountKey();
    let cached =
      this.#dispatchMembers && this.#dispatchMembers.accountKey === accountKey
        ? this.#dispatchMembers
        : null;
    if (!cached && this.#dispatchMembersCache && accountKey !== "") {
      const persisted = await this.#dispatchMembersCache.read(accountKey).catch(() => null);
      if (persisted !== null) {
        const current = this.#dispatchMembers;
        if (!current || current.accountKey !== accountKey) {
          const self = this.#dispatchDeviceId;
          cached = {
            accountKey,
            list: persisted.filter((member) => member.deviceId !== self),
            at: 0,
          };
          this.#dispatchMembers = cached;
        } else {
          cached = current;
        }
      }
    }
    if (!force && cached && cached.at > 0 && this.#clock.nowMs() - cached.at < 60_000) return cached.list;
    const sync = this.#sync;
    if (!sync) return cached?.list ?? [];

    let refresh = force ? null : this.#dispatchMembersRefreshing;
    if (!refresh) {
      refresh = (async () => {
        try {
          const self = this.#dispatchDeviceId;
          const raw = (await sync.listRelayMembers()).map((member) => ({
            deviceId: member.deviceId,
            name: member.name,
            publicKey: member.publicKey,
          }));
          const list = raw.filter((member) => member.deviceId !== self);
          this.#dispatchMembers = { accountKey, list, at: this.#clock.nowMs() };
          if (this.#dispatchMembersCache && accountKey !== "") {
            await this.#dispatchMembersCache.write(accountKey, raw).catch(() => undefined);
          }
          return list;
        } catch {
          const fallback = this.#dispatchMembers;
          return fallback && fallback.accountKey === accountKey ? fallback.list : [];
        } finally {
          if (this.#dispatchMembersRefreshing === refresh) {
            this.#dispatchMembersRefreshing = null;
          }
        }
      })();
      this.#dispatchMembersRefreshing = refresh;
    }

    if (!force && cached) return cached.list;

    return Promise.race([
      refresh,
      new Promise<DispatchSender[]>((resolve) => {
        const timer = setTimeout(() => {
          const fallback = this.#dispatchMembers;
          resolve(fallback && fallback.accountKey === accountKey ? fallback.list : []);
        }, 2_500);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  }

  /**
   * 同账号入网设备互相信任：已入网就把本机派活身份（设备 ID、公钥）登记进云盘；
   * 第一次发现入网时把接收策略统一设成「接收派活、信任所有入网设备、全部项目、上限完全访问、开放 T3 查看」。
   * 之后用户手动改的不再覆盖。失败一律吞掉，下次心跳再试。
   */
  #runDispatchTrust(): void {
    if (this.#dispatchTrustRunning) return;
    this.#dispatchTrustRunning = this.#dispatchTrust()
      .catch((error: unknown) => {
        console.error(`[dispatch] 登记入网身份失败：${error instanceof Error ? error.message : "未知错误"}`);
      })
      .finally(() => {
        this.#dispatchTrustRunning = null;
      });
  }

  async #dispatchTrust(): Promise<void> {
    const sync = this.#sync;
    const telegram = this.#deck?.telegram;
    const identity = this.#dispatchIdentity;
    const deviceId = this.#dispatchDeviceId;
    const executor = this.#dispatchExecutor;
    if (!sync || !telegram || !identity || !deviceId || this.#stopped) return;
    if (!(await telegram.enrolledRelay())) return;
    const publicKey = (await identity.ensure()).publicKey;
    const name = telegram.status().relay?.name || this.#local.displayName;
    const signature = `${deviceId}\n${name}\n${publicKey}`;
    if (this.#dispatchMemberPublished !== signature) {
      await sync.writeRelayMember({ deviceId, name, publicKey, updatedAt: this.#clock.now().toISOString() });
      this.#dispatchMemberPublished = signature;
    }
    await this.#relayMembers({ force: true });
    if (!executor) return;
    const policy = await executor.policy();
    if (policy.autoConfigured) return;
    await executor.updatePolicy({
      enabled: true,
      viewT3: true,
      remoteDesktop: this.#platform === "darwin" && this.#local.role !== "server",
      allowGrokBot: this.#platform === "darwin" && this.#local.role !== "server",
      trustEnrolled: true,
      allProjects: true,
      maxMode: "full-access",
      autoConfigured: true,
    });
    await this.#dispatchHub?.refreshHello();
    this.changes.publish("deck", this.#clock.now().toISOString());
  }

  async #heartbeat(): Promise<void> {
    if (this.#sync) {
      try {
        await this.#sync.heartbeat({ lastActiveAt: this.#activityForDevice() });
        this.#setDriveReachable(true);
      } catch (error) {
        await this.#reviewDrive(error);
      }
      this.#retryConfigPush();
      this.#runRelayAutoJoin();
      this.#runDispatchTrust();
    }
    this.#rememberDevice();
    // Open pages only learn the new lastSeenAt from this event. Without it they show this device offline.
    this.changes.publish("devices", this.#clock.now().toISOString());
  }

  #loadPreservedActivity(): void {
    if (this.#preservedLoaded || !this.#store) return;
    this.#preservedActivityAt = this.#store.getDevice(this.#local.deviceId)?.lastActiveAt ?? null;
    this.#preservedLoaded = true;
  }

  /** Keep the newest real activity. Older session discoveries do not move it backward. */
  #noteActivity(at: string): void {
    const ms = Date.parse(at);
    if (Number.isNaN(ms)) return;
    const floorMs = Date.parse(this.#activityForDevice());
    if (!Number.isNaN(floorMs) && ms <= floorMs) return;
    this.#lastActivityAt = new Date(ms).toISOString();
    this.#rememberDevice();
  }

  /**
   * Newest of this process, the startup row, and the current device row.
   * Epoch when none of those is a real timestamp.
   */
  #activityForDevice(): string {
    this.#loadPreservedActivity();
    return latestActivity([
      this.#lastActivityAt,
      this.#preservedActivityAt,
      this.#store?.getDevice(this.#local.deviceId)?.lastActiveAt ?? null,
    ]);
  }

  /** 本机在 Drive 设备表里的类型。服务器模式不声明 capture：它没有可采集的 CLI 会话。 */
  #kind(): "desktop" | "server" {
    return this.#local.role === "server" ? "server" : "desktop";
  }

  #capabilities(): Array<"capture" | "refine" | "consolidate"> {
    return this.#local.role === "server" ? ["refine", "consolidate"] : ["capture", "refine"];
  }

  #rememberDevice(): void {
    if (!this.#store) return;
    const now = this.#clock.now().toISOString();
    this.#store.upsertDevice({
      deviceId: this.#local.deviceId,
      displayName: this.#local.displayName,
      kind: this.#kind(),
      platform: this.#platform,
      appVersion: this.#appVersion,
      protocolVersion: PROTOCOL_VERSION,
      capabilities: this.#capabilities(),
      lastSeenAt: now,
      lastActiveAt: this.#activityForDevice(),
      // Same as the Drive record: the memory gate reads this row for this device too.
      features: [...PROTOCOL_FEATURES],
    });
  }

  /**
   * Pull copies the Drive row. Keep the newer of that row and this process's
   * real activity so an older copy cannot move the timestamp backward.
   */
  #restoreLocalActivity(): void {
    if (!this.#store) return;
    const current = this.#store.getDevice(this.#local.deviceId);
    const lastActiveAt = this.#activityForDevice();
    if (!current) {
      this.#rememberDevice();
      return;
    }
    if (current.lastActiveAt === lastActiveAt) return;
    this.#store.upsertDevice({ ...current, lastActiveAt });
  }

  #identity(): DeviceIdentity {
    return {
      deviceId: this.#local.deviceId,
      displayName: this.#local.displayName,
      kind: this.#kind(),
      platform: this.#platform,
      appVersion: this.#appVersion,
      capabilities: this.#capabilities(),
    };
  }

  async #openDrive(): Promise<void> {
    if (this.#options.drive !== undefined) {
      this.#drive = this.#options.drive;
      this.#setDriveReachable(this.#options.drive !== null);
      return;
    }
    const opened = await openGoogleDrive({
      local: this.#local,
      configFile: this.#configFile,
      platform: this.#platform,
      interactive: false,
      secretBackend: this.#secretBackend,
      ...(this.#options.secrets ? { secrets: this.#options.secrets } : {}),
    });
    this.#drive = opened?.drive ?? null;
    if (opened) this.#local = opened.config;
    this.#setDriveReachable(opened !== null);
  }

  async #mountSearch(): Promise<void> {
    if (!this.#drive || !this.#paths) return;
    const semantic = this.#shared.search.semantic;
    if (this.#search && this.#searchSemantic === semantic) return;
    if (this.#embedderClose) {
      const close = this.#embedderClose;
      this.#embedderClose = null;
      await close().catch(() => undefined);
    }
    if (!this.#searchDb) {
      const database = new Database(this.#paths.stateFile);
      database.exec("PRAGMA busy_timeout = 5000");
      this.#searchDb = database;
    }
    const embedder = resolveDaemonEmbedder({
      semantic,
      ...(this.#options.embedder ? { injected: this.#options.embedder } : {}),
      openDefault: () => {
        const lazy = new LazyEmbedder(this.#paths.modelCacheDir);
        this.#embedderClose = () => lazy.close();
        return lazy;
      },
    });
    this.#memoryEmbedder = embedder;
    this.#searchSemantic = semantic;
    this.#search = new SearchService({
      soleWriter: true,
      drive: asSearchDrive(this.#drive),
      scope: () => this.#searchInboxScope(),
      embedder,
      database: this.#searchDb,
      semantic,
    });
  }

  #mountOutput(): void {
    if (!this.#store) return;
    this.#output?.close();
    this.#output = new OutputService({
      source: this.#store,
      paths: this.#paths,
      language: this.#shared.ui.language,
      timeZone: this.#roles.timezone,
      activeLimit: this.#shared.topics.activeLimit,
      historyDays: this.#shared.topics.historyDays,
      debounceMs: INTERVALS.outputDebounceMs,
      clock: this.#clock,
    });
  }

  #applyZone(): void {
    this.#zone.timeZone = this.#roles.timezone;
    this.#zone.activeLimit = this.#shared.topics.activeLimit;
    this.#zone.historyDays = this.#shared.topics.historyDays;
  }

  /** 邮箱跨设备共享：配置走云盘，授权码经加密隧道向同账号的电脑或服务器要。 */
  #createMailShare(dataDir: string): MailShare {
    return new MailShare({
      dataDir,
      mail: () => this.#mail,
      drive: () => {
        const sync = this.#sync;
        return sync ? { list: () => sync.listMailAccounts(), update: (id, mutate) => sync.updateMailAccount(id, mutate) } : null;
      },
      owner: () => this.#local.account.permissionId || this.#local.account.email || null,
      peers: async () => {
        const hub = this.#dispatchHub;
        if (!hub) return [];
        const trusted = new Set((await this.#relayMembers()).map((member) => member.deviceId));
        return hub
          .devices()
          .filter((device) => device.online && device.enrolled && !device.self && !device.id.startsWith(PHONE_ID_PREFIX) && trusted.has(device.id))
          .map((device) => device.id);
      },
      fetchSecret: async (peer, accountId) => {
        const hub = this.#dispatchHub;
        if (!hub) return null;
        const session = await hub.t3Tunnel(peer);
        const response = await session.fetch(`/mail/${accountId}`, { target: "device", method: "GET", headers: [] });
        if (!response.ok) return null;
        const body = (await response.json()) as Record<string, unknown>;
        const text = (value: unknown): value is string => typeof value === "string";
        const port = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
        if (!text(body.secretRev) || !text(body.password) || !text(body.host) || !port(body.port) || !text(body.user)) return null;
        if (!(body.smtpHost === null || text(body.smtpHost)) || !(body.smtpPort === null || port(body.smtpPort))) return null;
        return {
          secretRev: body.secretRev,
          password: body.password,
          host: body.host,
          port: body.port,
          user: body.user,
          smtpHost: body.smtpHost as string | null,
          smtpPort: body.smtpPort as number | null,
        };
      },
      nowMs: () => this.#clock.nowMs(),
    });
  }

  #createMailTriage(dataDir: string): MailTriage {
    return new MailTriage({
      dataDir,
      message: (id) => {
        const mail = this.#mail;
        if (!mail) throw new Error("邮箱服务已停止");
        return mail.backgroundMessage(id);
      },
      llm: () => this.#llm,
      portrait: async () => {
        const record = this.#store?.getPortrait("full");
        return record ? await readFile(record.path, "utf8") : "";
      },
      push: async (item) => {
        if (this.#local.role === "server") {
          const telegram = this.#deck?.telegram;
          if (!telegram) throw new Error("中转还没启动");
          await telegram.pushMail(item);
          return;
        }
        const mail = this.#mail;
        if (!mail) throw new Error("邮箱服务已停止");
        mail.pushNotice(item);
      },
      signal: this.#abort.signal,
      nowMs: () => this.#clock.nowMs(),
    });
  }

  #ensureModels(): UnifiedModelRegistry {
    if (this.#models) return this.#models;
    const isTestEnv = this.#llmOverride !== undefined;
    this.#models = new UnifiedModelRegistry({
      dataDir: this.#paths.dataDir,
      homeDir: this.#homeDir,
      platform: this.#platform,
      env: this.#env,
      secrets: () => this.#secretBackend,
      owner: () => this.#local.account.permissionId || this.#local.account.email || "local",
      shared: () => this.#shared,
      ...(this.#options.llmTimeoutMs !== undefined ? { timeoutMs: this.#options.llmTimeoutMs } : {}),
      ...(isTestEnv ? { autoDiscover: false, migrateAlma: false } : {}),
      onChanged: async () => {
        if (!this.#syncingFromLegacy && this.#models) {
          const mirrored = this.#models.mirrorToShared(this.#shared);
          if (
            JSON.stringify(mirrored.llm) !== JSON.stringify(this.#shared.llm) ||
            JSON.stringify(mirrored.consolidateLlm) !== JSON.stringify(this.#shared.consolidateLlm)
          ) {
            this.#shared = mirrored;
            await writeJsonFile(join(this.#paths.dataDir, "shared.json"), this.#shared).catch(() => undefined);
          }
        }
        if (this.#llmOverride === undefined) {
          this.#llm = await this.#createLlm();
        }
        this.#clearCliStall();
        this.#resetConsolidationBackoff();
        void this.#missions?.refreshAlmaModels();
        this.#deck?.refresh();
        this.#statusChanged(this.#clock.now().toISOString());
      },
    });
    return this.#models;
  }

  async #createLlm(): Promise<LlmBackend | null> {
    const models = this.#models;
    const bgRole = models?.snapshot().roles.background ?? null;
    if (models && bgRole) {
      try {
        const backend = await models.createBackendForRole("background");
        this.#llmWarning = null;
        return backend;
      } catch (error) {
        this.#llmWarning = describeLlmSetupFailure(this.#shared.llm.provider, error);
        return null;
      }
    }
    try {
      const backend = await createLlmBackend({
        config: this.#shared.llm,
        getApiKey: (provider) =>
          getLlmApiKey(provider, {
            platform: this.#platform,
            backend: this.#secretBackend,
          }),
        dataDir: this.#paths.dataDir,
        env: this.#env,
        homeDir: this.#homeDir,
        ...(this.#options.llmTimeoutMs === undefined
          ? {}
          : { timeoutMs: this.#options.llmTimeoutMs }),
      });
      this.#llmWarning = null;
      return backend;
    } catch (error) {
      this.#llmWarning = describeLlmSetupFailure(this.#shared.llm.provider, error);
      return null;
    }
  }

  #searchConfigPath(): string {
    const paths = this.#paths;
    if (!paths) throw new YouBrainError("INVALID_INPUT", "paths is not open");
    return join(paths.dataDir, "deck", "dsh", SEARCH_CONFIG_FILE);
  }

  async #searchSettings(): Promise<SearchSettings> {
    const options = { platform: this.#platform, backend: this.#secretBackend };
    const hasKey = async (provider: SearchProvider): Promise<boolean> =>
      (await getSearchKey(provider, options).catch(() => null)) !== null;
    const active = await readSearchActive(this.#searchConfigPath());
    return {
      // Key 被清掉的后端不算启用：和 dsh 那边的判断一致。
      active: active !== null && (await hasKey(active)) ? active : null,
      providers: { exa: { hasKey: await hasKey("exa") }, tavily: { hasKey: await hasKey("tavily") } },
    };
  }

  async #writeSearchActive(body: SearchActivePutBody): Promise<void> {
    if (body.active !== null) {
      const key = await getSearchKey(body.active, { platform: this.#platform, backend: this.#secretBackend });
      if (key === null) throw new YouBrainError("INVALID_INPUT", `还没有 ${body.active} 的 API Key，先保存 Key 再启用。`);
    }
    await writeSearchActive(this.#searchConfigPath(), body.active);
    this.#deck?.refresh();
  }

  async #writeLlmKey(body: LlmKeyPutBody): Promise<void> {
    await setLlmApiKey(body.provider, body.apiKey, {
      platform: this.#platform,
      backend: this.#secretBackend,
    });
    // Startup builds the backend after the key may have been stored, so only rebuild once that has happened.
    if (this.#models) {
      const target = this.#models.snapshot().providers.find(
        (p) => p.kind === "api" && (p.id === `api-${body.provider}` || p.preset === body.provider),
      );
      if (target) {
        await this.#models.setApiKey(target, body.apiKey).catch(() => undefined);
      }
    }
    if (
      this.#llmOverride === undefined &&
      this.#llmKnown &&
      body.provider === this.#shared.llm.provider
    ) {
      this.#llm = await this.#createLlm();
      this.#resetConsolidationBackoff();
      this.#statusChanged(this.#clock.now().toISOString());
    }
    void this.#missions?.refreshAlmaModels();
    this.#deck?.refresh();
  }

  /**
   * Interactive Google login from the settings page. One flow runs at a time. The request
   * stays open until the browser step finishes, fails, or the daemon stops.
   */
  async #googleLogin(): Promise<GoogleLoginResult> {
    if (this.#loginFlow) {
      throw new HttpError(409, "LOGIN_IN_PROGRESS", "登录进行中，请在浏览器完成授权");
    }
    if (this.#drive) {
      // Switching accounts is not part of this version. The current connection stays as it is.
      const email = this.#local.account.email;
      return { ok: true, message: email ? `已登录为 ${email}` : "已登录" };
    }
    if (!this.#driveKnown) {
      throw new HttpError(409, "DRIVE_STARTING", "Drive 正在启动，请稍后再试");
    }
    this.#loginFlow = this.#connectGoogle();
    try {
      const message = await this.#loginFlow;
      const authorization = this.#pendingAuthorization;
      this.#pendingAuthorization = undefined;
      return {
        ok: true,
        message,
        ...(authorization ? { authorization } : {}),
      };
    } finally {
      this.#loginFlow = null;
    }
  }

  /** Runs the browser login, then starts the Drive services here. Returns the user message. */
  async #connectGoogle(): Promise<string> {
    let opened: Awaited<ReturnType<typeof openGoogleDrive>>;
    try {
      opened = await (this.#options.googleOpen ?? openGoogleDrive)({
        local: this.#local,
        configFile: this.#configFile,
        platform: this.#platform,
        interactive: true,
        secretBackend: this.#secretBackend,
        // 服务器上没有浏览器：固定回调端口，并把链接交给界面展示。
        // daemon 的 stdout 只进 journalctl，直接写出去用户看不到。
        ...(this.#local.role === "server"
          ? {
              headless: {
                onAuthorizationUrl: (info: { url: string; tunnel: string | null }) => {
                  this.#pendingAuthorization = info;
                  // 登录接口会阻塞到授权完成，界面靠这次推送拿到链接。
                  this.#statusChanged(this.#clock.now().toISOString());
                },
              },
            }
          : {}),
        ...(this.#options.secrets ? { secrets: this.#options.secrets } : {}),
        // Stop cancels the browser wait, so the callback server does not hold the process open.
        signal: this.#abort.signal,
      });
    } catch (error) {
      if (error instanceof YouBrainError) throw new HttpError(409, error.code, error.message);
      throw error;
    }
    if (!opened) throw new HttpError(409, "AUTH_REQUIRED", "Google 登录未完成");
    if (this.#stopped) {
      // openGoogleDrive has already saved the grant, so the next start picks it up.
      throw new HttpError(503, "DAEMON_STOPPING", "daemon 正在停止，授权已保存，重启后生效");
    }
    const owner = this.#store?.getCursor(DRIVE_ACCOUNT_CURSOR) ?? null;
    const picked = opened.config.account.permissionId;
    if (owner && picked && owner !== picked) {
      // Local data belongs to the account that signed out. Mixing two accounts would upload
      // one person's sessions into another's Drive, so the new grant is dropped again.
      const pickedEmail = opened.config.account.email;
      await this.#dropGrant();
      throw new HttpError(
        409,
        "ACCOUNT_MISMATCH",
        `本机数据属于另一个 Google 账号，${pickedEmail || "这个账号"}未登录。要换账号，请使用「切换账号」，本机数据会先备份。`,
      );
    }
    this.#abortConsolidation();
    this.#consolidationCache = null;
    this.#consolidationLeaseFlight = null;
    this.#local = opened.config;
    this.#drive = opened.drive;
    this.#forgetStatus();
    try {
      // Same portrait paths as start(). The consent store is file-backed, so a new instance is equivalent.
      await this.#connectDrive(
        createStartupLog(() => undefined),
        new FilePortraitConsentStore(portraitConsentPath(this.#paths.dataDir)),
        join(this.#paths.dataDir, "managed-blocks.json"),
      );
    } catch (error) {
      console.error(`login: drive ${error instanceof Error ? error.message : "failed"}`);
    }
    this.#statusChanged();
    // Pulls what Drive already has. A failure shows in status and does not fail the login.
    void this.#syncNow().catch(() => undefined);
    const email = opened.config.account.email;
    return email ? `已使用 ${email} 登录` : "已登录";
  }

  #secretStore(): SecretStore {
    return (
      this.#options.secrets ??
      createConfigSecretStore({
        platform: this.#platform,
        configFile: this.#configFile,
        backend: this.#secretBackend,
      })
    );
  }

  /**
   * Deletes the locally stored grant and the Drive binding in the config file. Local data stays.
   * Does not call Google's remote /revoke endpoint: multiple devices under the same account share
   * the same OAuth client, and revoking one token invalidates every other device's grant.
   */
  async #dropGrant(): Promise<void> {
    await takeGoogleCredential(this.#secretStore());
    this.#local = clearGoogleConnection(this.#local);
    this.#forgetStatus();
    await writeLocalConfig(this.#configFile, this.#local);
  }

  /** 状态变了：丢掉缓存再通知页面，页面随后读到的就是新状态。 */
  #statusChanged(at?: string): void {
    this.#forgetStatus();
    this.changes.publish("status", at);
  }

  /** Drops a cached status so the next read sees an account or Drive change immediately. */
  #forgetStatus(): void {
    this.#statusEpoch += 1;
    this.#statusCache = null;
  }

  #setDriveReachable(reachable: boolean): void {
    if (this.#driveReachable === reachable) return;
    this.#driveReachable = reachable;
    this.#forgetStatus();
  }

  /** Stops every Drive-backed service. The next login builds them again. */
  #unmountDrive(): void {
    this.#abortConsolidation();
    this.#consolidationCache = null;
    this.#consolidationLeaseFlight = null;
    this.#sync = null;
    this.#uploader = null;
    this.#portrait = null;
    this.#search = null;
    this.#searchSemantic = null;
    this.#drive = null;
    this.#setDriveReachable(false);
  }

  /**
   * Signs out of Google and keeps all local data. The account is remembered so a later
   * login can only resume with the same one. Returns null when nobody was signed in.
   */
  async #signOut(): Promise<{ email: string } | null> {
    if (this.#loginFlow) {
      throw new HttpError(409, "LOGIN_IN_PROGRESS", "登录进行中，请先在浏览器完成或取消授权");
    }
    if (!this.#driveKnown) {
      throw new HttpError(409, "DRIVE_STARTING", "Drive 正在启动，请稍后再试");
    }
    return this.#run(async () => {
      const store = this.#store;
      if (!store) throw new HttpError(503, "DAEMON_STOPPING", "daemon 正在停止");
      const account = this.#local.account;
      if (!this.#drive && account.email === "") return null;
      this.#unmountDrive();
      if (account.permissionId) store.setCursor(DRIVE_ACCOUNT_CURSOR, account.permissionId);
      await this.#dropGrant();
      this.#statusChanged();
      return { email: account.email };
    });
  }

  async #googleLogout(): Promise<GoogleLogoutResult> {
    const done = await this.#signOut();
    if (!done) return { ok: true, message: "当前没有登录的 Google 账号" };
    const who = done.email ? `已退出 ${done.email}` : "已退出";
    return { ok: true, message: `${who}，本机数据已保留` };
  }

  /**
   * Signs out, then backs the local state up and restarts clean, so the next login can use
   * any account. The response goes out first; the restart follows once it has been sent.
   * Whoever supervises the daemon starts it again (the desktop app does).
   */
  async #googleSwitch(): Promise<GoogleLogoutResult> {
    await this.#signOut();
    this.#resetStateOnStop = true;
    setTimeout(() => {
      void this.stop();
    }, 200).unref();
    return {
      ok: true,
      message: "已退出，本机数据已备份。后台正在重启，请稍后重新登录并选择账号",
    };
  }

  /**
   * 自带 OAuth 凭据的读写。
   *
   * 分发方式：每个人用自己的 Google Cloud 项目，不走内置官方凭据。secret 写进密钥
   * 后端（桌面是钥匙串，服务器是 0600 文件），不回显。
   */
  #oauthClientSecretStore(): SecretStore {
    return createOAuthClientSecretStore({
      platform: this.#platform,
      configFile: this.#configFile,
      backend: this.#secretBackend,
    });
  }

  async #oauthClientView(): Promise<OAuthClientPublic> {
    const officialAvailable = isUsableOfficialOAuthClient(resolveOfficialOAuthClient(this.#env));
    let hasClientSecret = false;
    if (this.#local.oauth.mode === "custom") {
      const stored = await this.#oauthClientSecretStore().get().catch(() => null);
      hasClientSecret = Boolean(stored?.trim());
    }
    return {
      mode: this.#local.oauth.mode,
      clientId: this.#local.oauth.clientId,
      hasClientSecret,
      officialAvailable,
    };
  }

  async #writeOAuthClient(body: OAuthClientPutBody): Promise<OAuthClientPublic> {
    if (this.#loginFlow) {
      throw new HttpError(409, "LOGIN_IN_PROGRESS", "登录进行中，请先在浏览器完成或取消授权");
    }
    const secrets = this.#oauthClientSecretStore();
    let next = this.#local;
    try {
      if (body.mode === "official") {
        // 切回官方：删掉自己的 secret，config 里不再留 client id。
        if (this.#local.oauth.mode === "custom") {
          next = await clearUserOAuthCredentials({ config: this.#local, secrets });
        } else {
          next = { ...this.#local, oauth: { mode: "official", clientId: "" } };
        }
      } else if (body.clientSecret) {
        next = await saveUserOAuthCredentials({
          config: this.#local,
          clientId: body.clientId ?? this.#local.oauth.clientId,
          clientSecret: body.clientSecret,
          secrets,
        });
      } else {
        // 只改 id，沿用已存的 secret。
        next = await updateUserOAuthClientId({
          config: this.#local,
          clientId: body.clientId ?? this.#local.oauth.clientId,
          secrets,
        });
      }
    } catch (error) {
      if (error instanceof YouBrainError) {
        throw new HttpError(400, error.code, error.message);
      }
      throw error;
    }
    this.#local = next;
    await writeLocalConfig(this.#configFile, next);
    this.#statusChanged(this.#clock.now().toISOString());
    return this.#oauthClientView();
  }

  /** Minimal connection check. Uses the request's values and never writes them to shared config. */
  async #testLlm(body: LlmTestBody): Promise<LlmTestResult> {
    if (LLM_PRESETS[body.provider].requiresApiKey) {
      const key = await getLlmApiKey(body.provider, {
        platform: this.#platform,
        backend: this.#secretBackend,
      });
      if (!key) return { ok: false, message: "还没有这个服务商的 API Key。" };
    }
    try {
      const backend = await createLlmBackend({
        config: { provider: body.provider, model: body.model, baseUrl: body.baseUrl },
        getApiKey: (provider) =>
          getLlmApiKey(provider, {
            platform: this.#platform,
            backend: this.#secretBackend,
          }),
        dataDir: this.#paths.dataDir,
        env: this.#env,
        homeDir: this.#homeDir,
      });
      await backend.test();
      return { ok: true, message: "连接成功，模型有响应。" };
    } catch (error) {
      return { ok: false, message: describeLlmSetupFailure(body.provider, error).message };
    }
  }

  #deps(): HttpDeps {
    const store = this.#store;
    if (!store) throw new YouBrainError("INVALID_INPUT", "store is not open");
    // 知识库只依赖本地数据目录,不等 Drive;HTTP 一起来,树/状态就能响应,
    // 首轮同步仍在 #mountNotion 的后台序列里。
    if (this.#paths) {
      this.#notion ??= new NotionService({
        dataDir: this.#paths.dataDir,
        platform: this.#platform,
        backend: this.#secretBackend,
      });
    }
    if (this.#paths) {
      // 重要邮件筛选：服务端推到手机，桌面端推到本机桌面提醒（不会从桌面端重复推到手机）。
      this.#mailTriage ??= this.#createMailTriage(this.#paths.dataDir);
      this.#mailShare ??= this.#createMailShare(this.#paths.dataDir);
      const triage = this.#mailTriage;
      const share = this.#mailShare;
      this.#mail ??= new MailService({
        dataDir: this.#paths.dataDir,
        platform: this.#platform,
        backend: this.#secretBackend,
        onChange: () => this.changes.publish("mail", this.#clock.now().toISOString()),
        ...(triage ? { onArrive: (items) => triage.add(items) } : {}),
        onLocalChange: (change) =>
          void share.localChanged(change).catch((error: unknown) => {
            console.warn(`[mail] 邮箱改动没记下来，其他设备可能不会跟着改：${error instanceof Error ? error.message : String(error)}`);
          }),
      });
      // 先认下当前 Google 账号：换过账号的话，之前的邮箱在用户新加邮箱之前就划出共享。
      void share.bind().catch((error: unknown) => {
        console.warn(`[mail] 邮箱共享状态读不出来：${error instanceof Error ? error.message : String(error)}`);
      });
    }
    const readers = createStoreReaders(store, this.#zone);
    if (this.#paths && this.#deck === null) {
      this.#deck = new DeckService(this.#deckOptions());
      // 本机 CLI/应用的探测在后台预热,指挥台与其他功能打开时直接读缓存。
      this.#deck.warmDsh();
      this.#deck.startNotices();
      this.#runRelayAutoJoin();
    }
    if (this.#paths) {
      this.#ensureTasks();
      if (this.#taskAutomation) this.#startT3Watch(this.#taskAutomation);
    }
    const deps: HttpDeps = {
      ...(this.#paths ? { missions: this.#ensureMissions() } : {}),
      ...(this.#paths
        ? {
            models: {
              view: () => this.#ensureModels().view(),
              addProvider: (body) => this.#ensureModels().addProvider(body),
              updateProvider: (id, body) => this.#ensureModels().updateProvider(id, body),
              deleteProvider: (id) => this.#ensureModels().deleteProvider(id),
              refreshProvider: (id) => this.#ensureModels().refreshProvider(id),
              testProvider: (id, model) => this.#ensureModels().testProvider(id, model),
              updateRoles: (body) => this.#ensureModels().updateRoles(body),
            },
          }
        : {}),
      today: () => readers.today(),
      topics: async (query) => {
        const response = await readers.topics(query);
        return { ...response, topics: withSessionCounts(response.topics, store.listSessions()) };
      },
      topic: async (id) => {
        const detail = await readers.topic(id);
        if (!detail) return null;
        // The page is built by `you-brain wiki-topics` on this machine; most topics have none.
        const page = readTopicPage(join(this.#paths.outputDir, WIKI_TOPICS_DIR), detail.topicId);
        return page ? { ...detail, page } : detail;
      },
      todo: (todoId) => readers.todo(todoId),
      portrait: (variant) => readPortraitFile(this.#paths.portraitDir, variant),
      savePortrait: async (body) => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime)) {
          throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，暂时不能保存数字分身");
        }
        const layer = EDITABLE_TWIN_LAYERS.find((item) => item === body.variant);
        if (layer === undefined) {
          throw new HttpError(400, "INVALID_INPUT", `数字分身 ${body.variant} 不支持手动编辑`);
        }
        let saved;
        try {
          saved = await saveTwinEdit({
            portrait: runtime.portrait,
            layer,
            text: body.content,
            base: body.base,
            day: localDayKey(this.#clock.now(), this.#roles.timezone),
          });
        } catch (error) {
          if (error instanceof TwinEditConflictError) {
            // 本机缓存可能落后于 Drive；先拉一次，用户重新加载就能看到最新版。
            await this.#portrait?.pull().catch(() => undefined);
            throw new HttpError(409, "CONFLICT", error.message);
          }
          if (error instanceof TwinEditRejectedError) throw new HttpError(400, "INVALID_INPUT", error.message);
          throw error;
        }
        const portrait = await readPortraitFile(this.#paths.portraitDir, body.variant);
        if (!portrait) throw new HttpError(503, "SOURCE_UNAVAILABLE", "已写入 Drive，但本机缓存还没刷新，请稍后重新加载");
        return { ok: true, version: saved.version, portrait };
      },
      portraitSnapshots: () =>
        listPortraitSnapshots(
          this.#paths.portraitDir,
          this.#shared.portrait.snapshotPattern,
        ),
      portraitCorrections: async (variant) =>
        portraitCorrectionViews(
          store.listEventsByType(["portrait.correction", "portrait.correction_applied"]),
          variant,
        ),
      portraitProposals: async () => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime) || !runtime.portrait.codingProposals) return [];
        return runtime.portrait.codingProposals();
      },
      reviewPortraitProposal: async (body) => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime) || !runtime.portrait.codingProposals) {
          throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，无法处理编码提案");
        }
        const day = localDayKey(this.#clock.now(), this.#roles.timezone);
        const existing = await runtime.portrait.codingProposals();
        if (!existing.some((item) => item.id === body.id)) {
          throw new HttpError(404, "NOT_FOUND", `找不到提案 ${body.id}`);
        }
        const reviewed = await reviewCodingProposals({
          portrait: runtime.portrait,
          day,
          decide: async (proposal) => {
            if (proposal.id !== body.id) return { action: "skip" };
            if (body.action === "reject") return { action: "reject" };
            return body.editedLine !== undefined
              ? { action: "approve", editedLine: body.editedLine }
              : { action: "approve" };
          },
        });
        if (reviewed.blocked.includes(body.id)) {
          throw new HttpError(
            409,
            "CODING_FULL",
            "编码分身已满，合入会让规则数超过上限；请把提案改成替换已有规则（修改后合入），或先忽略它",
          );
        }
        if (reviewed.stale.includes(body.id)) {
          throw new HttpError(409, "CODING_STALE", "要删的规则已经不在编码分身里（可能已被改写），提案已移除");
        }
        const remaining = await runtime.portrait.codingProposals();
        return { ok: true, proposals: remaining, version: reviewed.version };
      },
      portraitProbes: async () => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime)) return [];
        const pending = await runtime.portrait.pendingProbes();
        return pending.map(({ id, layer, situation, expect, day }) => ({
          id,
          layer,
          situation,
          expect,
          ...(day === undefined ? {} : { day }),
        }));
      },
      reviewPortraitProbe: async (body) => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime)) {
          throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，无法处理待审评测题");
        }
        const ids = new Set(body.ids ?? (body.id === undefined ? [] : [body.id]));
        const existing = await runtime.portrait.pendingProbes();
        if (!existing.some((item) => ids.has(item.id))) {
          throw new HttpError(404, "NOT_FOUND", `找不到待审评测题 ${[...ids].join("、")}`);
        }
        await reviewProbes({
          portrait: runtime.portrait,
          decide: async (probe) => {
            if (!ids.has(probe.id)) return null;
            return body.action === "keep";
          },
        });
        const [remaining, scored] = await Promise.all([
          runtime.portrait.pendingProbes(),
          runtime.portrait.probes(),
        ]);
        return {
          ok: true,
          probes: remaining.map(({ id, layer, situation, expect, day }) => ({
            id,
            layer,
            situation,
            expect,
            ...(day === undefined ? {} : { day }),
          })),
          scoredTotal: scored.length,
        };
      },
      acpgw: (this.#acpgw ??= createAcpgwService({
        locate: () => locateAcpgw(this.#env, this.#homeDir),
        env: acpgwEnv(this.#env, this.#homeDir),
      })),
      portraitEval: async () => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime) || !runtime.portrait.evalReport) return null;
        return evalReportView(await liveEvalReport(runtime.portrait));
      },
      markPortraitEvalAdopted: async (id, correctionId) => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime) || !runtime.portrait.evalReport || !runtime.portrait.saveEvalReport) {
          throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，无法处理评测题");
        }
        const report = await runtime.portrait.evalReport();
        if (!report) return null;
        const day = localDayKey(this.#clock.now(), this.#roles.timezone);
        const next = markFixAdopted(report, id, day, correctionId);
        await runtime.portrait.saveEvalReport(next);
        return evalReportView(await liveEvalReport(runtime.portrait, next));
      },
      dropPortraitEvalProbe: async (id) => {
        const runtime = this.#portraitRuntime();
        if (!("portrait" in runtime)) {
          throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，无法处理评测题");
        }
        const day = localDayKey(this.#clock.now(), this.#roles.timezone);
        const portrait = runtime.portrait;
        const { found, report } = await dropScoredProbe({ portrait, id, day, droppedKept: DROPPED_PROBES_KEPT });
        if (!found) throw new HttpError(404, "NOT_FOUND", `题库里没有 ${id}`);
        return evalReportView(report ? await liveEvalReport(portrait, report) : null);
      },
      search: (query) => this.#searchLocal(query),
      recentSessions: async (query) => {
        const roots = this.#roots();
        if (!query.sources?.length || query.sources.includes("dsh")) await this.#checkDsh(roots.dsh);
        const sessions = new Map<string, CaptureMeta>(this.#live);
        for (const [key, meta] of this.#pendingDsh) {
          if ((sessions.get(key)?.updatedAt ?? "") <= meta.updatedAt) sessions.set(key, meta);
        }
        return this.#recentSessions.search(query, {
          sessions: sessions.values(),
          now: this.#clock.nowMs(),
          read: (live) => this.#readLocal(live),
          allowed: (live) => this.#canReadLocal(live, roots),
          generation: captureGeneration(this.#shared.capture),
        });
      },
      searchWarm: () => {
        void this.#search?.warm().catch(() => undefined);
      },
      memorySleep: mode => this.#memorySleep(mode),
      memoryVectors: async texts => this.#shared.search.semantic && this.#memoryEmbedder ? this.#memoryEmbedder.embedPassages(texts) : null,
      memoryModel: () => this.#llm,
      memoryItems: () => {
        const store = this.#store;
        if (!store) return [];
        const book = foldEventsCached(store.listEvents());
        const sources = new Map(store.listSessions().map(row => [row.sessionKey, row.source]));
        return [...foldMemoryItems(store.listEventsByType(MEMORY_FOLD_EVENT_TYPES)).values()].map(item => {
          const topic = item.scope.type === "topic" && item.scope.id ? book.memory.topics.get(item.scope.id)?.name : undefined;
          const key = item.evidence[0]?.sessionKey;
          const source = key ? sources.get(key) ?? this.#live.get(key)?.source : undefined;
          return { ...item, ...(topic ? { topic } : {}), ...(source ? { source } : {}) };
        });
      },
      sessionContent: async (input) => {
        const key = input.sessionKey ?? conversationKey(input.source, input.conversationId ?? "");
        const live = this.#live.get(key) ?? this.#pendingDsh.get(key);
        if (
          live && live.source === input.source &&
          (input.conversationId === undefined || input.conversationId === live.conversationId) &&
          this.#canReadLocal(live, this.#roots())
        ) {
          const session = await this.#readLocal(live).catch(() => null);
          if (session) {
            return {
              source: session.source,
              conversationId: session.conversationId,
              content: this.#renderUpload(live, session).markdown,
              updatedAt: session.updatedAt,
            };
          }
        }
        const drive = this.#drive;
        if (!drive) throw new HttpError(503, "DRIVE_UNAVAILABLE", "Drive 未就绪");
        return readInboxSession(drive, {
          source: input.source as SessionSource,
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          ...(input.sessionKey !== undefined ? { sessionKey: input.sessionKey } : {}),
        });
      },
      llmModels: async (input) => {
        if (input.provider !== "magpie") {
          throw new HttpError(503, "LLM_MODELS_UNAVAILABLE", "该供应商不支持拉取模型列表");
        }
        const baseUrl = (
          input.baseUrl?.trim() !== "" && input.baseUrl !== undefined
            ? input.baseUrl.trim()
            : this.#shared.llm.baseUrl.trim() !== ""
              ? this.#shared.llm.baseUrl.trim()
              : LLM_PRESETS.magpie.baseUrl
        ).replace(/\/+$/u, "");
        let key = "";
        try {
          key = (await getLlmApiKey("magpie", { platform: this.#platform, backend: this.#secretBackend }))?.trim() ?? "";
        } catch {
          // 钥匙串读不到就当没有 Key，本机网关照样能拉。
        }
        const models = await fetchMagpieModels({ baseUrl, ...(key !== "" ? { apiKey: key } : {}) }).catch(
          (error: unknown) => {
            throw new HttpError(
              503,
              "MAGPIE_UNREACHABLE",
              error instanceof Error && error.message !== "" ? `Magpie 网关不可达：${error.message}` : "Magpie 网关不可达",
            );
          },
        );
        return {
          models: models.map((model) => ({
            id: model.id,
            ...(model.name !== undefined ? { name: model.name } : {}),
          })),
        };
      },
      devices: () => readers.devices(),
      registerVirtualDevice: async (record) => {
        const sync = this.#sync;
        if (!sync) throw new HttpError(503, "DRIVE_UNAVAILABLE", "Drive 未就绪");
        return sync.registerVirtual(record);
      },
      removeVirtualDevice: async (deviceId) => {
        const sync = this.#sync;
        if (!sync) throw new HttpError(503, "DRIVE_UNAVAILABLE", "Drive 未就绪");
        await sync.removeDevice(deviceId);
      },
      readRoles: async () => this.#roles,
      writeRoles: (roles) => this.#writeRoles(roles),
      readConfig: async () => this.#shared,
      writeConfig: (config) => this.#writeConfig(config),
      writeLlmKey: (body) => this.#writeLlmKey(body),
      testLlm: (body) => this.#testLlm(body),
      googleLogin: () => this.#googleLogin(),
      googleLogout: () => this.#googleLogout(),
      googleSwitch: () => this.#googleSwitch(),
      readOAuthClient: () => this.#oauthClientView(),
      writeOAuthClient: (body) => this.#writeOAuthClient(body),
      ...(this.#mail ? { mail: this.#mail } : {}),
      notionStatus: () => this.#requireNotion().status(),
      notionTest: () => this.#requireNotion().testConnection(),
      searchSettings: () => this.#searchSettings(),
      writeSearchKey: async (body: SearchKeyPutBody) => {
        await setSearchKey(body.provider, body.apiKey, {
          platform: this.#platform,
          backend: this.#secretBackend,
        });
        // Key 换了：如果它正是启用中的那个，指挥台要按新 Key 重启。
        this.#deck?.refresh();
      },
      writeSearchActive: (body: SearchActivePutBody) => this.#writeSearchActive(body),
      writeNotionKey: async (body) => {
        const notion = this.#requireNotion();
        await notion.setToken(body.token);
        // 保存令牌后立刻同步一次,界面马上有数据。
        try {
          await notion.sync();
        } catch {
          // 首次同步失败不打断保存;错误显示在状态里。
        }
        this.changes.publish("notion", this.#clock.now().toISOString());
        this.#statusChanged(this.#clock.now().toISOString());
      },
      notionSync: async () => {
        const summary = await this.#requireNotion().sync();
        this.changes.publish("notion", this.#clock.now().toISOString());
        return summary;
      },
      notionTree: async () => ({ roots: await this.#requireNotion().tree() }),
      notionPage: (pageId) => this.#requireNotion().page(pageId),
      notionSearch: (query, limit) => {
        const hits = this.#requireNotion().search(query, limit ?? 20);
        return Promise.resolve({ query, hits });
      },
      notionRecent: (limit) => Promise.resolve(this.#notion ? this.#notion.recentPages(limit) : []),
      notionUsers: () => this.#requireNotion().users(),
      notionDatabase: (databaseId) =>
        Promise.resolve(this.#requireNotion().databaseView(databaseId)),
      outputDir: this.#paths.outputDir,
      notionAsset: (blockId) => this.#requireNotion().asset(blockId),
      notionAssetUrl: (target) =>
        "blockId" in target ? this.#requireNotion().assetUrl(target.blockId) : this.#requireNotion().coverUrl(target.coverOf),
      notionUpdateBlock: async (body) => ({
        page: await this.#requireNotion().updateBlock(
          body.blockId,
          body.markdown,
          body.kind,
          body.checked,
          body.rich,
          body.language,
        ),
      }),
      notionAppendBlock: async (body) => ({
        page: await this.#requireNotion().appendBlock(body),
      }),
      notionDeleteBlock: async (body) => ({
        page: await this.#requireNotion().deleteBlock(body.blockId),
      }),
      notionTableEdit: async (body) => ({
        page: await this.#requireNotion().tableEdit(body),
      }),
      notionRelocateBlocks: (body) => this.#requireNotion().relocateBlocks(body),
      notionPatchBlock: async (body) => ({
        page: await this.#requireNotion().patchBlock(body.blockId, body.model),
      }),
      notionCreateBlocks: (body) => this.#requireNotion().createBlocks(body),
      notionRestoreBlocks: (body) => this.#requireNotion().restoreBlocks(body),
      notionUploadFile: (body) => this.#requireNotion().uploadFile(body),
      notionPageMeta: async (body) => ({
        page: await this.#requireNotion().patchPageMeta(body),
      }),
      notionDbCell: (body) => this.#requireNotion().updateDatabaseCell(body),
      notionCreateDatabase: async (body) => {
        const result = await this.#requireNotion().createDatabase(body);
        this.changes.publish("notion", this.#clock.now().toISOString());
        return result;
      },
      notionDbSchema: (body) => this.#requireNotion().updateDatabaseSchema(body),
      notionDuplicatePage: async (body) => {
        const result = await this.#requireNotion().duplicatePage(body.pageId, body.suffix);
        this.changes.publish("notion", this.#clock.now().toISOString());
        return result;
      },
      notionDbAddRow: (body) => this.#requireNotion().addDatabaseRow(body),
      notionDbDeleteRow: (body) => this.#requireNotion().deleteDatabaseRow(body),
      notionMoveBlock: async (body) => ({
        page: await this.#requireNotion().moveBlock(body.blockId, body.direction),
      }),
      notionDuplicateBlock: async (body) => ({
        page: await this.#requireNotion().duplicateBlock(body.blockId),
      }),
      notionPatchTitle: async (body) => ({
        page: await this.#requireNotion().patchTitle(body.pageId, body.title),
      }),
      notionCreatePage: async (body) => {
        const created = await this.#requireNotion().createPage(body);
        this.changes.publish("notion", this.#clock.now().toISOString());
        return created;
      },
      notionMovePage: async (body) => {
        const result = await this.#requireNotion().movePage(body.pageId, body.parentId);
        this.changes.publish("notion", this.#clock.now().toISOString());
        return { roots: result.roots };
      },
      notionArchivePage: async (body) => {
        const result = await this.#requireNotion().archivePage(body.pageId);
        this.changes.publish("notion", this.#clock.now().toISOString());
        return { roots: result.roots };
      },
      ...(this.#deck === null ? {} : { deck: this.#deckPort() as DeckHttpPort }),
      ...(this.#dispatchHub === null ? {} : { dispatch: this.#dispatchHttpPort() }),
      ...(this.#tasks === null ? {} : { tasks: this.#tasks, meetingImport: this.#tasks }),
      ...(this.#proxy === null ? {} : { proxy: this.#proxy }),
      uiPrefs: this.#uiPrefsStore(),
      status: () => {
        // 聚合一次要跑全量会话/采集/Drive 检查(秒级);短缓存让启动和
        // SSE 风暴里的并发调用共享同一份结果,而不是各自重算。
        const now = this.#clock.nowMs();
        if (this.#statusCache && now - this.#statusCache.at < STATUS_CACHE_MS) {
          return Promise.resolve(this.#statusCache.value);
        }
        if (this.#statusInFlight && this.#statusEpoch === this.#statusInFlightEpoch) {
          return this.#statusInFlight;
        }
        const epoch = this.#statusEpoch;
        const flight = this.#status()
          .then((value) => {
            if (epoch === this.#statusEpoch) {
              this.#statusCache = { at: this.#clock.nowMs(), value };
            }
            return value;
          })
          .finally(() => {
            if (this.#statusInFlight === flight) this.#statusInFlight = null;
          });
        this.#statusInFlight = flight;
        this.#statusInFlightEpoch = epoch;
        return flight;
      },
      sync: () => this.#syncNow(),
      regenerateMorningDigest: () => this.#regenerateMorningDigest(),
      upload: (input) => this.#uploadNow(input),
      consolidate: (input) => this.#consolidateManual(input.force === true),
      // Stays out of `#run`: a model call this long must not hold up capture and sync.
      planTopicReorganization: (input) => {
        const llm = this.#llm;
        if (!llm) throw new HttpError(409, "NO_LLM", "还没有配置模型，没法整理话题");
        return this.#reorganizeJob.start(
          (onRunning) =>
            planTopicReorganization(llm, reorganizeTopics(foldEventsCached(store.listEvents())), { onRunning }),
          input,
        );
      },
      topicReorganizeStatus: () => this.#reorganizeJob.status(),
      applyTopicReorganization: (body) =>
        this.#run(async () => {
          const { events, merged } = reorganizeEvents(foldEventsCached(store.listEvents()), body.groups);
          await this.#emitUserBatch(events);
          this.#reorganizeJob.clear();
          return { merged };
        }),
      quota: () => {
        if (!this.#stopped) this.#quota.refreshIfOlder(QUOTA_REFRESH_MS);
        return { ...this.#quota.snapshot(), local: detectLocalAgents(this.#homeDir) };
      },
      reminders: async (all) => {
        const body = await readers.reminders(all);
        const replies = new Map(readReminderReplies(this.#replyLogPath()).map((item) => [item.reminderId, item.text]));
        const issued = store.reminderIssues(body.reminders
          .filter((item) => item.kind === "morning_digest" || item.kind === "recall")
          .map((item) => item.reminderId));
        return {
          reminders: body.reminders.map((item) => {
            const reply = replies.get(item.reminderId);
            const data = issued.get(item.reminderId);
            const topicIds = data?.digestConclusions?.followUps?.topicIds;
            const decidedIds = data?.digestConclusions?.decided?.topicIds;
            return {
              ...item,
              ...(reply === undefined ? {} : { reply }),
              ...(data?.recall && data.text === item.text ? { recall: data.recall } : {}),
              ...(topicIds === undefined ? {} : { digestFollowUpTopicIds: topicIds }),
              ...(decidedIds === undefined ? {} : { digestDecidedTopicIds: decidedIds }),
            };
          }),
          delivery: decideDelivery({
            notifications: this.#shared.reminders.notifications,
            deviceId: this.#local.deviceId,
            lastActivityAt: this.#lastActivityAt,
            devices: store.listDevices(),
            now: this.#clock.now().toISOString(),
          }),
        };
      },
      reminder: (id) => readers.reminder(id),
      reminderReply: async (reminderId, text) => {
        const current = await readers.reminder(reminderId);
        if (!current) throw new HttpError(404, "NOT_FOUND", "提醒不存在");
        if (this.#stopped) throw new HttpError(409, "DAEMON_STOPPED", "daemon 已停止");
        await this.#emitUser("reminder.action", {
          reminderId,
          topicId: current.topicId,
          action: "done",
          until: null,
        });
        this.#replyLog()({
          reminderId,
          topicId: current.topicId,
          sessionKey: current.sessionKey ?? null,
          text: text.trim().slice(0, REMINDER_REPLY_TEXT_MAX),
          ts: this.#clock.now().toISOString(),
        });
        return { ...current, status: "done", until: null, reply: text };
      },
      reminderDetail: async (id) => {
        const reminder = await readers.reminder(id);
        if (!reminder) return { detail: null };
        if (reminder.kind === "portrait_eval") {
          // 评测提醒的详情是那次评测的明细；明细只留最近一次，旧提醒对不上日期就不给。
          const runtime = this.#portraitRuntime();
          if (!("portrait" in runtime) || !runtime.portrait.evalReport) return { detail: null };
          const report = await liveEvalReport(runtime.portrait);
          const issuedFor = id.replace(/^portrait-eval-/u, "");
          if (!report || report.day !== issuedFor) return { detail: null };
          return { detail: formatEvalReport(report) };
        }
        const events = store.listEvents();
        const issued = events.findLast((event) =>
          event.type === "reminder.issued" && event.data.reminderId === id);
        const digestSnapshot = issued?.type === "reminder.issued" ? issued.data.digestConclusions : undefined;
        const book = foldEventsCached(events);
        const issuedAt = new Date(reminder.issuedAt);
        return reminderDetailResponse(
          {
            reminder,
            book,
            sourceSessionUpdatedAt: this.#sessionUpdatedAt(true),
            timeZoneOffsetMinutes: timeZoneOffsetMinutes(this.#roles.timezone, issuedAt),
            ...(digestSnapshot ? { digestSnapshot } : {}),
          },
          issued ? () => foldEvents(events.filter((event) => compareEvents(event, issued) < 0)) : undefined,
        );
      },
      reportActivity: async (at) => {
        this.#noteActivity(at);
        return { at: this.#lastActivityAt ?? this.#activityForDevice() };
      },
      now: () => this.#clock.now(),
      events: {
        emit: (type, data) => this.#emitUser(type, data),
      },
    };
    this.#cachedHttpDeps = deps;
    return deps;
  }

  /** 把 T3 会话接到 Telegram：推送做完一轮 / 等你处理，手机回复排进会话。 */
  #startT3Watch(automation: T3Automation): void {
    const telegram = this.#deck?.telegram;
    if (!telegram || this.#t3Watch) return;
    const watch = new T3ThreadWatcher({
      list: () => automation.threadStates(),
      enabled: () => telegram.bound() || telegram.mobileConnected(),
      onNotice: (notice) => telegram.pushT3(notice),
    });
    telegram.attachT3({
      send: (threadId, text, requestId) => automation.sendMessage(threadId, text, requestId),
      status: (threadId) => watch.statusOf(threadId),
      answer: (threadId) => automation.latestAnswer(threadId),
    });
    this.#t3Watch = watch;
    watch.start();
  }

  #ensureMissions(): MissionHarness {
    if (this.#missions) return this.#missions;
    const registry = this.#ensureModels();
    const models = new MissionModels({
      owner: () => this.#local.account.permissionId || this.#local.account.email || "local",
      active: () => this.#llm, current: () => this.#shared.llm,
      secrets: () => this.#secretBackend, platform: this.#platform, env: this.#env,
      dataDir: this.#paths.dataDir, homeDir: this.#homeDir,
      registry,
    });
    this.#missions = new MissionHarness({
      almaRoot: AlmaRuntime.locate(this.#options.staticDir),
      almaParent: () => this.baseUrl,
      modelRegistry: registry,
      terminal: {
        tty7Sessions: () => this.#deck!.tty7Sessions(),
        tty7Start: body => this.#deck!.tty7Start(body),
        tty7Rename: (pane, name) => this.#deck!.tty7Rename(pane, name),
        tty7Delete: pane => this.#deck!.tty7Delete(pane),
      },
      scheduledPhone: async (device, project) => this.#dispatchExecutor?.scheduledPhone(device, project),
      devices: missionDevices(() => this.#dispatchHub),
      searchProvider: () => readSearchActive(this.#searchConfigPath()),
      webSearch: async (provider, query, signal) => {
        const secret = await getSearchKey(provider, { platform: this.#platform, backend: this.#secretBackend });
        if (!secret || await readSearchActive(this.#searchConfigPath()) !== provider) {
          return { ok: false, output: "搜索服务已变化或尚未配置，请检查设置" };
        }
        signal.throwIfAborted();
        return searchPublicWeb(provider, query, secret, signal);
      },
      skillHome: this.#homeDir,
      mcpSecrets: account => createNamedSecretStore({ account, platform: this.#platform, backend: this.#secretBackend }),
      providers: () => models.providers(),
      manageModels: input => models.manage(input),
      dataDir: this.#paths.dataDir,
      owner: () => this.#local.account.permissionId || this.#local.account.email || "local",
      projects: () => this.#ensureTaskAutomation().projects(),
      finishTodo: async todo => {
        const tasks = this.#ensureTasks();
        if (!tasks) throw new Error("TODO unavailable");
        await tasks.action({ action: "complete", id: todo.id }, task => {
          if (task.status !== "queued" || task.updatedAt !== todo.updatedAt || task.title !== todo.title) {
            throw new Error("TODO 已变化，请在看板核对");
          }
        });
      },
      seen: (id, version) => this.#deck?.notices.missionSeen(id, version),
      notify: (m, message, waiting) => {
        const notices = this.#deck?.notices;
        if (!notices) return;
        const taskId = "mission:" + m.id;
        notices.closeExternal(taskId);
        if (!m.needsInput && m.status !== "failed" && m.status !== "passed") return;
        if (this.#missions?.canNotifyPhone(m.id)) this.#deck?.telegram?.pushMission(m.id, m.status === "passed");
        notices.queueMission({
          source: "mission", externalTarget: { appId: "mission", agentId: (waiting ?? "result") + ":" + m.version, taskId },
          kind: m.status === "passed" ? "done" : "waiting", agent: "U-Brain", sessionName: m.title,
          title: m.status === "passed" ? "自主任务已完成" : "自主任务需要处理",
          body: message.slice(0, 300) + (m.total ? "（" + m.current + "/" + m.total + "）" : ""),
        }, m.version);
      },
      dispatch: async (to, id, assignment) => {
        const offline = { state: "offline", answer: "" };
        if (!this.#dispatchHub) return offline;
        const reply = await this.#dispatchHttpPort().send({ to, kind: "missions.assist", args: { id, assignment } });
        if (!reply.ok) {
          if (isDispatchConnectionError(reply.error)) return offline;
          throw new Error("remote task unavailable");
        }
        const value = reply.result as { state: string; answer: string };
        if (typeof value?.state !== "string" || typeof value.answer !== "string") throw new Error("invalid reply");
        return value;
      },
      lookup: async (tool, query) => {
        const store = this.#store;
        const deps = this.#cachedHttpDeps;
        if (!store || !deps) throw new Error("local index unavailable");
        // Only the two read handlers below can be selected, never remote file access.
        const { MemoryDrive } = await import("../drive/memory-drive.js");
        const search = (q: { query: string; limit: number }) => deps.search(q);
        const handlers = createToolHandlers(createLocalMcpServices({
          store, dataDir: this.#paths.dataDir, portraitDir: this.#paths.portraitDir, zone: this.#zone,
          wikiDir: join(this.#paths.outputDir, WIKI_TOPICS_DIR),
          drive: new MemoryDrive(), search: { search, query: search },
        }));
        const result = await handlers[tool]({ query, limit: 4 });
        if (result.isError) throw new Error("index lookup failed");
        const excluded = new Set<string>();
        if (tool === "memory_search") {
          for (const item of foldMemoryItems(store.listEventsByType(MEMORY_FOLD_EVENT_TYPES)).values()) {
            if (item.sensitivity === "sensitive" || item.disputedWith.length || item.status !== "active") excluded.add(item.memoryId);
          }
        }
        return libraryExcerpts(result.structuredContent.results, excluded);
      },
      backend: async (model, choice) => {
        if (choice) return models.backend(choice, model);
        const current = this.#llm;
        if (!current || !model || model === current.descriptor.model) return current;
        // A role may select another model on this device's configured provider.
        if (current.descriptor.provider !== this.#shared.llm.provider) return null;
        return createLlmBackend({
          config: { ...this.#shared.llm, model },
          getApiKey: provider => getLlmApiKey(provider, { platform: this.#platform, backend: this.#secretBackend }),
          dataDir: this.#paths.dataDir, env: this.#env, homeDir: this.#homeDir,
        });
      },
    });
    return this.#missions;
  }

  #ensureTaskAutomation(): T3Automation {
    this.#taskAutomation ??= new T3Automation({
      getUrl: async () => normalizeT3Url((await this.#uiPrefsStore().read())["you-brain.deck.t3-url"] ?? "") ?? DEFAULT_T3_URL,
      env: this.#env,
      homeDir: this.#homeDir,
    });
    return this.#taskAutomation;
  }

  #ensureTasks(): TaskService | null {
    const paths = this.#paths;
    if (!paths) return null;
    if (this.#tasks === null) {
      const automation = this.#ensureTaskAutomation();
      this.#tasks = new TaskService({
        dataDir: paths.dataDir,
        homeDir: this.#homeDir,
        automation,
        git: new TaskGit({ dataDir: paths.dataDir, env: this.#env }),
        meetingModel: () => this.#llm,
        dingtalkMinutes: createDingTalkMinutes({ env: this.#env, homeDir: this.#homeDir }),
        dingtalkChat: createDingTalkChat({ env: this.#env, homeDir: this.#homeDir }),
        dingtalkSetup: createDingTalkSetup({ env: this.#env, homeDir: this.#homeDir }),
        now: () => this.#clock.now(),
        onChange: () => this.changes.publish("deck", this.#clock.now().toISOString()),
        classifyTask: createLlmTaskClassifier(async () => this.#llm),
        projectContext: async (cwd) => {
          const doc = await readPortraitFile(paths.portraitDir, "projects").catch(() => null);
          if (!doc?.content) return null;
          const hit = lookupProjectPortrait(doc.content, cwd);
          return hit.matched ? hit.portrait : null;
        },
      });
      this.#tasks.start();
    }
    return this.#tasks;
  }

  /** 装配跨设备派活（只在 paths 就绪的真实 daemon 里启用）。 */
  async #initDispatch(): Promise<void> {
    const paths = this.#paths;
    if (!paths || this.#dispatchHub !== null) return;
    const deviceId = await resolveDispatchDeviceId(paths.dataDir);
    this.#dispatchDeviceId = deviceId;
    this.#dispatchMembersCache = new RelayMembersCache(paths.dataDir);
    const automation = this.#ensureTaskAutomation();
    const tasks = this.#ensureTasks();
    const secretOptions = { platform: this.#platform, backend: this.#secretBackend };
    const relayToken = telegramRelayTokenStore(secretOptions);
    const identity = new DispatchDeviceIdentity({
      store: dispatchIdentityStore(secretOptions),
    });
    this.#dispatchRelayToken = relayToken;
    this.#dispatchIdentity = identity;

    let hub: DispatchHub | null = null;
    const events = createDispatchEventHandler({
      read: (dispatchId) => {
        if (!hub) return Promise.resolve({ ok: false, dispatchId, error: "派活中枢未就绪" });
        return hub.read(dispatchId);
      },
      push: (notice) => {
        this.#deck?.telegram?.pushDispatch(notice);
      },
      onChange: () => {
        this.changes.publish("deck", this.#clock.now().toISOString());
      },
    });
    this.#dispatchEvents = events;

    // 宿主跑在专用子进程：daemon 主循环的偶发阻塞不再拖慢远程画面与输入。
    const remoteDesktopPort = new ProcessRemoteDesktopPort({
      supported: this.#platform === "darwin" && this.#local.role !== "server",
      getIceServers: async () => (await hub?.turnCredentials())?.iceServers ?? DEFAULT_CLIENT_ICE_SERVERS,
    });

    const executor = automation
      ? new DispatchExecutor({
          dataDir: paths.dataDir,
          deviceId,
          now: () => this.#clock.nowMs(),
          t3: automation,
          missions: this.#ensureMissions(),
          ...(tasks ? { tasksPort: tasks } : {}),
          remoteDesktopPort,
          ...(this.#platform === "darwin"
            ? {
                grokBotPort: {
                  agents: () => {
                    if (!this.#deck) throw new Error("指挥台未就绪");
                    return this.#deck.grokBot.agents();
                  },
                  dispatch: (input) => {
                    if (!this.#deck) throw new Error("指挥台未就绪");
                    return this.#deck.grokBot.dispatch(input);
                  },
                  get: (taskId, refresh) => {
                    if (!this.#deck) throw new Error("指挥台未就绪");
                    return this.#deck.grokBot.get(taskId, refresh);
                  },
                  followup: (taskId, message, waitSeconds) => {
                    if (!this.#deck) throw new Error("指挥台未就绪");
                    return this.#deck.grokBot.followup(taskId, message, waitSeconds);
                  },
                },
              }
            : {}),
          remoteTasksPort: () => this.#remoteTasks,
          role: this.#local.role === "server" ? "server" : "desktop",
          outboxPort: {
            list: () => (hub ? hub.outbox() : Promise.resolve([])),
            followup: async (id, prompt) => {
              if (!hub) return { ok: false, dispatchId: id, error: "派活中枢未就绪" };
              const result = await hub.followup(id, prompt);
              if (result.ok) {
                this.#dispatchEvents?.reset(id);
                this.changes.publish("deck", this.#clock.now().toISOString());
              }
              return result;
            },
            refresh: async (id) => {
              if (!hub) return { ok: false, dispatchId: id, error: "派活中枢未就绪" };
              return hub.read(id);
            },
          },
          devicesPort: async () => {
            if (!hub) return [];
            return hub
              .devices()
              .filter((device) => device.enrolled)
              .map((device) => ({
                id: device.id,
                name: device.name,
                online: device.online,
                self: device.self,
                acceptsDispatch: device.dispatch?.enabled === true,
                maxMode: device.dispatch?.maxMode ?? null,
                projects: device.dispatch?.projects ?? [],
              }));
          },
          replyPort: async (replyToken, text) => {
            if (!this.#deck?.telegram) return { ok: false, error: "移动端回复通道未就绪" };
            return this.#deck.telegram.deliverMobileReply(replyToken, text);
          },
          mailSecretPort: async (accountId) => (this.#mailShare ? this.#mailShare.offer(accountId) : null),
          phoneAlmaPort: sender => this.#ensureMissions().phoneAlma(sender),
          phoneMissionPort: (sender, allowed, method, path, bytes) =>
            phoneMission(this.#ensureMissions(), sender, allowed, method, path, bytes, async body => {
              const deps = this.#cachedHttpDeps;
              if (!deps) throw new Error("daemon unavailable");
              // Fixed route and method. Never proxy arbitrary phone URLs to the daemon.
              const url = new URL("http://localhost/api/memory/review");
              return handleApi(new Request(url.href, { method: "POST", headers: { "content-type": "application/json" }, body }),
                url, { deps, hub: this.changes, createId: () => ulid() }).catch(errorResponse);
            }),
          phoneMailPort: async (method, path, body) => {
            const mail = this.#mail;
            if (!mail) return Response.json({ error: { code: "NOT_FOUND", message: "这台设备没有邮箱服务" } }, { status: 404 });
            return handlePhoneMail(mail, method, path, body);
          },
          phoneFilePort: async (from, path) => {
            if (!this.#deck) throw new Error("本机还没准备好，请稍后重试");
            return this.#deck.phoneFiles.serve(from, path);
          },
          emitEvent: (to, frame) => {
            hub?.emitEvent(to, frame);
          },
          notify: ({ fromName, projectName, title }) => {
            console.info(`[dispatch] ${fromName} 在项目 ${projectName} 里派了任务：${title}`);
          },
          members: () => this.#relayMembers(),
        })
      : null;

    hub = new DispatchHub({
      dataDir: paths.dataDir,
      deviceId,
      deviceName: this.#local.displayName,
      identity,
      executor,
      version: this.#appVersion,
      now: () => this.#clock.nowMs(),
      // 局域网直连：Mac 上默认开（手机、另一台电脑在同一 Wi-Fi 时隧道不绕中转）；服务器默认不开，免得在公网上多开端口。
      lanDirect: process.env.YOU_BRAIN_LAN_DIRECT === "1" || (process.env.YOU_BRAIN_LAN_DIRECT !== "0" && process.platform === "darwin"),
      onEvent: (entry, event) => {
        void (async () => {
          await events.onEvent(entry, event);
          const subscribers = await this.#dispatchExecutor?.agentSubscribers().catch(() => []);
          if (!subscribers || subscribers.length === 0 || !hub) return;
          const latest = (await hub.getOutbox(entry.dispatchId).catch(() => null)) ?? entry;
          for (const subscriber of subscribers) {
            if (subscriber === this.#dispatchDeviceId) continue;
            hub.emitEvent(subscriber, {
              dispatchId: latest.dispatchId,
              kind: "outbox.updated",
              data: {
                dispatchId: latest.dispatchId,
                status: latest.status,
                title: latest.title,
                deviceName: latest.deviceName,
                updatedAt: latest.updatedAt,
                ...(latest.lastSummary !== undefined ? { lastSummary: latest.lastSummary } : {}),
                ...(latest.error !== undefined ? { error: latest.error } : {}),
                ...(latest.threadUrl !== undefined ? { threadUrl: latest.threadUrl } : {}),
              },
            });
          }
        })();
      },
      t3Tunnel: {
        localUrl: async () => normalizeT3Url((await this.#uiPrefsStore().read())["you-brain.deck.t3-url"] ?? "") ?? DEFAULT_T3_URL,
        pairCredential: async () => {
          try {
            return (await this.#taskAutomation?.pairingCredential()) ?? null;
          } catch (error) {
            console.error(`[dispatch] 为对端签发 T3 配对凭据失败：${error instanceof Error ? error.message : "未知错误"}`);
            return null;
          }
        },
        tty7: createTty7TunnelHostHandler(() => {
          const deck = this.#deck;
          if (!deck) return null;
          return {
            conversation: (input) => deck.conversation(input),
            tty7Sessions: () => deck.tty7Sessions(),
            tty7Delete: async (pane) => {
              await deck.tty7.delete(pane);
              return { ok: true };
            },
            tty7Rename: async (body) => {
              await deck.tty7.rename(body.pane, body.name);
              return { ok: true };
            },
            tty7Viewing: async (body) => {
              deck.setViewing(body.pane);
              return { ok: true };
            },
            tty7Screen: (pane, lines) => deck.tty7.screen(pane, lines),
            tty7Send: async (body) => {
              await deck.tty7.send(body);
              return { ok: true };
            },
            tty7Start: (body) => deck.tty7.start(body),
            tty7PasteImage: async (data, contentType) => ({
              path: await deck.tty7.saveImagePaste(data, contentType),
            }),
            tty7Terminal: (pane, size, events, _deviceId, options) => deck.tty7.openTerminal(pane, size, events, options),
          };
        }),
      },
    });
    this.#dispatchExecutor = executor;
    this.#dispatchHub = hub;
    executor?.start();
  }

  #dispatchHttpPort(): DispatchHttpPort {
    if (this.#dispatchPort) return this.#dispatchPort;
    const hub = this.#dispatchHub!;
    const deviceId = this.#dispatchDeviceId!;
    this.#dispatchPort = createDispatchHttpPort({
      hub,
      executor: this.#dispatchExecutor,
      deviceId,
      selfName: () => {
        // 中转广播的是统一名称（可能被其他设备改过），优先用它；没连上时退回本机配置的名字。
        const self = hub.devices().find((device) => device.self);
        if (self?.name) return self.name;
        return this.#deck?.telegram?.status().relay?.name || this.#local.displayName;
      },
      isConnected: () => {
        const status = this.#deck?.telegram?.status();
        return Boolean(status && status.relay !== null && status.connection === "ok");
      },
      isEnrolled: async () => {
        const self = hub.devices().find((device) => device.self);
        if (self) return self.enrolled;
        const token = (await this.#dispatchRelayToken?.get().catch(() => null))?.trim() ?? "";
        return token !== "";
      },
      projects: async () => {
        if (!this.#taskAutomation) return [];
        let refresh = this.#dispatchProjectsRefreshing;
        if (!refresh) {
          refresh = this.#taskAutomation
            .projects()
            .then((list) => {
              const mapped = list.map(({ id, name }) => ({ id, name }));
              this.#dispatchProjectsCache = mapped;
              return mapped;
            })
            .catch(() => this.#dispatchProjectsCache)
            .finally(() => {
              if (this.#dispatchProjectsRefreshing === refresh) {
                this.#dispatchProjectsRefreshing = null;
              }
            });
          this.#dispatchProjectsRefreshing = refresh;
        }
        if (this.#dispatchProjectsCache.length > 0) return this.#dispatchProjectsCache;
        return Promise.race([
          refresh,
          new Promise<Array<{ id: string; name: string }>>((resolve) => {
            const timer = setTimeout(() => resolve(this.#dispatchProjectsCache), 2_500);
            (timer as { unref?: () => void }).unref?.();
          }),
        ]);
      },
      trustedIds: async () => {
        const ids = new Set<string>();
        const policy = await this.#dispatchExecutor?.policy();
        for (const sender of policy?.allowedSenders ?? []) ids.add(sender.deviceId);
        if (policy?.trustEnrolled) {
          for (const member of await this.#relayMembers()) ids.add(member.deviceId);
        }
        return [...ids];
      },
      trustDevice: async (targetDeviceId: string) => {
        const target = hub.devices().find((item) => item.id === targetDeviceId);
        if (!target || target.self || !target.enrolled || typeof target.publicKey !== "string" || target.publicKey === "") {
          throw new HttpError(400, "INVALID_INPUT", "该设备尚未入网，无法信任");
        }
        if (this.#dispatchExecutor) {
          const current = await this.#dispatchExecutor.policy();
          const nextSenders = [
            ...current.allowedSenders.filter((sender) => sender.deviceId !== target.id),
            { deviceId: target.id, name: target.name, publicKey: target.publicKey },
          ];
          await this.#dispatchExecutor.updatePolicy({ allowedSenders: nextSenders });
        }
        if (this.#sync) {
          await this.#sync.writeRelayMember({
            deviceId: target.id,
            name: target.name,
            publicKey: target.publicKey,
            updatedAt: this.#clock.now().toISOString(),
          });
          await this.#relayMembers({ force: true });
        }
        await hub.refreshHello();
        this.changes.publish("deck", this.#clock.now().toISOString());
      },
      onFollowup: (dispatchId) => {
        this.#dispatchEvents?.reset(dispatchId);
        this.changes.publish("deck", this.#clock.now().toISOString());
      },
      onPolicyChanged: () => {
        this.changes.publish("deck", this.#clock.now().toISOString());
      },
    });
    return this.#dispatchPort;
  }

  #deckOptions(): DeckServiceOptions {
    const transcripts = new Map<string, { live: LiveSession; hash: string; at: number; value: import("../deck/conversation.js").ConversationTranscript }>();
    const paths = this.#paths;
    if (!paths) throw new YouBrainError("INVALID_INPUT", "paths is not open");
    return {
      dataDir: paths.dataDir,
      homeDir: this.#homeDir,
      env: this.#env,
      getApiKey: (provider) =>
        getLlmApiKey(provider, { platform: this.#platform, backend: this.#secretBackend }),
      getLlmConfig: () => ({ provider: this.#shared.llm.provider, baseUrl: this.#shared.llm.baseUrl }),
      getDshProviders: () => this.#ensureModels().buildDshRoutes(),
      getSearchKey: (provider) =>
        getSearchKey(provider, { platform: this.#platform, backend: this.#secretBackend }),
      t3PairCredential: async (upstream) => {
        const local = normalizeT3Url((await this.#uiPrefsStore().read())["you-brain.deck.t3-url"] ?? "") ?? DEFAULT_T3_URL;
        if (normalizeT3Url(upstream) !== local) return null;
        return (await this.#taskAutomation?.pairingCredential()) ?? null;
      },
      noticesEnabled: async () => (await this.#uiPrefsStore().read())[TERMINAL_NOTIFY_PREF_KEY] !== "0",
      onNotices: () => this.changes.publish("deck", this.#clock.now().toISOString()),
      noticeLlm: async () => this.#llm,
      transcript: async (source, id) => {
        const key = conversationKey(source, id);
        const live = this.#live.get(key);
        if (!live || !this.#canReadLocal(live, this.#roots())) return null;
        const cached = transcripts.get(key);
        if (cached?.live === live && cached.hash === live.hash && this.#clock.nowMs() - cached.at < 30000) return cached.value;
        const session = await this.#readLocal(live);
        if (!session || this.#live.get(key) !== live || !this.#canReadLocal(live, this.#roots())) return null;
        let budget = 160000;
        const turns = [];
        for (const turn of session.turns.slice(-80).reverse()) {
          if (budget <= 0) break;
          const body = turn.text || (turn.images.length ? "［图片］" : "");
          turns.push({ role: turn.role, text: redactText(body.slice(-budget)).text });
          budget -= body.length;
        }
        const store = this.#store;
        const topicId = store?.getSession(key)?.topicId;
        const topic = store && topicId ? foldEventsCached(store.listEvents()).memory.topics.get(topicId) : null;
        const next = store?.listTodos().find(todo => todo.sessionKey === key && todo.status === "open")?.text ?? topic?.nextStep;
        const value = { sessionKey: key, ...(topicId ? { topicId } : {}), turns: turns.reverse(), updatedAt: session.updatedAt, truncated: budget < 0 || turns.length < session.turns.length,
          ...(topic ? { topic: redactText(topic.name).text } : {}), ...(next ? { next: redactText(next).text } : {}) };
        transcripts.set(key, { live, hash: live.hash, at: this.#clock.nowMs(), value });
        if (transcripts.size > 8) transcripts.delete(transcripts.keys().next().value!);
        return value;
      },
      resolveContextRef: async (uri: string) => {
        const deps = this.#cachedHttpDeps;
        if (!deps) return null;
        const resolved = await resolveReference({ uri }, referencePortsFromDeps(deps)).catch(() => ({ content: null }));
        const content = resolved.content;
        if (!content || content.error !== undefined || content.text.trim() === "") return null;
        return { title: content.title, content: content.text };
      },
      grokBotRemoteBridge: {
        create: async (input) => this.#callRemoteTasks<{ task: RemoteWorkerTask }>("remote_tasks.create", input).then((r) => r?.task ?? null),
        get: async (taskId) => this.#callRemoteTasks<{ task: RemoteWorkerTask }>("remote_tasks.get", { taskId }).then((r) => r?.task ?? null),
        followup: async (taskId, message) =>
          this.#callRemoteTasks<{ task: RemoteWorkerTask }>("remote_tasks.followup", { taskId, message }).then((r) => r?.task ?? null),
      },
      telegramToken: telegramTokenStore({ platform: this.#platform, backend: this.#secretBackend }),
      telegramRelayKey: telegramRelayKeyStore({ platform: this.#platform, backend: this.#secretBackend }),
      ...(this.#dispatchRelayToken ? { telegramRelayToken: this.#dispatchRelayToken } : {}),
      ...(this.#dispatchHub ? { dispatch: this.#dispatchHub } : {}),
      ...(this.#dispatchHub ? { t3Tunnel: (deviceId: string) => this.#dispatchHub!.t3Tunnel(deviceId) } : {}),
      ...(this.#dispatchHub ? { knownDeviceIds: () => this.#dispatchHub!.devices().map((device) => device.id) } : {}),
      ...(this.#dispatchHub ? { phonePullBlocked: (deviceId: string) => this.#dispatchHub!.pullBlocked(deviceId) } : {}),
      ...(this.#dispatchIdentity ? { dispatchIdentity: this.#dispatchIdentity } : {}),
      ...(this.#dispatchDeviceId ? { deviceId: this.#dispatchDeviceId } : {}),
      onTelegram: () => this.changes.publish("deck", this.#clock.now().toISOString()),
    };
  }

  #startRemoteMcp(): void {
    const paths = this.#paths;
    const store = this.#store;
    if (!paths || !store || this.#remoteMcp !== null) return;
    const cfg = this.#local.remoteMcp;
    const envOrigin = this.#env.YOU_BRAIN_REMOTE_MCP_ORIGIN?.trim() ?? "";
    const publicOrigin = envOrigin || (cfg?.enabled ? cfg.publicOrigin.trim() : "");
    if (!publicOrigin) return;

    const envPort = Number(this.#env.YOU_BRAIN_REMOTE_MCP_PORT ?? "");
    const port =
      Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535
        ? envPort
        : (cfg?.port ?? 8788);
    const allowWrite =
      this.#env.YOU_BRAIN_REMOTE_MCP_ALLOW_WRITE === "1" ||
      this.#env.YOU_BRAIN_REMOTE_MCP_ALLOW_WRITE === "true" ||
      cfg?.allowWrite === true;
    const allowSessions =
      this.#env.YOU_BRAIN_REMOTE_MCP_ALLOW_SESSIONS === "1" ||
      this.#env.YOU_BRAIN_REMOTE_MCP_ALLOW_SESSIONS === "true" ||
      cfg?.allowSessions === true;
    const extraHosts = [
      ...(cfg?.allowedRedirectHosts ?? []),
      ...(this.#env.YOU_BRAIN_REMOTE_MCP_REDIRECT_HOSTS?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? []),
    ];

    const webhooks = new RemoteWebhookDispatcher({
      dataDir: paths.dataDir,
      now: () => this.#clock.nowMs(),
    });
    const tasks = new RemoteTaskQueue({
      dataDir: paths.dataDir,
      now: () => this.#clock.nowMs(),
      webhooks,
      onEvent: () => {
        this.changes.publish("deck", this.#clock.now().toISOString());
      },
    });
    this.#remoteTasks = tasks;

    const lazyDrive = new Proxy({} as DrivePort, {
      get: (_target, prop) => {
        // 绝不把 Proxy 暴露为 thenable，避免被 await / Promise.resolve 误判。
        if (prop === "then" || typeof prop === "symbol") return undefined;
        return (...args: unknown[]) => {
          if (!this.#drive) throw new YouBrainError("AUTH_REQUIRED", "Google Drive 尚未连接");
          const fn = (this.#drive as unknown as Record<PropertyKey, unknown>)[prop];
          if (typeof fn !== "function") return fn;
          return fn.apply(this.#drive, args);
        };
      },
    });

    const runSearch = async (input: { query: string; limit: number; sources?: string[]; since?: string; until?: string }) => {
      if (this.#cachedHttpDeps) {
        return this.#cachedHttpDeps.search({
          query: input.query,
          limit: input.limit,
          ...(input.sources ? { sources: input.sources } : {}),
          ...(input.since ? { from: input.since } : {}),
          ...(input.until ? { to: input.until } : {}),
        });
      }
      return {
        query: input.query,
        indexStatus: "stale" as const,
        searchMode: "keyword" as const,
        results: [],
        warnings: [],
      };
    };

    const services = createLocalMcpServices({
      store,
      dataDir: paths.dataDir,
      portraitDir: paths.portraitDir,
      wikiDir: join(paths.outputDir, WIKI_TOPICS_DIR),
      zone: this.#zone,
      drive: lazyDrive,
      search: {
        search: runSearch,
        query: runSearch,
      },
      status: () => {
        if (!this.#cachedHttpDeps) throw new YouBrainError("INVALID_INPUT", "daemon 尚未就绪");
        return this.#cachedHttpDeps.status();
      },
    });

    try {
      this.#remoteMcp = startRemoteMcpServer({
        dataDir: paths.dataDir,
        publicOrigin,
        port,
        allowWrite,
        allowSessions,
        allowedRedirectHosts: extraHosts,
        services,
        tasks,
      });
    } catch (error) {
      this.#remoteTasks = null;
      console.error(
        `remote-mcp: 启动失败 ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async #callRemoteTasks<T>(kind: string, args: unknown): Promise<T | null> {
    if (this.#remoteTasks) {
      if (kind === "remote_tasks.create") {
        const task = await this.#remoteTasks.create(args as Parameters<RemoteTaskQueue["create"]>[0]);
        return { task } as T;
      }
      if (kind === "remote_tasks.get") {
        const task = await this.#remoteTasks.get((args as { taskId: string }).taskId);
        return task ? ({ task } as T) : null;
      }
      if (kind === "remote_tasks.followup") {
        const input = args as { taskId: string; message: string };
        const task = await this.#remoteTasks.followup(input.taskId, input.message);
        return { task } as T;
      }
    }
    const hub = this.#dispatchHub;
    if (!hub) return null;
    const devices = hub.devices().filter((d) => !d.self && d.online && d.enrolled);
    if (devices.length === 0) return null;

    const preferredId =
      this.#env.YOU_BRAIN_REMOTE_MCP_DEVICE?.trim() || this.#roles.mainDevice || null;
    const ordered = preferredId
      ? [
          ...devices.filter((d) => d.id === preferredId),
          ...devices.filter((d) => d.id !== preferredId),
        ]
      : devices;

    for (const target of ordered) {
      const outcome = await hub.dispatch(target.id, kind, args, { timeoutMs: 12_000 });
      if (outcome.ok) return outcome.result as T;
      // 目标明确未开启 Remote MCP 时尝试下一台或降级 direct；
      // 若是网络超时（状态未知），直接抛错绝不重复创建或静默降级 direct 造成双执行！
      const msg = outcome.error ?? "";
      if (msg.includes("超时") || msg.toLowerCase().includes("timeout")) {
        throw new Error(`VPS 远程任务队列响应超时（状态未知，已停止降级防重复执行）：${msg}`);
      }
    }
    return null;
  }

  #uiPrefsStore(): UiPrefsStore {
    const paths = this.#paths;
    if (!paths) throw new YouBrainError("INVALID_INPUT", "paths is not open");
    return (this.#uiPrefs ??= new UiPrefsStore(join(paths.dataDir, "ui-prefs.json")));
  }

  #deckPort(): DeckHttpPort | undefined {
    const deck = this.#deck;
    if (!deck) return undefined;
    return {
      dshWeb: (retry) => deck.dshWeb(retry === true),
      t3Frame: (upstream) => deck.t3Frame(upstream),
      t3DeviceFrame: (deviceId) => deck.t3DeviceFrame(deviceId),
      deviceBrowser: (body) => deck.openDeviceBrowser(body.deviceId, body.name, body.url),
      deviceInfo: (deviceId, resource) => deck.deviceInfo(deviceId, resource),
      sendPhoneFile: (deviceId, path) => deck.phoneFiles.send(deviceId, path),
      phoneFile: (id) => deck.phoneFiles.get(id),
      t3Retain: (keep) => deck.t3Retain(keep),
      dshLogin: async () => ({ providers: await deck.dshLogin() }),
      dshLoginAction: async (body) => ({ providers: await deck.dshLoginAction(body.action, body.provider) }),
      bridgeApps: async () => ({ apps: await deck.bridgeApps() }),
      bridgeSend: (body) => deck.bridgeSend(body.app, body.prompt),
      bridgeReplies: async (body) => ({ replies: await deck.bridgeReplies(body.app, body.sinceMs) }),
      grokBotAgents: () => deck.grokBot.agents(),
      grokBotDispatch: async (body) => ({ task: await deck.grokBot.dispatch(body) }),
      grokBotTasks: async (limit) => ({ tasks: await deck.grokBot.list(limit) }),
      grokBotTask: async (id, refresh) => {
        const task = await deck.grokBot.get(id, refresh);
        return task ? { task } : null;
      },
      grokBotFollowup: async (id, body) => ({
        task: await deck.grokBot.followup(id, body.message, body.waitSeconds ?? 0),
      }),
      grokBotOpen: async () => {
        await deck.grokBot.openApp();
        return { ok: true };
      },
      conversation: (input, deviceId) => deck.conversation(input, deviceId),
      tty7Sessions: (deviceId) => deck.tty7Sessions(deviceId),
      tty7Delete: async (pane, deviceId) => {
        await deck.tty7Delete(pane, deviceId);
        return { ok: true };
      },
      tty7Rename: async (body, deviceId) => {
        await deck.tty7Rename(body.pane, body.name, deviceId);
        return { ok: true };
      },
      tty7Viewing: async (body, deviceId) => {
        await deck.tty7Viewing(body.pane, deviceId);
        return { ok: true };
      },
      notices: async () => deck.noticeList(),
      noticeDismiss: async (body) => {
        deck.dismissNotice(body);
        return { ok: true };
      },
      tty7Terminal: (pane, size, events, deviceId, options) => deck.tty7Terminal(pane, size, events, deviceId, options),
      tty7Screen: (pane, lines, deviceId) => deck.tty7Screen(pane, lines, deviceId),
      tty7Send: async (body, deviceId) => {
        await deck.tty7Send(body, deviceId);
        return { ok: true };
      },
      tty7Start: (body, deviceId) => deck.tty7Start(body, deviceId),
      tty7PasteImage: (data, contentType, deviceId) => deck.tty7PasteImage(data, contentType, deviceId),
      museOverview: () => deck.muse.overview(),
      museSession: (id) => deck.muse.session(id),
      museAction: (body) => deck.muse.action(body),
      museSend: (body) => deck.muse.send(body),
      museSubscribe: (listener) => deck.muse.subscribeStream(listener),
      ...(deck.telegram === null
        ? {}
        : {
            telegramStatus: async () => deck.telegram!.status(),
            telegramAction: (body) => deck.telegram!.action(body),
            telegramEnrollInvite: async () => {
              const invite = await deck.telegram!.requestInvite();
              if (!invite) throw new HttpError(409, "NOT_ENROLLED", "本机还没有入网中转，无法生成配对码");
              return {
                ...invite,
                pairingUri: `ubrain://enroll?url=${encodeURIComponent(invite.url)}&code=${encodeURIComponent(invite.code)}`,
              };
            },
          }),
    };
  }

  async #checkDsh(roots: string[]): Promise<void> {
    if (roots.length === 0 || !this.#shared.capture.sources.dsh.enabled) return;
    if (this.#dshCheck) return this.#dshCheck;
    const now = this.#clock.nowMs();
    const interval = this.#dshChanged ? 1_000 : INTERVALS.watchMinGapMs;
    if (this.#watchEnabled && now - this.#dshCheckedAt < interval) return;
    this.#dshCheckedAt = now;
    this.#dshChanged = false;
    const capture = this.#shared.capture;
    const request: CaptureScanRequest = {
      device: this.#local.displayName,
      includeSubagents: capture.includeSubagents,
      keepToolCalls: capture.keepToolCalls,
      redact: capture.redact,
      generation: captureGeneration(capture),
      sources: ["dsh"],
      sourceFilters: captureSourceFilters(capture.sources),
      paths: { claude: [], codex: [], grok: [], cursor: [], dsh: roots },
      modifiedAfter: { dsh: new Date(now - RECENT_SESSION_MS).toISOString() },
      cursors: this.#captureCursors("dsh"),
    };
    const check = captureWorkerBinary() ? this.#scanInWorker(request) : collectCaptureHits(request, this.#abort.signal);
    this.#dshCheck = check.then((hits) => {
      if (capture !== this.#shared.capture || this.#stopped) return;
      this.#pendingDsh.clear();
      for (const hit of hits) {
        if (!hit.key || !hit.meta) continue;
        const stored = this.#store?.getSession(hit.key);
        if (stored?.updatedAt && Date.parse(stored.updatedAt) > Date.parse(hit.meta.updatedAt)) continue;
        this.#pendingDsh.set(hit.key, hit.meta);
        if (hit.recent !== undefined) this.#recentSessions.remember(hit.key, hit.meta.hash, request.generation, hit.recent);
      }
    }).catch(() => {
      this.#dshChanged = true;
    }).finally(() => {
      this.#dshCheck = null;
    });
    return this.#dshCheck;
  }

  #canReadLocal(live: CaptureMeta, roots: Record<SessionSource, string[]>): boolean {
    const filter = this.#shared.capture.sources[live.source];
    if (!filter.enabled || !allowCapturePath(live.sourcePath, filter.include, filter.exclude)) return false;
    const path = resolve(live.sourcePath);
    return roots[live.source].some((root) => {
      const base = resolve(root);
      return path === base || path.startsWith(`${base}${sep}`) || path.startsWith(`${base}#`);
    });
  }

  async #readLocal(live: CaptureMeta): Promise<NormalizedSession | null> {
    const capture = this.#shared.capture;
    const session = await this.#materialize({
      ...live,
      includeSubagents: capture.includeSubagents,
      keepToolCalls: capture.keepToolCalls,
      redact: capture.redact,
    });
    if (!session || session.source !== live.source || session.conversationId !== live.conversationId) return null;
    const stored = this.#store?.getSession(conversationKey(live.source, live.conversationId));
    if (stored?.updatedAt && Date.parse(stored.updatedAt) > Date.parse(session.updatedAt)) return null;
    return session;
  }

  async #searchLocal(query: SearchRequest) {
    assertSearchRange(query);
    if (!this.#search) {
      return {
        query: query.query,
        indexStatus: "stale" as const,
        searchMode: "keyword" as const,
        results: [],
        warnings: [],
      };
    }
    return this.#search.query({
      query: query.query,
      limit: query.limit ?? 10,
      ...(query.sources ? { sources: query.sources } : {}),
      ...(query.from ? { since: query.from } : {}),
      ...(query.to ? { until: query.to } : {}),
      ...(query.remote === false ? { remote: false } : {}),
    });
  }

  async #writeRoles(roles: Roles): Promise<void> {
    const wasConsolidationEnabled = this.#roles.consolidation.enabled;
    const prevMainDevice = this.#roles.mainDevice;
    this.#roles = roles;
    if (prevMainDevice === this.#local.deviceId && !this.#isAnalysisMain()) {
      this.#store?.setCursor(ANALYSIS_INBOX_CURSOR, "0");
    }
    if (prevMainDevice !== roles.mainDevice && this.#isAnalysisMain()) {
      this.#lastPull = null;
      this.#lastReminders = null;
    }
    await writeJsonFile(join(this.#paths.dataDir, "roles.json"), roles);
    this.#applyZone();
    this.#mountOutput();
    if (
      (wasConsolidationEnabled && !roles.consolidation.enabled) ||
      prevMainDevice !== roles.mainDevice
    ) {
      this.#abortConsolidation();
    }
    if (!wasConsolidationEnabled && roles.consolidation.enabled) {
      this.#resetConsolidationBackoff();
    }
    if (this.#sync) this.#rolesPush.submit(roles);
    this.#statusChanged(this.#clock.now().toISOString());
  }

  #abortConsolidation(): void {
    this.#consolidationJob?.abort.abort();
  }

  #resetConsolidationBackoff(): void {
    this.#consolidationState.backoffMs = 0;
    this.#consolidationState.retryAtMs = null;
    this.#lastConsolidation = null;
  }

  #clearCliStall(): void {
    this.#cliSilentStreak = 0;
    this.#cliStalls = 0;
    this.#cliPausedUntilMs = 0;
  }

  async #writeConfig(config: SharedConfig): Promise<void> {
    const previousLlm = this.#shared.llm;
    const previousPortraitClients = this.#shared.integrations.codingPortraitClients;
    this.#shared = config;
    this.#clearCliStall();
    await writeJsonFile(join(this.#paths.dataDir, "shared.json"), config);
    this.#applyZone();
    this.#mountOutput();
    this.#portrait?.setConfig({
      variants: config.portrait.variants,
      snapshotPattern: config.portrait.snapshotPattern,
    });
    if (this.#llmOverride === undefined) {
      this.#llm = await this.#createLlm();
    }
    if (JSON.stringify(previousLlm) !== JSON.stringify(config.llm)) {
      if (this.#models) {
        this.#syncingFromLegacy = true;
        try {
          await this.#models.syncFromLegacyShared(config);
        } finally {
          this.#syncingFromLegacy = false;
        }
      }
      if (this.#llmOverride === undefined) {
        this.#llm = await this.#createLlm();
      }
      this.#resetConsolidationBackoff();
      void this.#missions?.refreshAlmaModels();
      // 模型选择变了：指挥台的补丁和环境层凭据要跟着重新生成（如 magpie 网关路由）。
      this.#deck?.refresh();
    }
    await this.#rewatch();
    if (
      JSON.stringify(previousPortraitClients) !==
      JSON.stringify(config.integrations.codingPortraitClients)
    ) {
      await this.#coding
        ?.syncSelectedClients(config.integrations.codingPortraitClients)
        .catch(() => undefined);
    } else {
      await this.#ensureCoding();
    }
    await this.#mountSearch();
    if (this.#sync) this.#sharedPush.submit(config);
    this.#statusChanged(this.#clock.now().toISOString());
  }

  #onConfigPush(name: "shared" | "roles", failure: { error: unknown } | null): void {
    const at = this.#clock.now().toISOString();
    if (failure === null) {
      const own = this.#configPushErrors[name];
      if (own && this.#lastSyncError === own) this.#lastSyncError = null;
      this.#configPushErrors[name] = null;
    } else {
      const record = { message: describeSyncFailure(failure.error), at };
      this.#configPushErrors[name] = record;
      this.#lastSyncError = record;
    }
    this.#statusChanged(at);
  }

  /** Test seam: waits for the config pushes in flight to finish. Production code does not call it. */
  async settleConfigPush(): Promise<void> {
    await Promise.all([this.#sharedPush.settled(), this.#rolesPush.settled()]);
  }

  #retryConfigPush(): void {
    this.#sharedPush.retry();
    this.#rolesPush.retry();
  }

  async #syncNow(): Promise<SyncActionResult> {
    const at = this.#clock.now().toISOString();
    if (!this.#sync) return { started: false, at };
    await this.#run(async () => {
      try {
        await this.#sync?.pull();
        this.#rememberSyncSuccess();
        this.#lastPull = this.#clock.nowMs();
      } catch (error) {
        this.#rememberSyncFailure(error);
        await this.#reviewDrive(error);
        throw new Error(this.#lastSyncError?.message ?? "同步失败");
      }
    });
    return { started: true, at: this.#lastSyncAt ?? at };
  }

  #rememberSyncSuccess(): void {
    this.#lastSyncAt = this.#clock.now().toISOString();
    this.#setDriveReachable(true);
    this.#lastSyncError = null;
    this.#forgetStatus();
  }

  #rememberSyncFailure(error: unknown): void {
    this.#lastSyncError = {
      message: describeSyncFailure(error),
      at: this.#clock.now().toISOString(),
    };
    this.#forgetStatus();
  }

  /**
   * A sync or upload failure only changes the reachable flag when it looks like
   * Drive itself is unreachable, and a direct check then fails too.
   */
  async #reviewDrive(error: unknown): Promise<void> {
    if (!isDriveUnreachable(error)) return;
    await this.#confirmDrive();
  }

  /** One light Drive call. This is the reachable flag, not the sync result. */
  async #confirmDrive(): Promise<void> {
    const drive = this.#drive;
    if (!drive) {
      this.#setDriveReachable(false);
      return;
    }
    const now = this.#clock.nowMs();
    if (this.#driveProbe) return this.#driveProbe;
    if (this.#driveProbedAt !== 0 && now - this.#driveProbedAt < DRIVE_PROBE_GAP_MS) return;
    this.#driveProbedAt = now;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const job = Promise.race([
      drive.startPageToken(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("drive probe timed out")), DRIVE_PROBE_MS);
      }),
    ]).then(
      () => {
        if (this.#drive === drive) this.#setDriveReachable(true);
      },
      () => {
        if (this.#drive === drive) this.#setDriveReachable(false);
      },
    );
    this.#driveProbe = job.finally(() => {
      if (timer) clearTimeout(timer);
      if (this.#driveProbe === job) this.#driveProbe = null;
    });
    return this.#driveProbe;
  }

  async #uploadNow(input: UploadActionInput): Promise<UploadActionResult> {
    if (input.backfill && this.#store) this.#store.setCursor(BACKFILL_CURSOR, "pending");
    await this.scan({
      force: true,
      ...(input.includeSubagents === undefined
        ? {}
        : { includeSubagents: input.includeSubagents }),
    });
    if (input.dryRun) {
      const scanned = [...this.#live.values()].filter((live) =>
        input.sources ? input.sources.includes(live.source) : true,
      ).length;
      return { dryRun: true, scanned, uploaded: 0, warnings: [] };
    }
    const result = await this.#run(() =>
      this.#processDue({
        forceIdle: true,
        ...(input.sources ? { sources: input.sources } : {}),
      }),
    );
    return {
      dryRun: false,
      scanned: result.scanned,
      uploaded: result.uploaded,
      warnings: [],
    };
  }

  /** Per-source capture state: the newest live session of each source and how many it holds. */
  #captureRows(): NonNullable<StatusResponse["captures"]> {
    const rows = new Map<
      SessionSource,
      { source: SessionSource; lastCaptureAt: string | null; sessionCount: number }
    >();
    for (const live of this.#live.values()) {
      const row = rows.get(live.source) ?? {
        source: live.source,
        lastCaptureAt: null,
        sessionCount: 0,
      };
      row.sessionCount += 1;
      if (live.updatedAt && (row.lastCaptureAt === null || live.updatedAt > row.lastCaptureAt)) {
        row.lastCaptureAt = live.updatedAt;
      }
      rows.set(live.source, row);
    }
    return SESSION_SOURCES.flatMap((source) => {
      const row = rows.get(source);
      return row ? [row] : [];
    });
  }

  async #status(): Promise<StatusResponse> {
    const pending = this.#retry.pending();
    const warnings: StatusResponse["warnings"] = [];
    if (this.#driveKnown && !this.#drive) {
      warnings.push({
        code: "AUTH_REQUIRED",
        message: "尚未登录 Google Drive，本地 API 可用，上传和同步会在登录后继续",
      });
    }
    if (this.#llmKnown && !this.#llm) {
      warnings.push(
        this.#llmWarning ?? {
          code: "LLM_NOT_CONFIGURED",
          message: "未配置模型，已上传会话但跳过提炼",
        },
      );
    } else if (isCliProvider(this.#shared.llm.provider)) {
      if (this.#cliPaused()) {
        const stalled = cliUnresponsiveWarning(this.#shared.llm.provider);
        if (stalled) warnings.push(stalled);
      } else {
        const denied = this.#retry
          .pending()
          .find((job) => job.kind === "auth" || job.reason.includes("未登录"));
        if (denied) {
          warnings.push(
            describeLlmSetupFailure(
              this.#shared.llm.provider,
              new LlmRequestError("auth", denied.reason),
            ),
          );
        }
      }
    }
    let search: StatusResponse["search"] = { ready: false, documents: 0 };
    if (this.#search) {
      const status = this.#search.status();
      search = {
        ready: status.ready,
        documents: status.documents,
        ...(status.progress ? { progress: status.progress } : {}),
      };
    }
    const consolidation = await this.#consolidation();
    if (consolidation.status === "stale") {
      warnings.push({ code: "CONSOLIDATION_STALE", message: "超过 1 天未沉淀" });
    }
    const lastRun = this.#consolidationState.lastRun;
    if (consolidation.enabled && lastRun && !lastRun.ok) {
      // 带上失败的步骤和原因，免得只能到主设备上翻才知道卡在哪一步。
      const detail = lastRun.step ? `${lastRun.step}：${lastRun.error ?? "失败"}` : "";
      warnings.push({
        code: "CONSOLIDATION_FAILED",
        message: detail === "" ? "每日沉淀没有完成" : `每日沉淀没有完成（${detail}）`,
      });
    } else if (consolidation.enabled && lastRun?.warnings && lastRun.warnings.length > 0) {
      warnings.push({
        code: "CONSOLIDATION_STEP_FAILED",
        message: `每日沉淀已完成，但有辅助步骤没做完（${lastRun.warnings.join("；")}）`,
      });
    }
    const processor = this.#webProcessor();
    const isLocalProcessor = processor !== null && processor === this.#local.deviceId;
    const indexed = this.#store ? listWebInbox(this.#store) : [];
    const sawWeb = this.#store?.getCursor(WEB_INBOX_SEEN_CURSOR) === "1";
    if ((indexed.length > 0 || sawWeb) && processor === null) {
      warnings.push({ code: "WEB_PROCESSOR_MISSING", message: "没有指定网页会话处理设备" });
    }
    const webPending =
      isLocalProcessor && this.#store
        ? countUnrefinedWebSessions(indexed, this.#store.listSessions())
        : 0;
    return {
      deviceId: this.#local.deviceId,
      drive: {
        reachable: this.#driveKnown ? (this.#drive ? this.#driveReachable : false) : null,
        accountEmail: this.#local.account.email || null,
      },
      sync: {
        lastSyncAt: this.#lastSyncAt,
        pendingOutbox: this.#store?.countOutbox() ?? 0,
        pendingOutboxSessions: this.#store?.countOutboxSessions() ?? 0,
        lastError: this.#lastSyncError?.message ?? null,
        lastErrorAt: this.#lastSyncError?.at ?? null,
      },
      search,
      refine: {
        pending: pending.length,
        // 偶发失败会自动重试，不必标红；重试几次仍失败或已放弃时才报错。
        lastError: pending.find(isPersistentRefineFailure)?.reason ?? null,
      },
      capture: { parsed: this.#lastScanParsed },
      captures: this.#captureRows(),
      upload: {
        pending: [...this.#live.values()].filter((live) => live.schedule.dirtySince !== null).length,
        slowestMs: this.#uploadSlowestMs,
        failures: this.#uploadFailures,
        lastError: this.#uploadLastError,
      },
      consolidation,
      web: {
        processor,
        isLocalProcessor,
        pending: webPending,
      },
      warnings,
      // 无界面登录时界面靠这个拿到授权链接；其余情况不出现。
      ...(this.#pendingAuthorization
        ? {
            login: {
              authorizationUrl: this.#pendingAuthorization.url,
              tunnel: this.#pendingAuthorization.tunnel,
            },
          }
        : {}),
    };
  }

  #wrapConsolidateLlm(llm: LlmBackend, signal?: AbortSignal): LlmBackend {
    if (llm.descriptor.kind === "cli") {
      if (!signal) return llm;
      return {
        ...llm,
        complete(request) {
          const merged =
            request.signal && signal ? AbortSignal.any([request.signal, signal]) : (request.signal ?? signal);
          return llm.complete(merged ? { ...request, signal: merged } : request);
        },
      };
    }
    const timeoutMs = this.#options.llmTimeoutMs ?? CONSOLIDATE_HTTP_TIMEOUT_MS;
    const useStream = llm.descriptor.kind === "openai-compatible";
    const firstChunkTimeoutMs = Math.min(timeoutMs, CONSOLIDATE_FIRST_CHUNK_TIMEOUT_MS);
    const idleTimeoutMs = Math.min(timeoutMs, CONSOLIDATE_IDLE_TIMEOUT_MS);
    return {
      ...llm,
      complete(request) {
        const merged =
          request.signal && signal ? AbortSignal.any([request.signal, signal]) : (request.signal ?? signal);
        return llm.complete({
          ...request,
          timeoutMs: request.timeoutMs ?? timeoutMs,
          ...(useStream
            ? {
                stream: request.stream ?? true,
                firstChunkTimeoutMs: request.firstChunkTimeoutMs ?? firstChunkTimeoutMs,
                idleTimeoutMs: request.idleTimeoutMs ?? idleTimeoutMs,
              }
            : {}),
          ...(merged ? { signal: merged } : {}),
        });
      },
    };
  }

  #startScheduledConsolidation(): void {
    if (this.#consolidationJob !== null || this.#stopped) return;
    const ownAbort = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, ownAbort.signal]);
    const entry: { promise: Promise<void>; abort: AbortController } = {
      abort: ownAbort,
      promise: Promise.resolve(),
    };
    const promise = this.#traced("consolidate", async () => {
      try {
        await this.#consolidateBody({ manual: false, force: false, signal });
      } catch {
        // A bad lease or model call must not stop the loop.
      }
    }).finally(() => {
      if (this.#consolidationJob === entry) {
        this.#consolidationJob = null;
        this.#lastConsolidation = this.#clock.nowMs();
        this.#forgetStatus();
      }
    });
    entry.promise = promise;
    this.#consolidationJob = entry;
    this.#forgetStatus();
  }

  async #consolidateManual(force: boolean): Promise<{
    day: string;
    ok: boolean;
    steps: Array<{ id: string; ok: boolean; error?: string }>;
  }> {
    if (this.#consolidationJob !== null) {
      throw new HttpError(409, "CONSOLIDATION_RUNNING", "沉淀正在进行中");
    }
    const ownAbort = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, ownAbort.signal]);
    let resolveDone!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry = { promise: settled, abort: ownAbort };
    this.#consolidationJob = entry;
    this.#forgetStatus();
    try {
      return await this.#traced("consolidate", () =>
        this.#consolidateBody({ manual: true, force, signal }),
      );
    } finally {
      if (this.#consolidationJob === entry) {
        this.#consolidationJob = null;
        this.#lastConsolidation = this.#clock.nowMs();
        this.#forgetStatus();
      }
      resolveDone();
    }
  }

  #sleepOwner() {
    const account = this.#local.account.permissionId || this.#local.account.email || "local";
    return createHash("sha256").update(account).digest("hex");
  }

  #memorySleep(mode?: SleepMode): SleepStatus {
    const key = "memory.review." + this.#sleepOwner();
    const store = this.#store;
    if (!store) throw new HttpError(503, "STORE_OFFLINE", "本机索引不可用");
    const eligible = this.#roles.consolidation.enabled && this.#roles.mainDevice === this.#local.deviceId;
    if (mode) store.setCursor(key + ".mode", mode);
    const selected = store.getCursor(key + ".mode");
    const last = store.getCursor(key + ".last");
    return {
      mode: selected === "preview" || selected === "safe" ? selected : "off", eligible,
      ...(last ? { last: JSON.parse(last) } : {}),
    };
  }

  async #consolidateBody(options: { manual: boolean; force: boolean; signal: AbortSignal }) {
    const { signal } = options;
    const drive = this.#drive;
    const store = this.#store;
    const portraitService = this.#portrait;
    const deviceId = this.#local.deviceId;
    const mainDevice = this.#roles.mainDevice;
    const enabled = this.#roles.consolidation.enabled;
    const time = this.#roles.consolidation.time;
    const timeZone = this.#roles.timezone;
    const consolidateBackend =
      this.#llmOverride === undefined && this.#models?.snapshot().roles.consolidate
        ? await this.#models.createBackendForRole("consolidate").catch(() => this.#llm)
        : this.#llm;
    const effectiveLlm = consolidateBackend ? this.#wrapConsolidateLlm(consolidateBackend, signal) : null;
    const isAlive = (): boolean =>
      !this.#stopped &&
      !signal.aborted &&
      this.#store === store &&
      this.#drive === drive;

    const steps = consolidationSteps();
    if (store && this.#memorySleep().mode !== "off") {
      steps.push({
        id: "memory_review", advisory: true, finalDayOnly: true,
        run: async ctx => {
          if (!isAlive() || !store || this.#memorySleep().mode === "off") return;
          const account = this.#sleepOwner();
          const window = () => {
            const status = this.#memorySleep();
            return {
              account: this.#sleepOwner(), device: this.#local.deviceId, main: this.#roles.mainDevice,
              enabled: status.eligible, mode: status.mode, day: ctx.day, timeZone: this.#roles.timezone,
              now: this.#clock.nowMs(), cancelled: !isAlive() || !!ctx.signal?.aborted, finishedDay: status.last?.day ?? null,
            };
          };
          const events = () => store.listEventsByType(MEMORY_FOLD_EVENT_TYPES);
          const plan = await planSleep(events(), window(), this.#cachedHttpDeps?.memoryVectors);
          if (!plan || !isAlive()) return;
          await this.#run(async () => {
            if (!isAlive() || account !== this.#sleepOwner()) return;
            const result = prepareSleep(plan, events(), window(), store.listDevices());
            if (result.status === "skipped") return;
            if (result.events.length) await this.#emitUserBatch(result.events);
            if (!isAlive() || account !== this.#sleepOwner()) return;
            store.setCursor("memory.review." + account + ".last", JSON.stringify({
              day: ctx.day, applied: result.events.length, deferred: result.deferred, status: result.status,
            }));
          });
        },
      });
    }

    const outcome = await executeConsolidation(
      {
        steps,
        deviceId,
        mainDevice,
        enabled,
        time,
        timeZone,
        hasLlm: effectiveLlm !== null,
        hasDrive: drive !== null,
        llm: effectiveLlm,
        activeLimit: this.#shared.topics.activeLimit,
        historyDays: this.#shared.topics.historyDays,
        clock: this.#clock,
        signal,
        ...(this.#options.consolidationStepBudgetMs === undefined
          ? {}
          : { stepBudgetMs: this.#options.consolidationStepBudgetMs }),
        load: () => (isAlive() ? this.#consolidationViewFrom(store) : this.#consolidationViewFrom(null)),
        ready: () => this.#run(async () => {
          if (!isAlive()) return false;
          if (options.manual) await this.#pullAnalysisInbox();
          const ready = isAlive() && this.#isAnalysisMain() && this.#analysisInboxReady(MAX_CATCH_UP_DAYS + 1);
          if (!ready && options.manual) {
            throw new HttpError(503, "ANALYSIS_INBOX_PENDING", "Drive 会话尚未同步完成，暂未执行沉淀，请稍后重试");
          }
          return ready;
        }),
        emit: async (type, data) => {
          if (!isAlive()) return;
          await this.#emitUser(type, data);
        },
        emitMany: async (items) => {
          if (!isAlive()) return;
          await this.#emitUserBatch(items);
        },
        cursors: {
          get: (key) => (isAlive() ? (store?.getCursor(key) ?? null) : null),
          set: (key, value) => {
            if (!isAlive()) return;
            store?.setCursor(key, value);
          },
        },
        ...this.#portraitRuntimeSnapshot(drive, portraitService, store, timeZone),
        topicFiles: async () => {
          if (!isAlive()) return emptyTopicFilesResult();
          return this.#writeTopicFiles();
        },
        topicTranscripts: ({ day, sessionKeys }) => {
          if (!drive || !store || !isAlive()) return Promise.resolve("");
          return readTopicTranscripts({
            drive,
            sessions: store.listSessions(),
            sessionKeys,
            timeZone,
            day,
          });
        },
        readLease: async () => {
          if (!drive || !isAlive()) return null;
          const lease = await readConsolidateLease(drive, (message) => {
            console.warn(message);
          });
          if (lease?.finishedAt && isAlive()) {
            this.#rememberConsolidationFinishedAt(lease.finishedAt);
          }
          return lease;
        },
        writeLease: async (lease) => {
          if (!isAlive()) throw new LlmAbortError();
          if (!drive) throw new Error("Drive 未打开");
          await writeConsolidateLease(drive, lease);
          if (isAlive()) {
            this.#rememberConsolidationFinishedAt(lease.finishedAt);
          }
        },
      },
      this.#consolidationState,
      { manual: options.manual, force: options.force },
    );
    if (outcome.status === "rejected") throw new ConsolidationRejected(outcome.code);
    if (outcome.status === "done" && outcome.attempted && !outcome.result.aborted && !this.#stopped) {
      const at = this.#clock.now().toISOString();
      this.changes.publish("topics", at);
      this.#statusChanged(at);
    }
    if (outcome.status === "skipped") {
      return { day: outcome.day, ok: true, steps: [] };
    }
    return {
      day: outcome.result.day,
      ok: outcome.result.ok,
      steps: outcome.result.steps.map((step) =>
        step.error === undefined ? { id: step.id, ok: step.ok } : step,
      ),
    };
  }

  #portraitRuntime() {
    return this.#portraitRuntimeSnapshot(this.#drive, this.#portrait, this.#store, this.#roles.timezone);
  }

  #portraitRuntimeSnapshot(
    drive: DrivePort | null,
    service: PortraitService | null,
    store: SqliteStore | null,
    timeZone: string,
  ): { portrait: ReturnType<typeof createDrivePortrait> } | Record<string, never> {
    if (!drive || !service || !store) return {};
    return {
      portrait: createDrivePortrait({
        drive,
        service,
        driveRoot: this.#local.driveRoot,
        config: () => ({
          variants: this.#shared.portrait.variants,
          snapshotPattern: this.#shared.portrait.snapshotPattern,
        }),
        events: () =>
          this.#stopped || this.#store !== store
            ? []
            : store.listEventsByType(["portrait.correction", "portrait.correction_applied"]),
        sessions: (day, options) => {
          if (this.#stopped || this.#store !== store || this.#drive !== drive) {
            return Promise.resolve([]);
          }
          const seenTurns = parseTurnCursor(store.getCursor(PORTRAIT_TURNS_CURSOR));
          return readTwinSessions({
            drive,
            sessions: store.listSessions(),
            timeZone,
            day,
            seenTurns,
            ...(options?.budgetUnits === undefined ? {} : { budgetUnits: options.budgetUnits }),
            ...(options?.until === undefined ? {} : { until: options.until }),
          });
        },
      }),
    };
  }

  #consolidationViewFrom(store: SqliteStore | null) {
    const events = store?.listEvents() ?? [];
    const sessionUpdatedAt: Record<string, string> = {};
    for (const session of store?.listSessions() ?? []) {
      if (session.updatedAt !== null) sessionUpdatedAt[session.sessionKey] = session.updatedAt;
    }
    return { book: foldEventsCached(events), sessionUpdatedAt };
  }

  #consolidationView() {
    return this.#consolidationViewFrom(this.#store);
  }

  #rememberConsolidationFinishedAt(finishedAt: string | null, atMs?: number): void {
    const at = atMs ?? this.#clock.nowMs();
    this.#consolidationCache = { at, lastFinishedAt: finishedAt };
    if (finishedAt !== null && !this.#stopped) {
      this.#store?.setCursor(CONSOLIDATION_LAST_FINISHED_CURSOR, finishedAt);
    }
  }

  #buildConsolidationStatus(lastFinishedAt: string | null): StatusResponse["consolidation"] {
    const ms = lastFinishedAt === null ? Number.NaN : Date.parse(lastFinishedAt);
    const stale = Number.isNaN(ms) ? false : this.#clock.nowMs() - ms > INTERVALS.portraitMs;
    return this.#withLastRun({
      enabled: true,
      lastFinishedAt,
      stale,
      status: stale ? "stale" : "ok",
    });
  }

  async #consolidation(): Promise<StatusResponse["consolidation"]> {
    if (!this.#roles.consolidation.enabled) {
      return { enabled: false, lastFinishedAt: null, stale: false, status: "disabled" };
    }
    const now = this.#clock.nowMs();
    if (this.#consolidationCache && now - this.#consolidationCache.at < CONSOLIDATION_CACHE_MS) {
      return this.#buildConsolidationStatus(this.#consolidationCache.lastFinishedAt);
    }
    const cursorFinished = this.#store?.getCursor(CONSOLIDATION_LAST_FINISHED_CURSOR) ?? null;
    const fallbackFinishedAt =
      this.#consolidationCache?.lastFinishedAt ??
      (cursorFinished !== null && cursorFinished.trim() !== "" ? cursorFinished : null);

    const drive = this.#drive;
    if (!drive || !this.#driveKnown || !this.#driveReachable) {
      return this.#buildConsolidationStatus(fallbackFinishedAt);
    }

    if (this.#consolidationLeaseFlight === null) {
      let flight: Promise<void> | null = null;
      flight = (async () => {
        try {
          const object = await drive.readPath(DRIVE_PATHS.consolidateLease);
          if (this.#drive !== drive || this.#stopped) return;
          if (!object) {
            this.#consolidationCache = { at: this.#clock.nowMs(), lastFinishedAt: null };
            return;
          }
          const parsed = JSON.parse(object.bytes.toString("utf8")) as { finishedAt?: unknown };
          const finished =
            typeof parsed.finishedAt === "string" && parsed.finishedAt.trim() !== ""
              ? parsed.finishedAt
              : null;
          this.#rememberConsolidationFinishedAt(finished);
        } catch {
          // Transient Drive failure keeps the previous cached / cursor value.
        } finally {
          if (this.#consolidationLeaseFlight === flight) this.#consolidationLeaseFlight = null;
        }
      })();
      this.#consolidationLeaseFlight = flight;
    }

    const waitMs = this.#options.statusDriveWaitMs ?? STATUS_DRIVE_WAIT_MS;
    await Promise.race([this.#consolidationLeaseFlight, delay(waitMs)]);
    const latest =
      this.#consolidationCache && this.#consolidationCache.at >= now
        ? this.#consolidationCache.lastFinishedAt
        : fallbackFinishedAt;
    return this.#buildConsolidationStatus(latest);
  }

  #withLastRun<T extends StatusResponse["consolidation"]>(value: T): T {
    const running = this.#consolidationJob !== null;
    const lastRun = this.#consolidationState.lastRun;
    return {
      ...value,
      ...(running ? { running: true } : {}),
      ...(lastRun ? { lastRun } : {}),
    };
  }

  #codingVariantPath(): string {
    return this.#shared.portrait.variants.find((variant) => variant.id === "coding")?.path ?? "";
  }

  async #ensureCoding(): Promise<void> {
    if (this.#paths) {
      await syncSplitProjectFilesFromLocal(this.#paths.portraitDir).catch(() => undefined);
    }
    try {
      const configured = this.#shared.integrations.codingPortraitClients;
      if (configured.length > 0 && this.#consent) {
        const current = await this.#consent.load();
        if (portraitConsentIds(current.itemIds).length === 0) {
          await this.#coding?.syncSelectedClients(configured);
          return;
        }
      }
      await this.#coding?.ensureApplied();
    } catch {
      // A corrupt consent file must not stop the daemon.
    }
  }

  #uploadIndex(): UploadIndex {
    return {
      fileIdOf: (key) => this.#store?.getSession(key)?.fileId ?? null,
      record: (key, fileId, meta) => {
        const live = this.#live.get(key);
        const existing = this.#store?.getSession(key);
        const source = existing?.source ?? live?.source;
        const device = existing?.device ?? live?.device;
        if (!source || !device || !this.#store) return;
        this.#store.upsertSession({
          sessionKey: key,
          source,
          device,
          startedAt: existing?.startedAt ?? live?.startedAt ?? meta.updatedAt,
          updatedAt: existing?.updatedAt ?? meta.updatedAt,
          fileId,
          msgCount: meta.messageCount,
        });
      },
    };
  }

  #rememberUpload(live: LiveSession, fileId: string, key: string): void {
    if (!this.#store) return;
    const existing = this.#store.getSession(key);
    this.#store.upsertSession({
      sessionKey: key,
      source: live.source,
      device: live.device,
      startedAt: existing?.startedAt ?? live.startedAt,
      updatedAt: live.updatedAt,
      fileId,
      msgCount: live.turnCount,
    });
    // The Today page reads this row. Status events do not reload it, so an open
    // page stays on the empty snapshot until something publishes "today".
    this.#publishTodaySession(live.updatedAt);
  }

  #publishTodaySession(updatedAt: string): void {
    const ms = Date.parse(updatedAt);
    if (!Number.isFinite(ms)) return;
    const { startMs, endMs } = zonedDayRange(this.#clock.now(), this.#zone.timeZone);
    if (ms < startMs || ms >= endMs) return;
    this.changes.publish("today", this.#clock.now().toISOString());
  }

  #renderUpload(live: CaptureMeta, session: NormalizedSession) {
    const redacted = applyCaptureRedaction(session, {
      redact: this.#shared.capture.redact,
      redaction: {},
    });
    const rendered = renderSessionMarkdown(redacted.session, {
      redactionVersion: redacted.version,
      redactionCount: redacted.count,
      imageReferences: new Map(),
    });
    const stored = this.#store?.getSession(conversationKey(live.source, live.conversationId));
    return {
      source: live.source,
      conversationId: live.conversationId,
      device: live.device,
      ...(stored?.title ? { title: stored.title } : {}),
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
      messageCount: session.turns.length,
      markdown: rendered.markdown,
      contentSha256: rendered.contentSha256,
    };
  }

  #previous(
    key: string,
    stored: { title: string; summary: string; refinedUpTo: number; topicId: string | null } | null,
  ): PreviousRefine | null {
    if (!stored || stored.refinedUpTo <= 0 || !this.#store) return null;
    return {
      title: stored.title,
      summary: stored.summary,
      topicId: stored.topicId,
      conclusions: this.#store
        .listConclusions()
        .filter((item) => item.sessionKey === key)
        .map((item) => item.text),
      todos: this.#store
        .listTodos()
        .filter((item) => item.sessionKey === key)
        .map((item) => ({ id: item.todoId, text: item.text })),
    };
  }

  #candidateTopics(): CandidateTopic[] {
    if (!this.#store) return [];
    const book = foldEventsCached(this.#store.listEvents());
    const activity: Record<string, string> = {};
    for (const session of this.#store.listSessions()) {
      if (session.updatedAt) activity[session.sessionKey] = session.updatedAt;
    }
    const zones = partitionTopics(book, {
      now: this.#clock.now().toISOString(),
      activeLimit: this.#shared.topics.activeLimit,
      historyDays: this.#shared.topics.historyDays,
      sessionUpdatedAt: activity,
    });
    const titles = recentSessionTitles(book.sessions);
    const shared = (topic: ZonedTopic) => ({
      topicId: topic.topicId,
      name: topic.name,
      aliases: topic.aliases,
      summary: topic.summary,
      recentTitles: titles.get(topic.topicId) ?? [],
      archived: topic.status === "done" && !topic.userLocked,
    });
    return [
      ...zones.active.map((topic) => ({ ...shared(topic), zone: "active" as const })),
      ...zones.history.map((topic) => ({
        ...shared(topic),
        zone: "history" as const,
        recency: Date.parse(topic.lastActive ?? "") || 0,
      })),
    ];
  }

  #openTodos(): OpenTodo[] {
    if (!this.#store) return [];
    return this.#store
      .listTodos()
      .filter((todo) => todo.status === "open")
      .map((todo) => ({
        todoId: todo.todoId,
        topicId: todo.topicId,
        text: todo.text,
      }));
  }

  #roots(): Record<SessionSource, string[]> {
    const roots = {
      "claude-code": [] as string[],
      codex: [] as string[],
      "grok-build": [] as string[],
      cursor: [] as string[],
      "gemini-cli": [] as string[],
      pi: [] as string[],
      "t3-code": [] as string[],
      zcode: [] as string[],
      "grok-bot": [] as string[],
      dsh: [] as string[],
      deck: [] as string[],
    };
    // 服务器上不存在这些 CLI 的会话目录。采集空转，只做提炼与沉淀。
    if (this.#local.role === "server") return roots;
    for (const id of SESSION_SOURCES) {
      if (this.#options.sourceRoots) {
        roots[id] = [...(this.#options.sourceRoots[id] ?? [])];
        continue;
      }
      const configured = this.#shared.capture.sources[id];
      if (!configured.enabled) continue;
      roots[id] =
        configured.paths.length > 0
          ? [...configured.paths]
          : id === "dsh"
            ? // DSH 的 home 在数据目录里（指挥台运行时托管），不在用户 home 下。
              [dshSessionsRoot(this.#paths.dataDir)]
            : [...(getAdapter(id)?.defaultRoots(this.#homeDir) ?? [])];
    }
    return roots;
  }

  #closeWatchers(): void {
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
  }

  async #rewatch(): Promise<void> {
    this.#closeWatchers();
    this.#dshCheckedAt = 0;
    this.#pendingDsh.clear();
    if (!this.#watchEnabled || this.#stopped) return;
    for (const [source, dirs] of Object.entries(this.#roots())) {
      if (this.#stopped) return;
      for (const dir of dirs) {
        if (this.#stopped) return;
        try {
          await access(dir);
        } catch {
          continue;
        }
        if (this.#stopped) return;
        try {
          const watcher = watch(dir, { recursive: true }, () => {
            if (source === "dsh") this.#dshChanged = true;
            this.#scheduleWatch();
          });
          watcher.on("error", () => undefined);
          if (this.#stopped) {
            watcher.close();
            return;
          }
          this.#watchers.push(watcher);
        } catch {
          // The directory can disappear between access and watch.
        }
      }
    }
  }

  #scheduleWatch(): void {
    if (this.#stopped) return;
    // A scan is already booked; it reads every changed file, this one included. Not
    // pushing it back also means a file written nonstop still gets scanned.
    if (this.#watchTimer) return;
    const now = Date.now();
    this.#watchTimer = setTimeout(() => {
      this.#watchTimer = null;
      // Scans wait in the work chain behind a long tick. One already waiting there will
      // read this change when it starts; queueing another ran two workers back to back.
      if (this.#watchScanQueued) return;
      this.#watchScanQueued = true;
      this.#lastWatchScanAt = Date.now();
      if (this.#stopped) return;
      void this.#run(async () => {
        this.#watchScanQueued = false;
        await this.#traced("scan", () => this.#scanBody());
      }).catch(() => undefined);
    }, watchScanDelay(now, this.#lastWatchScanAt));
  }

  #isIdle(live: LiveSession, now: number, idleMs: number): boolean {
    if (live.schedule.lastActivityAt === null) return false;
    return now - live.schedule.lastActivityAt >= idleMs;
  }

  #run<T>(fn: () => Promise<T>, kind: "work" | "shutdown" = "work"): Promise<T> {
    const invoke = (): Promise<T> | T => {
      if (this.#stopped && kind !== "shutdown") return undefined as T;
      return fn();
    };
    const run = this.#chain.then(invoke, invoke);
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

const FLUSH_DEADLINE_MS = 3_000;

function latestActivity(values: readonly (string | null)[]): string {
  let best = Date.parse(ACTIVITY_EPOCH);
  for (const value of values) {
    if (value === null) continue;
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) continue;
    if (ms > best) best = ms;
  }
  return new Date(best).toISOString();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function metaFrom(live: LiveSession): CaptureMeta {
  return {
    source: live.source,
    conversationId: live.conversationId,
    device: live.device,
    startedAt: live.startedAt,
    updatedAt: live.updatedAt,
    sourcePath: live.sourcePath,
    turnCount: live.turnCount,
    hash: live.hash,
    includeSubagents: live.includeSubagents,
    keepToolCalls: live.keepToolCalls,
    redact: live.redact,
  };
}

function assignMeta(live: LiveSession, meta: CaptureMeta): void {
  live.source = meta.source;
  live.conversationId = meta.conversationId;
  live.device = meta.device;
  live.startedAt = meta.startedAt;
  live.updatedAt = meta.updatedAt;
  live.sourcePath = meta.sourcePath;
  live.turnCount = meta.turnCount;
  live.hash = meta.hash;
  live.includeSubagents = meta.includeSubagents;
  live.keepToolCalls = meta.keepToolCalls;
  live.redact = meta.redact;
}

function asSearchDrive(drive: DrivePort): SearchDrive {
  return {
    changes: (query) => drive.changes(query),
    searchText: (query) => drive.searchText(query),
    async read(id: string) {
      const object = await drive.read(id);
      return { bytes: object.bytes };
    },
  };
}

/** 读评测明细（或用给定的），提案号只留仍在待审的那些。 */
async function liveEvalReport(
  portrait: ConsolidationPortrait,
  given?: TwinEvalReport,
): Promise<TwinEvalReport | null> {
  const report = given ?? (portrait.evalReport ? await portrait.evalReport() : null);
  if (!report) return null;
  const pending = portrait.codingProposals ? await portrait.codingProposals() : [];
  return withLiveProposals(report, pending);
}

/** 评测明细给界面的样子：去掉内部的修正编号，标出哪些人格修正建议还能采纳。 */
function evalReportView(report: TwinEvalReport | null): PortraitEvalView | null {
  if (!report) return null;
  return {
    day: report.day,
    current: report.current,
    heldOut: report.heldOut,
    probes: report.probes.map((probe) => {
      const { fix, ...rest } = probe;
      const view = { ...rest, canAdopt: canAdoptFix(probe) };
      if (!fix) return view;
      const { correctionId: _, ...shown } = fix;
      return { ...view, fix: shown };
    }),
  };
}
