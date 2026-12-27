import type { DeviceRecord, Roles, SharedConfig } from "@you-brain/protocol";

import type { AcpgwService } from "../acpgw/service.js";
import type { QuotaView } from "../quota/types.js";
import type { EventSink } from "./types.js";
import type { MailService } from "../mail/service.js";
import type { MeetingImportHttpPort, TaskHttpPort } from "../tasks/types.js";
import type { UiPrefs, UiPrefsPatch } from "../ui-prefs/store.js";
import type { TerminalConnection, TerminalSize, TerminalOpenOptions, Tty7TerminalEvents } from "../deck/tty7-terminal.js";
import type {
  CodingProposalView,
  PortraitCorrectionView,
  PortraitProbeActionBody,
  PortraitProbeActionResult,
  PortraitProbeView,
  PortraitEvalView,
  PortraitProposalActionBody,
  PortraitProposalActionResult,
  PortraitResponse,
  PortraitSaveBody,
  PortraitSaveResult,
  PortraitSnapshot,
  ReminderView,
  ReminderDetailResponse,
  RemindersResponse,
  SearchHit,
  SearchRequest,
  SearchResponse,
  SessionContentView,
  StatusResponse,
  LlmModelsView,
  ConsolidateActionResult,
  SyncActionResult,
  MorningDigestRegenerateResult,
  TodayResponse,
  TodoView,
  TopicDetail,
  TopicsQuery,
  TopicsResponse,
  UploadActionInput,
  UploadActionResult,
  LlmKeyPutBody,
  LlmTestBody,
  LlmTestResult,
  GoogleLoginResult,
  GoogleLogoutResult,
  NotionArchivePageBody,
  NotionMovePageBody,
  NotionArchivePageResult,
  NotionAsset,
  NotionCreatePageBody,
  NotionCreatePageResult,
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
  DeckBridgeAppsResponse,
  DeckBridgeRepliesBody,
  DeckBridgeRepliesResponse,
  DeckBridgeSendBody,
  DeckBridgeSendResponse,
  DeckGrokBotAgentsResponse,
  DeckGrokBotDispatchBody,
  DeckGrokBotFollowupBody,
  DeckGrokBotTaskResponse,
  DeckGrokBotTasksResponse,
  DeckDshLoginBody,
  DeckDeviceBrowserBody,
  DeckPhoneFileResponse,
  DeckDeviceBrowserResponse,
  DeckDshLoginResponse,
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
  DeckTelegramActionBody,
  DeckTelegramEnrollInviteResponse,
  DeckTelegramStatusResponse,
  DeckTty7RenameBody,
  DeckTty7ViewingBody,
  DeckTty7ScreenResponse,
  DeckTty7PasteImageResponse,
  DeckTty7SendBody,
  DeckTty7SessionsResponse,
  DeckTty7StartBody,
  DeckTty7StartResponse,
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
  TopicReorganizeApplyBody,
  TopicReorganizeResult,
  TopicReorganizeStatus,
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
} from "./types.js";

export type MailHttpPort = Pick<
  MailService,
  | "overview"
  | "addAccount"
  | "updateAccount"
  | "removeAccount"
  | "sync"
  | "older"
  | "messages"
  | "message"
  | "search"
  | "setFlags"
  | "markAllRead"
  | "saveAttachment"
  | "notices"
  | "dismissNotice"
  | "send"
  | "saveDraft"
  | "draft"
  | "contacts"
  | "unsent"
  | "setUnsent"
>;

export interface UnifiedModelsHttpPort {
  view(): Promise<import("../llm/registry-types.js").UnifiedModelsView>;
  addProvider(body: import("../llm/registry-types.js").AddProviderBody): Promise<import("../llm/registry-types.js").UnifiedModelsView>;
  updateProvider(
    id: string,
    body: import("../llm/registry-types.js").UpdateProviderBody,
  ): Promise<import("../llm/registry-types.js").UnifiedModelsView>;
  deleteProvider(id: string): Promise<import("../llm/registry-types.js").UnifiedModelsView>;
  refreshProvider(id: string): Promise<import("../llm/registry-types.js").UnifiedModelsView>;
  testProvider(id: string, model?: string): Promise<{ ok: boolean; message: string }>;
  updateRoles(body: import("../llm/registry-types.js").UpdateRolesBody): Promise<import("../llm/registry-types.js").UnifiedModelsView>;
}

/** Read and write ports for the local API. The daemon supplies the implementations. */
export interface HttpDeps {
  missions?: import("../harness/types.js").MissionHttpPort;
  models?: UnifiedModelsHttpPort;
  tasks?: TaskHttpPort;
  meetingImport?: MeetingImportHttpPort;
  today(): Promise<TodayResponse>;
  topics(query: TopicsQuery): Promise<TopicsResponse>;
  topic(id: string): Promise<TopicDetail | null>;
  todo(todoId: string): Promise<TodoView | null>;
  portrait(variant: string): Promise<PortraitResponse | null>;
  /** Write one layer the user edited back to Drive; other devices pick it up on their next sync. */
  savePortrait?(body: PortraitSaveBody): Promise<PortraitSaveResult>;
  portraitSnapshots(): Promise<PortraitSnapshot[]>;
  portraitCorrections(variant?: string): Promise<PortraitCorrectionView[]>;
  portraitProposals?(): Promise<CodingProposalView[]>;
  reviewPortraitProposal?(body: PortraitProposalActionBody): Promise<PortraitProposalActionResult>;
  portraitProbes?(): Promise<PortraitProbeView[]>;
  reviewPortraitProbe?(body: PortraitProbeActionBody): Promise<PortraitProbeActionResult>;
  /** acpgw 阶段设置；没有接入时 `/api/acpgw` 返回 503。 */
  acpgw?: AcpgwService;
  /** 上一次保真评测的明细；还没有或 Drive 未就绪时为 null。 */
  portraitEval?(): Promise<PortraitEvalView | null>;
  /** 记下人格题的修正建议已采纳成哪条修正，返回更新后的明细。 */
  markPortraitEvalAdopted?(id: string, correctionId: string): Promise<PortraitEvalView | null>;
  /** 把一道正式题移出题库，返回更新后的明细；题不在题库里时抛 404。 */
  dropPortraitEvalProbe?(id: string): Promise<PortraitEvalView | null>;
  search(query: SearchRequest): Promise<SearchResponse>;
  recentSessions?(query: SearchRequest): Promise<SearchHit[]>;
  /** Load the vector cache and the query model ahead of a likely search. Returns at once. */
  searchWarm?(): void;
  /** 会话原文（Drive inbox，markdown）；Drive 未就绪时缺省。conversationId 与 sessionKey 任给一个。指挥台 @ 引用展开用。 */
  memorySleep?(mode?: import("../memory/sleep.js").SleepMode): import("../memory/sleep.js").SleepStatus;
  memoryVectors?(texts: string[]): Promise<number[][] | null>;
  memoryModel?(): import("../llm/types.js").LlmBackend | null;
  memoryItems?(): import("./types.js").MemoryView[];
  sessionContent?(input: { source: string; conversationId?: string; sessionKey?: string }): Promise<SessionContentView>;
  /** 供应商的可用模型（现在只有 magpie）；网关不可达时缺省或抛错，设置页退回手动填写。 */
  llmModels?(input: { provider: string; baseUrl?: string }): Promise<LlmModelsView>;
  devices(): Promise<DeviceRecord[]>;
  /** Optional so older test doubles keep compiling. The daemon supplies it when Drive is open. */
  registerVirtualDevice?(record: DeviceRecord): Promise<DeviceRecord>;
  removeVirtualDevice?(deviceId: string): Promise<void>;
  readRoles(): Promise<Roles>;
  writeRoles(roles: Roles): Promise<void>;
  readConfig(): Promise<SharedConfig>;
  writeConfig(config: SharedConfig): Promise<void>;
  status(): Promise<StatusResponse>;
  /** Last good read of the subscriptions' allowances; optional so older test doubles keep compiling. */
  quota?(): QuotaView;
  reminders(all: boolean): Promise<RemindersResponse>;
  reminder(id: string): Promise<ReminderView | null>;
  /** 提醒被截短的原文(目前只有晨间摘要);没有更多内容为 null。 */
  reminderDetail?(id: string): Promise<ReminderDetailResponse>;
  /** 弹框提醒的回复:关闭提醒并记下这句话(只存本机)。可选,旧测试替身可不实现。 */
  reminderReply?(reminderId: string, text: string): Promise<ReminderView>;
  /** Record keyboard, pointer, or other local activity. `at` is already bounded. */
  reportActivity(at: string): Promise<{ at: string }>;
  now(): Date;
  sync(): Promise<SyncActionResult>;
  /** 可选,旧测试替身可不实现。daemon 总会提供。 */
  regenerateMorningDigest?(): Promise<MorningDigestRegenerateResult>;
  upload(input: UploadActionInput): Promise<UploadActionResult>;
  /** Optional so older test doubles keep compiling. The daemon always supplies it. */
  consolidate?(input: { force?: boolean }): Promise<ConsolidateActionResult>;
  /** Optional so older test doubles keep compiling. The daemon always supplies all three. */
  planTopicReorganization?(input: { refresh?: boolean }): TopicReorganizeStatus;
  topicReorganizeStatus?(): TopicReorganizeStatus;
  applyTopicReorganization?(body: TopicReorganizeApplyBody): Promise<TopicReorganizeResult>;
  /** Optional so older test doubles keep compiling. The daemon always supplies it. */
  writeLlmKey?(body: LlmKeyPutBody): Promise<void>;
  /** Optional so older test doubles keep compiling. The daemon always supplies it. */
  testLlm?(body: LlmTestBody): Promise<LlmTestResult>;
  /** Optional so older test doubles keep compiling. The daemon always supplies it. */
  googleLogin?(): Promise<GoogleLoginResult>;
  /** Optional so older test doubles keep compiling. The daemon always supplies both. */
  googleLogout?(): Promise<GoogleLogoutResult>;
  googleSwitch?(): Promise<GoogleLogoutResult>;
  /** 自带 OAuth 凭据（每人自己的 Google Cloud 项目）。 */
  readOAuthClient?(): Promise<OAuthClientPublic>;
  writeOAuthClient?(body: OAuthClientPutBody): Promise<OAuthClientPublic>;
  /** 知识库（Notion，只读）。The daemon always supplies these. */
  notionStatus?(): Promise<NotionStatusView>;
  notionTest?(): Promise<NotionTestResult>;
  writeNotionKey?(body: NotionKeyPutBody): Promise<void>;
  searchSettings?(): Promise<SearchSettings>;
  writeSearchKey?(body: SearchKeyPutBody): Promise<void>;
  writeSearchActive?(body: SearchActivePutBody): Promise<void>;
  notionSync?(): Promise<NotionSyncResult>;
  notionTree?(): Promise<NotionTreeView>;
  notionPage?(pageId: string): Promise<NotionPageView | null>;
  notionSearch?(query: string, limit?: number): Promise<NotionSearchView>;
  notionRecent?(limit?: number): Promise<Array<{ pageId: string; title: string; lastEditedTime: string }>>;
  notionUsers?(): Promise<Array<{ id: string; name: string }>>;
  notionDatabase?(databaseId: string): Promise<NotionDatabaseView | null>;
  /** 本地输出根目录（~/.you-brain），供物化引用文件写盘。 */
  outputDir?: string;
  notionAsset?(blockId: string): Promise<NotionAsset | null>;
  /** 附件块或页面封面当前可用的链接;过期的签名链接会先向 Notion 取新的。 */
  notionAssetUrl?(target: { blockId: string } | { coverOf: string }): Promise<string | null>;
  notionUpdateBlock?(body: NotionUpdateBlockBody): Promise<NotionPageMutationResult>;
  notionAppendBlock?(body: NotionAppendBlockBody): Promise<NotionPageMutationResult>;
  notionDeleteBlock?(body: NotionDeleteBlockBody): Promise<NotionPageMutationResult>;
  notionTableEdit?(body: NotionTableEditBody): Promise<NotionPageMutationResult>;
  notionRelocateBlocks?(body: NotionRelocateBlocksBody): Promise<NotionBlocksCreatedResult>;
  notionPatchBlock?(body: NotionPatchBlockBody): Promise<NotionPageMutationResult>;
  notionCreateBlocks?(body: NotionCreateBlocksBody): Promise<NotionBlocksCreatedResult>;
  notionRestoreBlocks?(body: NotionRestoreBlocksBody): Promise<NotionBlocksCreatedResult>;
  notionUploadFile?(body: NotionUploadFileBody): Promise<{ uploadId: string }>;
  notionPageMeta?(body: NotionPageMetaBody): Promise<NotionPageMutationResult>;
  notionDbCell?(body: NotionDbCellBody): Promise<NotionDatabaseView>;
  notionCreateDatabase?(body: NotionCreateDatabaseBody): Promise<{ page: NotionPageView; databaseId: string }>;
  notionDbSchema?(body: NotionDbSchemaBody): Promise<NotionDatabaseView>;
  notionDuplicatePage?(body: NotionDuplicatePageBody): Promise<NotionArchivePageResult & { pageId: string }>;
  notionDbAddRow?(body: NotionDbAddRowBody): Promise<NotionDatabaseView>;
  notionDbDeleteRow?(body: NotionDbDeleteRowBody): Promise<NotionDatabaseView>;
  notionMoveBlock?(body: NotionMoveBlockBody): Promise<NotionPageMutationResult>;
  notionDuplicateBlock?(body: NotionDuplicateBlockBody): Promise<NotionPageMutationResult>;
  notionPatchTitle?(body: NotionPatchTitleBody): Promise<NotionPageMutationResult>;
  notionCreatePage?(body: NotionCreatePageBody): Promise<NotionCreatePageResult>;
  notionArchivePage?(body: NotionArchivePageBody): Promise<NotionArchivePageResult>;
  notionMovePage?(body: NotionMovePageBody): Promise<NotionArchivePageResult>;
  /** 邮箱助手（只读收信）。The daemon always supplies it. */
  mail?: MailHttpPort;
  /** 指挥台（deck）。The daemon always supplies it. */
  deck?: DeckHttpPort;
  /** 跨设备派活（dispatch）。真实 daemon 在 dataDir 就绪后装配。 */
  dispatch?: DispatchHttpPort;
  /** 内置代理引擎（sing-box / TUN / 订阅 / 分流规则）。 */
  proxy?: ProxyHttpPort;
  /** 界面偏好（只认键和值）。页面来自随机端口，偏好存在 daemon 这边才能跨重启保留。 */
  uiPrefs: {
    read(): Promise<UiPrefs>;
    patch(input: UiPrefsPatch): Promise<UiPrefs>;
  };
  events: EventSink;
}

/** 指挥台的 HTTP 端口。实现是 daemon 里的 DeckService。 */
export interface DeckHttpPort {
  /** 启动（若未运行）并返回嵌入页面用的 DSH Web 状态。 */
  dshWeb(retry?: boolean): Promise<DeckDshWebResponse>;
  /** T3 iframe 该加载的转发地址（注入多巴胺底色与 @ 引用）；不支持或起不来时为 null。 */
  t3Frame?(upstream: string): string | null;
  /** 另一台设备的 T3 转发地址（经设备间隧道）；失败时抛带原因的错误。 */
  t3DeviceFrame?(deviceId: string): Promise<string>;
  /** 设备浏览器：本机拉起走那台设备网络的 Chrome；失败时抛带原因的错误。 */
  deviceBrowser?(body: DeckDeviceBrowserBody): Promise<DeckDeviceBrowserResponse>;
  deviceInfo?(deviceId: string, resource: "thumbnail" | "services"): Promise<Response>;
  /** 把本机一个文件发到手机；失败时抛带原因的错误。 */
  sendPhoneFile?(deviceId: string, path: string): Promise<DeckPhoneFileResponse>;
  phoneFile?(id: string): Promise<DeckPhoneFileResponse | null>;
  /** 只保留这些上游的 T3 转发，其余停掉（指挥台删除端点后回收）。 */
  t3Retain?(keep: string[]): void;
  dshLogin(): Promise<DeckDshLoginResponse>;
  dshLoginAction(body: DeckDshLoginBody): Promise<DeckDshLoginResponse>;
  /** GUI App 桥：给 DSH 的 u-brain-bridge 插件用。 */
  bridgeApps(): Promise<DeckBridgeAppsResponse>;
  bridgeSend(body: DeckBridgeSendBody): Promise<DeckBridgeSendResponse>;
  bridgeReplies(body: DeckBridgeRepliesBody): Promise<DeckBridgeRepliesResponse>;
  /** Grok Bot 专岗任务管理与异步回复回收（MCP / 置顶弹框 / 跨设备共用）。可选，旧测试替身可不提供。 */
  grokBotAgents?(): Promise<DeckGrokBotAgentsResponse>;
  grokBotDispatch?(body: DeckGrokBotDispatchBody): Promise<DeckGrokBotTaskResponse>;
  grokBotTasks?(limit?: number): Promise<DeckGrokBotTasksResponse>;
  grokBotTask?(id: string, refresh?: boolean): Promise<DeckGrokBotTaskResponse | null>;
  grokBotFollowup?(id: string, body: DeckGrokBotFollowupBody): Promise<DeckGrokBotTaskResponse>;
  grokBotOpen?(): Promise<{ ok: true }>;
  /** tty7 会话桥：列会话、看屏幕、发指令、新开会话；粘贴图片落盘换路径。传 deviceId 时经加密隧道操作对端设备。 */
  conversation?(body: import("../deck/conversation.js").ConversationRequest, deviceId?: string): Promise<import("../deck/conversation.js").ConversationResult>;
  tty7Sessions(deviceId?: string): Promise<DeckTty7SessionsResponse>;
  tty7Delete(pane: number, deviceId?: string): Promise<{ ok: true }>;
  tty7Rename(body: DeckTty7RenameBody, deviceId?: string): Promise<{ ok: true }>;
  /** 网页上报正在整屏看的会话，这个会话的完成/等待提醒会被跳过。 */
  tty7Viewing(body: DeckTty7ViewingBody, deviceId?: string): Promise<{ ok: true }>;
  /** 终端会话提醒（工作中 → 等你回复/已完成）。 */
  notices(): Promise<DeckNoticesResponse>;
  noticeDismiss?(body: DeckNoticeDismissBody): Promise<{ ok: true }>;
  tty7Screen(pane: number, lines?: number, deviceId?: string): Promise<DeckTty7ScreenResponse>;
  tty7Send(body: DeckTty7SendBody, deviceId?: string): Promise<{ ok: true }>;
  tty7Start(body: DeckTty7StartBody, deviceId?: string): Promise<DeckTty7StartResponse>;
  tty7PasteImage(data: Uint8Array, contentType: string, deviceId?: string): Promise<DeckTty7PasteImageResponse>;
  tty7Terminal?(pane: number, size: TerminalSize, events: Tty7TerminalEvents, deviceId?: string, options?: TerminalOpenOptions): TerminalConnection;
  /** Muse SDK 会话桥：可选，旧测试替身可不提供。 */
  museOverview?(): Promise<DeckMuseOverviewResponse>;
  museSession?(id?: string): Promise<DeckMuseSessionResponse | null>;
  museAction?(body: DeckMuseActionBody): Promise<DeckMuseActionResponse>;
  museSend?(body: DeckMuseSendBody): Promise<DeckMuseSendResponse>;
  museSubscribe?(listener: (event: DeckMuseStreamEvent) => void): () => void;
  /** Telegram 桥：推送「等你回复」、回复提醒即输入。可选，旧测试替身可不提供。 */
  telegramStatus?(): Promise<DeckTelegramStatusResponse>;
  telegramAction?(body: DeckTelegramActionBody): Promise<DeckTelegramStatusResponse>;
  /** 一次性设备入网邀请码 + 配对链接，给手机端扫码/粘贴入网。 */
  telegramEnrollInvite?(): Promise<DeckTelegramEnrollInviteResponse>;
}

/** 跨设备派活的 HTTP 端口。实现由 daemon 装配 DispatchHub 与 DispatchExecutor。 */
export interface DispatchHttpPort {
  devices(): Promise<DispatchDevicesResponse>;
  startThread(body: DispatchStartThreadBody): Promise<DispatchStartThreadResponse>;
  followup(dispatchId: string, body: DispatchFollowupBody): Promise<DispatchFollowupResponse>;
  outbox(): Promise<DispatchOutboxResponse>;
  getOutbox(dispatchId: string, options?: { refresh?: boolean }): Promise<DispatchOutboxItemResponse | null>;
  send(body: DispatchSendBody): Promise<DispatchSendResponse>;
  policy(): Promise<DispatchPolicyResponse>;
  updatePolicy(body: DispatchPolicyPutBody): Promise<DispatchPolicyResponse>;
  trustDevice?(body: DispatchTrustDeviceBody): Promise<DispatchPolicyResponse>;
  renameDevice?(body: DispatchRenameDeviceBody): Promise<DispatchDevicesResponse>;
  turn?(): Promise<DispatchTurnResponse>;
  subscribeRdEvents?(listener: (event: DispatchRdStreamEvent) => void): () => void;
}

/** 内置代理（sing-box）的 HTTP 端口。 */
export interface ProxyHttpPort {
  status(): Promise<ProxyStatusResponse>;
  overview(): Promise<ProxyOverviewResponse>;
  setMode(mode: ProxyMode, options?: { stopExternalSfm?: boolean }): Promise<ProxyStatusResponse>;
  reload(): Promise<ProxyStatusResponse>;
  importLegacy(): Promise<ProxyImportLegacyResult>;
  installHelper(): Promise<ProxyStatusResponse>;
  addSubscription(input: { url: string; name?: string | undefined }): Promise<ProxyOverviewResponse>;
  removeSubscription(id: string): Promise<ProxyOverviewResponse>;
  syncSubscriptions(): Promise<ProxySyncResult>;
  addManualLinks(linksText: string): Promise<{ added: number; skippedUnsupported: number; overview: ProxyOverviewResponse }>;
  removeManualNode(tag: string): Promise<ProxyOverviewResponse>;
  addRule(input: { kind: ProxyRuleKind; value: string; outbound: ProxyRuleOutbound; note?: string | undefined }): Promise<ProxyOverviewResponse>;
  removeRule(id: string): Promise<ProxyOverviewResponse>;
  selectNode(group: string, name: string): Promise<ProxyOverviewResponse>;
  testDelay(name: string): Promise<ProxyDelayResult>;
  testGroupDelay(group: string): Promise<ProxyGroupDelayResult>;
  connections(): Promise<ProxyConnectionView[]>;
  closeConnection(id: string): Promise<void>;
  closeAllConnections(): Promise<void>;
}
