import type {
  AddProviderBody,
  UnifiedModelsView,
  UpdateProviderBody,
  UpdateRolesBody,
  BoardCommand, MissionBoard, DockCommand, DockResult, ModelCommand, ModelMenu, AvailableTool, IntegrationRequest, ReviewRequest, ReviewResult, Mission, MissionAttachment, MissionOptions, MissionStart, MissionAction, MissionSummary, MissionProposal
} from "@you-brain/core/http/types.js";
import type { ConversationRequest, ConversationResult, MemoryList, MemoryActionBody, MemoryRememberBody, SessionContentView } from "@you-brain/core/http/types.js";
import type {
  MailAccountInput,
  MailAccountPatch,
  MailAccountView,
  MailAddress,
  MailDetail,
  MailDraftSaved,
  MailDraftView,
  MailFlagInput,
  MailFolderTarget,
  MailListQuery,
  MailListView,
  MailNotices,
  MailOverview,
  MailSaveResult,
  MailSearchView,
  MailSendResult,
} from "@you-brain/core/mail/types.js";
import type { DaemonClient } from "@you-brain/core/http/client.js";
import type { DingTalkMinutesPage, MeetingImportAction, MeetingImportResult, MeetingImportView, TaskActionInput, TaskBoard, TaskCreateInput, TaskReview, TaskUpdateInput } from "@you-brain/core/tasks/types.js";
import type {
  ActionResponse,
  ApiErrorBody,
  DaemonEvent,
  DevicesResponse,
  PortraitCorrectionBody,
  PortraitCorrectionResult,
  PortraitCorrectionsResponse,
  PortraitProbeActionBody,
  PortraitProbeActionResult,
  PortraitProbesResponse,
  PortraitEvalActionBody,
  PortraitEvalActionResult,
  PortraitEvalResponse,
  PortraitProposalActionBody,
  PortraitProposalActionResult,
  PortraitProposalsResponse,
  PortraitResponse,
  PortraitSaveBody,
  PortraitSaveResult,
  PortraitSnapshotsResponse,
  ReminderView,
  ReminderDetailResponse,
  QuotaView,
  RemindersResponse,
  SearchRequest,
  SearchResponse,
  StatusResponse,
  ConsolidateActionResult,
  SyncActionResult,
  TodayResponse,
  TopicDetail,
  TopicMutationResponse,
  TopicReorganizeApplyBody,
  TopicReorganizeResult,
  TopicReorganizeStatus,
  TopicsQuery,
  TopicsResponse,
  UploadActionResult,
  VirtualDeviceCreateBody,
  VirtualDeviceResponse,
  RemoveDeviceResponse,
  NotionArchivePageBody,
  NotionMovePageBody,
  NotionArchivePageResult,
  NotionCreatePageBody,
  NotionCreatePageResult,
  NotionAssetUrl,
  NotionDatabaseView,
  NotionDeleteBlockBody,
  NotionTableEditBody,
  NotionDbCellBody,
  NotionCreateDatabaseBody,
  NotionDbSchemaBody,
  NotionDuplicatePageBody,
  NotionDbAddRowBody,
  NotionDbDeleteRowBody,
  NotionRelocateBlocksBody,
  NotionPatchBlockBody,
  NotionCreateBlocksBody,
  NotionRestoreBlocksBody,
  NotionUploadFileBody,
  NotionPageMetaBody,
  NotionBlocksCreatedResult,
  NotionDuplicateBlockBody,
  NotionKeyPutBody,
  SearchActivePutBody,
  SearchKeyPutBody,
  SearchSettings,
  NotionMoveBlockBody,
  NotionPageMutationResult,
  NotionPageView,
  NotionAppendBlockBody,
  NotionPatchTitleBody,
  NotionSearchView,
  NotionStatusView,
  NotionSyncResult,
  NotionTestResult,
  NotionTreeView,
  NotionUpdateBlockBody,
  OAuthClientPublic,
  OAuthClientPutBody,
  DeckDshWebResponse,
  DeckMuseActionBody,
  DeckMuseActionResponse,
  DeckMuseOverviewResponse,
  DeckMuseSendBody,
  DeckMuseSendResponse,
  DeckMuseSessionResponse,
  DeckMuseStreamEvent,
  DeckNoticeDismissBody,
  DeckNoticesResponse,
  DeckT3DeviceResponse,
  DeckDeviceBrowserBody,
  DeckDeviceBrowserResponse,
  DeckT3WebResponse,
  DeckTelegramActionBody,
  DeckTelegramEnrollInviteResponse,
  DeckTelegramStatusResponse,
  DispatchDevicesResponse,
  DispatchFollowupBody,
  DispatchFollowupResponse,
  DispatchOutboxItemResponse,
  DispatchOutboxResponse,
  DispatchPolicyPutBody,
  DispatchPolicyResponse,
  DispatchRdStreamEvent,
  DispatchSendBody,
  DispatchSendResponse,
  DispatchStartThreadBody,
  DispatchStartThreadResponse,
  DispatchTrustDeviceBody,
  DispatchRenameDeviceBody,
  DispatchTurnResponse,
  DeckTty7PasteImageResponse,
  DeckTty7ScreenResponse,
  DeckTty7SendBody,
  DeckTty7SessionsResponse,
  DeckTty7StartBody,
  DeckTty7StartResponse,
  DeckTerminalSize,
  LlmModelsView,
  ReferenceCandidatesResponse,
  ReferenceContentView,
  ReferenceKind,
  ReferenceMaterializeBody,
  ReferenceMaterializeResponse,
  ProxyConnectionView,
  ProxyDelayResult,
  ProxyGroupDelayResult,
  ProxyImportLegacyResult,
  ProxyMode,
  ProxyOverviewResponse,
  ProxyRuleKind,
  ProxyRuleOutbound,
  ProxyStatusResponse,
  ProxySyncResult,
  AcpgwModelsView,
  AcpgwStagesInput,
  AcpgwStateView,
  AcpgwStatusResponse,
} from "@you-brain/core/http/types.js";
import type { Roles, SharedConfig } from "@you-brain/protocol";

import { drainSse } from "../lib/sse.js";

/**
 * Same-origin fetch client. `createDaemonClient` itself uses only fetch, but
 * importing it evaluates `types.ts`, which pulls Zod and `@you-brain/protocol`
 * (`node:crypto`). The UI imports those modules as types and talks to `/api`
 * on the page origin so the Vite proxy and the daemon-hosted shell match.
 * SSE uses `/api/events?token=`.
 */
export class BrowserDaemonError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BrowserDaemonError";
    this.status = status;
    this.code = code;
  }
}

export interface ActionMessage {
  ok: boolean;
  message: string;
}

export type ReminderActionName = "reactivate" | "done" | "snooze" | "mute" | "ignore";

export interface BrowserDaemon
  extends Omit<
    DaemonClient,
    | "reminderAction"
    | "reminderReply"
    | "consolidate"
    | "planTopicReorganization"
    | "topicReorganizeStatus"
    | "applyTopicReorganization"
    | "portraitProposals"
    | "reviewPortraitProposal"
    | "portraitProbes"
    | "reviewPortraitProbe"
    | "savePortrait"
  > {
  portraitProposals(): Promise<PortraitProposalsResponse>;
  reviewPortraitProposal(body: PortraitProposalActionBody): Promise<PortraitProposalActionResult>;
  portraitProbes(): Promise<PortraitProbesResponse>;
  reviewPortraitProbe(body: PortraitProbeActionBody): Promise<PortraitProbeActionResult>;
  acpgwStatus(): Promise<AcpgwStatusResponse>;
  acpgwModels(input: { agent: string; model?: string; refresh?: boolean }): Promise<AcpgwModelsView>;
  saveAcpgwStages(stages: AcpgwStagesInput): Promise<AcpgwStateView>;
  portraitEval(): Promise<PortraitEvalResponse>;
  portraitEvalAction(body: PortraitEvalActionBody): Promise<PortraitEvalActionResult>;
  savePortrait(body: PortraitSaveBody): Promise<PortraitSaveResult>;
  planTopicReorganization(body?: { refresh?: boolean }): Promise<TopicReorganizeStatus>;
  topicReorganizeStatus(): Promise<TopicReorganizeStatus>;
  applyTopicReorganization(body: TopicReorganizeApplyBody): Promise<TopicReorganizeResult>;
  putLlmKey(provider: string, apiKey: string): Promise<void>;
  testLlm(body: { provider: string; model: string; baseUrl: string }): Promise<ActionMessage>;
  llmModels(input: { provider: string; baseUrl?: string }): Promise<LlmModelsView>;
  googleLogin(): Promise<ActionMessage>;
  googleLogout(): Promise<ActionMessage>;
  googleSwitch(): Promise<ActionMessage>;
  /** 自带 OAuth 凭据（每人自己的 Google Cloud 项目）。 */
  oauthClient(): Promise<OAuthClientPublic>;
  putOAuthClient(body: OAuthClientPutBody): Promise<OAuthClientPublic>;
  reminderAction(reminderId: string, action: ReminderActionName, until?: string): Promise<ReminderView>;
  /** 弹框回复：关闭提醒并记下这句话。 */
  reminderReply(reminderId: string, text: string): Promise<ReminderView>;
  /** 提醒被截短的原文;没有更多内容为 null。 */
  reminderDetail(reminderId: string): Promise<ReminderDetailResponse>;
  consolidate(body?: { force?: boolean }): Promise<ConsolidateActionResult>;
  /** 知识库(Notion,只读)。 */
  notionStatus(): Promise<NotionStatusView>;
  notionTree(): Promise<NotionTreeView>;
  notionPage(pageId: string): Promise<NotionPageView>;
  notionSearch(query: string, limit?: number): Promise<NotionSearchView>;
  /** 工作区成员(@ 提及)。 */
  notionUsers(): Promise<{ users: Array<{ id: string; name: string }> }>;
  notionDatabase(databaseId: string): Promise<NotionDatabaseView>;
  notionSync(): Promise<NotionSyncResult>;
  notionTest(): Promise<NotionTestResult>;
  putNotionKey(body: NotionKeyPutBody): Promise<void>;
  searchSettings(): Promise<SearchSettings>;
  /** 用户可能马上要搜索（打开搜索页或 ⌘K）：让 daemon 先拉起嵌入进程。不等结果，失败无妨。 */
  searchWarm(): Promise<void>;
  putSearchKey(body: SearchKeyPutBody): Promise<void>;
  putSearchActive(body: SearchActivePutBody): Promise<SearchSettings>;
  /** 编辑块内容(可选 turn-into)/增删/移动/复制/改标题,均返回刷新后的页面。 */
  notionUpdateBlock(body: NotionUpdateBlockBody): Promise<NotionPageMutationResult>;
  notionAppendBlock(body: NotionAppendBlockBody): Promise<NotionPageMutationResult>;
  notionDeleteBlock(body: NotionDeleteBlockBody): Promise<NotionPageMutationResult>;
  notionTableEdit(body: NotionTableEditBody): Promise<NotionPageMutationResult>;
  /** 移动/复制/转类型(带整棵子树,任意可新建的块类型)。 */
  notionRelocateBlocks(body: NotionRelocateBlocksBody): Promise<NotionBlocksCreatedResult>;
  /** 改块属性(颜色、可折叠、图标、链接、说明、公式等),类型不变。 */
  notionPatchBlock(body: NotionPatchBlockBody): Promise<NotionPageMutationResult>;
  /** 新建任意类型的块(带子树)。 */
  notionCreateBlocks(body: NotionCreateBlocksBody): Promise<NotionBlocksCreatedResult>;
  /** 撤销删除:恢复归档的块。 */
  notionRestoreBlocks(body: NotionRestoreBlocksBody): Promise<NotionBlocksCreatedResult>;
  notionUploadFile(body: NotionUploadFileBody): Promise<{ uploadId: string }>;
  /** 页面图标与封面。 */
  notionPageMeta(body: NotionPageMetaBody): Promise<NotionPageMutationResult>;
  /** 内嵌数据库:改单元格、新建/删除行。 */
  notionDbCell(body: NotionDbCellBody): Promise<NotionDatabaseView>;
  notionCreateDatabase(body: NotionCreateDatabaseBody): Promise<{ page: NotionPageView; databaseId: string }>;
  notionDbSchema(body: NotionDbSchemaBody): Promise<NotionDatabaseView>;
  /** 复制页面(正文一起)。 */
  notionDuplicatePage(body: NotionDuplicatePageBody): Promise<NotionArchivePageResult & { pageId: string }>;
  notionDbAddRow(body: NotionDbAddRowBody): Promise<NotionDatabaseView>;
  notionDbDeleteRow(body: NotionDbDeleteRowBody): Promise<NotionDatabaseView>;
  notionMoveBlock(body: NotionMoveBlockBody): Promise<NotionPageMutationResult>;
  notionDuplicateBlock(body: NotionDuplicateBlockBody): Promise<NotionPageMutationResult>;
  notionPatchTitle(body: NotionPatchTitleBody): Promise<NotionPageMutationResult>;
  notionCreatePage(body: NotionCreatePageBody): Promise<NotionCreatePageResult>;
  notionArchivePage(body: NotionArchivePageBody): Promise<NotionArchivePageResult>;
  notionMovePage(body: NotionMovePageBody): Promise<NotionArchivePageResult>;
  /** 同源相对路径,直接放进 <img src> / <a href>。 */
  notionAssetUrl(target: { blockId: string } | { coverOf: string }): Promise<NotionAssetUrl>;
  /** 指挥台。 */
  deckDsh(retry?: boolean): Promise<DeckDshWebResponse>;
  deckT3(url: string): Promise<DeckT3WebResponse>;
  deckT3Device(deviceId: string): Promise<DeckT3DeviceResponse>;
  deckDeviceBrowser(body: DeckDeviceBrowserBody): Promise<DeckDeviceBrowserResponse>;
  deckMuse(): Promise<DeckMuseOverviewResponse>;
  deckMuseSession(id?: string): Promise<DeckMuseSessionResponse>;
  deckMuseAction(body: DeckMuseActionBody): Promise<DeckMuseActionResponse>;
  deckMuseSend(body: DeckMuseSendBody): Promise<DeckMuseSendResponse>;
  deckMuseStream(
    listener: (event: DeckMuseStreamEvent) => void,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /** tty7 会话桥：列会话、看屏幕、发指令、新开会话；粘贴图片落盘换路径。传 deviceId 时经隧道操作对端设备。 */
  conversation(body: ConversationRequest, deviceId?: string | null): Promise<ConversationResult>;
  missions(): Promise<{ items: MissionSummary[] }>;
  missionSearch(query: string): Promise<{ items: MissionSummary[] }>;
  missionBoards(body: BoardCommand): Promise<{ boards: MissionBoard[] }>;
  missionDock(body: DockCommand): Promise<DockResult>;
  missionWorkspace(input: { missionId?: string; projectId: string; path?: string; query?: string; read?: boolean }):
    Promise<{ entries?: string[]; truncated?: boolean; text?: string; image?: string }>;
  missionIntegration(input: IntegrationRequest): Promise<{ tools?: AvailableTool[] }>;
  openAlma?(native?: boolean): Promise<{origin: string}>;
  missionOptions(): Promise<MissionOptions>;
  missionModels(input: ModelCommand): Promise<ModelMenu>;
  modelsView(): Promise<UnifiedModelsView>;
  addModelProvider(body: AddProviderBody): Promise<UnifiedModelsView>;
  updateModelProvider(id: string, body: UpdateProviderBody): Promise<UnifiedModelsView>;
  deleteModelProvider(id: string): Promise<UnifiedModelsView>;
  refreshModelProvider(id: string): Promise<UnifiedModelsView>;
  testModelProvider(id: string, model?: string): Promise<{ ok: boolean; message: string }>;
  updateModelRoles(body: UpdateRolesBody): Promise<UnifiedModelsView>;
  missionSeen(id: string, version: number): Promise<{ ok: true }>;
  mission(id: string): Promise<Mission>;
  missionUpload(chunk: MissionAttachment & { data: string; offset: number }): Promise<{ offset: number; complete: boolean }>;
  missionDownload(id: string, file: string, offset: number): Promise<{ data: string; offset: number; complete: boolean }>;
  startMission(body: MissionStart): Promise<Mission>;
  missionAction(id: string, body: MissionAction): Promise<Mission>;
  missionRevision(id: string, sprint: number, attempt: number): Promise<MissionProposal[]>;
  rememberLesson(body: MemoryRememberBody): Promise<unknown>;
  reviewMemories(input: ReviewRequest): Promise<ReviewResult>;
  memoryItems(filter: string, q: string, offset: number): Promise<MemoryList>;
  memoryAction(body: MemoryActionBody): Promise<unknown>;
  memorySource(source: string, sessionKey: string): Promise<SessionContentView>;
  deckTty7Sessions(deviceId?: string | null): Promise<DeckTty7SessionsResponse>;
  deckTty7Delete(pane: number, deviceId?: string | null): Promise<{ ok: true }>;
  deckTty7Rename(pane: number, name: string, deviceId?: string | null): Promise<{ ok: true }>;
  /** 告诉 daemon 正在整屏看哪个会话（null 表示没在看），这个会话的完成提醒会被跳过。 */
  deckTty7Viewing(pane: number | null, deviceId?: string | null): Promise<{ ok: true }>;
  deckNotices(): Promise<DeckNoticesResponse>;
  mailNotices(): Promise<MailNotices>;
  mailNoticeDismiss(body: { seq: number; mailId?: number }): Promise<{ ok: true }>;
  /** 邮箱助手。 */
  mailOverview(): Promise<MailOverview>;
  mailAddAccount(body: MailAccountInput): Promise<MailAccountView>;
  mailUpdateAccount(body: MailAccountPatch): Promise<MailAccountView>;
  mailRemoveAccount(id: string): Promise<void>;
  mailMessages(query: MailListQuery): Promise<MailListView>;
  mailMessage(id: number): Promise<MailDetail>;
  mailSearch(query: string, options?: MailFolderTarget & { remote?: boolean }): Promise<MailSearchView>;
  /** 马上去服务器收一次；不带参数时收所有邮箱。 */
  mailSync(target: MailFolderTarget): Promise<MailOverview>;
  /** 从服务器再取一页更早的邮件到本地。 */
  mailOlder(target: MailFolderTarget): Promise<void>;
  mailFlag(body: MailFlagInput): Promise<void>;
  /** 文件夹里的未读全部标成已读，返回标了多少封；不带参数时是所有收件箱。 */
  mailReadAll(target: MailFolderTarget): Promise<{ count: number }>;
  mailSaveAttachment(body: { id: number; part: string }): Promise<MailSaveResult>;
  /** 表单由 `composeForm` 生成：`mail` 是 JSON，`files` 是新选的附件。 */
  mailSend(form: FormData): Promise<MailSendResult>;
  mailSaveDraft(form: FormData): Promise<MailDraftSaved>;
  mailDraft(id: number): Promise<MailDraftView>;
  /** 往来过的地址，写收件人时提示。 */
  mailContacts(query: string): Promise<MailAddress[]>;
  /** 写到一半的内容，关掉或重启后找回。 */
  mailUnsent(): Promise<string | null>;
  mailSetUnsent(draft: string | null): Promise<void>;
  deckTelegram(): Promise<DeckTelegramStatusResponse>;
  deckTelegramAction(body: DeckTelegramActionBody): Promise<DeckTelegramStatusResponse>;
  deckTelegramEnrollInvite?(): Promise<DeckTelegramEnrollInviteResponse>;
  dispatchTrustDevice?(body: DispatchTrustDeviceBody): Promise<DispatchPolicyResponse>;
  dispatchRenameDevice?(body: DispatchRenameDeviceBody): Promise<DispatchDevicesResponse>;
  dispatchTurn?(): Promise<DispatchTurnResponse>;
  dispatchRdOcr?(frame: Blob): Promise<{ text: string }>;
  dispatchRdAbort?(token: string): Promise<{ ok: true }>;
  /** 远程桌面下载分片写入本机「下载」文件夹。 */
  dispatchRdSave?(
    params: { token: string; name: string; offset: number; final: boolean },
    chunk: Blob,
  ): Promise<{ path: string; name: string; size: number }>;
  dispatchRdEvents?(
    listener: (event: DispatchRdStreamEvent) => void,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  deckNoticeDismiss(body: DeckNoticeDismissBody): Promise<{ ok: true }>;
  deckGrokBotFollowup(taskId: string, body: { message: string; waitSeconds?: number }): Promise<unknown>;
  deckGrokBotOpen(): Promise<{ ok: true }>;
  deckTty7Screen(pane: number, lines?: number, deviceId?: string | null): Promise<DeckTty7ScreenResponse>;
  deckTty7Send(body: DeckTty7SendBody, deviceId?: string | null): Promise<{ ok: true }>;
  deckTty7Start(body: DeckTty7StartBody, deviceId?: string | null): Promise<DeckTty7StartResponse>;
  deckTty7PasteImage(data: Blob, deviceId?: string | null): Promise<DeckTty7PasteImageResponse>;
  deckTty7Terminal(pane: number, size: DeckTerminalSize, deviceId?: string | null): WebSocket;
  taskBoard(deviceId?: string | null): Promise<TaskBoard>;
  meetingImport(): Promise<MeetingImportView>;
  listDingTalkMinutes(query?: string, cursor?: string, weekEndingAt?: string): Promise<DingTalkMinutesPage>;
  meetingImportAction(body: MeetingImportAction): Promise<MeetingImportResult>;
  createTask(body: TaskCreateInput, images?: readonly File[], deviceId?: string | null): Promise<TaskBoard>;
  updateTask(body: TaskUpdateInput, images?: readonly File[], deviceId?: string | null): Promise<TaskBoard>;
  taskImage(taskId: string, imageId: string, deviceId?: string | null): Promise<Blob>;
  taskAction(body: TaskActionInput, deviceId?: string | null): Promise<TaskBoard>;
  taskReview(id: string, deviceId?: string | null): Promise<TaskReview>;
  proxyStatus(): Promise<ProxyStatusResponse>;
  proxyOverview(): Promise<ProxyOverviewResponse>;
  proxySetMode(mode: ProxyMode, options?: { stopExternalSfm?: boolean }): Promise<ProxyStatusResponse>;
  proxyReload(): Promise<ProxyStatusResponse>;
  proxyImportLegacy(): Promise<ProxyImportLegacyResult>;
  proxyInstallHelper(): Promise<ProxyStatusResponse>;
  proxyAddSubscription(body: { url: string; name?: string }): Promise<ProxyOverviewResponse>;
  proxyRemoveSubscription(id: string): Promise<ProxyOverviewResponse>;
  proxySyncSubscriptions(): Promise<ProxySyncResult>;
  proxyAddManualLinks(links: string): Promise<{ added: number; skippedUnsupported: number; overview: ProxyOverviewResponse }>;
  proxyRemoveManualNode(tag: string): Promise<ProxyOverviewResponse>;
  proxyAddRule(body: { kind: ProxyRuleKind; value: string; outbound: ProxyRuleOutbound; note?: string }): Promise<ProxyOverviewResponse>;
  proxyRemoveRule(id: string): Promise<ProxyOverviewResponse>;
  proxySelectNode(group: string, name: string): Promise<ProxyOverviewResponse>;
  proxyTestDelay(name: string): Promise<ProxyDelayResult>;
  proxyTestGroupDelay(group: string): Promise<ProxyGroupDelayResult>;
  proxyConnections(): Promise<{ connections: ProxyConnectionView[] }>;
  proxyCloseConnection(id: string): Promise<{ ok: true }>;
  proxyCloseAllConnections(): Promise<{ ok: true }>;
}

export function readDaemonToken(): string {
  const injected = window.__YOU_BRAIN__?.token;
  if (typeof injected === "string" && injected.length > 0) return injected;
  const fromEnv = import.meta.env.VITE_DAEMON_TOKEN;
  return typeof fromEnv === "string" ? fromEnv : "";
}

function deviceQuery(deviceId?: string | null): string {
  return deviceId ? `?device=${encodeURIComponent(deviceId)}` : "";
}

function taskMutationBody(task: TaskCreateInput | TaskUpdateInput, images?: readonly File[]): typeof task | FormData {
  if (!images?.length) return task;
  const form = new FormData();
  form.set("task", JSON.stringify(task));
  for (const image of images) form.append("images", image);
  return form;
}

export function createBrowserDaemon(options?: {
  token?: string;
  fetch?: typeof fetch;
}): BrowserDaemon {
  const token = options?.token ?? readDaemonToken();
  const fetchImpl = options?.fetch ?? fetch;
  const baseUrl = window.location.origin;

  async function request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    decode?: (response: Response) => Promise<T>,
  ): Promise<T> {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    // Bearer auth is sufficient; dsh's cookies share this host across ports.
    const init: RequestInit = { method, headers, credentials: "omit" };
    if (body !== undefined) {
      if (body instanceof FormData) {
        init.body = body;
      } else if (body instanceof Blob) {
        // 二进制（如粘贴的图片）原样发，类型随 Blob。
        headers.set("content-type", body.type || "application/octet-stream");
        init.body = body;
      } else {
        headers.set("content-type", "application/json");
        init.body = JSON.stringify(body);
      }
    }
    let response: Response;
    try {
      response = await fetchImpl(path, init);
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法连接 daemon";
      throw new BrowserDaemonError(0, "DAEMON_UNREACHABLE", message);
    }
    if (response.ok && decode) return decode(response);
    const text = await response.text();
    const parsed: unknown = text === "" ? null : parseJson(text);
    if (!response.ok) {
      const errorBody = asError(parsed);
      throw new BrowserDaemonError(
        response.status,
        errorBody?.code ?? "HTTP_ERROR",
        errorBody?.message ?? (response.statusText || "请求失败"),
      );
    }
    return parsed as T;
  }

  return {
    baseUrl,
    taskBoard: (deviceId) => request<TaskBoard>("GET", `/api/tasks${deviceQuery(deviceId)}`),
    meetingImport: () => request<MeetingImportView>("GET", "/api/tasks/meeting-import"),
    listDingTalkMinutes: (query, cursor, weekEndingAt) => request<DingTalkMinutesPage>("GET", `/api/tasks/meeting-import/dingtalk?${new URLSearchParams({
      ...(query ? { query } : {}), ...(cursor ? { cursor } : {}), ...(weekEndingAt ? { weekEndingAt } : {}),
    })}`),
    meetingImportAction: (body) => request<MeetingImportResult>("POST", "/api/tasks/meeting-import", body),
    createTask: (body, images, deviceId) =>
      request<TaskBoard>("POST", `/api/tasks${deviceQuery(deviceId)}`, taskMutationBody(body, images)),
    updateTask: (body, images, deviceId) =>
      request<TaskBoard>("PUT", `/api/tasks${deviceQuery(deviceId)}`, taskMutationBody(body, images)),
    taskImage: (taskId, imageId, deviceId) => {
      const params = new URLSearchParams({ task: taskId, id: imageId });
      if (deviceId) params.set("device", deviceId);
      return request("GET", `/api/tasks/image?${params.toString()}`, undefined, (response) => response.blob());
    },
    taskAction: (body, deviceId) => request<TaskBoard>("POST", `/api/tasks/action${deviceQuery(deviceId)}`, body),
    taskReview: (id, deviceId) => {
      const params = new URLSearchParams({ id });
      if (deviceId) params.set("device", deviceId);
      return request<TaskReview>("GET", `/api/tasks/review?${params.toString()}`);
    },
    today: () => request<TodayResponse>("GET", "/api/today"),
    topics: (query) => request<TopicsResponse>("GET", `/api/topics${queryString(query)}`),
    topic: (id) => request<TopicDetail>("GET", `/api/topics/${encodeURIComponent(id)}`),
    updateTopic: (id, body) =>
      request<TopicMutationResponse>("POST", `/api/topics/${encodeURIComponent(id)}`, body),
    portrait: (variant, project) => {
      const params = new URLSearchParams();
      if (variant !== undefined) params.set("variant", variant);
      if (project !== undefined && project !== "") params.set("project", project);
      const qs = params.toString();
      return request<PortraitResponse>("GET", qs === "" ? "/api/portrait" : `/api/portrait?${qs}`);
    },
    portraitSnapshots: () => request<PortraitSnapshotsResponse>("GET", "/api/portrait/snapshots"),
    portraitCorrections: (variant) =>
      request<PortraitCorrectionsResponse>(
        "GET",
        variant === undefined
          ? "/api/portrait/corrections"
          : `/api/portrait/corrections?variant=${encodeURIComponent(variant)}`,
      ),
    addPortraitCorrection: (input: PortraitCorrectionBody) =>
      request<PortraitCorrectionResult>("POST", "/api/portrait/corrections", input),
    portraitProposals: () => request<PortraitProposalsResponse>("GET", "/api/portrait/proposals"),
    reviewPortraitProposal: (body: PortraitProposalActionBody) =>
      request<PortraitProposalActionResult>("POST", "/api/portrait/proposals", body),
    portraitProbes: () => request<PortraitProbesResponse>("GET", "/api/portrait/probes"),
    reviewPortraitProbe: (body: PortraitProbeActionBody) =>
      request<PortraitProbeActionResult>("POST", "/api/portrait/probes", body),
    acpgwStatus: () => request<AcpgwStatusResponse>("GET", "/api/acpgw"),
    acpgwModels: ({ agent, model, refresh }) => {
      const query = new URLSearchParams({ agent, model: model ?? "" });
      if (refresh) query.set("refresh", "1");
      return request<AcpgwModelsView>("GET", `/api/acpgw/models?${query}`);
    },
    saveAcpgwStages: (stages) => request<AcpgwStateView>("PUT", "/api/acpgw/stages", stages),
    portraitEval: () => request<PortraitEvalResponse>("GET", "/api/portrait/eval"),
    portraitEvalAction: (body: PortraitEvalActionBody) =>
      request<PortraitEvalActionResult>("POST", "/api/portrait/eval", body),
    savePortrait: (body: PortraitSaveBody) => request<PortraitSaveResult>("PUT", "/api/portrait", body),
    search: (query) => request<SearchResponse>("GET", `/api/search${searchString(query)}`),
    devices: () => request<DevicesResponse>("GET", "/api/devices"),
    addVirtualDevice: (body: VirtualDeviceCreateBody) =>
      request<VirtualDeviceResponse>("POST", "/api/devices/virtual", body),
    removeVirtualDevice: (deviceId: string) =>
      request<RemoveDeviceResponse>("DELETE", `/api/devices/${encodeURIComponent(deviceId)}`),
    roles: () => request<Roles>("GET", "/api/roles"),
    updateRoles: (patch) => request<Roles>("PUT", "/api/roles", patch),
    config: () => request<SharedConfig>("GET", "/api/config"),
    updateConfig: (patch) => request<SharedConfig>("PUT", "/api/config", patch),
    status: () => request<StatusResponse>("GET", "/api/status"),
    quota: () => request<QuotaView>("GET", "/api/quota"),
    reminders: () => request<RemindersResponse>("GET", "/api/reminders"),
    reminderDetail: (reminderId) =>
      request<ReminderDetailResponse>("GET", `/api/reminder-detail?id=${encodeURIComponent(reminderId)}`),
    reminderAction: (reminderId, action, until) =>
      request<ReminderView>("POST", "/api/actions/reminder", {
        reminderId,
        action,
        ...(until === undefined ? {} : { until }),
      }),
    reminderReply: (reminderId, text) =>
      request<ReminderView>("POST", "/api/actions/reminder-reply", { reminderId, text }),
    consolidate: (body) => request<ConsolidateActionResult>("POST", "/api/actions/consolidate", body ?? {}),
    planTopicReorganization: (body) =>
      request<TopicReorganizeStatus>("POST", "/api/actions/topics-reorganize/plan", body ?? {}),
    topicReorganizeStatus: () =>
      request<TopicReorganizeStatus>("GET", "/api/actions/topics-reorganize/status"),
    applyTopicReorganization: (body) =>
      request<TopicReorganizeResult>("POST", "/api/actions/topics-reorganize/apply", body),
    sync: () => request<SyncActionResult>("POST", "/api/actions/sync"),
    upload: (body) => request<UploadActionResult>("POST", "/api/actions/upload", body ?? {}),
    todo: (body) => request<ActionResponse>("POST", "/api/actions/todo", body),
    conclusion: (body) => request<ActionResponse>("POST", "/api/actions/conclusion", body),
    events: (listener, eventOptions) =>
      readEvents(fetchImpl, token, listener, eventOptions?.signal),
    putLlmKey: async (provider, apiKey) => {
      await request("PUT", "/api/secrets/llm", { provider, apiKey });
    },
    testLlm: (body) => request<ActionMessage>("POST", "/api/actions/llm-test", body),
    llmModels: (input) =>
      request<LlmModelsView>(
        "GET",
        `/api/llm-models?provider=${encodeURIComponent(input.provider)}${
          input.baseUrl !== undefined && input.baseUrl !== "" ? `&baseUrl=${encodeURIComponent(input.baseUrl)}` : ""
        }`,
      ),
    googleLogin: () => request<ActionMessage>("POST", "/api/actions/google-login"),
    googleLogout: () => request<ActionMessage>("POST", "/api/actions/google-logout"),
    googleSwitch: () => request<ActionMessage>("POST", "/api/actions/google-switch"),
    oauthClient: () => request<OAuthClientPublic>("GET", "/api/oauth-client"),
    putOAuthClient: (body) => request<OAuthClientPublic>("PUT", "/api/oauth-client", body),
    uiPrefs: () => request<{ prefs: Record<string, string> }>("GET", "/api/ui-prefs"),
    patchUiPrefs: (patch) => request<{ prefs: Record<string, string> }>("PUT", "/api/ui-prefs", patch),
    notionStatus: () => request<NotionStatusView>("GET", "/api/notion"),
    notionTree: () => request<NotionTreeView>("GET", "/api/notion/tree"),
    notionPage: (pageId: string) =>
      request<NotionPageView>("GET", `/api/notion/page?id=${encodeURIComponent(pageId)}`),
    notionUsers: () => request<{ users: Array<{ id: string; name: string }> }>("GET", "/api/notion/users"),
    notionSearch: (query: string, limit?: number) =>
      request<NotionSearchView>(
        "GET",
        `/api/notion/search?q=${encodeURIComponent(query)}${limit === undefined ? "" : `&limit=${limit}`}`,
      ),
    notionDatabase: (databaseId: string) =>
      request<NotionDatabaseView>("GET", `/api/notion/database?id=${encodeURIComponent(databaseId)}`),
    notionSync: () => request<NotionSyncResult>("POST", "/api/actions/notion-sync"),
    notionTest: () => request<NotionTestResult>("POST", "/api/actions/notion-test"),
    deckDsh: (retry?: boolean) =>
      request<DeckDshWebResponse>("GET", retry === true ? "/api/deck/dsh?retry=1" : "/api/deck/dsh"),
    deckT3: (url: string) => request<DeckT3WebResponse>("GET", `/api/deck/t3?url=${encodeURIComponent(url)}`),
    deckT3Device: (deviceId: string) =>
      request<DeckT3DeviceResponse>("GET", `/api/deck/t3/device?id=${encodeURIComponent(deviceId)}`),
    deckDeviceBrowser: (body: DeckDeviceBrowserBody) => request<DeckDeviceBrowserResponse>("POST", "/api/deck/browser", body),
    deckMuse: () => request<DeckMuseOverviewResponse>("GET", "/api/deck/muse"),
    deckMuseSession: (id?: string) =>
      request<DeckMuseSessionResponse>(
        "GET",
        id === undefined ? "/api/deck/muse/session" : `/api/deck/muse/session?id=${encodeURIComponent(id)}`,
      ),
    deckMuseAction: (body: DeckMuseActionBody) =>
      request<DeckMuseActionResponse>("POST", "/api/deck/muse/action", body),
    deckMuseSend: (body: DeckMuseSendBody) =>
      request<DeckMuseSendResponse>("POST", "/api/deck/muse/send", body),
    deckMuseStream: (listener, streamOptions) =>
      readMuseEvents(fetchImpl, token, listener, streamOptions?.signal),
    conversation: (body, deviceId) => request<ConversationResult>("POST", withDeviceId("/api/deck/tty7/conversation", deviceId), body),
    missions: () => request("GET", "/api/missions"),
    missionSearch: query => request("POST", "/api/missions/search", { query }),
    missionBoards: input => request("POST", "/api/missions/boards", input),
    missionDock: input => request("POST", "/api/missions/dock", input),
    missionWorkspace: input => request("POST", "/api/missions/workspace", input),
    missionIntegration: input => request("POST", "/api/missions/integrations", input),
    openAlma: (native = false) => request("POST", "/api/missions/alma", { native }),
    missionOptions: () => request("GET", "/api/missions/options"),
    missionModels: input => request("POST", "/api/missions/providers", input),
    modelsView: () => request<UnifiedModelsView>("GET", "/api/models"),
    addModelProvider: (body) => request<UnifiedModelsView>("POST", "/api/models/providers", body),
    updateModelProvider: (id, body) =>
      request<UnifiedModelsView>("PUT", `/api/models/providers/${encodeURIComponent(id)}`, body),
    deleteModelProvider: (id) =>
      request<UnifiedModelsView>("DELETE", `/api/models/providers/${encodeURIComponent(id)}`),
    refreshModelProvider: (id) =>
      request<UnifiedModelsView>("POST", `/api/models/providers/${encodeURIComponent(id)}/refresh`, {}),
    testModelProvider: (id, model) =>
      request<{ ok: boolean; message: string }>(
        "POST",
        `/api/models/providers/${encodeURIComponent(id)}/test`,
        model !== undefined ? { model } : {},
      ),
    updateModelRoles: (body) => request<UnifiedModelsView>("PUT", "/api/models/roles", body),
    missionSeen: (id, version) => request("POST", "/api/missions/seen", { id, version }),
    mission: id => request("GET", "/api/missions/" + encodeURIComponent(id)),
    missionUpload: chunk => request("POST", "/api/missions/attachments", chunk),
    missionDownload: (id, file, offset) => request("GET", `/api/missions/${encodeURIComponent(id)}/attachment/${encodeURIComponent(file)}/${offset}`),
    startMission: body => request("POST", "/api/missions", body),
    missionAction: (id, body) => request("POST", "/api/missions/" + encodeURIComponent(id), body),
    missionRevision: (id, sprint, attempt) => request("GET", "/api/missions/" + encodeURIComponent(id) + "/revisions/" + sprint + "/" + attempt),
    rememberLesson: body => request("POST", "/api/memory", body),
    reviewMemories: input => request("POST", "/api/memory/review", input),
    memoryItems: (filter, q, offset) => request<MemoryList>("GET", "/api/memory/items?" + new URLSearchParams({filter, q, offset: String(offset)})),
    memoryAction: (body) => request("POST", "/api/memory/action", body),
    memorySource: (source, sessionKey) => request<SessionContentView>("GET", "/api/session-content?" + new URLSearchParams({source, sessionKey})),
    deckTty7Sessions: (deviceId) =>
      request<DeckTty7SessionsResponse>("GET", withDeviceId("/api/deck/tty7/sessions", deviceId)),
    deckTty7Delete: (pane: number, deviceId) =>
      request<{ ok: true }>("POST", withDeviceId("/api/deck/tty7/delete", deviceId), { pane }),
    deckTty7Rename: (pane: number, name: string, deviceId) =>
      request<{ ok: true }>("POST", withDeviceId("/api/deck/tty7/rename", deviceId), { pane, name }),
    deckTty7Viewing: (pane: number | null, deviceId) =>
      request<{ ok: true }>("POST", withDeviceId("/api/deck/tty7/viewing", deviceId), { pane }),
    deckNotices: () => request<DeckNoticesResponse>("GET", "/api/deck/notices"),
    mailNotices: () => request<MailNotices>("GET", "/api/mail/notices"),
    mailNoticeDismiss: (body) => request<{ ok: true }>("POST", "/api/mail/notices/dismiss", body),
    mailOverview: () => request<MailOverview>("GET", "/api/mail"),
    mailAddAccount: (body) => request<MailAccountView>("POST", "/api/mail/accounts", body),
    mailUpdateAccount: (body) => request<MailAccountView>("PUT", "/api/mail/accounts", body),
    mailRemoveAccount: async (id) => {
      await request("DELETE", "/api/mail/accounts", { id });
    },
    mailMessages: (query) => request<MailListView>("GET", `/api/mail/messages${mailQuery({ ...query })}`),
    mailMessage: (id) => request<MailDetail>("GET", `/api/mail/message?id=${id}`),
    mailSearch: (query, options = {}) =>
      request<MailSearchView>(
        "GET",
        `/api/mail/search${mailQuery({ q: query, accountId: options.accountId, folder: options.folder, remote: options.remote ? "1" : undefined })}`,
      ),
    mailSync: (target) => request<MailOverview>("POST", "/api/actions/mail-sync", target),
    mailOlder: async (target) => {
      await request("POST", "/api/actions/mail-older", target);
    },
    mailFlag: async (body) => {
      await request("POST", "/api/actions/mail-flag", body);
    },
    mailReadAll: (target) => request<{ count: number }>("POST", "/api/actions/mail-read-all", target),
    mailSaveAttachment: (body) => request<MailSaveResult>("POST", "/api/actions/mail-save-attachment", body),
    mailSend: (form) => request<MailSendResult>("POST", "/api/actions/mail-send", form),
    mailSaveDraft: (form) => request<MailDraftSaved>("POST", "/api/actions/mail-draft", form),
    mailDraft: (id) => request<MailDraftView>("GET", `/api/mail/draft?id=${id}`),
    mailContacts: async (query) => (await request<{ contacts: MailAddress[] }>("GET", `/api/mail/contacts${mailQuery({ q: query })}`)).contacts,
    mailUnsent: async () => (await request<{ draft: string | null }>("GET", "/api/mail/unsent")).draft,
    mailSetUnsent: async (draft) => {
      await request("PUT", "/api/mail/unsent", { draft });
    },
    deckTelegram: () => request<DeckTelegramStatusResponse>("GET", "/api/deck/telegram"),
    deckTelegramAction: (body) => request<DeckTelegramStatusResponse>("POST", "/api/deck/telegram", body),
    deckTelegramEnrollInvite: () => request<DeckTelegramEnrollInviteResponse>("POST", "/api/deck/telegram/enroll-invite"),
    dispatchDevices: () => request<DispatchDevicesResponse>("GET", "/api/dispatch/devices"),
    dispatchStartThread: (body: DispatchStartThreadBody) =>
      request<DispatchStartThreadResponse>("POST", "/api/dispatch/threads", body),
    dispatchFollowup: (dispatchId: string, body: DispatchFollowupBody) =>
      request<DispatchFollowupResponse>("POST", `/api/dispatch/outbox/${encodeURIComponent(dispatchId)}/followup`, body),
    dispatchOutbox: () => request<DispatchOutboxResponse>("GET", "/api/dispatch/outbox"),
    dispatchOutboxItem: (dispatchId: string, opts?: { refresh?: boolean }) =>
      request<DispatchOutboxItemResponse>(
        "GET",
        `/api/dispatch/outbox/${encodeURIComponent(dispatchId)}${opts?.refresh ? "?refresh=1" : ""}`,
      ),
    dispatchSend: (body: DispatchSendBody) => request<DispatchSendResponse>("POST", "/api/dispatch/send", body),
    dispatchPolicy: () => request<DispatchPolicyResponse>("GET", "/api/dispatch/policy"),
    updateDispatchPolicy: (body: DispatchPolicyPutBody) =>
      request<DispatchPolicyResponse>("PUT", "/api/dispatch/policy", body),
    dispatchTrustDevice: (body: DispatchTrustDeviceBody) =>
      request<DispatchPolicyResponse>("POST", "/api/dispatch/trust-device", body),
    dispatchRenameDevice: (body: DispatchRenameDeviceBody) =>
      request<DispatchDevicesResponse>("POST", "/api/dispatch/devices/rename", body),
    dispatchTurn: () => request<DispatchTurnResponse>("GET", "/api/dispatch/turn"),
    dispatchRdOcr: (frame) => request<{ text: string }>("POST", "/api/dispatch/rd/ocr", frame),
    dispatchRdAbort: (transfer) => request<{ ok: true }>("POST", `/api/dispatch/rd/save?abort=1&token=${encodeURIComponent(transfer)}`),
    dispatchRdSave: (params, chunk) =>
      request<{ path: string; name: string; size: number }>(
        "POST",
        `/api/dispatch/rd/save?token=${encodeURIComponent(params.token)}&name=${encodeURIComponent(params.name)}&offset=${params.offset}${params.final ? "&final=1" : ""}`,
        chunk,
      ),
    dispatchRdEvents: (listener, rdOptions) =>
      readRdEvents(fetchImpl, token, listener, rdOptions?.signal),
    deckNoticeDismiss: (body: DeckNoticeDismissBody) =>
      request<{ ok: true }>("POST", "/api/deck/notices/dismiss", body),
    deckGrokBotFollowup: (taskId: string, body: { message: string; waitSeconds?: number }) =>
      request<unknown>("POST", `/api/deck/grok-bot/tasks/${encodeURIComponent(taskId)}/followup`, body),
    deckGrokBotOpen: () => request<{ ok: true }>("POST", "/api/deck/grok-bot/open"),
    deckTty7Screen: (pane: number, lines?: number, deviceId?: string | null) =>
      request<DeckTty7ScreenResponse>(
        "GET",
        withDeviceId(`/api/deck/tty7/screen?pane=${pane}${lines === undefined ? "" : `&lines=${lines}`}`, deviceId),
      ),
    deckTty7Send: (body: DeckTty7SendBody, deviceId) =>
      request<{ ok: true }>("POST", withDeviceId("/api/deck/tty7/send", deviceId), body),
    deckTty7Start: (body: DeckTty7StartBody, deviceId) =>
      request<DeckTty7StartResponse>("POST", withDeviceId("/api/deck/tty7/start", deviceId), body),
    deckTty7PasteImage: (data: Blob, deviceId) =>
      request<DeckTty7PasteImageResponse>("POST", withDeviceId("/api/deck/tty7/paste-image", deviceId), data),
    deckTty7Terminal(pane, size, deviceId) {
      const url = new URL("/api/deck/tty7/terminal", baseUrl);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      const payload = deviceId ? { type: "connect", token, pane, size, deviceId } : { type: "connect", token, pane, size };
      socket.addEventListener("open", () => socket.send(JSON.stringify(payload)), { once: true });
      return socket;
    },
    putNotionKey: async (body: NotionKeyPutBody) => {
      await request("PUT", "/api/secrets/notion", body);
    },
    searchSettings: () => request<SearchSettings>("GET", "/api/search-provider"),
    searchWarm: async () => {
      await request("POST", "/api/search/warm");
    },
    putSearchActive: (body: SearchActivePutBody) =>
      request<SearchSettings>("PUT", "/api/search-provider", body),
    putSearchKey: async (body: SearchKeyPutBody) => {
      await request("PUT", "/api/secrets/search", body);
    },
    notionUpdateBlock: (body: NotionUpdateBlockBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-update-block", body),
    notionAppendBlock: (body: NotionAppendBlockBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-append-block", body),
    notionDeleteBlock: (body: NotionDeleteBlockBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-delete-block", body),
    notionTableEdit: (body: NotionTableEditBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-table-edit", body),
    notionRelocateBlocks: (body: NotionRelocateBlocksBody) =>
      request<NotionBlocksCreatedResult>("POST", "/api/actions/notion-relocate-blocks", body),
    notionPatchBlock: (body: NotionPatchBlockBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-patch-block", body),
    notionCreateBlocks: (body: NotionCreateBlocksBody) =>
      request<NotionBlocksCreatedResult>("POST", "/api/actions/notion-create-blocks", body),
    notionRestoreBlocks: (body: NotionRestoreBlocksBody) =>
      request<NotionBlocksCreatedResult>("POST", "/api/actions/notion-restore-blocks", body),
    notionUploadFile: (body: NotionUploadFileBody) =>
      request<{ uploadId: string }>("POST", "/api/actions/notion-upload-file", body),
    notionPageMeta: (body: NotionPageMetaBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-page-meta", body),
    notionDbCell: (body: NotionDbCellBody) => request<NotionDatabaseView>("POST", "/api/actions/notion-db-cell", body),
    notionCreateDatabase: (body: NotionCreateDatabaseBody) =>
      request<{ page: NotionPageView; databaseId: string }>("POST", "/api/actions/notion-create-database", body),
    notionDbSchema: (body: NotionDbSchemaBody) => request<NotionDatabaseView>("POST", "/api/actions/notion-db-schema", body),
    notionDuplicatePage: (body: NotionDuplicatePageBody) =>
      request<NotionArchivePageResult & { pageId: string }>("POST", "/api/actions/notion-duplicate-page", body),
    notionDbAddRow: (body: NotionDbAddRowBody) => request<NotionDatabaseView>("POST", "/api/actions/notion-db-add-row", body),
    notionDbDeleteRow: (body: NotionDbDeleteRowBody) => request<NotionDatabaseView>("POST", "/api/actions/notion-db-delete-row", body),
    notionMoveBlock: (body: NotionMoveBlockBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-move-block", body),
    notionDuplicateBlock: (body: NotionDuplicateBlockBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-duplicate-block", body),
    notionPatchTitle: (body: NotionPatchTitleBody) =>
      request<NotionPageMutationResult>("POST", "/api/actions/notion-patch-title", body),
    notionCreatePage: (body: NotionCreatePageBody) =>
      request<NotionCreatePageResult>("POST", "/api/actions/notion-create-page", body),
    notionMovePage: (body: NotionMovePageBody) =>
      request<NotionArchivePageResult>("POST", "/api/actions/notion-move-page", body),
    notionArchivePage: (body: NotionArchivePageBody) =>
      request<NotionArchivePageResult>("POST", "/api/actions/notion-archive-page", body),
    notionAssetUrl: (target: { blockId: string } | { coverOf: string }) =>
      request<NotionAssetUrl>(
        "GET",
        "blockId" in target
          ? `/api/notion/asset-url?block=${encodeURIComponent(target.blockId)}`
          : `/api/notion/asset-url?cover=${encodeURIComponent(target.coverOf)}`,
      ),
    referenceCandidates: (input?: {
      query?: string;
      kinds?: readonly ReferenceKind[];
      limit?: number;
    }) => {
      const qs = referenceCandidatesQuery(input);
      return request<ReferenceCandidatesResponse>(
        "GET",
        qs === "" ? "/api/references/candidates" : `/api/references/candidates?${qs}`,
      );
    },
    referenceContent: (input: {
      uri?: string;
      kind?: ReferenceKind;
      id?: string;
      query?: string;
      label?: string;
    }) => {
      const qs = referenceContentQuery(input);
      return request<ReferenceContentView>(
        "GET",
        qs === "" ? "/api/references/content" : `/api/references/content?${qs}`,
      );
    },
    materializeReference: (body: ReferenceMaterializeBody) =>
      request<ReferenceMaterializeResponse>("POST", "/api/references/materialize", body),
    proxyStatus: () => request<ProxyStatusResponse>("GET", "/api/proxy/status"),
    proxyOverview: () => request<ProxyOverviewResponse>("GET", "/api/proxy/overview"),
    proxySetMode: (mode: ProxyMode, options?: { stopExternalSfm?: boolean }) =>
      request<ProxyStatusResponse>("POST", "/api/proxy/mode", { mode, ...options }),
    proxyReload: () => request<ProxyStatusResponse>("POST", "/api/proxy/reload", {}),
    proxyImportLegacy: () => request<ProxyImportLegacyResult>("POST", "/api/proxy/import-legacy", {}),
    proxyInstallHelper: () => request<ProxyStatusResponse>("POST", "/api/proxy/helper/install", {}),
    proxyAddSubscription: (body: { url: string; name?: string }) =>
      request<ProxyOverviewResponse>("POST", "/api/proxy/subscriptions", body),
    proxyRemoveSubscription: (id: string) =>
      request<ProxyOverviewResponse>("DELETE", `/api/proxy/subscriptions/${encodeURIComponent(id)}`),
    proxySyncSubscriptions: () => request<ProxySyncResult>("POST", "/api/proxy/subscriptions/sync", {}),
    proxyAddManualLinks: (links: string) =>
      request<{ added: number; skippedUnsupported: number; overview: ProxyOverviewResponse }>(
        "POST",
        "/api/proxy/nodes/manual",
        { links },
      ),
    proxyRemoveManualNode: (tag: string) =>
      request<ProxyOverviewResponse>("DELETE", `/api/proxy/nodes/manual/${encodeURIComponent(tag)}`),
    proxyAddRule: (body: { kind: ProxyRuleKind; value: string; outbound: ProxyRuleOutbound; note?: string }) =>
      request<ProxyOverviewResponse>("POST", "/api/proxy/rules", body),
    proxyRemoveRule: (id: string) =>
      request<ProxyOverviewResponse>("DELETE", `/api/proxy/rules/${encodeURIComponent(id)}`),
    proxySelectNode: (group: string, name: string) =>
      request<ProxyOverviewResponse>("POST", "/api/proxy/select", { group, name }),
    proxyTestDelay: (name: string) => request<ProxyDelayResult>("POST", "/api/proxy/delay", { name }),
    proxyTestGroupDelay: (group: string) => request<ProxyGroupDelayResult>("POST", "/api/proxy/delay", { group }),
    proxyConnections: () => request<{ connections: ProxyConnectionView[] }>("GET", "/api/proxy/connections"),
    proxyCloseConnection: (id: string) =>
      request<{ ok: true }>("DELETE", `/api/proxy/connections/${encodeURIComponent(id)}`),
    proxyCloseAllConnections: () => request<{ ok: true }>("DELETE", "/api/proxy/connections"),
  };
}

function withDeviceId(path: string, deviceId: string | null | undefined): string {
  if (!deviceId) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}deviceId=${encodeURIComponent(deviceId)}`;
}

function queryString(query: TopicsQuery | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  if (query.zone !== undefined) params.set("zone", query.zone);
  if (query.status !== undefined) params.set("status", query.status);
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

function searchString(query: SearchRequest): string {
  const params = new URLSearchParams();
  params.set("q", query.query);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.from !== undefined) params.set("from", query.from);
  if (query.to !== undefined) params.set("to", query.to);
  for (const source of query.sources ?? []) params.append("sources", source);
  return `?${params.toString()}`;
}

function referenceCandidatesQuery(input?: {
  query?: string;
  kinds?: readonly ReferenceKind[];
  limit?: number;
}): string {
  if (!input) return "";
  const params = new URLSearchParams();
  if (input.query !== undefined && input.query !== "") params.set("q", input.query);
  if (input.kinds && input.kinds.length > 0) params.set("kinds", input.kinds.join(","));
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return params.toString();
}

function referenceContentQuery(input: {
  uri?: string;
  kind?: ReferenceKind;
  id?: string;
  query?: string;
  label?: string;
}): string {
  const params = new URLSearchParams();
  if (input.uri !== undefined) params.set("uri", input.uri);
  if (input.kind !== undefined) params.set("kind", input.kind);
  if (input.id !== undefined) params.set("id", input.id);
  if (input.query !== undefined) params.set("q", input.query);
  if (input.label !== undefined) params.set("label", input.label);
  return params.toString();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BrowserDaemonError(0, "INVALID_RESPONSE", "daemon 返回的不是 JSON");
  }
}

function mailQuery(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined) params.set(key, String(value));
  const query = params.toString();
  return query === "" ? "" : `?${query}`;
}

function asError(value: unknown): ApiErrorBody["error"] | null {
  if (value === null || typeof value !== "object" || !("error" in value)) return null;
  const error = value.error;
  if (error === null || typeof error !== "object") return null;
  const code = "code" in error && typeof error.code === "string" ? error.code : null;
  const message = "message" in error && typeof error.message === "string" ? error.message : null;
  if (code === null || message === null) return null;
  return { code, message };
}

function asDaemonEvent(value: unknown): DaemonEvent | null {
  if (value === null || typeof value !== "object") return null;
  const id = "id" in value ? value.id : undefined;
  const kind = "kind" in value ? value.kind : undefined;
  const at = "at" in value ? value.at : undefined;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 0) return null;
  if (typeof kind !== "string" || !Object.hasOwn(EVENT_KINDS, kind)) return null;
  if (typeof at !== "string" || at.length === 0) return null;
  return { id, kind: kind as DaemonEvent["kind"], at };
}

/** daemon 发的每种事件都要列上：漏了的会被丢掉，对应页面就不会实时刷新。daemon 新增种类时这里编译报错。 */
const EVENT_KINDS: Record<DaemonEvent["kind"], true> = {
  ready: true,
  topics: true,
  today: true,
  status: true,
  portrait: true,
  devices: true,
  notion: true,
  deck: true,
  mail: true,
};

async function readEvents(
  fetchImpl: typeof fetch,
  token: string,
  listener: (event: DaemonEvent) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await fetchImpl(`/api/events?token=${encodeURIComponent(token)}`, {
    credentials: "omit",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
    },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok || !response.body) {
    const text = await response.text();
    const parsed = text === "" ? null : safeParse(text);
    const errorBody = asError(parsed);
    throw new BrowserDaemonError(
      response.status,
      errorBody?.code ?? "HTTP_ERROR",
      errorBody?.message ?? (response.statusText || "实时更新失败"),
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = drainSse(buffer);
      buffer = parsed.rest;
      for (const frame of parsed.frames) {
        const event = asDaemonEvent(safeParse(frame.data));
        if (event) listener(event);
      }
    }
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function readMuseEvents(
  fetchImpl: typeof fetch,
  token: string,
  listener: (event: DeckMuseStreamEvent) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await fetchImpl("/api/deck/muse/stream", {
    credentials: "omit",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
    },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok || !response.body) {
    const text = await response.text();
    const parsed = text === "" ? null : safeParse(text);
    const errorBody = asError(parsed);
    throw new BrowserDaemonError(
      response.status,
      errorBody?.code ?? "HTTP_ERROR",
      errorBody?.message ?? (response.statusText || "Muse 实时连接失败"),
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = drainSse(buffer);
      buffer = parsed.rest;
      for (const frame of parsed.frames) {
        const value = safeParse(frame.data);
        if (
          value !== null &&
          typeof value === "object" &&
          "type" in value &&
          (value.type === "overview" || value.type === "session")
        ) {
          listener(value as DeckMuseStreamEvent);
        }
      }
    }
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function readRdEvents(
  fetchImpl: typeof fetch,
  token: string,
  listener: (event: DispatchRdStreamEvent) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await fetchImpl(`/api/dispatch/rd/events?token=${encodeURIComponent(token)}`, {
    credentials: "omit",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
    },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok || !response.body) {
    const text = await response.text();
    const parsed = text === "" ? null : safeParse(text);
    const errorBody = asError(parsed);
    throw new BrowserDaemonError(
      response.status,
      errorBody?.code ?? "HTTP_ERROR",
      errorBody?.message ?? (response.statusText || "桌面协同实时通道失败"),
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = drainSse(buffer);
      buffer = parsed.rest;
      for (const frame of parsed.frames) {
        const value = safeParse(frame.data);
        if (
          value !== null &&
          typeof value === "object" &&
          "from" in value &&
          typeof value.from === "string" &&
          "kind" in value &&
          (value.kind === "rd.ice" || value.kind === "rd.state") &&
          "data" in value &&
          value.data !== null &&
          typeof value.data === "object"
        ) {
          listener(value as DispatchRdStreamEvent);
        }
      }
    }
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
