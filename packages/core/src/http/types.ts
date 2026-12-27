import { SEARCH_PROVIDERS } from "../auth/search-secrets.js";
import { DSH_LOGIN_PROVIDER_IDS } from "../deck/dsh/login.js";
import {
  DeviceCapabilitySchema,
  IsoTimestampSchema,
  LaunchModeSchema,
  LlmProviderSchema,
  MemoryKindSchema,
  MemoryScopeSchema,
  ReminderActionSchema,
  SessionKeySchema,
  TodoStatusSchema,
  TopicStatusSchema,
  type DeviceRecord,
  type EventActor,
  type EventOf,
  type EventType,
  type HelloDispatch,
  type TodoStatus,
  type TopicStatus,
} from "@you-brain/protocol";

import { SessionSourceSchema } from "../domain/session.js";
import type { NotionBlockModel } from "../notion/model.js";

export type { NotionBlockModel, NotionSegment } from "../notion/model.js";
export type {
  AcpAuthMethodOption,
  AcpPresetId,
  AddProviderBody,
  ApiFormat,
  ApiPresetId,
  ModelProfileKind,
  ModelRef,
  ModelRoles,
  TestProviderBody,
  ToolThinkingLevel,
  UnifiedAcpPreset,
  UnifiedApiPreset,
  UnifiedModelsView,
  UnifiedProviderEntry,
  UnifiedProviderView,
  UpdateProviderBody,
  UpdateRolesBody,
} from "../llm/registry-types.js";

export const NotionSegmentSchema = z.object({
  text: z.string(),
  href: z.string().nullable(),
  bold: z.boolean(),
  italic: z.boolean(),
  strikethrough: z.boolean(),
  underline: z.boolean(),
  code: z.boolean(),
  color: z.string(),
  mention: z.record(z.string(), z.unknown()).optional(),
  equation: z.string().max(2_000).optional(),
});
import { z } from "zod";

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}

export interface ConclusionView {
  conclusionId: string;
  topicId: string;
  sessionKey: string;
  text: string;
  ts: string;
}

export interface TodoView {
  todoId: string;
  topicId: string;
  sessionKey: string;
  text: string;
  status: TodoStatus;
  statusBy: EventActor;
  confidence: number;
  ts: string;
  userLocked: boolean;
}

export interface TodaySession {
  sessionKey: string;
  source: string;
  device: string;
  fileId: string | null;
  title: string;
  summary: string;
  startedAt: string | null;
  updatedAt: string | null;
  msgCount: number;
  refinedUpTo: number;
  topicId: string | null;
  topicName: string | null;
  conclusions: ConclusionView[];
  todos: TodoView[];
}

export interface TodayResponse {
  date: string;
  timeZone: string;
  sessions: TodaySession[];
}

export interface TopicListItem {
  topicId: string;
  name: string;
  aliases: string[];
  status: TopicStatus;
  statusBy: EventActor;
  summary: string;
  nextStep: string;
  lastActive: string | null;
  zone: "active" | "history";
  createdTs: string | null;
  lastUserOpAt: string | null;
  userLocked: boolean;
  openTodoCount: number;
  sessionCount?: number;
}

export interface TopicsQuery {
  zone?: "active" | "history";
  status?: TopicStatus;
}

export interface TopicsResponse {
  topics: TopicListItem[];
}

export interface TopicSessionLink {
  sessionKey: string;
  source: string;
  device: string;
  fileId: string | null;
  title: string;
  summary: string;
  updatedAt: string | null;
}

export interface TopicDetail {
  topicId: string;
  name: string;
  aliases: string[];
  status: TopicStatus;
  statusBy: EventActor;
  summary: string;
  nextStep: string;
  lastActive: string | null;
  zone: "active" | "history";
  mergedInto: string | null;
  createdTs: string | null;
  lastUserOpAt: string | null;
  userLocked: boolean;
  conclusions: ConclusionView[];
  todos: TodoView[];
  sessions: TopicSessionLink[];
  /**
   * The topic page, when one was built on this device (wiki/topics): the whole Markdown
   * file, the day it was built and the conclusion ids it found replaced by later ones.
   */
  page?: { markdown: string; day: string; superseded: string[] };
}

export type UserEvent =
  | { type: "topic.renamed"; data: EventOf<"topic.renamed">["data"] }
  | { type: "topic.status_changed"; data: EventOf<"topic.status_changed">["data"] }
  | { type: "topic.merged"; data: EventOf<"topic.merged">["data"] }
  | { type: "topic.unassigned"; data: EventOf<"topic.unassigned">["data"] }
  | { type: "topic.assigned"; data: EventOf<"topic.assigned">["data"] }
  | { type: "topic.created"; data: EventOf<"topic.created">["data"] }
  | { type: "todo.status_changed"; data: EventOf<"todo.status_changed">["data"] }
  | { type: "conclusion.added"; data: EventOf<"conclusion.added">["data"] }
  | { type: "reminder.action"; data: EventOf<"reminder.action">["data"] }
  | { type: "portrait.correction"; data: EventOf<"portrait.correction">["data"] }
  | { type: "memory.added"; data: EventOf<"memory.added">["data"] }
  | { type: "memory.superseded"; data: EventOf<"memory.superseded">["data"] }
  | { type: "memory.edited"; data: EventOf<"memory.edited">["data"] }
  | { type: "memory.retired"; data: EventOf<"memory.retired">["data"] }
  | { type: "memory.pinned"; data: EventOf<"memory.pinned">["data"] };

export interface ActionResponse {
  ok: true;
  events: UserEvent[];
}

export interface TopicMutationResponse extends ActionResponse {
  topicId: string;
}

const AliasesSchema = z.array(z.string().min(1));

export const RenameTopicBodySchema = z.object({
  op: z.literal("rename"),
  name: z.string().min(1),
  aliases: AliasesSchema.optional(),
});

export const StatusTopicBodySchema = z.object({
  op: z.literal("status"),
  status: TopicStatusSchema,
});

export const MergeTopicBodySchema = z.object({
  op: z.literal("merge"),
  intoTopicId: z.string().min(1),
});

export const SplitTopicBodySchema = z.object({
  op: z.literal("split"),
  sessionKey: SessionKeySchema,
  target: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("assign"),
      topicId: z.string().min(1),
    }),
    z.object({
      action: z.literal("create"),
      name: z.string().min(1),
      aliases: AliasesSchema.optional(),
    }),
  ]),
});

export const TopicMutationBodySchema = z.discriminatedUnion("op", [
  RenameTopicBodySchema,
  StatusTopicBodySchema,
  MergeTopicBodySchema,
  SplitTopicBodySchema,
]);

export type TopicMutationBody = z.infer<typeof TopicMutationBodySchema>;

export const TopicReorganizePlanBodySchema = z.object({
  /** Discard the plan the daemon is holding and make a new one. */
  refresh: z.boolean().optional(),
});

export const TopicReorganizeApplyBodySchema = z.object({
  groups: z.array(
    z.object({
      intoTopicId: z.string().min(1),
      fromTopicIds: z.array(z.string().min(1)).min(1),
      name: z.string(),
      archive: z.boolean(),
    }),
  ),
});

export type TopicReorganizeApplyBody = z.infer<typeof TopicReorganizeApplyBodySchema>;

export interface TopicReorganizeMember {
  topicId: string;
  name: string;
  sessionCount: number;
}

export interface TopicReorganizeGroup {
  name: string;
  reason: string;
  intoTopicId: string;
  /** The survivor comes first. */
  members: TopicReorganizeMember[];
  archive: boolean;
}

export interface TopicReorganizePlan {
  topicCount: number;
  reviewedCount: number;
  topicCountAfter: number;
  groups: TopicReorganizeGroup[];
}

/** What the daemon knows about the plan. `queued` is waiting behind other model calls. */
export type TopicReorganizeStatus =
  | { state: "idle" }
  | { state: "queued" | "running"; startedAt: string }
  | { state: "ready"; plan: TopicReorganizePlan }
  | { state: "failed"; message: string };

export interface TopicReorganizeResult {
  merged: number;
}

export const TodoActionBodySchema = z.object({
  todoId: z.string().min(1),
  status: TodoStatusSchema,
});

export type TodoActionBody = z.infer<typeof TodoActionBodySchema>;

export const ConclusionActionBodySchema = z.object({
  topicId: z.string().min(1),
  text: z.string().min(1),
  sessionKey: SessionKeySchema,
});

export type ConclusionActionBody = z.infer<typeof ConclusionActionBodySchema>;

/** 会话中写入一条记忆（docs/记忆系统设计.md 4.3）。 */
export const MemoryRememberBodySchema = z.object({
  text: z.string().trim().min(1).max(1_000),
  kind: MemoryKindSchema.default("fact"),
  scope: MemoryScopeSchema.default({ type: "global" }),
  /** 出处会话与其中的原话；都给才记为证据。 */
  sessionKey: SessionKeySchema.optional(),
  quote: z.string().trim().min(1).max(500).optional(),
  /** 本人明说「记住 / 以后都」时为 true，记为高置信；否则低置信，等做梦核实。 */
  explicit: z.boolean().default(false),
  origin: z.enum(["agent", "user"]).default("agent"),
});

export type MemoryRememberBody = z.infer<typeof MemoryRememberBodySchema>;

const MemoryIdBodySchema = z.string().min(1);

export const MemoryActionBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit"), memoryId: MemoryIdBodySchema, text: z.string().trim().min(1).max(1_000) }),
  z.object({ action: z.literal("retire"), memoryId: MemoryIdBodySchema, reason: z.string().trim().max(300).default("") }),
  z.object({ action: z.literal("pin"), memoryId: MemoryIdBodySchema }),
  z.object({ action: z.literal("unpin"), memoryId: MemoryIdBodySchema }),
  z.object({
    action: z.literal("supersede"),
    memoryId: MemoryIdBodySchema,
    by: MemoryIdBodySchema,
    reason: z.string().trim().max(300).optional(),
  }),
]);

export type MemoryActionBody = z.infer<typeof MemoryActionBodySchema>;

export interface MemoryGateView {
  open: boolean;
  /** 还没升级的活跃设备。 */
  waitingFor: string[];
  message: string;
}

export interface MemoryWriteResponse extends ActionResponse {
  memoryId: string;
}

export const ReminderActionBodySchema = z.object({
  reminderId: z.string().min(1),
  action: ReminderActionSchema,
  until: IsoTimestampSchema.optional(),
});

export type ReminderActionBody = z.infer<typeof ReminderActionBodySchema>;

export const ReminderReplyBodySchema = z.object({
  reminderId: z.string().min(1),
  text: z.string().min(1).max(500),
});

export type ReminderReplyBody = z.infer<typeof ReminderReplyBodySchema>;

export const ActivityBodySchema = z.object({
  at: IsoTimestampSchema.optional(),
});

export type ActivityBody = z.infer<typeof ActivityBodySchema>;

export interface PortraitResponse {
  variant: string;
  content: string;
  path: string;
  updatedAt: string | null;
}

/** 手动保存一层分身：`base` 是编辑器载入时的全文，用来发现期间别处的更新。 */
export const PortraitSaveBodySchema = z
  .object({
    variant: z.string().min(1),
    content: z.string().max(512 * 1024),
    base: z.string().max(512 * 1024),
  })
  .strict();

export type PortraitSaveBody = z.infer<typeof PortraitSaveBodySchema>;

export interface PortraitSaveResult {
  ok: true;
  /** Null when nothing changed and no file was written. */
  version: string | null;
  portrait: PortraitResponse;
}

export interface PortraitSnapshot {
  name: string;
  path: string;
  updatedAt: string | null;
}

export interface PortraitSnapshotsResponse {
  snapshots: PortraitSnapshot[];
}

export interface PortraitCorrectionView {
  correctionId: string;
  variant: string;
  section: string;
  text: string;
  createdAt: string;
  status: "pending" | "applied";
  snapshot?: string;
}

export interface PortraitCorrectionsResponse {
  corrections: PortraitCorrectionView[];
}

export const PortraitCorrectionBodySchema = z.object({
  variant: z.string().optional(),
  section: z.string(),
  text: z.string(),
});

export type PortraitCorrectionBody = z.infer<typeof PortraitCorrectionBodySchema>;

export interface PortraitCorrectionResult {
  ok: true;
  correction: PortraitCorrectionView;
}

export interface CodingProposalView {
  id: string;
  day: string;
  section: string;
  /** `remove`: the baseline check found the assistant follows this rule without being told. */
  action: "add" | "replace" | "remove";
  targetLine?: string;
  proposedLine: string;
  reason: string;
}

export interface PortraitProposalsResponse {
  proposals: CodingProposalView[];
}

export const PortraitProposalActionBodySchema = z
  .object({
    id: z.string().min(1),
    action: z.enum(["approve", "reject"]),
    editedLine: z.string().max(400).optional(),
  })
  .strict();

export type PortraitProposalActionBody = z.infer<typeof PortraitProposalActionBodySchema>;

export interface PortraitProposalActionResult {
  ok: true;
  proposals: CodingProposalView[];
  version: string | null;
}

export interface PortraitProbeView {
  id: string;
  layer: "persona" | "coding";
  situation: string;
  expect: string;
  day?: string;
}

export interface PortraitProbesResponse {
  probes: PortraitProbeView[];
}

/** `id` 审一道；`ids` 一次审多道（例如全部丢弃），只处理请求时还在待审里的题。 */
export const PortraitProbeActionBodySchema = z
  .object({
    id: z.string().min(1).optional(),
    ids: z.array(z.string().min(1)).min(1).max(500).optional(),
    action: z.enum(["keep", "drop"]),
  })
  .strict()
  .refine((body) => (body.id === undefined) !== (body.ids === undefined), {
    message: "id 和 ids 必须且只能给一个",
  });

export type PortraitProbeActionBody = z.infer<typeof PortraitProbeActionBodySchema>;

export interface PortraitProbeActionResult {
  ok: true;
  probes: PortraitProbeView[];
  scoredTotal: number;
}

export interface PortraitEvalScoresView {
  total: number;
  twin: number;
  blank: number;
  generic: number;
}

/** 针对一道答错的题起草的修正；编码题已转成提案时带 proposalId，人格题采纳后带 adopted。 */
export interface PortraitEvalFixView {
  day: string;
  verdict: "rule" | "drop";
  reason: string;
  section?: string;
  action?: "add" | "replace";
  targetLine?: string;
  text?: string;
  proposalId?: string;
  adopted?: string;
}

export interface PortraitEvalProbeView {
  id: string;
  layer: "persona" | "coding";
  situation: string;
  expect: string;
  day?: string;
  twin: boolean;
  blank: boolean;
  generic: boolean;
  heldOut?: boolean;
  answer?: string;
  fix?: PortraitEvalFixView;
  dropped?: string;
  /** 人格题的修正建议还能采纳。 */
  canAdopt: boolean;
}

/** 上一次保真评测的明细。 */
export interface PortraitEvalView {
  day: string;
  current: PortraitEvalScoresView;
  heldOut: PortraitEvalScoresView | null;
  probes: PortraitEvalProbeView[];
}

export interface PortraitEvalResponse {
  report: PortraitEvalView | null;
}

/** adopt：把人格题的修正建议记成一条分身修正；drop：把这道题移出题库。 */
export const PortraitEvalActionBodySchema = z
  .object({
    id: z.string().min(1),
    action: z.enum(["adopt", "drop"]),
  })
  .strict();

export type PortraitEvalActionBody = z.infer<typeof PortraitEvalActionBodySchema>;

export interface PortraitEvalActionResult {
  ok: true;
  report: PortraitEvalView | null;
}

/** acpgw 阶段设置（`acpgw config state`）。字段和 acpgw 自己的配置页一致。 */
export type AcpgwStrategy = "fallback" | "parallel";

export interface AcpgwStageModel {
  agent: string;
  model?: string;
  effort?: string;
}

export interface AcpgwStageSetting {
  strategy: AcpgwStrategy;
  avoidAuthor: boolean;
  models: AcpgwStageModel[];
}

export interface AcpgwStageView extends AcpgwStageSetting {
  name: string;
  title: string;
  description: string;
  customized: boolean;
}

export interface AcpgwAgentView {
  name: string;
  installed: boolean;
  /** false 表示这家无法强制只读。 */
  readOnly: boolean;
  /** 能否设置推理强度。 */
  effort: boolean;
  bestFor: string;
}

export interface AcpgwStateView {
  file: string;
  agents: AcpgwAgentView[];
  stages: AcpgwStageView[];
  defaults: Record<string, AcpgwStageSetting>;
}

export interface AcpgwStatusResponse {
  installed: boolean;
  outdated?: boolean;
  version?: string;
  minVersion: string;
  updateCommand: string;
  state?: AcpgwStateView;
}

export interface AcpgwOptionView {
  value: string;
  name: string;
}

/** 某家 CLI 可选的模型和推理强度。status 为 model 表示这个模型名不被接受。 */
export interface AcpgwModelsView {
  ok: boolean;
  status?: "login" | "error" | "model";
  detail?: string;
  family?: string;
  model?: string;
  models?: AcpgwOptionView[];
  effort?: string;
  efforts?: AcpgwOptionView[];
}

const AcpgwStageModelSchema = z
  .object({
    agent: z.string().min(1).max(200),
    model: z.string().max(200).optional(),
    effort: z.string().max(200).optional(),
  })
  .strict();

export const AcpgwStagesInputSchema = z.record(
  z.string().max(40),
  z
    .object({
      strategy: z.enum(["fallback", "parallel"]),
      avoidAuthor: z.boolean().optional(),
      models: z.array(AcpgwStageModelSchema).min(1).max(6),
    })
    .strict(),
);

export type AcpgwStagesInput = z.infer<typeof AcpgwStagesInputSchema>;

export interface SearchRequest {
  query: string;
  limit?: number;
  from?: string;
  to?: string;
  sources?: string[];
  /** 只查本地索引，不同 Drive 要远端补充；指挥台 @ 引用自动补全用，避免每次键入等远端竞速。 */
  remote?: boolean;
}

export interface SearchHit {
  score: number;
  source: string;
  conversationId: string;
  startedAt: string;
  updatedAt: string;
  excerpt: string;
  /** Present for a session that lives only on another device's Drive folder. */
  device?: string;
  driveFileId?: string;
}

export interface SearchResponse {
  query: string;
  indexStatus: "fresh" | "stale";
  searchMode: "semantic" | "keyword";
  results: SearchHit[];
  warnings: Array<{ code: string; message: string }>;
}

/** 一篇会话原文（Drive inbox 里的 markdown）。指挥台 @ 引用展开用。 */
export interface SessionContentView {
  source: string;
  conversationId: string;
  content: string;
  updatedAt: string;
}

/** 供应商的可用模型列表。设置页把 magpie 的模型栏渲染成下拉用。 */
export interface LlmModelsView {
  models: Array<{ id: string; name?: string }>;
}

export const VirtualDeviceCreateBodySchema = z.object({
  displayName: z.string().trim().min(1).max(60),
  capabilities: z.array(DeviceCapabilitySchema).optional(),
});

export type VirtualDeviceCreateBody = z.infer<typeof VirtualDeviceCreateBodySchema>;

export interface VirtualDeviceResponse {
  device: DeviceRecord;
}

export interface RemoveDeviceResponse {
  ok: true;
}

export interface DevicesResponse {
  devices: DeviceRecord[];
}

export interface StatusResponse {
  deviceId: string | null;
  drive: {
    reachable: boolean | null;
    accountEmail: string | null;
  };
  sync: {
    lastSyncAt: string | null;
    pendingOutbox: number;
    /** 会话维度积压：未同步事件涉及的不同会话数。可能与 pendingOutbox 差几十倍。 */
    pendingOutboxSessions: number;
    /** Set after a failed pull. Cleared by the next successful pull. Absent on older daemons. */
    lastError?: string | null;
    lastErrorAt?: string | null;
  };
  search: {
    ready: boolean;
    documents: number;
    /** 跨多轮的索引工作（含 Drive 游标过期后的重建）已处理的文件数与总数；没有时不出现。 */
    progress?: { done: number; total: number };
  };
  refine: {
    pending: number;
    lastError: string | null;
  };
  capture?: {
    /** Session files parsed by the last scan. Zero means every file was unchanged. */
    parsed: number;
  };
  /**
   * Per-source capture state: the newest session each source holds and how many.
   * Absent on older daemons; the status page then shows every source as never captured.
   */
  captures?: Array<{
    source: string;
    lastCaptureAt: string | null;
    sessionCount: number;
  }>;
  upload?: {
    /** Sessions waiting in the live map: captured but not yet on Drive. */
    pending: number;
    /** Milliseconds the slowest upload of this process took. */
    slowestMs: number;
    /** Consecutive failed upload passes. Reset by a successful one. */
    failures: number;
    /** Reason of the last upload failure, if any. */
    lastError: string | null;
  };
  consolidation: {
    enabled: boolean;
    lastFinishedAt: string | null;
    stale: boolean;
    /** `disabled` is “未启用”. Stale is only computed when consolidation is enabled. */
    status: "disabled" | "ok" | "stale";
    /** True while a consolidation run is currently executing in the background. */
    running?: boolean;
    /** Present after this process has attempted a run. Memory only. */
    lastRun?: {
      day: string;
      ok: boolean;
      error?: string;
      /** The step that failed the run (failures only). */
      step?: string;
      /** Advisory steps that failed without failing the run, as `步骤：原因`. */
      warnings?: string[];
      finishedAt: string;
    };
  };
  web: {
    /** Resolved processor: `webProcessor`, otherwise `mainDevice`. */
    processor: string | null;
    isLocalProcessor: boolean;
    /** Unrefined web sessions. Computed only on the processor; otherwise 0. */
    pending: number;
  };
  warnings: Array<{ code: string; message: string }>;
  /**
   * 无界面机器上正在进行的一次登录。登录接口会阻塞到用户完成授权，
   * 所以授权链接只能从状态里拿，界面才能把它显示出来。
   */
  login?: {
    authorizationUrl: string;
    /** `ssh -L` 隧道命令；无法推断时为空。 */
    tunnel: string | null;
  };
}

export interface ReminderView {
  reminderId: string;
  kind: string;
  topicId: string | null;
  topicName?: string | null;
  /** Session the reminder was drawn from, when it has one. */
  sessionKey?: string | null;
  text: string;
  status: string;
  until: string | null;
  issuedAt: string;
  /** What the user replied from the popup, when this machine has it. */
  reply?: string | null;
  recall?: EventOf<"reminder.issued">["data"]["recall"];
  digestFollowUpTopicIds?: string[];
  /** 早报「昨天定下的」各行所在话题，顺序与正文一致。 */
  digestDecidedTopicIds?: string[];
}

export interface ReminderDetailResponse {
  detail: string | null;
  todos?: Array<Pick<TodoView, "todoId" | "topicId" | "sessionKey" | "text">>;
}

export interface ReminderDelivery {
  notify: boolean;
  reason: "ok" | "disabled" | "inactive" | "other-device";
}

export interface RemindersResponse {
  reminders: ReminderView[];
  /** Daemon HTTP only. MCP `get_reminders` omits this. */
  delivery?: ReminderDelivery;
}

export const UploadActionBodySchema = z.object({
  sources: z.array(SessionSourceSchema).optional(),
  backfill: z.boolean().optional(),
  includeSubagents: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});

export type UploadActionInput = z.infer<typeof UploadActionBodySchema>;

export interface UploadActionResult {
  dryRun: boolean;
  scanned: number;
  uploaded: number;
  warnings: Array<{ code: string; message: string }>;
}

export interface SyncActionResult {
  started: boolean;
  at: string;
}

/** 重新生成今天的早报:沿用原 id,返回新正文。 */
export interface MorningDigestRegenerateResult {
  reminderId: string;
  text: string;
}

export const ConsolidateActionBodySchema = z.object({
  force: z.boolean().optional(),
});

export type ConsolidateActionInput = z.infer<typeof ConsolidateActionBodySchema>;

export interface ConsolidateStepResult {
  id: string;
  ok: boolean;
  error?: string;
}

export interface ConsolidateActionResult {
  day: string;
  ok: boolean;
  steps: ConsolidateStepResult[];
}

/** PUT /api/secrets/llm. The key goes to the OS keychain and is never echoed back. */
export const LlmKeyPutSchema = z
  .object({
    provider: LlmProviderSchema,
    apiKey: z.string().trim().min(1),
  })
  .strict();

export type LlmKeyPutBody = z.infer<typeof LlmKeyPutSchema>;

export const LlmTestBodySchema = z
  .object({
    provider: LlmProviderSchema,
    model: z.string(),
    baseUrl: z.string(),
  })
  .strict();

export type LlmTestBody = z.infer<typeof LlmTestBodySchema>;

/** Response for both secret PUTs. Carries no secret value. */
export interface SecretStoredResponse {
  stored: true;
  echoed: false;
  hasSecret: boolean;
}

export interface LlmTestResult {
  ok: boolean;
  message: string;
}

/** Response of POST /api/actions/google-login. `message` is shown to the user as-is. */
export interface GoogleLoginResult {
  ok: boolean;
  message: string;
  /**
   * 无界面机器上的授权链接与隧道命令。登录要等用户在别处完成，所以先返回这个，
   * 界面自己展示；没有这个字段时说明浏览器已经在本机打开。
   */
  authorization?: {
    url: string;
    tunnel: string | null;
  };
}

/** Response of POST /api/actions/google-logout and google-switch. `message` is shown as-is. */
export interface GoogleLogoutResult {
  ok: boolean;
  message: string;
}

/**
 * GET/PUT /api/oauth-client.
 *
 * 只暴露 client id 和是否有 secret，secret 本身永远不回显。
 * `mode` 为 custom 时表示这台机器用自己的 Google Cloud 项目。
 */
export const OAuthClientPublicSchema = z.object({
  mode: z.enum(["official", "custom"]),
  clientId: z.string(),
  hasClientSecret: z.boolean(),
  /** 当前构建是否内置了官方凭据。没有内置时只能走 custom。 */
  officialAvailable: z.boolean(),
});

export type OAuthClientPublic = z.infer<typeof OAuthClientPublicSchema>;

/** PUT /api/oauth-client。两个字段都可省略：只改 id 时不必重贴 secret。 */
export const OAuthClientPutSchema = z
  .object({
    mode: z.enum(["official", "custom"]),
    clientId: z.string().trim().max(200).optional(),
    clientSecret: z.string().trim().max(500).optional(),
  })
  .strict();

export type OAuthClientPutBody = z.infer<typeof OAuthClientPutSchema>;

// ---------------------------------------------------------------------------
// Notion(知识库,Notion 数据接入,只读)
// ---------------------------------------------------------------------------

export interface NotionStatusView {
  hasToken: boolean;
  pages: number;
  lastSyncAt: string | null;
  lastError: string | null;
  syncing: boolean;
  lastRun?: {
    objectsSeen: number;
    pagesSynced: number;
    databasesSynced: number;
    removed: number;
    failed: number;
    pending: number;
    error: string | null;
  };
}

/** PUT /api/secrets/notion。集成令牌进系统钥匙串,永远不回显。 */
export const NotionKeyPutSchema = z
  .object({ token: z.string().trim().min(10) })
  .strict();

export type NotionKeyPutBody = z.infer<typeof NotionKeyPutSchema>;

/** PUT /api/secrets/search。第三方搜索服务（给指挥台挂搜索 MCP）的 Key 进系统钥匙串,永远不回显。 */
export const SearchKeyPutSchema = z
  .object({
    provider: z.enum(SEARCH_PROVIDERS),
    apiKey: z.string().trim().min(1),
  })
  .strict();

export type SearchKeyPutBody = z.infer<typeof SearchKeyPutSchema>;

/** PUT /api/search-provider。启用哪个第三方搜索；null = 都不启用，走 DeepSeek 默认。 */
export const SearchActivePutSchema = z
  .object({ active: z.enum(SEARCH_PROVIDERS).nullable() })
  .strict();

export type SearchActivePutBody = z.infer<typeof SearchActivePutSchema>;

/** GET /api/search-provider。只说启用了谁、各家有没有 Key，不含 Key。 */
export interface SearchSettings {
  active: (typeof SEARCH_PROVIDERS)[number] | null;
  providers: Record<(typeof SEARCH_PROVIDERS)[number], { hasKey: boolean }>;
}

export interface NotionTestResult {
  ok: boolean;
  name?: string;
  workspaceName?: string | null;
  error?: string;
}

export interface NotionSyncResult {
  objectsSeen: number;
  pagesSynced: number;
  databasesSynced: number;
  removed: number;
  failed: number;
  pending: number;
  error: string | null;
}

export interface NotionTreeNodeView {
  id: string;
  object: "page" | "database";
  title: string;
  icon: string | null;
  children: NotionTreeNodeView[];
}

export interface NotionTreeView {
  roots: NotionTreeNodeView[];
}

export interface NotionSearchHitView {
  pageId: string;
  title: string;
  excerpt: string;
}

export interface NotionSearchView {
  query: string;
  hits: NotionSearchHitView[];
}

export interface NotionDatabaseView {
  databaseId: string;
  title: string;
  /** options:单选/多选/状态列的可选值;optionColors:选项名 → Notion 颜色名。 */
  columns: Array<{ name: string; type: string; options?: string[]; optionColors?: Record<string, string> }>;
  rows: Array<{
    id: string;
    title: string;
    icon: string | null;
    cells: Array<{ name: string; type: string; text: string }>;
  }>;
}

/** Notion 托管附件当前可用的签名链接(约一小时过期),由页面直接加载。 */
export interface NotionAssetUrl {
  url: string;
}

export interface NotionAsset {
  bytes: Uint8Array;
  contentType: string;
}

/** POST /api/actions/notion-update-block。返回刷新后的页面视图。 */
export const NotionUpdateBlockSchema = z
  .object({
    blockId: z.string().min(1),
    markdown: z.string().max(20_000),
    /** turn-into:同时切换块类型。 */
    kind: z
      .enum(["paragraph", "heading1", "heading2", "heading3", "bulleted", "numbered", "todo", "quote", "callout", "toggle", "code"])
      .optional(),
    /** to_do 勾选覆盖;省略时保持原状。 */
    checked: z.boolean().optional(),
    /** 所见即所得编辑直接提交富文本段落;省略时按 markdown 解析。 */
    rich: z.array(NotionSegmentSchema).max(200).optional(),
    /** 代码块语言覆盖;省略时保持原状。 */
    language: z.string().max(64).optional(),
  })
  .strict();

export type NotionUpdateBlockBody = z.infer<typeof NotionUpdateBlockSchema>;

const NotionNewBlockKindSchema = z.enum([
  "paragraph",
  "heading1",
  "heading2",
  "heading3",
  "bulleted",
  "numbered",
  "todo",
  "quote",
  "callout",
  "toggle",
  "code",
  "divider",
]);

/** 粘贴 Markdown 表格:第一行是否表头;每行一组单元格,每格是富文本。超过 100 行由 core 分批续写。 */
const NotionNewTableSchema = z
  .object({
    hasHeader: z.boolean(),
    rows: z
      .array(z.array(z.array(NotionSegmentSchema).max(100)).min(1).max(100))
      .min(1)
      .max(5_000),
  })
  .strict();

/** 追加时一个新块的描述;children 是嵌套子块(Notion 单次请求最多嵌两层)。 */
export const NotionNewChildSchema = z
  .object({
    kind: z.enum([...NotionNewBlockKindSchema.options, "table"]),
    markdown: z.string().max(20_000),
    rich: z.array(NotionSegmentSchema).max(200).optional(),
    language: z.string().max(40).optional(),
    checked: z.boolean().optional(),
    /** callout 的图标。 */
    emoji: z.string().max(16).optional(),
    /** kind 为 table 时必填。 */
    table: NotionNewTableSchema.optional(),
    get children() {
      return z.array(NotionNewChildSchema).max(100).optional();
    },
  })
  .strict();

export type NotionNewChildBody = z.infer<typeof NotionNewChildSchema>;

/** POST /api/actions/notion-append-block。 */
export const NotionAppendBlockSchema = z
  .object({
    pageId: z.string().min(1).optional(),
    afterBlockId: z.string().min(1).optional(),
    /** 追加为这个块的子块(缩进);不带 afterBlockId 时放在它的子块末尾。 */
    parentBlockId: z.string().min(1).optional(),
    markdown: z.string().max(20_000),
    kind: NotionNewBlockKindSchema.optional(),
    rich: z.array(NotionSegmentSchema).max(200).optional(),
    /** 一次追加多个块(粘贴 Markdown、缩进):给了它就忽略上面的 kind/markdown/rich。Notion 单次最多 100 个。 */
    children: z.array(NotionNewChildSchema).min(1).max(100).optional(),
    /** 插到最前面(标题上按回车新起正文第一行);不能与 afterBlockId 同用。 */
    atStart: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.pageId !== undefined || value.afterBlockId !== undefined || value.parentBlockId !== undefined,
    { message: "缺少 pageId、afterBlockId 或 parentBlockId" },
  );

export type NotionAppendBlockBody = z.infer<typeof NotionAppendBlockSchema>;

const NotionTableCellsSchema = z.array(z.array(NotionSegmentSchema).max(100)).min(1).max(100);

/**
 * POST /api/actions/notion-table-edit:表格的单元格与行列编辑。行按下标定位(前端与 core 的写入
 * 走同一条串行队列,下标一致);增删列要整表重建(Notion 建表后不能改列数),表格块 id 会变。
 */
export const NotionTableEditSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("update-row"), tableId: z.string().min(1), rowIndex: z.number().int().min(0), cells: NotionTableCellsSchema }).strict(),
  z.object({ op: z.literal("insert-row"), tableId: z.string().min(1), afterIndex: z.number().int().min(-1), cells: NotionTableCellsSchema }).strict(),
  z.object({ op: z.literal("delete-row"), tableId: z.string().min(1), rowIndex: z.number().int().min(0) }).strict(),
  z.object({ op: z.literal("set-header"), tableId: z.string().min(1), hasHeader: z.boolean().optional(), hasRowHeader: z.boolean().optional() }).strict(),
  z
    .object({
      op: z.literal("rebuild"),
      tableId: z.string().min(1),
      hasHeader: z.boolean(),
      hasRowHeader: z.boolean(),
      rows: z.array(NotionTableCellsSchema).min(1).max(5_000),
    })
    .strict(),
]);

export type NotionTableEditBody = z.infer<typeof NotionTableEditSchema>;

/** 前端发来的块模型(新建/修改用):形状由 core 的 sanitizeModel 收敛,这里只限大小。 */
const NotionModelInputSchema: z.ZodType<Record<string, unknown>> = z
  .object({ kind: z.string().min(1).max(40) })
  .passthrough()
  .refine((value) => JSON.stringify(value).length <= 2_000_000, { message: "块内容太大" });

const NotionPlacementShape = {
  afterBlockId: z.string().min(1).optional(),
  parentBlockId: z.string().min(1).optional(),
  atStart: z.boolean().optional(),
};

/** POST /api/actions/notion-relocate-blocks:移动或复制一组块(带子树);转类型时 root 覆盖第一个块的内容。 */
export const NotionRelocateBlocksSchema = z
  .object({
    blockIds: z.array(z.string().min(1)).min(1).max(100),
    mode: z.enum(["move", "copy"]),
    ...NotionPlacementShape,
    root: NotionModelInputSchema.optional(),
    /** 移到另一个页面(「移动到」)。 */
    targetPageId: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.afterBlockId !== undefined || value.parentBlockId !== undefined || value.atStart !== undefined || value.targetPageId !== undefined,
    { message: "缺少目标位置" },
  );

export type NotionRelocateBlocksBody = z.infer<typeof NotionRelocateBlocksSchema>;

/** POST /api/actions/notion-patch-block:改块内容或属性(颜色、可折叠、图标、链接、说明、公式),类型不变。 */
export const NotionPatchBlockSchema = z.object({ blockId: z.string().min(1), model: NotionModelInputSchema }).strict();

export type NotionPatchBlockBody = z.infer<typeof NotionPatchBlockSchema>;

/** POST /api/actions/notion-create-blocks:新建任意类型的块(带子树)。 */
export const NotionCreateBlocksSchema = z
  .object({ models: z.array(NotionModelInputSchema).min(1).max(100), pageId: z.string().min(1).optional(), ...NotionPlacementShape })
  .strict()
  .refine((value) => value.pageId !== undefined || value.afterBlockId !== undefined || value.parentBlockId !== undefined, {
    message: "缺少 pageId、afterBlockId 或 parentBlockId",
  });

export type NotionCreateBlocksBody = z.infer<typeof NotionCreateBlocksSchema>;

/** POST /api/actions/notion-restore-blocks:撤销删除,恢复归档的块到原位置。 */
export const NotionRestoreBlocksSchema = z
  .object({ blockIds: z.array(z.string().min(1)).min(1).max(100), pageId: z.string().min(1), ...NotionPlacementShape })
  .strict();

export type NotionRestoreBlocksBody = z.infer<typeof NotionRestoreBlocksSchema>;

/** POST /api/actions/notion-upload-file:上传文件(≤20 MB,base64),返回 file_upload id。 */
export const NotionUploadFileSchema = z
  .object({
    filename: z.string().min(1).max(300),
    contentType: z.string().max(200),
    dataBase64: z.string().min(1).max(28_000_000),
  })
  .strict();

export type NotionUploadFileBody = z.infer<typeof NotionUploadFileSchema>;

const NotionFileRefSchema = z.union([
  z.object({ url: z.string().url().max(2_000) }).strict(),
  z.object({ uploadId: z.string().min(1) }).strict(),
]);

/** POST /api/actions/notion-page-meta:页面图标与封面;null 表示移除。 */
export const NotionPageMetaSchema = z
  .object({
    pageId: z.string().min(1),
    icon: z.union([z.object({ emoji: z.string().min(1).max(16) }).strict(), NotionFileRefSchema]).nullable().optional(),
    cover: NotionFileRefSchema.nullable().optional(),
  })
  .strict();

export type NotionPageMetaBody = z.infer<typeof NotionPageMetaSchema>;

/** POST /api/actions/notion-duplicate-page:复制页面(正文一起)。 */
export const NotionDuplicatePageSchema = z.object({ pageId: z.string().min(1), suffix: z.string().max(40) }).strict();

export type NotionDuplicatePageBody = z.infer<typeof NotionDuplicatePageSchema>;

/** POST /api/actions/notion-create-database:在页面里新建数据库。 */
export const NotionCreateDatabaseSchema = z.object({ pageId: z.string().min(1), title: z.string().max(200), inline: z.boolean() }).strict();

export type NotionCreateDatabaseBody = z.infer<typeof NotionCreateDatabaseSchema>;

/** POST /api/actions/notion-db-cell:改数据库单元格。 */
export const NotionDbCellSchema = z
  .object({
    databaseId: z.string().min(1),
    rowId: z.string().min(1),
    property: z.string().min(1).max(200),
    value: z.union([z.string().max(2_000), z.boolean(), z.array(z.string().max(100)).max(100), z.null()]),
  })
  .strict();

export type NotionDbCellBody = z.infer<typeof NotionDbCellSchema>;

/** POST /api/actions/notion-db-schema:新增/改名/删除数据库的列。 */
export const NotionDbSchemaSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("add"),
      databaseId: z.string().min(1),
      name: z.string().min(1).max(100),
      type: z.enum(["rich_text", "number", "select", "multi_select", "date", "checkbox", "url", "email", "phone_number"]),
    })
    .strict(),
  z.object({ op: z.literal("rename"), databaseId: z.string().min(1), name: z.string().min(1).max(200), newName: z.string().min(1).max(100) }).strict(),
  z.object({ op: z.literal("delete"), databaseId: z.string().min(1), name: z.string().min(1).max(200) }).strict(),
]);

export type NotionDbSchemaBody = z.infer<typeof NotionDbSchemaSchema>;

/** POST /api/actions/notion-db-add-row。 */
export const NotionDbAddRowSchema = z.object({ databaseId: z.string().min(1), title: z.string().max(2_000) }).strict();

export type NotionDbAddRowBody = z.infer<typeof NotionDbAddRowSchema>;

/** POST /api/actions/notion-db-delete-row。 */
export const NotionDbDeleteRowSchema = z.object({ databaseId: z.string().min(1), rowId: z.string().min(1) }).strict();

export type NotionDbDeleteRowBody = z.infer<typeof NotionDbDeleteRowSchema>;

export interface NotionBlocksCreatedResult {
  page: NotionPageView;
  /** 新建块的模型(带真实 id 与子树),与请求里的块按顺序一一对应。 */
  created: NotionBlockModel[];
  /** 移动/复制:原块 id → 新块 id(整棵子树)。 */
  idMap?: Array<[string, string]>;
}

export const NotionDeleteBlockSchema = z
  .object({ blockId: z.string().min(1) })
  .strict();

export type NotionDeleteBlockBody = z.infer<typeof NotionDeleteBlockSchema>;

export const NotionMoveBlockSchema = z
  .object({ blockId: z.string().min(1), direction: z.enum(["up", "down"]) })
  .strict();

export type NotionMoveBlockBody = z.infer<typeof NotionMoveBlockSchema>;

export const NotionDuplicateBlockSchema = z
  .object({ blockId: z.string().min(1) })
  .strict();

export type NotionDuplicateBlockBody = z.infer<typeof NotionDuplicateBlockSchema>;

export const NotionPatchTitleSchema = z
  .object({ pageId: z.string().min(1), title: z.string().min(1).max(2_000) })
  .strict();

export type NotionPatchTitleBody = z.infer<typeof NotionPatchTitleSchema>;

export const NotionCreatePageSchema = z
  .object({
    parentId: z.string().min(1).optional(),
    title: z.string().min(1).max(2_000),
  })
  .strict();

export type NotionCreatePageBody = z.infer<typeof NotionCreatePageSchema>;

export const NotionArchivePageSchema = z
  .object({ pageId: z.string().min(1) })
  .strict();

export type NotionArchivePageBody = z.infer<typeof NotionArchivePageSchema>;

/** POST /api/actions/notion-move-page:把页面移到另一个页面下。 */
export const NotionMovePageSchema = z
  .object({ pageId: z.string().min(1), parentId: z.string().min(1) })
  .strict();

export type NotionMovePageBody = z.infer<typeof NotionMovePageSchema>;

export interface NotionPageMutationResult {
  page: NotionPageView;
}

export interface NotionCreatePageResult {
  pageId: string;
  view: NotionPageView | null;
}

export interface NotionArchivePageResult {
  roots: NotionTreeNodeView[];
}

/** 同步后的页面视图:块渲染模型 + 给 LLM/MCP 用的 markdown。 */
export interface NotionPageView {
  id: string;
  title: string;
  icon: string | null;
  coverUrl: string | null;
  lastEditedTime: string;
  blocks: NotionBlockModel[];
  markdown: string;
  /** 数据库行的属性(已拍平),普通页面没有这个字段。 */
  properties?: Record<string, string>;
  /** 数据库行:所在数据库和它的列(页面顶部可直接改属性)。 */
  database?: { id: string; columns: Array<{ name: string; type: string; options?: string[] }> };
}

export const DaemonEventSchema = z.object({
  id: z.number().int().nonnegative(),
  kind: z.enum(["ready", "topics", "today", "status", "portrait", "devices", "notion", "deck", "mail"]),
  at: z.string().min(1),
});

export type DaemonEvent = z.infer<typeof DaemonEventSchema>;

export type DaemonChangeKind = Exclude<DaemonEvent["kind"], "ready">;

export const DaemonEndpointSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(16),
  pid: z.number().int().positive(),
});

export type DaemonEndpoint = z.infer<typeof DaemonEndpointSchema>;

export interface ZoneSettings {
  timeZone: string;
  activeLimit: number;
  historyDays: number;
  now?: () => Date;
}

export interface EventSink {
  emit<T extends EventType>(
    type: T,
    data: EventOf<T>["data"],
  ): void | Promise<void>;
}

// ---- 指挥台（deck）：嵌入 DSH / T3，daemon 提供本机桥接 ----

/** 指挥台标签页嵌入的 DSH Web 界面的状态；ready 时 url 带一次性访问令牌，仅限本机。 */
export type DeckDshWebResponse = import("../deck/dsh/web.js").DshWebState;

/** T3 独立服务的公开页面连通性；不代表账号已登录或会话已连接。 */
export type DeckT3WebResponse = import("../deck/t3/index.js").T3WebState;

/** 另一台设备的 T3（经设备间隧道）：就绪时给本地转发地址，否则给原因（对端没开放、不在线、身份不对…）。 */
export type DeckT3DeviceResponse = { state: "ready"; frameUrl: string } | { state: "error"; reason: string };

/** 打开某台设备的浏览器（本机 Chrome 经隧道走那台设备的网络）。 */
export const DeckDeviceBrowserBodySchema = z
  .object({
    deviceId: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(120),
    url: z.string().trim().max(4000).optional(),
  })
  .strict();

export type DeckDeviceBrowserBody = z.infer<typeof DeckDeviceBrowserBodySchema>;

export type DeckDeviceBrowserResponse = { browser: string; port: number; restartRequired: boolean };

/** 把本机的一个文件发到手机。 */
export const DeckPhoneFileBodySchema = z.object({ path: z.string().min(1).max(4096) }).strict();

export type DeckPhoneFileBody = z.infer<typeof DeckPhoneFileBodySchema>;

export type DeckPhoneFileResponse = {
  id: string;
  deviceId: string;
  name: string;
  size: number;
  state: "waiting" | "receiving" | "received";
  sent: number;
};

export const DeckBridgeSendBodySchema = z.object({
  app: z.string().min(1).max(60),
  prompt: z.string().min(1).max(20_000),
});

export const DeckBridgeRepliesBodySchema = z.object({
  app: z.string().min(1).max(60),
  sinceMs: z.number().int().nonnegative(),
});

export type DeckBridgeSendBody = z.infer<typeof DeckBridgeSendBodySchema>;
export type DeckBridgeRepliesBody = z.infer<typeof DeckBridgeRepliesBodySchema>;

export interface DeckBridgeAppsResponse {
  apps: Array<{ id: string; displayName: string; available: boolean; detail: string; recoverable: boolean }>;
}

export interface DeckBridgeSendResponse {
  sentAtMs: number;
  recoverable: boolean;
}

export interface DeckBridgeRepliesResponse {
  replies: string[];
}

export const DeckGrokBotDispatchBodySchema = z
  .object({
    agent: z.string().trim().min(1).max(160).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    prompt: z
      .string()
      .max(60_000)
      .refine((value) => value.trim().length > 0, { message: "任务内容不能为空" }),
    contextRefs: z.array(z.string().trim().min(1).max(400)).max(5).optional(),
    mode: z.enum(["auto", "mcp-backed", "direct"]).optional(),
    waitSeconds: z.number().min(0).max(120).optional(),
  })
  .strict();

export const DeckGrokBotFollowupBodySchema = z
  .object({
    message: z
      .string()
      .max(60_000)
      .refine((value) => value.trim().length > 0, { message: "追问内容不能为空" }),
    waitSeconds: z.number().min(0).max(120).optional(),
  })
  .strict();

export type DeckGrokBotDispatchBody = z.infer<typeof DeckGrokBotDispatchBodySchema>;
export type DeckGrokBotFollowupBody = z.infer<typeof DeckGrokBotFollowupBodySchema>;

export type DeckGrokBotAgentsResponse = import("../deck/grok-bot-tasks.js").GrokBotAgentsView;
export type DeckGrokBotTask = import("../deck/grok-bot-tasks.js").GrokBotTask;

export interface DeckGrokBotTaskResponse {
  task: DeckGrokBotTask;
}

export interface DeckGrokBotTasksResponse {
  tasks: DeckGrokBotTask[];
}

export const DeckDshLoginBodySchema = z.object({
  action: z.enum(["start", "cancel", "logout"]),
  provider: z.enum(DSH_LOGIN_PROVIDER_IDS),
});

export type DeckDshLoginBody = z.infer<typeof DeckDshLoginBodySchema>;

// ---- tty7 会话桥（ADR-0004）：指挥台直接指挥 tty7 里的终端会话 ----

export type { ConversationRequest, ConversationResult, ConversationView } from "../deck/conversation.js";
export type { BoardCommand, MissionCard, MissionBoard } from "../harness/mission-boards.js";
export type { DockCommand, DockResult, MissionPR, MissionAttachment, MissionChoice, MissionProvider, ModelCommand, ModelMenu, AvailableTool, IntegrationRequest, MissionServer, Mission, MissionOptions, MissionStart, MissionAction, MissionSummary, Proposal as MissionProposal, Role as MissionRole } from "../harness/types.js";
export type { ReviewPair, ReviewRequest, ReviewResult } from "../memory/review.js";
export type MemoryView = import("../memory/fold.js").MemoryItemView & { source?: string; topic?: string };
export interface MemoryList { items: MemoryView[]; total: number; gate: MemoryGateView }
export type DeckTty7SessionsResponse = import("../deck/tty7.js").Tty7SessionsView;
export type DeckTty7ScreenResponse = import("../deck/tty7.js").Tty7ScreenView;
export type DeckTty7StartResponse = import("../deck/tty7.js").Tty7StartResult;
export type DeckTerminalSize = import("../deck/tty7-terminal.js").TerminalSize;
/** 粘贴的图片落盘后的绝对路径；CLI 按路径读图。 */
export type DeckTty7PasteImageResponse = { path: string };

export const DeckTty7DeleteBodySchema = z.object({ pane: z.number().int().nonnegative() }).strict();

export const DeckTty7RenameBodySchema = z
  .object({ pane: z.number().int().nonnegative(), name: z.string().trim().min(1).max(80) })
  .strict();

/** 网页正在整屏看哪个会话；null 表示没在看。 */
export const DeckTty7ViewingBodySchema = z.object({ pane: z.number().int().nonnegative().nullable() }).strict();

/** 关闭一条终端会话提醒（按序号或按会话编号）；mute=true 表示忽略，这个会话之后不再提醒。 */
export const DeckNoticeDismissBodySchema = z
  .object({
    seq: z.number().int().positive().optional(),
    pane: z.number().int().nonnegative().optional(),
    mute: z.boolean().optional(),
  })
  .strict()
  .refine((body) => body.seq !== undefined || body.pane !== undefined, {
    message: "需要提供 seq 或 pane",
  });

export const DeckTty7SendBodySchema = z
  .object({
    pane: z.number().int().nonnegative(),
    text: z.string().max(100_000).optional(),
    enter: z.boolean().optional(),
    keys: z.array(z.string().min(1).max(12)).max(16).optional(),
  })
  .strict();

export const DeckTty7StartBodySchema = z
  .object({
    cwd: z.string().min(1).max(4_096),
    harness: z.string().min(1).max(40),
    workspace: z.string().min(1).max(80).optional(),
  })
  .strict();

export type DeckTty7RenameBody = z.infer<typeof DeckTty7RenameBodySchema>;
export type DeckTty7ViewingBody = z.infer<typeof DeckTty7ViewingBodySchema>;
export type DeckNoticeDismissBody = z.infer<typeof DeckNoticeDismissBodySchema>;
/** 终端会话提醒列表；桌面壳按 epoch + seq 取新条目，弹框按 status=open 展示待处理条目。 */
export type DeckSessionNotice = import("../deck/session-notices.js").SessionNotice;
export type DeckNoticesResponse = import("../deck/session-notices.js").SessionNoticeList;
export type DeckTty7SendBody = z.infer<typeof DeckTty7SendBodySchema>;
export type DeckTty7StartBody = z.infer<typeof DeckTty7StartBodySchema>;

/** 订阅登录状态：各供应商是否已登录、是否在等浏览器授权。 */
export interface DeckDshLoginResponse {
  providers: import("../deck/dsh/login.js").DshLoginView[];
}

// ---- Muse 会话桥：指挥台嵌入 Muse SDK 会话（主对话同步 + 独立子会话） ----

export type DeckMuseOverviewResponse = import("../deck/muse/types.js").DeckMuseOverview;
export type DeckMuseSessionResponse = import("../deck/muse/types.js").DeckMuseSessionDetail;
export type DeckMuseActionResponse = import("../deck/muse/types.js").DeckMuseActionResult;
export type DeckMuseSendResponse = import("../deck/muse/types.js").DeckMuseSendResult;
export type DeckMuseStreamEvent = import("../deck/muse/types.js").DeckMuseStreamEvent;

export const DeckMuseActionBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("pair-start"),
    sdkToken: z.string().trim().max(200).optional(),
    probe: z.boolean().optional(),
  }).strict(),
  z.object({ action: z.literal("pair-cancel") }).strict(),
  z.object({ action: z.literal("pair-import") }).strict(),
  z.object({ action: z.literal("unpair") }).strict(),
  z.object({ action: z.literal("reconnect") }).strict(),
  z.object({ action: z.literal("select-vm"), vmId: z.string().trim().min(1).max(200).nullable() }).strict(),
  z.object({ action: z.literal("session-create"), title: z.string().trim().max(80).optional() }).strict(),
  z.object({
    action: z.literal("session-rename"),
    id: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(80),
  }).strict(),
  z.object({ action: z.literal("session-delete"), id: z.string().trim().min(1).max(200) }).strict(),
  z.object({ action: z.literal("turn-cancel"), sessionId: z.string().trim().min(1).max(200) }).strict(),
]);

export type DeckMuseActionBody = z.infer<typeof DeckMuseActionBodySchema>;

export const DeckMuseSendBodySchema = z
  .object({
    sessionId: z.string().trim().min(1).max(200),
    text: z.string().max(64_000),
    images: z
      .array(
        z
          .object({
            filename: z.string().trim().min(1).max(260),
            mimeType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
            dataBase64: z.string().min(4).max(3_000_000),
          })
          .strict(),
      )
      .max(6)
      .optional(),
  })
  .strict();

export type DeckMuseSendBody = z.infer<typeof DeckMuseSendBodySchema>;

/** POST /api/deck/telegram 的请求体。 */
export const DeckTelegramActionBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set-token"), token: z.string().trim().min(1).max(200) }).strict(),
  z.object({ action: z.literal("clear-token") }).strict(),
  z.object({ action: z.literal("pair") }).strict(),
  z.object({ action: z.literal("unbind") }).strict(),
  z.object({ action: z.literal("test") }).strict(),
  z.object({ action: z.literal("set-notifications"), enabled: z.boolean() }).strict(),
  z
    .object({
      action: z.literal("enroll-relay"),
      url: z.string().trim().min(1).max(300),
      code: z.string().trim().min(1).max(64),
      name: z.string().trim().max(40).optional(),
    })
    .strict(),
  z.object({ action: z.literal("clear-relay") }).strict(),
  z.object({ action: z.literal("switch-relay"), target: z.string().trim().min(1).max(40) }).strict(),
]);

export type DeckTelegramActionBody = z.infer<typeof DeckTelegramActionBodySchema>;

export type DeckTelegramStatusResponse = import("../deck/telegram/bridge.js").TelegramStatus;

export interface DeckTelegramEnrollInviteResponse {
  url: string;
  code: string;
  expiresAt: string;
  pairingUri: string;
}


/** PUT /api/ui-prefs 的请求体。长度限制由存储层判断，超限返回 413 而不是 400。 */
export const UiPrefsPatchBodySchema = z
  .object({
    set: z.record(z.string(), z.string()).optional(),
    remove: z.array(z.string()).optional(),
  })
  .strict();

// ---- 跨端 @ 引用（T3 / 终端 / MCP / Skill 共用） ----

export const ReferenceKindSchema = z.enum(["tty7", "session", "topic", "kb"]);
export type ReferenceKind = z.infer<typeof ReferenceKindSchema>;

export interface ReferenceCandidateView {
  kind: ReferenceKind;
  id: string;
  uri: string;
  resourceUri: string;
  mention: string;
  label: string;
  detail: string;
}

export interface ReferenceCandidatesResponse {
  candidates: ReferenceCandidateView[];
}

export interface ReferenceContentView {
  kind: ReferenceKind;
  id: string;
  uri: string;
  resourceUri: string;
  label: string;
  title: string;
  text: string;
  wrappedText: string;
  error?: string;
  terminal?: { pane: number; workspaceId: string; tabId: string };
}

export const ReferenceMaterializeBodySchema = z
  .object({
    uri: z.string().min(1).max(2_000).optional(),
    kind: ReferenceKindSchema.optional(),
    id: z.string().min(1).max(2_000).optional(),
    query: z.string().min(1).max(500).optional(),
    label: z.string().max(200).optional(),
  })
  .strict()
  .refine(
    (value) => value.uri !== undefined || (value.kind !== undefined && value.id !== undefined) || value.query !== undefined,
    { message: "缺少 uri、kind+id 或 query" },
  );

export type ReferenceMaterializeBody = z.infer<typeof ReferenceMaterializeBodySchema>;

export interface ReferenceMaterializeResponse extends ReferenceContentView {
  ok: true;
  path: string;
  fileMention: string;
}

// ---- 跨设备派活（dispatch） ----

export interface DispatchDeviceView {
  id: string;
  name: string;
  online: boolean;
  self: boolean;
  enrolled: boolean;
  dispatch?: HelloDispatch;
}

export interface DispatchDevicesResponse {
  self: { deviceId: string; name: string };
  connected: boolean;
  enrolled: boolean;
  devices: DispatchDeviceView[];
}

export const DispatchStartThreadBodySchema = z
  .object({
    to: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(200),
    prompt: z
      .string()
      .max(60_000)
      .refine((value) => value.trim().length > 0, { message: "任务内容不能为空" }),
    mode: LaunchModeSchema.optional(),
  })
  .strict();

export type DispatchStartThreadBody = z.infer<typeof DispatchStartThreadBodySchema>;

export type DispatchStartThreadResponse = import("../dispatch/hub.js").DispatchStartResult;

export const DispatchFollowupBodySchema = z
  .object({
    prompt: z
      .string()
      .max(60_000)
      .refine((value) => value.trim().length > 0, { message: "消息内容不能为空" }),
  })
  .strict();

export type DispatchFollowupBody = z.infer<typeof DispatchFollowupBodySchema>;

export type DispatchFollowupResponse = import("../dispatch/hub.js").DispatchFollowupResult;

export type DispatchOutboxEntry = import("../dispatch/hub.js").OutboxEntry;

export interface DispatchOutboxResponse {
  entries: DispatchOutboxEntry[];
}

export interface DispatchOutboxItemResponse {
  entry: DispatchOutboxEntry;
  refreshed: boolean;
  read?: {
    state: "planning" | "running" | "ready" | "failed";
    summary: string;
    error?: string;
    link: string | null;
  };
  refreshError?: string;
}

export const DispatchSendBodySchema = z
  .object({
    to: z.string().trim().min(1).max(128),
    kind: z.string().trim().min(1).max(100),
    args: z.unknown(),
  })
  .strict();

export type DispatchSendBody = z.infer<typeof DispatchSendBodySchema>;

export type DispatchSendResponse = import("../dispatch/ledger.js").CommandOutcome;

export interface DispatchKnownSenderView {
  deviceId: string;
  name: string;
  enrolled: boolean;
  publicKey?: string;
}

export type DispatchPolicyView = import("../dispatch/policy.js").DispatchPolicy;

export interface DispatchPolicyResponse {
  policy: DispatchPolicyView;
  projects: Array<{ id: string; name: string }>;
  knownSenders: DispatchKnownSenderView[];
  trustedDeviceIds?: string[];
}

export const DispatchTrustDeviceBodySchema = z
  .object({
    deviceId: z.string().trim().min(1).max(128),
  })
  .strict();

export type DispatchTrustDeviceBody = z.infer<typeof DispatchTrustDeviceBodySchema>;

/** 改设备的统一名称（存中转，所有设备看到同一个名字）；name 为空恢复设备自报的名字。 */
export const DispatchRenameDeviceBodySchema = z
  .object({
    deviceId: z.string().trim().min(1).max(128),
    name: z.string().trim().max(40),
  })
  .strict();

export type DispatchRenameDeviceBody = z.infer<typeof DispatchRenameDeviceBodySchema>;

export const DispatchPolicyPutBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    viewT3: z.boolean().optional(),
    remoteDesktop: z.boolean().optional(),
    browse: z.boolean().optional(),
    allowGrokBot: z.boolean().optional(),
    trustEnrolled: z.boolean().optional(),
    allProjects: z.boolean().optional(),
    notify: z.boolean().optional(),
    maxMode: LaunchModeSchema.optional(),
    allowedProjects: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
    allowedSenders: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  })
  .strict();

export type DispatchPolicyPutBody = z.infer<typeof DispatchPolicyPutBodySchema>;

export type DispatchTurnResponse = import("../dispatch/hub.js").DispatchTurnResponse;
export type DispatchRdStreamEvent = import("../dispatch/hub.js").DispatchRdStreamEvent;

export type { QuotaAccount, QuotaTokens, QuotaTokenUsage, QuotaView, QuotaWindow } from "../quota/types.js";

export type {
  ProxyConnectionView,
  ProxyDelayResult,
  ProxyEngineSource,
  ProxyGroupDelayResult,
  ProxyGroupView,
  ProxyImportLegacyResult,
  ProxyMode,
  ProxyNodeSummary,
  ProxyOverviewResponse,
  ProxyRuleItem,
  ProxyRuleKind,
  ProxyRuleOutbound,
  ProxyStatusResponse,
  ProxySubscriptionView,
  ProxySyncResult,
} from "../proxy/types.js";

export const ProxyModeBodySchema = z
  .object({
    mode: z.enum(["off", "system", "tun"]),
    stopExternalSfm: z.boolean().optional(),
  })
  .strict();

export type ProxyModeBody = z.infer<typeof ProxyModeBodySchema>;

export const ProxySubscriptionAddBodySchema = z
  .object({
    url: z.string().trim().min(1).max(4096),
    name: z.string().trim().max(120).optional(),
  })
  .strict();

export type ProxySubscriptionAddBody = z.infer<typeof ProxySubscriptionAddBodySchema>;

export const ProxyManualLinksBodySchema = z
  .object({
    links: z.string().trim().min(1).max(200_000),
  })
  .strict();

export type ProxyManualLinksBody = z.infer<typeof ProxyManualLinksBodySchema>;

export const ProxyRuleAddBodySchema = z
  .object({
    kind: z.enum(["ip_cidr", "domain", "domain_suffix", "domain_keyword"]),
    value: z.string().trim().min(1).max(512),
    outbound: z.enum(["direct", "proxy", "reject"]),
    note: z.string().trim().max(200).optional(),
  })
  .strict();

export type ProxyRuleAddBody = z.infer<typeof ProxyRuleAddBodySchema>;

export const ProxySelectNodeBodySchema = z
  .object({
    group: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(240),
  })
  .strict();

export type ProxySelectNodeBody = z.infer<typeof ProxySelectNodeBodySchema>;

export const ProxyDelayBodySchema = z
  .object({
    name: z.string().trim().min(1).max(240).optional(),
    group: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type ProxyDelayBody = z.infer<typeof ProxyDelayBodySchema>;
