import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { conversationKey } from "@you-brain/protocol";

import { type SessionSource } from "../domain/session.js";

import { YouBrainError } from "../domain/errors.js";
import type { DrivePort } from "../drive/drive-port.js";
import { readPortraitFile } from "../http/portrait-files.js";
import { createStoreReaders } from "../http/queries.js";
import {
  readNotionDatabaseView,
  readNotionPageView,
  readNotionRecentPages,
} from "../notion/service.js";
import { NotionIndex } from "../notion/store.js";
import { MEMORY_FOLD_EVENT_TYPES, foldMemoryItems, markSupersededFrom } from "../memory/index.js";
import { readTopicPage, topicPagesSuperseded } from "../wiki/index.js";
import { createMemorySearch } from "../search/memory-search.js";

const MEMORY_STATUS_EVENT_TYPES = MEMORY_FOLD_EVENT_TYPES.filter((type) => type.startsWith("memory."));
import { portraitCorrectionViews } from "../portrait/corrections.js";
import { lookupProjectPortrait } from "../portrait/projects-split.js";
import {
  listReferenceCandidates,
  resolveReference,
  type ReferencePorts,
} from "../reference/index.js";
import type { SqliteStore } from "../store/index.js";
import type {
  ActionResponse,
  DeckGrokBotAgentsResponse,
  DeckGrokBotDispatchBody,
  DeckGrokBotFollowupBody,
  DeckGrokBotTaskResponse,
  DeckGrokBotTasksResponse,
  DispatchDevicesResponse,
  DispatchFollowupBody,
  DispatchFollowupResponse,
  DispatchOutboxItemResponse,
  DispatchStartThreadBody,
  DispatchStartThreadResponse,
  PortraitCorrectionResult,
  ReferenceCandidatesResponse,
  ReferenceContentView,
  SearchRequest,
  SearchResponse,
  StatusResponse,
  TopicMutationBody,
  TopicMutationResponse,
  UploadActionInput,
  UploadActionResult,
  ZoneSettings,
} from "../http/types.js";
import { callDaemon, DaemonCallError } from "./daemon-api.js";
import type { McpServices, SessionContent, UpdateTopicInput } from "./server.js";

export interface LocalSearchInput {
  query: string;
  limit: number;
  sources?: string[];
  since?: string;
  until?: string;
}

export interface LocalSearch {
  search(input: LocalSearchInput): Promise<SearchResponse>;
  /**
   * Read the local index only. search_sessions prefers this so a tool call
   * does not start a Drive sync (技术方案 13.1).
   */
  query?(input: LocalSearchInput): Promise<SearchResponse>;
  status?():
    | { ready: boolean; documents: number }
    | Promise<{ ready: boolean; documents: number }>;
}

export interface LocalMcpOptions {
  store: SqliteStore;
  search: LocalSearch;
  drive: DrivePort;
  portraitDir: string;
  dataDir: string;
  zone: ZoneSettings;
  fetch?: typeof fetch;
  status?: () => StatusResponse | Promise<StatusResponse>;
  /** Local topic pages (~/.you-brain/wiki/topics). */
  wikiDir?: string;
}

type Call = <T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
) => Promise<T>;

function wikiStamp(dir: string | undefined): number {
  if (!dir) return 0;
  try {
    return statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

export function createLocalMcpServices(options: LocalMcpOptions): McpServices {
  const readers = createStoreReaders(options.store, options.zone);
  const memorySearch = createMemorySearch({
    read: () => ({
      topics: options.store.listTopics(),
      conclusions: options.store.listConclusions(),
      todos: options.store.listTodos(),
      memory: (() => {
        const items = foldMemoryItems(options.store.listEventsByType(MEMORY_FOLD_EVENT_TYPES));
        if (options.wikiDir) markSupersededFrom(items, topicPagesSuperseded(options.wikiDir), "话题页判定已被取代");
        return items;
      })(),
    }),
    // memory.* events do not touch the derived tables, so the event count is part of the version;
    // so is the wiki folder's mtime, which changes whenever a page is written.
    version: () =>
      `${options.store.derivedGeneration()}:${options.store.listEventsByType(MEMORY_STATUS_EVENT_TYPES).length}:${wikiStamp(options.wikiDir)}`,
  });
  const call: Call = (method, path, body) =>
    callDaemon({
      dataDir: options.dataDir,
      method,
      path,
      ...(body !== undefined ? { body } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });

  function withOfflineNotion<T>(run: (index: NotionIndex) => T, fallback: T): T {
    const dbPath = join(options.dataDir, "notion-index.sqlite");
    if (!existsSync(dbPath)) return fallback;
    let index: NotionIndex | undefined;
    try {
      index = new NotionIndex(dbPath, { readonly: true });
      return run(index);
    } catch {
      return fallback;
    } finally {
      index?.close();
    }
  }

  function offlineReferencePorts(): ReferencePorts {
    const runSearch = options.search.query ?? options.search.search;
    return {
      today: () => readers.today(),
      search: (input) =>
        runSearch.call(options.search, {
          query: input.query,
          limit: input.limit ?? 10,
          ...(input.sources ? { sources: input.sources } : {}),
          ...(input.from ? { since: input.from } : {}),
          ...(input.to ? { until: input.to } : {}),
        }),
      sessionContent: (input) =>
        readInboxSession(options.drive, {
          source: input.source as SessionSource,
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          ...(input.sessionKey !== undefined ? { sessionKey: input.sessionKey } : {}),
        }),
      topics: (query) => readers.topics(query),
      topic: (topicId) => readers.topic(topicId),
      notionRecent: (limit) =>
        Promise.resolve(withOfflineNotion((index) => readNotionRecentPages(index, limit), [])),
      notionSearch: (query, limit) =>
        Promise.resolve({
          query,
          hits: withOfflineNotion((index) => index.search(query, limit ?? 20), []),
        }),
      notionPage: (pageId) =>
        Promise.resolve(withOfflineNotion((index) => readNotionPageView(index, pageId), null)),
      notionDatabase: (databaseId) =>
        Promise.resolve(withOfflineNotion((index) => readNotionDatabaseView(index, databaseId), null)),
    };
  }

  return {
    searchSessions(input: SearchRequest) {
      const run = options.search.query ?? options.search.search;
      return run.call(options.search, {
        query: input.query,
        limit: input.limit ?? 10,
        ...(input.sources ? { sources: input.sources } : {}),
        ...(input.from ? { since: input.from } : {}),
        ...(input.to ? { until: input.to } : {}),
      });
    },
    getSession(input) {
      return readInboxSession(options.drive, input);
    },
    rememberMemory(input) {
      return call<{ memoryId: string }>("POST", "/api/memory", input);
    },
    correctMemory(input) {
      return call<{ memoryId: string }>("POST", "/api/memory/action", input);
    },
    searchMemory(input) {
      return Promise.resolve(
        memorySearch(input.query, {
          limit: input.limit ?? 10,
          ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
          ...(input.includeHistory !== undefined ? { includeHistory: input.includeHistory } : {}),
        }),
      );
    },
    notionSearch(input: { query: string; limit?: number }) {
      const params = new URLSearchParams({ q: input.query });
      if (input.limit !== undefined) params.set("limit", String(input.limit));
      return call("GET", `/api/notion/search?${params.toString()}`);
    },
    notionPage(input: { pageId: string }) {
      return call("GET", `/api/notion/page?id=${encodeURIComponent(input.pageId)}`);
    },
    async getPortrait(input) {
      const variant = input.variant ?? "full";
      const portrait = await readPortraitFile(options.portraitDir, variant);
      if (!portrait) {
        throw new YouBrainError("SOURCE_UNAVAILABLE", `数字分身 ${variant} 不存在`);
      }
      if (variant === "projects" && input.fullProjects !== true) {
        const hit = lookupProjectPortrait(portrait.content, input.project);
        const warnings =
          input.project && !hit.matched
            ? [
                {
                  code: "PROJECT_NOT_FOUND",
                  message: `未找到匹配「${input.project}」的项目决定，已返回项目索引`,
                },
              ]
            : [];
        return {
          variant: portrait.variant,
          portrait: hit.portrait,
          warnings,
        };
      }
      return {
        variant: portrait.variant,
        portrait: portrait.content,
        warnings: [],
      };
    },
    async hubStatus() {
      if (options.status) return options.status();
      const search = options.search.status
        ? await options.search.status()
        : { ready: false, documents: 0 };
      return {
        drive: { reachable: null },
        inbox: {},
        warnings: [],
        devices: options.store.listDevices(),
        topics: options.store
          .listTopics()
          .filter((topic) => topic.mergedInto === null).length,
        search,
      };
    },
    uploadSessions(input: UploadActionInput) {
      return call<UploadActionResult>("POST", "/api/actions/upload", input);
    },
    getToday: () => readers.today(),
    getTopics: (query) => readers.topics(query),
    async topicPage(topicId) {
      return options.wikiDir ? readTopicPage(options.wikiDir, topicId) : null;
    },
    async getTopic(topicId) {
      const topic = await readers.topic(topicId);
      if (!topic) throw new DaemonCallError("NOT_FOUND", "话题不存在");
      return topic;
    },
    updateTopic(input) {
      return forwardUpdate(call, input);
    },
    getReminders: () => readers.reminders(false),
    addPortraitCorrection(input) {
      const body = {
        section: input.section,
        text: input.text,
        ...(input.variant !== undefined ? { variant: input.variant } : {}),
      };
      return call<PortraitCorrectionResult>("POST", "/api/portrait/corrections", body);
    },
    getPortraitCorrections(input) {
      const events = options.store.listEventsByType([
        "portrait.correction",
        "portrait.correction_applied",
      ]);
      return Promise.resolve({
        corrections: portraitCorrectionViews(events, input.variant),
      });
    },
    async searchReferences(input) {
      const params = new URLSearchParams();
      if (input.query !== undefined && input.query !== "") params.set("q", input.query);
      if (input.kinds && input.kinds.length > 0) params.set("kinds", input.kinds.join(","));
      if (input.limit !== undefined) params.set("limit", String(input.limit));
      const qs = params.toString();
      try {
        return await call<ReferenceCandidatesResponse>(
          "GET",
          qs === "" ? "/api/references/candidates" : `/api/references/candidates?${qs}`,
        );
      } catch (error) {
        if (error instanceof DaemonCallError && error.code === "DAEMON_NOT_RUNNING") {
          const candidates = await listReferenceCandidates(input, offlineReferencePorts());
          return { candidates };
        }
        throw error;
      }
    },
    async getReference(input) {
      const params = new URLSearchParams();
      if (input.uri !== undefined) params.set("uri", input.uri);
      if (input.query !== undefined) params.set("q", input.query);
      if (input.kind !== undefined) params.set("kind", input.kind);
      try {
        const content = await call<ReferenceContentView>(
          "GET",
          `/api/references/content?${params.toString()}`,
        );
        return { content, candidates: [] };
      } catch (error) {
        if (error instanceof DaemonCallError && error.code === "NOT_FOUND") {
          return { content: null, candidates: [] };
        }
        if (error instanceof DaemonCallError && error.code === "DAEMON_NOT_RUNNING") {
          return resolveReference(input, offlineReferencePorts());
        }
        throw error;
      }
    },
    dispatch: {
      devices: () => call<DispatchDevicesResponse>("GET", "/api/dispatch/devices"),
      startThread: (body: DispatchStartThreadBody) =>
        call<DispatchStartThreadResponse>("POST", "/api/dispatch/threads", body),
      getOutbox: (dispatchId: string, opts?: { refresh?: boolean }) =>
        call<DispatchOutboxItemResponse>(
          "GET",
          `/api/dispatch/outbox/${encodeURIComponent(dispatchId)}${opts?.refresh ? "?refresh=1" : ""}`,
        ),
      followup: (dispatchId: string, body: DispatchFollowupBody) =>
        call<DispatchFollowupResponse>(
          "POST",
          `/api/dispatch/outbox/${encodeURIComponent(dispatchId)}/followup`,
          body,
        ),
    },
    grokBot: {
      agents: () => call<DeckGrokBotAgentsResponse>("GET", "/api/deck/grok-bot/agents"),
      dispatch: (body: DeckGrokBotDispatchBody) =>
        call<DeckGrokBotTaskResponse>("POST", "/api/deck/grok-bot/tasks", body),
      tasks: (limit?: number) =>
        call<DeckGrokBotTasksResponse>(
          "GET",
          limit === undefined ? "/api/deck/grok-bot/tasks" : `/api/deck/grok-bot/tasks?limit=${limit}`,
        ),
      task: (id: string, refresh?: boolean) =>
        call<DeckGrokBotTaskResponse>(
          "GET",
          `/api/deck/grok-bot/tasks/${encodeURIComponent(id)}${refresh ? "?refresh=1" : ""}`,
        ),
      followup: (id: string, body: DeckGrokBotFollowupBody) =>
        call<DeckGrokBotTaskResponse>(
          "POST",
          `/api/deck/grok-bot/tasks/${encodeURIComponent(id)}/followup`,
          body,
        ),
    },
  };
}

function forwardUpdate(
  call: Call,
  input: UpdateTopicInput,
): Promise<TopicMutationResponse | ActionResponse> {
  if (input.action === "todo") {
    return call<ActionResponse>("POST", "/api/actions/todo", {
      todoId: input.todo_id,
      status: input.status,
    });
  }
  if (input.action === "conclusion") {
    return call<ActionResponse>("POST", "/api/actions/conclusion", {
      topicId: input.topic_id,
      text: input.text,
      sessionKey: input.session_key,
    });
  }
  const path = `/api/topics/${encodeURIComponent(input.topic_id)}`;
  if (input.action === "status") {
    return call<TopicMutationResponse>("POST", path, {
      op: "status",
      status: input.status,
    });
  }
  if (input.action === "rename") {
    const body: TopicMutationBody = {
      op: "rename",
      name: input.name,
      ...(input.aliases !== undefined ? { aliases: input.aliases } : {}),
    };
    return call<TopicMutationResponse>("POST", path, body);
  }
  if (input.action === "merge") {
    return call<TopicMutationResponse>("POST", path, {
      op: "merge",
      intoTopicId: input.into_topic_id,
    });
  }
  const assignTopicId = input.assign_topic_id;
  const createName = input.create_name;
  if ((assignTopicId === undefined) === (createName === undefined)) {
    throw new DaemonCallError(
      "INVALID_INPUT",
      "拆分需要指定已有话题或新话题名称，不能同时指定",
    );
  }
  const target =
    assignTopicId !== undefined
      ? { action: "assign" as const, topicId: assignTopicId }
      : {
          action: "create" as const,
          name: createName ?? "",
          ...(input.create_aliases !== undefined
            ? { aliases: input.create_aliases }
            : {}),
        };
  return call<TopicMutationResponse>("POST", path, {
    op: "split",
    sessionKey: input.session_key,
    target,
  });
}

export async function readInboxSession(
  drive: DrivePort,
  input: { source: SessionSource; conversationId?: string; sessionKey?: string },
): Promise<SessionContent> {
  // conversationId 和 sessionKey（= brainhubKey 哈希）任给一个；今日/话题接口只露出 sessionKey，
  // 搜索结果带原始 conversationId。指挥台 @ 引用两条路都要走。
  const key = input.sessionKey ?? conversationKey(input.source, input.conversationId ?? "");
  const entries = await drive.list({
    prefix: "inbox/",
    appProperty: { key: "brainhubKey", value: key },
  });
  const entry = entries
    .filter(
      (candidate) =>
        candidate.path.startsWith("inbox/") &&
        candidate.mimeType === "text/markdown" &&
        candidate.appProperties.source === input.source &&
        // A conversation id longer than Drive's property limit is left out of
        // appProperties. brainhubKey already identifies the session.
        (input.conversationId === undefined ||
          candidate.appProperties.conversationId === undefined ||
          candidate.appProperties.conversationId === input.conversationId),
    )
    .sort(
      (left, right) =>
        (right.appProperties.updatedAt ?? right.modifiedTime).localeCompare(
          left.appProperties.updatedAt ?? left.modifiedTime,
        ) || right.id.localeCompare(left.id),
    )[0];
  if (!entry) {
    throw new YouBrainError(
      "SESSION_NOT_FOUND",
      `找不到会话 ${input.source}/${input.conversationId ?? input.sessionKey}`,
    );
  }
  const object = await drive.read(entry.id);
  return {
    source: input.source,
    conversationId: input.conversationId ?? input.sessionKey ?? "",
    content: object.bytes.toString("utf8"),
    updatedAt: entry.appProperties.updatedAt ?? entry.modifiedTime,
  };
}
