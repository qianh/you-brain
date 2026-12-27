import { ModelCommandSchema } from "../harness/models.js";
import {
  AddProviderBodySchema,
  LlmRequestError,
  ProviderIdSchema,
  TestProviderBodySchema,
  UpdateProviderBodySchema,
  UpdateRolesBodySchema,
} from "../llm/index.js";
import { BoardCommandSchema } from "../harness/mission-boards.js";
import { DockSchema, IntegrationSchema, MissionActionSchema, MissionError, MissionStartSchema } from "../harness/types.js";
import { ConversationRequestSchema } from "../deck/conversation.js";
import { randomUUID, timingSafeEqual } from "node:crypto";

import {
  createVirtualDeviceRecord,
  mergeDefaults,
  parseRoles,
  parseSharedConfig,
  type Roles,
  type SharedConfig,
} from "@you-brain/protocol";
import { z } from "zod";

import type { DeckHttpPort, DispatchHttpPort, HttpDeps, MailHttpPort } from "./deps.js";
import {
  defaultDispatchPolicy,
  type DispatchExecutor,
  type DispatchHub,
  type DispatchPolicy,
  type DispatchSender,
} from "../dispatch/index.js";
import {
  ConsolidationRejected,
  consolidationRejectMessage,
} from "../consolidate/execute.js";
import { YouBrainError } from "../domain/errors.js";
import { fixCorrection } from "../consolidate/eval-report.js";
import { UiPrefsLimitError, type UiPrefsPatch } from "../ui-prefs/store.js";
import { MuseError } from "../deck/muse/sdk/errors.js";
import { TelegramApiError } from "../deck/telegram/api.js";
import { MailError } from "../mail/errors.js";
import {
  MailAccountAddSchema,
  MailAccountRemoveSchema,
  MailAccountUpdateSchema,
  MailAttachmentSaveSchema,
  MailComposeSchema,
  MailContactsQuerySchema,
  MailFlagSchema,
  MailListQuerySchema,
  MailNoticeDismissSchema,
  MailSearchQuerySchema,
  MailTargetSchema,
  MailUnsentSchema,
} from "../mail/schema.js";
import { MAIL_SEND_MAX_BYTES, type MailComposeInput, type MailUpload } from "../mail/types.js";
import { TaskError } from "../tasks/service.js";
import { DingTalkMinutesError, dingTalkMinutesQuery } from "../tasks/dingtalk-minutes.js";
import { MeetingImportActionSchema } from "../tasks/meeting-import.js";
import { TaskActionSchema, TaskCreateSchema, TaskImageIdSchema, TaskUpdateSchema } from "../tasks/schema.js";
import { TASK_IMAGE_MAX_BYTES, TASK_IMAGE_MAX_COUNT } from "../tasks/types.js";
import { probeT3Web } from "../deck/t3/probe.js";
import { RemoteDownloadSink } from "../deck/remote-desktop/file-transfer.js";
import { recognizeFrame } from "../deck/remote-desktop/frame-ocr.js";
import { DEFAULT_T3_URL, normalizeT3Url } from "../deck/t3/index.js";
import type { QuotaView } from "../quota/types.js";
import { acceptActivityAt } from "../reminders/activity.js";
import { planReminderAction } from "../reminders/action.js";
import { ChangeHub } from "./hub.js";
import { ReviewSchema, reviewMemories, resolveReview, suggestMerge } from "../memory/review.js";
import { memoryGate, memoryGateMessage, memorySensitiveKinds } from "../memory/index.js";
import { assertPortraitVariant } from "./portrait-files.js";
import { lookupProjectPortrait } from "../portrait/projects-split.js";
import {
  listReferenceCandidates,
  materializeReference,
  resolveReference,
  type ReferencePorts,
} from "../reference/index.js";
import {
  ActivityBodySchema,
  ConsolidateActionBodySchema,
  ConclusionActionBodySchema,
  MemoryActionBodySchema,
  MemoryRememberBodySchema,
  LlmKeyPutSchema,
  SearchActivePutSchema,
  SearchKeyPutSchema,
  LlmTestBodySchema,
  NotionAppendBlockSchema,
  NotionArchivePageSchema,
  NotionMovePageSchema,
  NotionCreatePageSchema,
  NotionDeleteBlockSchema,
  NotionTableEditSchema,
  NotionRelocateBlocksSchema,
  NotionPatchBlockSchema,
  NotionCreateBlocksSchema,
  NotionRestoreBlocksSchema,
  NotionUploadFileSchema,
  NotionPageMetaSchema,
  NotionDbCellSchema,
  NotionCreateDatabaseSchema,
  NotionDbSchemaSchema,
  NotionDuplicatePageSchema,
  NotionDbAddRowSchema,
  NotionDbDeleteRowSchema,
  NotionDuplicateBlockSchema,
  NotionKeyPutSchema,
  NotionMoveBlockSchema,
  NotionPatchTitleSchema,
  NotionUpdateBlockSchema,
  OAuthClientPutSchema,
  PortraitCorrectionBodySchema,
  PortraitProbeActionBodySchema,
  AcpgwStagesInputSchema,
  PortraitEvalActionBodySchema,
  PortraitSaveBodySchema,
  PortraitProposalActionBodySchema,
  ReminderActionBodySchema,
  ReminderReplyBodySchema,
  TodoActionBodySchema,
  TopicMutationBodySchema,
  TopicReorganizeApplyBodySchema,
  TopicReorganizePlanBodySchema,
  UploadActionBodySchema,
  VirtualDeviceCreateBodySchema,
  DeckBridgeRepliesBodySchema,
  DeckBridgeSendBodySchema,
  DeckGrokBotDispatchBodySchema,
  DeckGrokBotFollowupBodySchema,
  DeckDshLoginBodySchema,
  DeckMuseActionBodySchema,
  DeckMuseSendBodySchema,
  DeckTty7DeleteBodySchema,
  UiPrefsPatchBodySchema,
  DeckTty7RenameBodySchema,
  DeckDeviceBrowserBodySchema,
  DeckPhoneFileBodySchema,
  DeckTty7ViewingBodySchema,
  DeckNoticeDismissBodySchema,
  DeckTelegramActionBodySchema,
  DeckTty7SendBodySchema,
  DeckTty7StartBodySchema,
  DispatchFollowupBodySchema,
  DispatchPolicyPutBodySchema,
  DispatchSendBodySchema,
  DispatchStartThreadBodySchema,
  DispatchTrustDeviceBodySchema,
  DispatchRenameDeviceBodySchema,
  ReferenceKindSchema,
  ReferenceMaterializeBodySchema,
  type ActionResponse,
  type MemoryGateView,
  type MemoryWriteResponse,
  type ApiErrorBody,
  type DaemonChangeKind,
  type DispatchDevicesResponse,
  type DispatchPolicyResponse,
  type GoogleLoginResult,
  type GoogleLogoutResult,
  type LlmTestResult,
  type OAuthClientPublic,
  type PortraitCorrectionResult,
  type ReferenceKind,
  type SecretStoredResponse,
  type SearchRequest,
  type TopicDetail,
  type TopicMutationResponse,
  type TopicsQuery,
  type UploadActionInput,
  type UserEvent,
  ProxyDelayBodySchema,
  ProxyManualLinksBodySchema,
  ProxyModeBodySchema,
  ProxyRuleAddBodySchema,
  ProxySelectNodeBodySchema,
  ProxySubscriptionAddBodySchema,
} from "./types.js";

const T3_PREF_KEYS = ["you-brain.deck.t3-url", "you-brain.deck.t3-endpoints"];

/** 指挥台当前仍在用的 T3 上游：本机地址 + 额外端点；其余转发可以回收。 */
function t3KeepUpstreams(prefs: Record<string, string>): string[] {
  const keep = [normalizeT3Url(prefs["you-brain.deck.t3-url"] ?? "") ?? DEFAULT_T3_URL];
  try {
    const list: unknown = JSON.parse(prefs["you-brain.deck.t3-endpoints"] ?? "[]");
    if (Array.isArray(list)) {
      for (const item of list) {
        const url = typeof item === "object" && item !== null ? normalizeT3Url(String((item as { url?: unknown }).url ?? "")) : null;
        if (url !== null) keep.push(url);
      }
    }
  } catch {
    // 端点列表损坏：只保留本机。
  }
  return keep;
}


const EMPTY_QUOTA: QuotaView = { accounts: [], tokens: {}, readAt: null, stale: false };
const SECTION_LIMIT = 80;
const TEXT_LIMIT = 1_000;
const SECTION_MESSAGE = "「哪一部分」需要 1 到 80 个字";
const TEXT_MESSAGE = "「应该怎么改」需要 1 到 1000 个字";
const VARIANT_MESSAGE = "无效的数字分身变体";

/** 粘贴图片上限：截图一般几十到几百 KB，10MB 足够宽裕。 */
const PASTE_IMAGE_LIMIT = 10 * 1024 * 1024;

const SEARCH_LIMIT = z.coerce.number().int().min(1).max(50);
const ZONE = z.enum(["active", "history"]);

export function json(
  body: unknown,
  status = 200,
  extra?: Record<string, string>,
): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

export function apiError(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, string>,
): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return json(body, status, extra);
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof DingTalkMinutesError) return apiError(error.status, error.code, error.message);
  if (error instanceof MailError) return apiError(error.status, error.code, error.message);
  if (error instanceof TaskError) return apiError(error.status, "TASK_REJECTED", error.message);
  if (error instanceof MuseError) return apiError(400, "MUSE_ERROR", error.message);
  if (error instanceof TelegramApiError) return apiError(502, "TELEGRAM_ERROR", error.message);
  if (error instanceof MissionError) return apiError(409, "MISSION_REJECTED", error.message);
  if (error instanceof LlmRequestError) {
    const status = error.kind === "client" ? 400 : error.kind === "auth" ? 401 : error.kind === "rate_limit" ? 429 : 502;
    return apiError(status, "LLM_ERROR", error.message);
  }
  if (error instanceof HttpError) return apiError(error.status, error.code, error.message);
  if (error instanceof z.ZodError) {
    return apiError(400, "INVALID_INPUT", error.message);
  }
  if (error instanceof YouBrainError) {
    const status =
      error.code === "SESSION_NOT_FOUND" || error.code === "SOURCE_UNAVAILABLE"
        ? 404
        : error.code === "INVALID_INPUT" || error.code === "CONFIG_INVALID"
          ? 400
          : 500;
    return apiError(status, error.code, error.message);
  }
  const message = error instanceof Error ? error.message : "内部错误";
  return apiError(500, "INTERNAL_ERROR", message);
}

export function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(header);
  return match?.[1] ?? null;
}

export interface ApiContext {
  deps: HttpDeps;
  hub: ChangeHub;
  createId: () => string;
}

export async function handleApi(
  request: Request,
  url: URL,
  context: ApiContext,
): Promise<Response> {
  const path = url.pathname;
  if (path === "/api/models" || path.startsWith("/api/models/")) {
    const models = context.deps.models;
    if (!models) notSupported();
    if (path === "/api/models") {
      return method(request, "GET", async () => json(await models.view()));
    }
    if (path === "/api/models/providers") {
      return method(request, "POST", async () =>
        json(await models.addProvider(AddProviderBodySchema.parse(await readJson(request)))),
      );
    }
    if (path === "/api/models/roles") {
      return method(request, "PUT", async () =>
        json(await models.updateRoles(UpdateRolesBodySchema.parse(await readJson(request)))),
      );
    }
    const providerAction = /^\/api\/models\/providers\/([^/]+)(?:\/(refresh|test))?$/u.exec(path);
    if (providerAction?.[1]) {
      const id = ProviderIdSchema.parse(decodeURIComponent(providerAction[1]));
      const action = providerAction[2];
      if (action === "refresh") {
        return method(request, "POST", async () => json(await models.refreshProvider(id)));
      }
      if (action === "test") {
        return method(request, "POST", async () => {
          const raw = await request.text();
          const parsed = raw.trim() ? TestProviderBodySchema.parse(JSON.parse(raw)) : {};
          return json(await models.testProvider(id, parsed.model));
        });
      }
      if (request.method === "PUT") {
        return json(await models.updateProvider(id, UpdateProviderBodySchema.parse(await readJson(request))));
      }
      if (request.method === "DELETE") {
        return json(await models.deleteProvider(id));
      }
      return methodNotAllowed("PUT, DELETE");
    }
    return apiError(404, "NOT_FOUND", "找不到该模型接口");
  }
  if (path === "/api/missions" || path.startsWith("/api/missions/")) {
    const missions = context.deps.missions;
    if (!missions) notSupported();
    if (path === "/api/missions") {
      if (request.method === "GET") return json({ items: missions.list() });
      if (request.method !== "POST") return methodNotAllowed("GET, POST");
      return json(await missions.start(MissionStartSchema.parse(await readJson(request))));
    }
    if (path === "/api/missions/alma") {
      if (!missions.openAlma) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      const input = await readJson(request) as {native?: boolean};
      return json({ origin: await missions.openAlma(input?.native === true) });
    }
    if (path === "/api/missions/search") {
      if (!missions.search) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      const { query } = z.strictObject({ query: z.string().trim().max(256) }).parse(await readJson(request));
      return json({ items: missions.search(query) });
    }
    if (path === "/api/missions/boards") {
      if (!missions.boards) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      return json(await missions.boards(BoardCommandSchema.parse(await readJson(request))));
    }
    if (path === "/api/missions/dock") {
      if (!missions.dock) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      return json(await missions.dock(DockSchema.parse(await readJson(request))));
    }
    if (path === "/api/missions/workspace") {
      if (!missions.workspace) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      return json(await missions.workspace(await readJson(request)));
    }
    if (path === "/api/missions/attachments") {
      if (!missions.upload) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      return json(missions.upload(await readJson(request)));
    }
    const attachment = /^\/api\/missions\/([0-9a-f-]{36})\/attachment\/([0-9a-f-]{36})\/(\d{1,9})$/u.exec(path);
    if (attachment) {
      if (!missions.attachment) notSupported();
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json(missions.attachment(attachment[1]!, attachment[2]!, Number(attachment[3])));
    }
    if (path === "/api/missions/providers") {
      return method(request, "POST", async () => {
        if (!missions.manageModels) notSupported();
        const command = ModelCommandSchema.safeParse(await readJson(request));
        if (!command.success) throw new MissionError("请检查服务地址、模型名称和服务商信息");
        return json(await missions.manageModels(command.data));
      });
    }
    if (path === "/api/missions/seen") {
      return method(request, "POST", async () => {
        const { id, version } = z.strictObject({ id: z.string().uuid(), version: z.number().int().positive() }).parse(await readJson(request));
        missions.seen?.(id, version);
        return json({ ok: true });
      });
    }
    if (path === "/api/missions/integrations") {
      if (!missions.integrations) notSupported();
      if (request.method !== "POST") return methodNotAllowed("POST");
      return json(await missions.integrations(IntegrationSchema.parse(await readJson(request)), request.signal));
    }
    if (path === "/api/missions/options") return method(request, "GET", async () => json(await missions.options()));
    const route = /^\/api\/missions\/([0-9a-f-]{36})(?:\/revisions\/(\d{1,3})\/(\d{1,3}))?$/u.exec(path);
    if (!route?.[1]) return apiError(404, "NOT_FOUND", "找不到该任务");
    const id = route[1];
    if (route[2]) return method(request, "GET", async () => json(missions.revision(id, Number(route[2]), Number(route[3]))));
    if (request.method === "GET") return json(missions.get(id));
    if (request.method !== "POST") return methodNotAllowed("GET, POST");
    return json(await missions.act(id, MissionActionSchema.parse(await readJson(request))));
  }
  if (path.startsWith("/api/proxy")) {
    const proxy = context.deps.proxy;
    if (!proxy) notSupported();
    if (path === "/api/proxy/status") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json(await proxy.status());
    }
    if (path === "/api/proxy/overview") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json(await proxy.overview());
    }
    if (path === "/api/proxy/mode") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = ProxyModeBodySchema.parse(await readJson(request));
      const res = await proxy.setMode(body.mode, {
        ...(body.stopExternalSfm !== undefined ? { stopExternalSfm: body.stopExternalSfm } : {}),
      });
      context.hub.publish("status", new Date().toISOString());
      return json(res);
    }
    if (path === "/api/proxy/reload") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const res = await proxy.reload();
      context.hub.publish("status", new Date().toISOString());
      return json(res);
    }
    if (path === "/api/proxy/import-legacy") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const res = await proxy.importLegacy();
      context.hub.publish("status", new Date().toISOString());
      return json(res);
    }
    if (path === "/api/proxy/helper/install") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const res = await proxy.installHelper();
      context.hub.publish("status", new Date().toISOString());
      return json(res);
    }
    if (path === "/api/proxy/subscriptions") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = ProxySubscriptionAddBodySchema.parse(await readJson(request));
      return json(await proxy.addSubscription(body));
    }
    if (path === "/api/proxy/subscriptions/sync") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const res = await proxy.syncSubscriptions();
      context.hub.publish("status", new Date().toISOString());
      return json(res);
    }
    if (path.startsWith("/api/proxy/subscriptions/")) {
      if (request.method !== "DELETE") return methodNotAllowed("DELETE");
      const id = decodeURIComponent(path.slice("/api/proxy/subscriptions/".length));
      if (!id) throw new HttpError(400, "INVALID_INPUT", "缺少订阅 ID");
      return json(await proxy.removeSubscription(id));
    }
    if (path === "/api/proxy/nodes/manual") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = ProxyManualLinksBodySchema.parse(await readJson(request));
      return json(await proxy.addManualLinks(body.links));
    }
    if (path.startsWith("/api/proxy/nodes/manual/")) {
      if (request.method !== "DELETE") return methodNotAllowed("DELETE");
      const tag = decodeURIComponent(path.slice("/api/proxy/nodes/manual/".length));
      if (!tag) throw new HttpError(400, "INVALID_INPUT", "缺少节点名称");
      return json(await proxy.removeManualNode(tag));
    }
    if (path === "/api/proxy/rules") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = ProxyRuleAddBodySchema.parse(await readJson(request));
      return json(await proxy.addRule(body));
    }
    if (path.startsWith("/api/proxy/rules/")) {
      if (request.method !== "DELETE") return methodNotAllowed("DELETE");
      const id = decodeURIComponent(path.slice("/api/proxy/rules/".length));
      if (!id) throw new HttpError(400, "INVALID_INPUT", "缺少规则 ID");
      return json(await proxy.removeRule(id));
    }
    if (path === "/api/proxy/select") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = ProxySelectNodeBodySchema.parse(await readJson(request));
      return json(await proxy.selectNode(body.group, body.name));
    }
    if (path === "/api/proxy/delay") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = ProxyDelayBodySchema.parse(await readJson(request));
      if (body.group) return json(await proxy.testGroupDelay(body.group));
      if (body.name) return json(await proxy.testDelay(body.name));
      throw new HttpError(400, "INVALID_INPUT", "请提供 name 或 group");
    }
    if (path === "/api/proxy/connections") {
      if (request.method === "GET") {
        return json({ connections: await proxy.connections() });
      }
      if (request.method === "DELETE") {
        await proxy.closeAllConnections();
        return json({ ok: true });
      }
      return methodNotAllowed("GET, DELETE");
    }
    if (path.startsWith("/api/proxy/connections/")) {
      if (request.method !== "DELETE") return methodNotAllowed("DELETE");
      const id = decodeURIComponent(path.slice("/api/proxy/connections/".length));
      if (!id) throw new HttpError(400, "INVALID_INPUT", "缺少连接 ID");
      await proxy.closeConnection(id);
      return json({ ok: true });
    }
    return apiError(404, "NOT_FOUND", `未知代理接口：${path}`);
  }
  if (path === "/api/tasks/meeting-import/dingtalk") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const port = context.deps.meetingImport;
    if (!port?.listDingTalkMinutes) notSupported();
    const input = dingTalkMinutesQuery.safeParse({
      query: url.searchParams.get("query") ?? undefined, cursor: url.searchParams.get("cursor") ?? undefined,
      weekEndingAt: url.searchParams.get("weekEndingAt") ?? undefined,
    });
    if (!input.success) throw new HttpError(400, "INVALID_INPUT", "钉钉听记查询参数无效。");
    return json(await port.listDingTalkMinutes(input.data));
  }
  if (path === "/api/tasks/meeting-import") {
    const port = context.deps.meetingImport;
    if (!port) notSupported();
    let result: unknown;
    if (request.method === "GET") {
      result = await port.meetingImport();
    } else if (request.method === "POST") {
      const raw = await readMeetingImportJson(request);
      const body = MeetingImportActionSchema.safeParse(raw);
      if (!body.success) {
        if (typeof raw === "object" && raw !== null && "action" in raw && raw.action === "import-dingtalk") {
          throw new DingTalkMinutesError("DINGTALK_INVALID_LINK");
        }
        throw new HttpError(400, "INVALID_INPUT", "纪要请求无效；请使用不超过 64 KiB 的非空 UTF-8 Markdown 或纯文本文件。");
      }
      result = await port.meetingImportAction(body.data);
    } else {
      return methodNotAllowed("GET, POST");
    }
    return new Response(JSON.stringify(result), { headers: {
      "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store",
    } });
  }
  if (path === "/api/tasks") {
    const remoteDevice = await resolveRemoteTaskDevice(url, context);
    if (remoteDevice !== null) {
      const dispatch = dispatchPort(context);
      if (request.method === "GET") {
        return json(await sendRemoteTaskCommand(dispatch, remoteDevice, "tasks.board", {}));
      }
      if (request.method === "POST" || request.method === "PUT") {
        const { task, images } = await readTaskMutation(request);
        const parsed = request.method === "POST" ? TaskCreateSchema.parse(task) : TaskUpdateSchema.parse(task);
        const uploadIds = images && images.length > 0
          ? await uploadRemoteTaskFiles(dispatch, remoteDevice, images)
          : undefined;
        const payload = uploadIds && uploadIds.length > 0 ? { ...parsed, uploadIds } : parsed;
        return json(
          await sendRemoteTaskCommand(
            dispatch,
            remoteDevice,
            request.method === "POST" ? "tasks.create" : "tasks.update",
            payload,
          ),
        );
      }
      return methodNotAllowed("GET, POST, PUT");
    }
    if (!context.deps.tasks) notSupported();
    const tasks = context.deps.tasks;
    if (request.method === "GET") return json(await tasks.board());
    if (request.method === "POST" || request.method === "PUT") {
      const { task, images } = await readTaskMutation(request);
      return request.method === "POST"
        ? json(await tasks.create(TaskCreateSchema.parse(task), images))
        : json(await tasks.update(TaskUpdateSchema.parse(task), images));
    }
    return methodNotAllowed("GET, POST, PUT");
  }
  if (path === "/api/tasks/image") {
    return method(request, "GET", async () => {
      const taskId = url.searchParams.get("task");
      if (!taskId || taskId.length > 200) throw new HttpError(400, "INVALID_INPUT", "缺少有效的 TODO 编号");
      const imageId = TaskImageIdSchema.parse(url.searchParams.get("id"));
      const download = url.searchParams.get("download") === "1";
      const remoteDevice = await resolveRemoteTaskDevice(url, context);
      if (remoteDevice !== null) {
        const dispatch = dispatchPort(context);
        const attachment = await downloadRemoteTaskAttachment(dispatch, remoteDevice, taskId, imageId);
        return taskAttachmentResponse(attachment.bytes, attachment.mimeType, attachment.name, download);
      }
      if (!context.deps.tasks) notSupported();
      const image = await context.deps.tasks.image(taskId, imageId);
      return taskAttachmentResponse(image.bytes, image.mimeType, image.name, download);
    });
  }
  if (path === "/api/tasks/action") {
    return method(request, "POST", async () => {
      const action = TaskActionSchema.parse(await readJson(request));
      const remoteDevice = await resolveRemoteTaskDevice(url, context);
      if (remoteDevice !== null) {
        return json(await sendRemoteTaskCommand(dispatchPort(context), remoteDevice, "tasks.action", action));
      }
      if (!context.deps.tasks) notSupported();
      return json(await context.deps.tasks.action(action));
    });
  }
  if (path === "/api/tasks/review") {
    return method(request, "GET", async () => {
      const id = url.searchParams.get("id");
      if (!id || id.length > 200) throw new HttpError(400, "INVALID_INPUT", "缺少有效的 TODO 编号");
      const remoteDevice = await resolveRemoteTaskDevice(url, context);
      if (remoteDevice !== null) {
        return json(await sendRemoteTaskCommand(dispatchPort(context), remoteDevice, "tasks.review", { id }));
      }
      if (!context.deps.tasks) notSupported();
      return json(await context.deps.tasks.review(id));
    });
  }
  if (path === "/api/events") {
    return apiError(404, "NOT_FOUND", "找不到接口");
  }
  if (path === "/api/ui-prefs") {
    if (request.method === "GET") return json({ prefs: await context.deps.uiPrefs.read() });
    if (request.method === "PUT") {
      const body = UiPrefsPatchBodySchema.parse(await readJson(request));
      try {
        const patch: UiPrefsPatch = {
          ...(body.set === undefined ? {} : { set: body.set }),
          ...(body.remove === undefined ? {} : { remove: body.remove }),
        };
        const prefs = await context.deps.uiPrefs.patch(patch);
        if (T3_PREF_KEYS.some((key) => key in (body.set ?? {}) || (body.remove ?? []).includes(key))) {
          context.deps.deck?.t3Retain?.(t3KeepUpstreams(prefs));
        }
        return json({ prefs });
      } catch (error) {
        if (error instanceof UiPrefsLimitError) throw new HttpError(413, "PAYLOAD_TOO_LARGE", error.message);
        throw error;
      }
    }
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/today") return method(request, "GET", () => today(context));
  if (path === "/api/topics") return method(request, "GET", () => topics(url, context));
  if (path === "/api/portrait/snapshots") {
    return method(request, "GET", () => snapshots(context));
  }
  if (path === "/api/portrait/corrections") {
    if (request.method === "GET") return portraitCorrections(url, context);
    if (request.method === "POST") return addPortraitCorrection(request, context);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/portrait/proposals") {
    if (request.method === "GET") return portraitProposals(context);
    if (request.method === "POST") return reviewPortraitProposal(request, context);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/acpgw") return method(request, "GET", () => acpgwStatus(context));
  if (path === "/api/acpgw/models") return method(request, "GET", () => acpgwModels(url, context));
  if (path === "/api/acpgw/stages") return method(request, "PUT", () => saveAcpgwStages(request, context));
  if (path === "/api/portrait/eval") {
    if (request.method === "GET") return portraitEval(context);
    if (request.method === "POST") return portraitEvalAction(request, context);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/portrait/probes") {
    if (request.method === "GET") return portraitProbes(context);
    if (request.method === "POST") return reviewPortraitProbe(request, context);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/portrait") {
    if (request.method === "GET") return portrait(url, context);
    if (request.method === "PUT") return savePortrait(request, context);
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/search") return method(request, "GET", () => search(url, context));
  if (path === "/api/search/warm") {
    return method(request, "POST", () => {
      context.deps.searchWarm?.();
      return json({ ok: true });
    });
  }
  if (path === "/api/session-content") return method(request, "GET", () => sessionContent(url, context));
  if (path === "/api/references/candidates") return method(request, "GET", () => referenceCandidates(url, context));
  if (path === "/api/references/content") return method(request, "GET", () => referenceContent(url, context));
  if (path === "/api/references/materialize") {
    return method(request, "POST", () => referenceMaterialize(request, context));
  }
  if (path === "/api/llm-models") return method(request, "GET", () => llmModels(url, context));
  if (path === "/api/devices") return method(request, "GET", () => devices(context));
  if (path === "/api/devices/virtual") {
    return method(request, "POST", () => createVirtualDevice(request, context));
  }
  const deviceMatch = /^\/api\/devices\/([^/]+)$/u.exec(path);
  if (deviceMatch) {
    const id = decodeURIComponent(deviceMatch[1] ?? "");
    if (id.length === 0) return apiError(404, "NOT_FOUND", "设备不存在");
    return method(request, "DELETE", () => removeVirtualDevice(id, context));
  }
  if (path === "/api/roles") {
    if (request.method === "GET") return roles(context);
    if (request.method === "PUT") return writeRoles(request, context);
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/config") {
    if (request.method === "GET") return config(context);
    if (request.method === "PUT") return writeConfig(request, context);
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/secrets/llm") {
    return method(request, "PUT", () => writeLlmSecret(request, context));
  }
  if (path === "/api/actions/llm-test") {
    return method(request, "POST", () => testLlm(request, context));
  }
  if (path === "/api/actions/google-login") {
    return method(request, "POST", () => googleLogin(context));
  }
  if (path === "/api/actions/google-logout") {
    return method(request, "POST", () => googleLogout(context));
  }
  if (path === "/api/actions/google-switch") {
    return method(request, "POST", () => googleSwitch(context));
  }
  if (path === "/api/oauth-client") {
    if (request.method === "GET") return readOAuthClient(context);
    if (request.method === "PUT") return writeOAuthClient(request, context);
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/mail") return method(request, "GET", () => json(mail(context).overview()));
  if (path === "/api/mail/accounts") return mailAccounts(request, context);
  if (path === "/api/mail/messages") {
    return method(request, "GET", () => json(mail(context).messages(mailInput(MailListQuerySchema, Object.fromEntries(url.searchParams)))));
  }
  if (path === "/api/mail/message") return method(request, "GET", () => mailMessage(url, context));
  if (path === "/api/mail/search") return method(request, "GET", () => mailSearch(url, context));
  if (path === "/api/mail/notices") return method(request, "GET", () => json(mail(context).notices()));
  if (path === "/api/mail/notices/dismiss") {
    return method(request, "POST", async () => {
      const body = mailInput(MailNoticeDismissSchema, await readJson(request));
      mail(context).dismissNotice(body.seq, body.mailId);
      return json({ ok: true });
    });
  }
  if (path === "/api/mail/draft") return method(request, "GET", async () => json(await mail(context).draft(mailId(url))));
  if (path === "/api/mail/contacts") {
    return method(request, "GET", () => json({ contacts: mail(context).contacts(mailInput(MailContactsQuerySchema, Object.fromEntries(url.searchParams)).q) }));
  }
  if (path === "/api/mail/unsent") return mailUnsent(request, context);
  if (path === "/api/actions/mail-send") {
    return method(request, "POST", async () => {
      const form = await readMailForm(request);
      return json(await mail(context).send(form.input, form.uploads));
    });
  }
  if (path === "/api/actions/mail-draft") {
    return method(request, "POST", async () => {
      const form = await readMailForm(request);
      return json(await mail(context).saveDraft(form.input, form.uploads));
    });
  }
  if (path === "/api/actions/mail-sync") {
    return method(request, "POST", async () => json(await mail(context).sync(mailInput(MailTargetSchema, await readJson(request)))));
  }
  if (path === "/api/actions/mail-older") {
    return method(request, "POST", async () => {
      await mail(context).older(mailInput(MailTargetSchema, await readJson(request)));
      return json({ ok: true });
    });
  }
  if (path === "/api/actions/mail-flag") {
    return method(request, "POST", async () => {
      await mail(context).setFlags(mailInput(MailFlagSchema, await readJson(request)));
      return json({ ok: true });
    });
  }
  if (path === "/api/actions/mail-read-all") {
    return method(request, "POST", async () =>
      json({ count: await mail(context).markAllRead(mailInput(MailTargetSchema, await readJson(request))) }));
  }
  if (path === "/api/actions/mail-save-attachment") {
    return method(request, "POST", async () => {
      const body = mailInput(MailAttachmentSaveSchema, await readJson(request));
      return json(await mail(context).saveAttachment(body.id, body.part));
    });
  }
  if (path === "/api/notion") return method(request, "GET", () => notionStatus(context));
  if (path === "/api/secrets/notion") {
    return method(request, "PUT", () => writeNotionSecret(request, context));
  }
  if (path === "/api/secrets/search") {
    return method(request, "PUT", () => writeSearchSecret(request, context));
  }
  if (path === "/api/search-provider") {
    if (request.method === "GET") return searchSettings(context);
    if (request.method === "PUT") return writeSearchActive(request, context);
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/actions/notion-test") {
    return method(request, "POST", () => notionTest(context));
  }
  if (path === "/api/actions/notion-sync") {
    return method(request, "POST", () => notionSync(context));
  }
  if (path === "/api/notion/tree") return method(request, "GET", () => notionTree(context));
  if (path === "/api/notion/page") return method(request, "GET", () => notionPage(url, context));
  if (path === "/api/notion/search") return method(request, "GET", () => notionSearch(url, context));
  if (path === "/api/notion/users") {
    return method(request, "GET", async () => {
      if (!context.deps.notionUsers) notSupported();
      return json({ users: await context.deps.notionUsers() });
    });
  }
  if (path === "/api/notion/database") {
    return method(request, "GET", () => notionDatabase(url, context));
  }
  if (path === "/api/notion/asset-url") return method(request, "GET", () => notionAssetUrl(url, context));
  if (path === "/api/notion/asset") return method(request, "GET", () => notionAsset(url, context));
  if (path === "/api/actions/notion-update-block") {
    return method(request, "POST", () => notionMutation(request, context, "notionUpdateBlock", NotionUpdateBlockSchema));
  }
  if (path === "/api/actions/notion-append-block") {
    return method(request, "POST", () => notionMutation(request, context, "notionAppendBlock", NotionAppendBlockSchema));
  }
  if (path === "/api/actions/notion-table-edit") {
    return method(request, "POST", () => notionMutation(request, context, "notionTableEdit", NotionTableEditSchema));
  }
  if (path === "/api/actions/notion-relocate-blocks") {
    return method(request, "POST", () => notionMutation(request, context, "notionRelocateBlocks", NotionRelocateBlocksSchema));
  }
  if (path === "/api/actions/notion-patch-block") {
    return method(request, "POST", () => notionMutation(request, context, "notionPatchBlock", NotionPatchBlockSchema));
  }
  if (path === "/api/actions/notion-create-blocks") {
    return method(request, "POST", () => notionMutation(request, context, "notionCreateBlocks", NotionCreateBlocksSchema));
  }
  if (path === "/api/actions/notion-restore-blocks") {
    return method(request, "POST", () => notionMutation(request, context, "notionRestoreBlocks", NotionRestoreBlocksSchema));
  }
  if (path === "/api/actions/notion-upload-file") {
    return method(request, "POST", () => notionMutation(request, context, "notionUploadFile", NotionUploadFileSchema));
  }
  if (path === "/api/actions/notion-page-meta") {
    return method(request, "POST", () => notionMutation(request, context, "notionPageMeta", NotionPageMetaSchema));
  }
  if (path === "/api/actions/notion-duplicate-page") {
    return method(request, "POST", () => notionMutation(request, context, "notionDuplicatePage", NotionDuplicatePageSchema));
  }
  if (path === "/api/actions/notion-db-schema") {
    return method(request, "POST", () => notionMutation(request, context, "notionDbSchema", NotionDbSchemaSchema));
  }
  if (path === "/api/actions/notion-create-database") {
    return method(request, "POST", () => notionMutation(request, context, "notionCreateDatabase", NotionCreateDatabaseSchema));
  }
  if (path === "/api/actions/notion-db-cell") {
    return method(request, "POST", () => notionMutation(request, context, "notionDbCell", NotionDbCellSchema));
  }
  if (path === "/api/actions/notion-db-add-row") {
    return method(request, "POST", () => notionMutation(request, context, "notionDbAddRow", NotionDbAddRowSchema));
  }
  if (path === "/api/actions/notion-db-delete-row") {
    return method(request, "POST", () => notionMutation(request, context, "notionDbDeleteRow", NotionDbDeleteRowSchema));
  }
  if (path === "/api/actions/notion-delete-block") {
    return method(request, "POST", () => notionMutation(request, context, "notionDeleteBlock", NotionDeleteBlockSchema));
  }
  if (path === "/api/actions/notion-move-block") {
    return method(request, "POST", () => notionMutation(request, context, "notionMoveBlock", NotionMoveBlockSchema));
  }
  if (path === "/api/actions/notion-duplicate-block") {
    return method(request, "POST", () => notionMutation(request, context, "notionDuplicateBlock", NotionDuplicateBlockSchema));
  }
  if (path === "/api/actions/notion-patch-title") {
    return method(request, "POST", () => notionMutation(request, context, "notionPatchTitle", NotionPatchTitleSchema));
  }
  if (path === "/api/actions/notion-create-page") {
    return method(request, "POST", () => notionMutation(request, context, "notionCreatePage", NotionCreatePageSchema));
  }
  if (path === "/api/actions/notion-move-page") {
    return method(request, "POST", () => notionMutation(request, context, "notionMovePage", NotionMovePageSchema));
  }
  if (path === "/api/actions/notion-archive-page") {
    return method(request, "POST", () => notionMutation(request, context, "notionArchivePage", NotionArchivePageSchema));
  }


  if (path === "/api/deck/bridge/apps") {
    return method(request, "GET", async () => json(await deck(context).bridgeApps()));
  }
  if (path === "/api/deck/bridge/send") {
    return method(request, "POST", async () => {
      const body = DeckBridgeSendBodySchema.parse(await readJson(request));
      return json(await deck(context).bridgeSend(body));
    });
  }
  if (path === "/api/deck/bridge/replies") {
    return method(request, "POST", async () => {
      const body = DeckBridgeRepliesBodySchema.parse(await readJson(request));
      return json(await deck(context).bridgeReplies(body));
    });
  }
  if (path === "/api/deck/grok-bot/agents") {
    return method(request, "GET", async () => {
      const port = deck(context);
      if (!port.grokBotAgents) return apiError(501, "NOT_IMPLEMENTED", "本机不支持 Grok Bot 专岗查询");
      return json(await port.grokBotAgents());
    });
  }
  if (path === "/api/deck/grok-bot/open") {
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.grokBotOpen) return apiError(501, "NOT_IMPLEMENTED", "本机不支持唤起 Grok Bot");
      return json(await port.grokBotOpen());
    });
  }
  if (path === "/api/deck/grok-bot/tasks") {
    if (request.method === "GET") {
      const port = deck(context);
      if (!port.grokBotTasks) return apiError(501, "NOT_IMPLEMENTED", "本机不支持 Grok Bot 任务列表");
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit !== null && /^\d+$/u.test(rawLimit) ? Number(rawLimit) : undefined;
      return json(await port.grokBotTasks(limit));
    }
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.grokBotDispatch) return apiError(501, "NOT_IMPLEMENTED", "本机不支持 Grok Bot 派活");
      const body = DeckGrokBotDispatchBodySchema.parse(await readJson(request));
      return json(await port.grokBotDispatch(body));
    });
  }
  const grokTaskFollowup = /^\/api\/deck\/grok-bot\/tasks\/([^/]+)\/followup$/u.exec(path);
  if (grokTaskFollowup) {
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.grokBotFollowup) return apiError(501, "NOT_IMPLEMENTED", "本机不支持 Grok Bot 追问");
      let taskId: string;
      try {
        taskId = decodeURIComponent(grokTaskFollowup[1] ?? "");
      } catch {
        return apiError(400, "INVALID_INPUT", "任务 ID 编码不合法");
      }
      const body = DeckGrokBotFollowupBodySchema.parse(await readJson(request));
      return json(await port.grokBotFollowup(taskId, body));
    });
  }
  const grokTaskDetail = /^\/api\/deck\/grok-bot\/tasks\/([^/]+)$/u.exec(path);
  if (grokTaskDetail) {
    return method(request, "GET", async () => {
      const port = deck(context);
      if (!port.grokBotTask) return apiError(501, "NOT_IMPLEMENTED", "本机不支持 Grok Bot 任务查询");
      let taskId: string;
      try {
        taskId = decodeURIComponent(grokTaskDetail[1] ?? "");
      } catch {
        return apiError(400, "INVALID_INPUT", "任务 ID 编码不合法");
      }
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const found = await port.grokBotTask(taskId, refresh);
      if (!found) return apiError(404, "NOT_FOUND", `找不到 Grok Bot 任务：${taskId}`);
      return json(found);
    });
  }
  if (path === "/api/deck/tty7/conversation") {
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.conversation) return apiError(503, "SOURCE_UNAVAILABLE", "当前设备不支持会话视图");
      return json(await port.conversation(ConversationRequestSchema.parse(await readJson(request)), url.searchParams.get("deviceId")?.trim() || undefined));
    });
  }
  if (path === "/api/deck/tty7/sessions") {
    return method(request, "GET", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      return json(await deck(context).tty7Sessions(deviceId));
    });
  }
  if (path === "/api/deck/tty7/delete") {
    return method(request, "POST", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const body = DeckTty7DeleteBodySchema.parse(await readJson(request));
      return json(await deck(context).tty7Delete(body.pane, deviceId));
    });
  }
  if (path === "/api/deck/tty7/rename") {
    return method(request, "POST", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const body = DeckTty7RenameBodySchema.parse(await readJson(request));
      return json(await deck(context).tty7Rename(body, deviceId));
    });
  }
  if (path === "/api/deck/tty7/viewing") {
    return method(request, "POST", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const body = DeckTty7ViewingBodySchema.parse(await readJson(request));
      return json(await deck(context).tty7Viewing(body, deviceId));
    });
  }
  if (path === "/api/deck/notices") {
    return method(request, "GET", async () => json(await deck(context).notices()));
  }
  if (path === "/api/deck/notices/dismiss") {
    return method(request, "POST", async () => {
      const body = DeckNoticeDismissBodySchema.parse(await readJson(request));
      const port = deck(context);
      if (!port.noticeDismiss) throw new HttpError(404, "NOT_FOUND", "当前服务不支持关闭会话提醒");
      return json(await port.noticeDismiss(body));
    });
  }
  if (path === "/api/deck/tty7/screen") {
    return method(request, "GET", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const pane = z.coerce.number().int().nonnegative().parse(url.searchParams.get("pane") ?? "");
      const lines = url.searchParams.get("lines");
      return json(
        await deck(context).tty7Screen(pane, lines === null ? undefined : z.coerce.number().int().min(1).max(400).parse(lines), deviceId),
      );
    });
  }
  if (path === "/api/deck/tty7/send") {
    return method(request, "POST", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const body = DeckTty7SendBodySchema.parse(await readJson(request));
      return json(await deck(context).tty7Send(body, deviceId));
    });
  }
  if (path === "/api/deck/tty7/start") {
    return method(request, "POST", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const body = DeckTty7StartBodySchema.parse(await readJson(request));
      return json(await deck(context).tty7Start(body, deviceId));
    });
  }
  if (path === "/api/deck/tty7/paste-image") {
    return method(request, "POST", async () => {
      const deviceId = url.searchParams.get("deviceId")?.trim() || undefined;
      const contentType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (contentType === "") throw new HttpError(400, "INVALID_INPUT", "缺少图片类型");
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength === 0) throw new HttpError(400, "INVALID_INPUT", "没有图片内容");
      if (buffer.byteLength > PASTE_IMAGE_LIMIT) throw new HttpError(413, "INVALID_INPUT", "图片超过 10 MB");
      return json(await deck(context).tty7PasteImage(new Uint8Array(buffer), contentType, deviceId));
    });
  }
  if (path === "/api/deck/dsh/login") {
    if (request.method === "GET") return json(await deck(context).dshLogin());
    if (request.method === "POST") {
      const body = DeckDshLoginBodySchema.parse(await readJson(request));
      return json(await deck(context).dshLoginAction(body));
    }
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/deck/dsh") {
    return method(request, "GET", async () => json(await deck(context).dshWeb(url.searchParams.get("retry") === "1")));
  }
  if (path === "/api/deck/t3/device") {
    return method(request, "GET", async () => {
      const id = url.searchParams.get("id") ?? "";
      if (id === "") return apiError(400, "INVALID_INPUT", "缺少设备 id");
      const port = deck(context);
      if (!port.t3DeviceFrame) notSupported();
      try {
        return json({ state: "ready", frameUrl: await port.t3DeviceFrame(id) });
      } catch (error) {
        return json({ state: "error", reason: error instanceof Error ? error.message : "连不上对端设备的 T3" });
      }
    });
  }
  const deviceInfo = /^\/api\/deck\/devices\/([^/]+)\/(thumbnail|services)$/u.exec(path);
  if (deviceInfo) {
    return method(request, "GET", async () => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(deviceInfo[1]!);
      } catch {
        return apiError(400, "INVALID_INPUT", "设备 id 编码无效");
      }
      const deviceId = z.string().trim().min(1).max(200).parse(decoded);
      const port = deck(context);
      if (!port.deviceInfo) notSupported();
      try {
        return await port.deviceInfo(deviceId, deviceInfo[2] === "thumbnail" ? "thumbnail" : "services");
      } catch (error) {
        return apiError(409, "UNAVAILABLE", error instanceof Error ? error.message : "无法获取设备信息");
      }
    });
  }
  const phoneFiles = /^\/api\/deck\/devices\/([^/]+)\/files$/u.exec(path);
  if (phoneFiles) {
    return method(request, "POST", async () => {
      const body = DeckPhoneFileBodySchema.parse(await readJson(request));
      let deviceId: string;
      try {
        deviceId = decodeURIComponent(phoneFiles[1]!);
      } catch {
        return apiError(400, "INVALID_INPUT", "设备 id 编码无效");
      }
      const port = deck(context);
      if (!port.sendPhoneFile) notSupported();
      try {
        return json(await port.sendPhoneFile(deviceId, body.path));
      } catch (error) {
        return apiError(409, "UNAVAILABLE", error instanceof Error ? error.message : "发送文件失败");
      }
    });
  }
  const phoneFile = /^\/api\/deck\/phone-files\/([a-f0-9]{32})$/u.exec(path);
  if (phoneFile) {
    return method(request, "GET", async () => {
      const port = deck(context);
      if (!port.phoneFile) notSupported();
      const view = await port.phoneFile(phoneFile[1]!);
      return view ? json(view) : apiError(404, "NOT_FOUND", "没有这次发送，或已过期");
    });
  }
  if (path === "/api/deck/browser") {
    return method(request, "POST", async () => {
      const body = DeckDeviceBrowserBodySchema.parse(await readJson(request));
      const port = deck(context);
      if (!port.deviceBrowser) notSupported();
      try {
        return json(await port.deviceBrowser(body));
      } catch (error) {
        return apiError(409, "UNAVAILABLE", error instanceof Error ? error.message : "打不开设备浏览器");
      }
    });
  }
  if (path === "/api/deck/t3") {
    return method(request, "GET", async () => {
      const probed = await probeT3Web(url.searchParams.get("url") ?? "");
      // T3 自己禁止被嵌入时，转发会去掉这些头，所以只要转发起得来就仍可用。
      if (probed.state !== "ready" && !(probed.state === "error" && probed.reason === "frame-blocked")) return json(probed);
      const frameUrl = context.deps.deck?.t3Frame?.(probed.url) ?? null;
      if (frameUrl === null) return json(probed);
      return json({ state: "ready", url: probed.url, frameUrl });
    });
  }
  if (path === "/api/deck/muse") {
    return method(request, "GET", async () => {
      const port = deck(context);
      if (!port.museOverview) notSupported();
      return json(await port.museOverview());
    });
  }
  if (path === "/api/deck/muse/session") {
    return method(request, "GET", async () => {
      const port = deck(context);
      if (!port.museSession) notSupported();
      const id = url.searchParams.get("id") ?? undefined;
      const found = await port.museSession(id);
      if (!found) return apiError(404, "NOT_FOUND", "找不到该 Muse 会话");
      return json(found);
    });
  }
  if (path === "/api/deck/muse/action") {
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.museAction) notSupported();
      const body = DeckMuseActionBodySchema.parse(await readJson(request));
      return json(await port.museAction(body));
    });
  }
  if (path === "/api/deck/muse/send") {
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.museSend) notSupported();
      const body = DeckMuseSendBodySchema.parse(await readJson(request));
      return json(await port.museSend(body));
    });
  }
  if (path === "/api/deck/telegram/enroll-invite") {
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.telegramEnrollInvite) notSupported();
      return json(await port.telegramEnrollInvite());
    });
  }
  if (path === "/api/deck/telegram") {
    if (request.method === "GET") {
      return method(request, "GET", async () => {
        const port = deck(context);
        if (!port.telegramStatus) notSupported();
        return json(await port.telegramStatus());
      });
    }
    return method(request, "POST", async () => {
      const port = deck(context);
      if (!port.telegramAction) notSupported();
      const body = DeckTelegramActionBodySchema.parse(await readJson(request));
      return json(await port.telegramAction(body));
    });
  }
  if (path === "/api/dispatch/devices") {
    return method(request, "GET", async () => {
      const port = dispatchPort(context);
      return json(await port.devices());
    });
  }
  if (path === "/api/dispatch/threads") {
    return method(request, "POST", async () => {
      const port = dispatchPort(context);
      const body = DispatchStartThreadBodySchema.parse(await readJson(request));
      return json(await port.startThread(body));
    });
  }
  if (path === "/api/dispatch/outbox") {
    return method(request, "GET", async () => {
      const port = dispatchPort(context);
      return json(await port.outbox());
    });
  }
  const dispatchFollowupMatch = /^\/api\/dispatch\/outbox\/([^/]+)\/followup$/u.exec(path);
  if (dispatchFollowupMatch) {
    const dispatchId = decodeURIComponent(dispatchFollowupMatch[1] ?? "");
    if (dispatchId.length === 0) return apiError(404, "NOT_FOUND", "找不到这个派活记录");
    return method(request, "POST", async () => {
      const port = dispatchPort(context);
      const body = DispatchFollowupBodySchema.parse(await readJson(request));
      return json(await port.followup(dispatchId, body));
    });
  }
  const dispatchOutboxMatch = /^\/api\/dispatch\/outbox\/([^/]+)$/u.exec(path);
  if (dispatchOutboxMatch) {
    const dispatchId = decodeURIComponent(dispatchOutboxMatch[1] ?? "");
    if (dispatchId.length === 0) return apiError(404, "NOT_FOUND", "找不到这个派活记录");
    return method(request, "GET", async () => {
      const port = dispatchPort(context);
      const refresh = url.searchParams.get("refresh") === "1";
      const item = await port.getOutbox(dispatchId, { refresh });
      if (!item) return apiError(404, "NOT_FOUND", "找不到这个派活记录");
      return json(item);
    });
  }
  if (path === "/api/dispatch/send") {
    return method(request, "POST", async () => {
      const port = dispatchPort(context);
      const body = DispatchSendBodySchema.parse(await readJson(request));
      return json(await port.send(body));
    });
  }
  if (path === "/api/dispatch/policy") {
    if (request.method === "GET") {
      const port = dispatchPort(context);
      return json(await port.policy());
    }
    if (request.method === "PUT") {
      const port = dispatchPort(context);
      const body = DispatchPolicyPutBodySchema.parse(await readJson(request));
      return json(await port.updatePolicy(body));
    }
    return methodNotAllowed("GET, PUT");
  }
  if (path === "/api/dispatch/trust-device") {
    return method(request, "POST", async () => {
      const port = dispatchPort(context);
      if (!port.trustDevice) notSupported();
      const body = DispatchTrustDeviceBodySchema.parse(await readJson(request));
      return json(await port.trustDevice(body));
    });
  }
  if (path === "/api/dispatch/devices/rename") {
    return method(request, "POST", async () => {
      const port = dispatchPort(context);
      if (!port.renameDevice) notSupported();
      const body = DispatchRenameDeviceBodySchema.parse(await readJson(request));
      return json(await port.renameDevice(body));
    });
  }
  if (path === "/api/dispatch/rd/ocr") {
    return method(request, "POST", async () => {
      try {
        return json({ text: await recognizeFrame(request) });
      } catch (error) {
        throw new HttpError(400, "INVALID_INPUT", error instanceof Error ? error.message : "识别失败");
      }
    });
  }
  if (path === "/api/dispatch/rd/save") {
    // 远程桌面下载落盘：控制端把收到的文件分片依次写入本机「下载」文件夹。
    return method(request, "POST", async () => {
      const token = url.searchParams.get("token") ?? "";
      if (url.searchParams.get("abort") === "1") {
        await rdDownloadSink().abort(token);
        return json({ ok: true });
      }
      const name = url.searchParams.get("name") ?? "file";
      const offset = Number(url.searchParams.get("offset") ?? "0");
      if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "INVALID_INPUT", "offset 无效");
      const buffer = await request.arrayBuffer();
      try {
        return json(
          await rdDownloadSink().append({
            token,
            name,
            offset,
            bytes: new Uint8Array(buffer),
            final: url.searchParams.get("final") === "1",
          }),
        );
      } catch (error) {
        throw new HttpError(400, "INVALID_INPUT", error instanceof Error ? error.message : String(error));
      }
    });
  }
  if (path === "/api/dispatch/turn") {
    return method(request, "GET", async () => {
      const port = dispatchPort(context);
      if (!port.turn) notSupported();
      return json(await port.turn());
    });
  }
  if (path === "/api/dispatch/rd/events") {
    return method(request, "GET", async () => {
      const port = dispatchPort(context);
      if (!port.subscribeRdEvents) notSupported();
      const subscribe = port.subscribeRdEvents.bind(port);
      const encoder = new TextEncoder();
      let unsubscribe = (): void => undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const finish = (): void => {
            if (closed) return;
            closed = true;
            unsubscribe();
            if (heartbeat !== undefined) clearInterval(heartbeat);
            try {
              controller.close();
            } catch {
              // Consumer already disconnected.
            }
          };
          const push = (payload: unknown): void => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            } catch {
              finish();
            }
          };
          unsubscribe = subscribe((ev) => push(ev));
          try {
            controller.enqueue(encoder.encode(": ready\n\n"));
          } catch {
            finish();
            return;
          }
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": ping\n\n"));
            } catch {
              finish();
            }
          }, 20_000);
          heartbeat.unref?.();
          if (request.signal.aborted) {
            finish();
            return;
          }
          request.signal.addEventListener("abort", finish, { once: true });
        },
        cancel() {
          unsubscribe();
          if (heartbeat !== undefined) clearInterval(heartbeat);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    });
  }
  if (path === "/api/deck/muse/stream") {
    return method(request, "GET", async () => {
      const port = deck(context);
      if (!port.museSubscribe || !port.museOverview) notSupported();
      const initial = await port.museOverview();
      const subscribe = port.museSubscribe.bind(port);
      const encoder = new TextEncoder();
      let unsubscribe = (): void => undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const finish = (): void => {
            if (closed) return;
            closed = true;
            unsubscribe();
            if (heartbeat !== undefined) clearInterval(heartbeat);
            try {
              controller.close();
            } catch {
              // Consumer already disconnected.
            }
          };
          const push = (payload: unknown): void => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            } catch {
              finish();
            }
          };
          unsubscribe = subscribe((ev) => push(ev));
          push({ type: "overview", overview: initial });
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": ping\n\n"));
            } catch {
              finish();
            }
          }, 20_000);
          heartbeat.unref?.();
          if (request.signal.aborted) {
            finish();
            return;
          }
          request.signal.addEventListener("abort", finish, { once: true });
        },
        cancel() {
          unsubscribe();
          if (heartbeat !== undefined) clearInterval(heartbeat);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    });
  }
  if (path === "/api/status") return method(request, "GET", () => status(context));
  if (path === "/api/quota") return method(request, "GET", () => json(context.deps.quota?.() ?? EMPTY_QUOTA));
  if (path === "/api/reminders") return method(request, "GET", () => reminders(url, context));
  if (path === "/api/reminder-detail") return method(request, "GET", () => reminderDetail(url, context));
  if (path === "/api/activity") return method(request, "POST", () => activity(request, context));
  if (path === "/api/actions/reminder") {
    return method(request, "POST", () => reminderAction(request, context));
  }
  if (path === "/api/actions/reminder-reply") {
    return method(request, "POST", () => reminderReply(request, context));
  }
  if (path === "/api/actions/sync") return method(request, "POST", () => sync(context));
  if (path === "/api/actions/morning-digest") {
    return method(request, "POST", () => regenerateMorningDigest(context));
  }
  if (path === "/api/actions/consolidate") {
    return method(request, "POST", () => consolidate(request, context));
  }
  if (path === "/api/actions/topics-reorganize/plan") {
    return method(request, "POST", () => planReorganize(request, context));
  }
  if (path === "/api/actions/topics-reorganize/status") {
    return method(request, "GET", () => reorganizeStatus(context));
  }
  if (path === "/api/actions/topics-reorganize/apply") {
    return method(request, "POST", () => applyReorganize(request, context));
  }
  if (path === "/api/actions/upload") {
    return method(request, "POST", () => upload(request, context));
  }
  if (path === "/api/actions/todo") return method(request, "POST", () => todo(request, context));
  if (path === "/api/actions/conclusion") {
    return method(request, "POST", () => conclusion(request, context));
  }
  if (path === "/api/memory/items") return method(request, "GET", async () => {
    const filter = url.searchParams.get("filter") ?? "recent";
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const offset = z.coerce.number().int().nonnegative().parse(url.searchParams.get("offset") ?? 0);
    const items = (context.deps.memoryItems?.() ?? []).filter(item =>
      (filter === "lessons" ? item.kind === "lesson" && item.status === "active" && !item.disputedWith.length && item.sensitivity !== "sensitive" :
        filter === "pinned" ? item.pinned && item.status === "active" :
        filter === "disputed" ? item.status === "disputed" :
        filter === "history" ? item.status === "retired" || item.status === "superseded" : item.status === "active")
      && (!q || [item.text, item.topic, item.kind].some(t => t?.toLowerCase().includes(q)))
    ).sort((a,b) => b.validFrom.localeCompare(a.validFrom));
    return json({ items: items.slice(offset, offset + 50), total: items.length, gate: await currentMemoryGate(context) });
  });
  if (path === "/api/memory/review") return method(request, "POST", () => memoryReview(request, context));
  if (path === "/api/memory/gate") return method(request, "GET", () => memoryGateRoute(context));
  if (path === "/api/memory") return method(request, "POST", () => memoryRemember(request, context));
  if (path === "/api/memory/action") return method(request, "POST", () => memoryAction(request, context));
  const topicMatch = /^\/api\/topics\/([^/]+)$/u.exec(path);
  if (topicMatch) {
    const id = decodeURIComponent(topicMatch[1] ?? "");
    if (id.length === 0) return apiError(404, "NOT_FOUND", "话题不存在");
    if (request.method === "GET") return readTopic(id, context);
    if (request.method === "POST") return mutateTopic(id, request, context);
    return methodNotAllowed("GET, POST");
  }
  return apiError(404, "NOT_FOUND", "找不到接口");
}

function method(
  request: Request,
  allowed: string,
  run: () => Response | Promise<Response>,
): Response | Promise<Response> {
  if (request.method !== allowed) return methodNotAllowed(allowed);
  return run();
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, "METHOD_NOT_ALLOWED", "方法不被允许", { allow });
}

async function today(context: ApiContext): Promise<Response> {
  return json(await context.deps.today());
}

async function topics(url: URL, context: ApiContext): Promise<Response> {
  const query: TopicsQuery = {};
  const zone = url.searchParams.get("zone");
  if (zone !== null) {
    const parsed = ZONE.safeParse(zone);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "zone 只能是 active 或 history");
    }
    query.zone = parsed.data;
  }
  const statusFilter = url.searchParams.get("status");
  if (statusFilter !== null) {
    const parsed = z
      .enum(["active", "follow_up", "done", "parked"])
      .safeParse(statusFilter);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "无效的话题状态");
    query.status = parsed.data;
  }
  return json(await context.deps.topics(query));
}

async function readTopic(id: string, context: ApiContext): Promise<Response> {
  const topic = await context.deps.topic(id);
  if (!topic) return apiError(404, "NOT_FOUND", "话题不存在");
  return json(topic);
}

async function mutateTopic(
  id: string,
  request: Request,
  context: ApiContext,
): Promise<Response> {
  const body = TopicMutationBodySchema.parse(await readJson(request));
  const topic = await requireTopic(context, id);
  if (topic.mergedInto !== null) {
    throw new HttpError(409, "TOPIC_MERGED", "话题已经合并，不能再修改");
  }
  let events: UserEvent[];
  if (body.op === "rename") {
    events = [
      {
        type: "topic.renamed",
        data: {
          topicId: id,
          name: body.name,
          aliases: body.aliases ?? [...topic.aliases],
        },
      },
    ];
  } else if (body.op === "status") {
    events = [
      {
        type: "topic.status_changed",
        data: { topicId: id, status: body.status, by: "user" },
      },
    ];
  } else if (body.op === "merge") {
    if (body.intoTopicId === id) {
      throw new HttpError(400, "INVALID_INPUT", "不能把话题合并到自己");
    }
    const target = await context.deps.topic(body.intoTopicId);
    if (!target) throw new HttpError(404, "NOT_FOUND", "目标话题不存在");
    if (target.mergedInto !== null) {
      throw new HttpError(409, "TOPIC_MERGED", "目标话题已经合并到其他话题");
    }
    events = [
      {
        type: "topic.merged",
        data: { fromTopicId: id, intoTopicId: body.intoTopicId },
      },
    ];
  } else {
    const onTopic = topic.sessions.some(
      (session) => session.sessionKey === body.sessionKey,
    );
    if (!onTopic) throw new HttpError(409, "SESSION_NOT_ON_TOPIC", "会话不在这个话题里");
    const unassigned: UserEvent = {
      type: "topic.unassigned",
      data: { topicId: id, sessionKey: body.sessionKey },
    };
    if (body.target.action === "assign") {
      if (body.target.topicId === id) {
        throw new HttpError(400, "INVALID_INPUT", "会话已经在这个话题里");
      }
      const target = await requireLiveTopic(context, body.target.topicId);
      events = [
        unassigned,
        {
          type: "topic.assigned",
          data: { topicId: target.topicId, sessionKey: body.sessionKey },
        },
      ];
    } else {
      const topicId = context.createId();
      events = [
        unassigned,
        {
          type: "topic.created",
          data: {
            topicId,
            name: body.target.name,
            aliases: body.target.aliases ?? [],
          },
        },
        {
          type: "topic.assigned",
          data: { topicId, sessionKey: body.sessionKey },
        },
      ];
    }
  }
  await emitAll(context.deps.events, events);
  publish(context.hub, body.op === "split" ? ["topics", "today"] : ["topics"]);
  const response: TopicMutationResponse = { ok: true, topicId: id, events };
  return json(response);
}

async function portrait(url: URL, context: ApiContext): Promise<Response> {
  const variant = url.searchParams.get("variant") ?? "full";
  const projectQuery = url.searchParams.get("project")?.trim() ?? "";
  try {
    assertPortraitVariant(variant);
  } catch (error) {
    if (error instanceof YouBrainError) {
      throw new HttpError(400, error.code, error.message);
    }
    throw error;
  }
  const portraitFile = await context.deps.portrait(variant);
  if (!portraitFile) return apiError(404, "NOT_FOUND", "数字分身不存在");
  if (variant === "projects" && projectQuery !== "") {
    const hit = lookupProjectPortrait(portraitFile.content, projectQuery);
    return json({ ...portraitFile, content: hit.portrait });
  }
  return json(portraitFile);
}

async function savePortrait(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.savePortrait) {
    throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，暂时不能保存数字分身");
  }
  const body = PortraitSaveBodySchema.parse(await readJson(request));
  const result = await context.deps.savePortrait(body);
  publish(context.hub, ["portrait"]);
  return json(result);
}

async function portraitProposals(context: ApiContext): Promise<Response> {
  const proposals = context.deps.portraitProposals ? await context.deps.portraitProposals() : [];
  return json({ proposals });
}

async function reviewPortraitProposal(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.reviewPortraitProposal) {
    throw new HttpError(503, "SOURCE_UNAVAILABLE", "当前没有打开数字分身提案通道");
  }
  const body = PortraitProposalActionBodySchema.parse(await readJson(request));
  const result = await context.deps.reviewPortraitProposal(body);
  publish(context.hub, ["portrait"]);
  return json(result);
}

async function portraitProbes(context: ApiContext): Promise<Response> {
  const probes = context.deps.portraitProbes ? await context.deps.portraitProbes() : [];
  return json({ probes });
}

function acpgwService(context: ApiContext): NonNullable<HttpDeps["acpgw"]> {
  const service = context.deps.acpgw;
  if (!service) throw new HttpError(503, "ACPGW_UNAVAILABLE", "这台机器没有接入 acpgw");
  return service;
}

async function acpgwStatus(context: ApiContext): Promise<Response> {
  return json(await acpgwService(context).status());
}

async function acpgwModels(url: URL, context: ApiContext): Promise<Response> {
  const agent = url.searchParams.get("agent")?.trim() ?? "";
  const model = url.searchParams.get("model") ?? "";
  // agent 是 acpgw 配置里的名字；模型名可能带 / 和 :，但不该有空白和换行。
  if (!/^[\w.-]{1,64}$/u.test(agent)) throw new HttpError(400, "INVALID_INPUT", "agent 无效");
  if (model.length > 200 || /\s/u.test(model)) throw new HttpError(400, "INVALID_INPUT", "模型名无效");
  const refresh = ["1", "true"].includes(url.searchParams.get("refresh") ?? "");
  return json(await acpgwService(context).models(agent, model, refresh));
}

async function saveAcpgwStages(request: Request, context: ApiContext): Promise<Response> {
  const stages = AcpgwStagesInputSchema.parse(await readJson(request));
  return json(await acpgwService(context).save(stages));
}

async function portraitEval(context: ApiContext): Promise<Response> {
  const report = context.deps.portraitEval ? await context.deps.portraitEval() : null;
  return json({ report });
}

async function portraitEvalAction(request: Request, context: ApiContext): Promise<Response> {
  const body = PortraitEvalActionBodySchema.parse(await readJson(request));
  const { portraitEval, markPortraitEvalAdopted, dropPortraitEvalProbe } = context.deps;
  if (!portraitEval || !markPortraitEvalAdopted || !dropPortraitEvalProbe) {
    throw new HttpError(503, "SOURCE_UNAVAILABLE", "Drive 未就绪，无法处理评测题");
  }
  if (body.action === "drop") {
    const report = await dropPortraitEvalProbe(body.id);
    publish(context.hub, ["portrait"]);
    return json({ ok: true, report });
  }
  const current = await portraitEval();
  const probe = current?.probes.find((item) => item.id === body.id);
  if (!probe) throw new HttpError(404, "NOT_FOUND", `上次评测里没有 ${body.id}`);
  if (!probe.canAdopt || !probe.fix) {
    throw new HttpError(409, "CONFLICT", `${body.id} 没有可采纳的人格修正建议`);
  }
  // 采纳就是替用户记一条分身修正，和手写的修正走同一条路：下次每日提炼合入人格分身。
  // 上次写了修正、却没来得及在明细上标记（或两端同时点了采纳）时，沿用已有的那条，不再记第二条。
  const correction = fixCorrection(probe.fix);
  const existing = (await context.deps.portraitCorrections("full")).find(
    (item) => item.section === correction.section && item.text === correction.text,
  );
  const correctionId = existing?.correctionId ?? context.createId();
  if (!existing) {
    const events: UserEvent[] = [
      { type: "portrait.correction", data: { correctionId, variant: "full", ...correction } },
    ];
    await emitAll(context.deps.events, events);
  }
  const report = await markPortraitEvalAdopted(body.id, correctionId);
  publish(context.hub, ["portrait"]);
  return json({ ok: true, report });
}

async function reviewPortraitProbe(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.reviewPortraitProbe) {
    throw new HttpError(503, "SOURCE_UNAVAILABLE", "当前没有打开评测题审核通道");
  }
  const body = PortraitProbeActionBodySchema.parse(await readJson(request));
  const result = await context.deps.reviewPortraitProbe(body);
  publish(context.hub, ["portrait"]);
  return json(result);
}

async function snapshots(context: ApiContext): Promise<Response> {
  return json({ snapshots: await context.deps.portraitSnapshots() });
}

async function portraitCorrections(url: URL, context: ApiContext): Promise<Response> {
  const raw = url.searchParams.get("variant");
  const variant = raw === null ? undefined : raw.trim();
  if (variant !== undefined) await requirePortraitVariant(context, variant);
  return json({ corrections: await context.deps.portraitCorrections(variant) });
}

async function addPortraitCorrection(request: Request, context: ApiContext): Promise<Response> {
  const parsed = PortraitCorrectionBodySchema.safeParse(await readJson(request));
  if (!parsed.success) {
    throw new HttpError(400, "INVALID_INPUT", correctionBodyMessage(parsed.error));
  }
  const section = parsed.data.section.trim();
  const text = parsed.data.text.trim();
  if (section.length < 1 || section.length > SECTION_LIMIT) {
    throw new HttpError(400, "INVALID_INPUT", SECTION_MESSAGE);
  }
  if (text.length < 1 || text.length > TEXT_LIMIT) {
    throw new HttpError(400, "INVALID_INPUT", TEXT_MESSAGE);
  }
  const variant = (parsed.data.variant ?? "full").trim();
  await requirePortraitVariant(context, variant);
  const correctionId = context.createId();
  const events: UserEvent[] = [
    {
      type: "portrait.correction",
      data: { correctionId, variant, section, text },
    },
  ];
  await emitAll(context.deps.events, events);
  publish(context.hub, ["portrait"]);
  const listed = await context.deps.portraitCorrections(variant);
  const correction = listed.find((item) => item.correctionId === correctionId);
  if (!correction) throw new HttpError(500, "INTERNAL_ERROR", "纠正没有写入");
  const response: PortraitCorrectionResult = { ok: true, correction };
  return json(response);
}

async function requirePortraitVariant(context: ApiContext, variant: string): Promise<void> {
  try {
    assertPortraitVariant(variant);
  } catch (error) {
    if (error instanceof YouBrainError) throw new HttpError(400, error.code, error.message);
    throw error;
  }
  const config = await context.deps.readConfig();
  if (!config.portrait.variants.some((item) => item.id === variant)) {
    throw new HttpError(400, "INVALID_INPUT", VARIANT_MESSAGE);
  }
}

function correctionBodyMessage(error: z.ZodError): string {
  const fields = new Set(error.issues.map((issue) => String(issue.path[0])));
  if (fields.has("variant") && !fields.has("section") && !fields.has("text")) return VARIANT_MESSAGE;
  if (fields.has("section") && !fields.has("text")) return SECTION_MESSAGE;
  if (fields.has("text") && !fields.has("section")) return TEXT_MESSAGE;
  return "纠正内容不完整";
}

async function search(url: URL, context: ApiContext): Promise<Response> {
  const q = url.searchParams.get("q");
  if (q === null || q.trim() === "") {
    throw new HttpError(400, "INVALID_INPUT", "缺少搜索词");
  }
  const request: SearchRequest = { query: q };
  const limit = url.searchParams.get("limit");
  if (limit !== null) {
    const parsed = SEARCH_LIMIT.safeParse(limit);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "limit 必须是 1 到 50 的整数");
    }
    request.limit = parsed.data;
  }
  const from = url.searchParams.get("from");
  if (from !== null && from !== "") request.from = from;
  const to = url.searchParams.get("to");
  if (to !== null && to !== "") request.to = to;
  // remote=false：只查本地索引（自动补全这类要快的场景）。
  if (url.searchParams.get("remote") === "false") request.remote = false;
  const sources = [
    ...url.searchParams.getAll("sources"),
    ...url.searchParams.getAll("source"),
  ].flatMap((value) => value.split(",").map((item) => item.trim()).filter(Boolean));
  if (sources.length > 0) request.sources = sources;
  const [indexed, recent] = await Promise.all([
    context.deps.search(request),
    context.deps.recentSessions?.(request).catch(() => []),
  ]);
  if (!recent?.length) return json(indexed);
  const seen = new Set(recent.map((hit) => `${hit.source}:${hit.conversationId}`));
  const others = indexed.results.filter((hit) => !seen.has(`${hit.source}:${hit.conversationId}`));
  return json({ ...indexed, results: [...recent, ...others].slice(0, request.limit ?? 10) });
}

async function devices(context: ApiContext): Promise<Response> {
  return json({ devices: await context.deps.devices() });
}

/** 会话原文（指挥台 @ 引用展开用）；Drive 未接或会话不存在如实报错。 */
async function sessionContent(url: URL, context: ApiContext): Promise<Response> {
  if (!context.deps.sessionContent) driveUnavailable();
  const source = url.searchParams.get("source")?.trim() ?? "";
  const conversationId = url.searchParams.get("conversationId")?.trim() ?? "";
  const sessionKey = url.searchParams.get("sessionKey")?.trim() ?? "";
  if (source === "" || (conversationId === "" && sessionKey === "")) {
    throw new HttpError(400, "INVALID_INPUT", "缺少 source，以及 conversationId 或 sessionKey");
  }
  return json(
    await context.deps.sessionContent({
      source,
      ...(conversationId !== "" ? { conversationId } : {}),
      ...(sessionKey !== "" ? { sessionKey } : {}),
    }),
  );
}

export function referencePortsFromDeps(deps: HttpDeps): ReferencePorts {
  const deckPort = deps.deck;
  return {
    ...(deckPort ? { tty7Sessions: () => deckPort.tty7Sessions(), tty7Screen: (pane, lines) => deckPort.tty7Screen(pane, lines) } : {}),
    today: () => deps.today(),
    recentSessions: deps.recentSessions,
    search: (query) => deps.search(query),
    ...(deps.sessionContent ? { sessionContent: (input) => deps.sessionContent!(input) } : {}),
    topics: (query) => deps.topics(query),
    topic: (id) => deps.topic(id),
    ...(deps.notionSearch ? { notionSearch: (query, limit) => deps.notionSearch!(query, limit) } : {}),
    ...(deps.notionRecent ? { notionRecent: (limit) => deps.notionRecent!(limit) } : {}),
    ...(deps.notionPage ? { notionPage: (pageId) => deps.notionPage!(pageId) } : {}),
    ...(deps.notionDatabase ? { notionDatabase: (databaseId) => deps.notionDatabase!(databaseId) } : {}),
  };
}

function referencePorts(context: ApiContext): ReferencePorts {
  return referencePortsFromDeps(context.deps);
}

function parseReferenceKinds(raw: string | null): ReferenceKind[] | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parts = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const parsed = z.array(ReferenceKindSchema).safeParse(parts);
  if (!parsed.success) {
    throw new HttpError(400, "INVALID_INPUT", "无效的引用类型，允许：tty7、session、topic、kb");
  }
  return parsed.data;
}

async function referenceCandidates(url: URL, context: ApiContext): Promise<Response> {
  const query = url.searchParams.get("q") ?? "";
  const kinds = parseReferenceKinds(url.searchParams.get("kinds"));
  const limitRaw = url.searchParams.get("limit");
  let limit: number | undefined;
  if (limitRaw !== null && limitRaw !== "") {
    const parsed = SEARCH_LIMIT.safeParse(limitRaw);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_INPUT", "limit 必须是 1 到 50 的整数");
    }
    limit = parsed.data;
  }
  const candidates = await listReferenceCandidates(
    {
      query,
      ...(kinds !== undefined ? { kinds } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
    referencePorts(context),
  );
  return json({ candidates });
}

function parseOptionalKind(raw: string | null): ReferenceKind | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = ReferenceKindSchema.safeParse(raw.trim());
  if (!parsed.success) {
    throw new HttpError(400, "INVALID_INPUT", "无效的引用类型，允许：tty7、session、topic、kb");
  }
  return parsed.data;
}

async function referenceContent(url: URL, context: ApiContext): Promise<Response> {
  const uri = url.searchParams.get("uri")?.trim() || undefined;
  const kind = parseOptionalKind(url.searchParams.get("kind"));
  const id = url.searchParams.get("id")?.trim() || undefined;
  const query = url.searchParams.get("q")?.trim() || undefined;
  const label = url.searchParams.get("label")?.trim() || undefined;
  if (uri === undefined && query === undefined && !(kind !== undefined && id !== undefined)) {
    throw new HttpError(400, "INVALID_INPUT", "缺少 uri、kind+id 或 q");
  }
  const resolved = await resolveReference(
    {
      ...(uri !== undefined ? { uri } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(label !== undefined ? { label } : {}),
    },
    referencePorts(context),
  );
  if (!resolved.content) {
    return apiError(404, "NOT_FOUND", "找不到匹配的引用内容");
  }
  return json(resolved.content);
}

async function referenceMaterialize(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.outputDir) notSupported();
  const body = ReferenceMaterializeBodySchema.parse(await readJson(request));
  const resolved = await resolveReference(body, referencePorts(context));
  if (!resolved.content) {
    return apiError(404, "NOT_FOUND", "找不到匹配的引用内容");
  }
  if (resolved.content.error !== undefined) {
    const isInvalid =
      resolved.content.error.includes("标识") || resolved.content.error.includes("缺少");
    return apiError(isInvalid ? 400 : 404, isInvalid ? "INVALID_INPUT" : "NOT_FOUND", resolved.content.error);
  }
  const materialized = await materializeReference(resolved.content, context.deps.outputDir);
  return json({ ok: true as const, ...materialized });
}

/** 供应商的可用模型（设置页的下拉数据源）；网关不可达时由 deps 抛 503。 */
async function llmModels(url: URL, context: ApiContext): Promise<Response> {
  if (!context.deps.llmModels) unavailable("LLM_MODELS_UNAVAILABLE", "该供应商不支持拉取模型列表");
  const provider = url.searchParams.get("provider")?.trim() ?? "";
  const baseUrl = url.searchParams.get("baseUrl")?.trim() ?? "";
  if (provider === "") throw new HttpError(400, "INVALID_INPUT", "缺少 provider");
  return json(
    await context.deps.llmModels({
      provider,
      ...(baseUrl !== "" ? { baseUrl } : {}),
    }),
  );
}

function driveUnavailable(): never {
  throw new HttpError(503, "DRIVE_UNAVAILABLE", "Drive 未就绪");
}

function unavailable(code: string, message: string): never {
  throw new HttpError(503, code, message);
}

async function createVirtualDevice(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.registerVirtualDevice) driveUnavailable();
  const body = VirtualDeviceCreateBodySchema.parse(await readJson(request));
  const device = await context.deps.registerVirtualDevice(
    createVirtualDeviceRecord({
      displayName: body.displayName,
      ...(body.capabilities === undefined ? {} : { capabilities: body.capabilities }),
      now: context.deps.now(),
    }),
  );
  publish(context.hub, ["devices"]);
  return json({ device });
}

async function removeVirtualDevice(deviceId: string, context: ApiContext): Promise<Response> {
  if (!context.deps.removeVirtualDevice) driveUnavailable();
  const devices = await context.deps.devices();
  const device = devices.find((item) => item.deviceId === deviceId);
  if (!device) return apiError(404, "NOT_FOUND", "设备不存在");
  if (device.kind !== "virtual") return apiError(409, "NOT_VIRTUAL", "只能移除虚拟设备");
  const roles = await context.deps.readRoles();
  if (roles.mainDevice === deviceId || roles.webProcessor === deviceId) {
    return apiError(409, "DEVICE_IN_USE", "该设备是主设备或网页会话处理设备，不能移除");
  }
  await context.deps.removeVirtualDevice(deviceId);
  publish(context.hub, ["devices"]);
  return json({ ok: true });
}

async function roles(context: ApiContext): Promise<Response> {
  return json(await context.deps.readRoles());
}

async function writeRoles(request: Request, context: ApiContext): Promise<Response> {
  const patch = await readObject(request);
  const current = await context.deps.readRoles();
  let next: Roles;
  try {
    next = parseRoles(mergeDefaults(current, patch));
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new HttpError(400, "INVALID_INPUT", error.message);
    }
    throw error;
  }
  await context.deps.writeRoles(next);
  return json(next);
}

function notSupported(): never {
  throw new HttpError(503, "NOT_SUPPORTED", "当前 daemon 不支持这个接口");
}

// ---- 指挥台（deck）----

function deck(context: ApiContext): DeckHttpPort {
  if (!context.deps.deck) notSupported();
  return context.deps.deck;
}

async function writeLlmSecret(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.writeLlmKey) notSupported();
  const body = LlmKeyPutSchema.parse(await readJson(request));
  await context.deps.writeLlmKey(body);
  const response: SecretStoredResponse = { stored: true, echoed: false, hasSecret: true };
  return json(response);
}

async function searchSettings(context: ApiContext): Promise<Response> {
  if (!context.deps.searchSettings) notSupported();
  return json(await context.deps.searchSettings());
}

async function writeSearchActive(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.writeSearchActive) notSupported();
  const body = SearchActivePutSchema.parse(await readJson(request));
  await context.deps.writeSearchActive(body);
  return json(await (context.deps.searchSettings?.() ?? Promise.resolve({ active: body.active })));
}

async function writeSearchSecret(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.writeSearchKey) notSupported();
  const body = SearchKeyPutSchema.parse(await readJson(request));
  await context.deps.writeSearchKey(body);
  const response: SecretStoredResponse = { stored: true, echoed: false, hasSecret: true };
  return json(response);
}

async function testLlm(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.testLlm) notSupported();
  const body = LlmTestBodySchema.parse(await readJson(request));
  const result: LlmTestResult = await context.deps.testLlm(body);
  return json(result);
}

/** Blocks until the browser flow ends. The daemon owns the 409 and 503 cases. */
async function googleLogin(context: ApiContext): Promise<Response> {
  if (!context.deps.googleLogin) notSupported();
  const result: GoogleLoginResult = await context.deps.googleLogin();
  return json(result);
}

async function readOAuthClient(context: ApiContext): Promise<Response> {
  if (!context.deps.readOAuthClient) notSupported();
  const body: OAuthClientPublic = await context.deps.readOAuthClient();
  return json(body);
}

async function writeOAuthClient(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.writeOAuthClient) notSupported();
  let body;
  try {
    body = OAuthClientPutSchema.parse(await readJson(request));
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new HttpError(400, "INVALID_INPUT", error.message);
    }
    throw error;
  }
  const result: OAuthClientPublic = await context.deps.writeOAuthClient(body);
  return json(result);
}

async function googleLogout(context: ApiContext): Promise<Response> {
  if (!context.deps.googleLogout) notSupported();
  const result: GoogleLogoutResult = await context.deps.googleLogout();
  return json(result);
}

async function googleSwitch(context: ApiContext): Promise<Response> {
  if (!context.deps.googleSwitch) notSupported();
  const result: GoogleLogoutResult = await context.deps.googleSwitch();
  return json(result);
}

// --- 邮箱助手 -----------------------------------------------------------

function mail(context: ApiContext): MailHttpPort {
  if (!context.deps.mail) notSupported();
  return context.deps.mail;
}

/** 只回第一条说明；整个 ZodError 会把提交的内容结构也带出去。 */
function mailInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", parsed.error.issues[0]?.message ?? "请求不合法");
  return parsed.data;
}

async function mailAccounts(request: Request, context: ApiContext): Promise<Response> {
  if (request.method === "POST") {
    return json(await mail(context).addAccount(mailInput(MailAccountAddSchema, await readJson(request))));
  }
  if (request.method === "PUT") {
    return json(await mail(context).updateAccount(mailInput(MailAccountUpdateSchema, await readJson(request))));
  }
  if (request.method === "DELETE") {
    await mail(context).removeAccount(mailInput(MailAccountRemoveSchema, await readJson(request)).id);
    return json({ ok: true });
  }
  return methodNotAllowed("POST, PUT, DELETE");
}

function mailId(url: URL): number {
  const id = Number(url.searchParams.get("id"));
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, "INVALID_INPUT", "缺少 id");
  return id;
}

async function mailMessage(url: URL, context: ApiContext): Promise<Response> {
  return json(await mail(context).message(mailId(url)));
}

async function mailUnsent(request: Request, context: ApiContext): Promise<Response> {
  if (request.method === "GET") return json({ draft: mail(context).unsent() });
  if (request.method !== "PUT") return methodNotAllowed("GET, PUT");
  mail(context).setUnsent(mailInput(MailUnsentSchema, await readJson(request)).draft);
  return json({ ok: true });
}

/** 表单里 `mail` 是 JSON，`files` 是新选的附件。 */
async function readMailForm(request: Request): Promise<{ input: MailComposeInput; uploads: MailUpload[] }> {
  // 正文里的图片是 base64，比原大小多三分之一。
  const maxBytes = Math.ceil((MAIL_SEND_MAX_BYTES * 4) / 3) + 1024 * 1024;
  if (Number(request.headers.get("content-length")) > maxBytes) throw new HttpError(413, "INVALID_INPUT", "邮件太大，请减少附件");
  let form: Awaited<ReturnType<Request["formData"]>>;
  try {
    form = await request.formData();
  } catch {
    throw new HttpError(400, "INVALID_INPUT", "邮件表单不合法");
  }
  const text = form.get("mail");
  const files = form.getAll("files");
  if (typeof text !== "string" || files.length > 100 || !files.every((item) => item instanceof File)) {
    throw new HttpError(400, "INVALID_INPUT", "邮件表单不合法");
  }
  const input = mailInput(MailComposeSchema, parseJsonBody(text));
  const uploads = await Promise.all(
    (files as File[]).map(async (file) => ({ filename: file.name, contentType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) })),
  );
  return { input, uploads };
}

async function mailSearch(url: URL, context: ApiContext): Promise<Response> {
  const query = mailInput(MailSearchQuerySchema, Object.fromEntries(url.searchParams));
  return json(
    await mail(context).search(query.q, {
      accountId: query.accountId,
      folder: query.folder,
      remote: query.remote === "1",
    }),
  );
}

// --- 知识库（Notion，只读） ---------------------------------------------

async function notionStatus(context: ApiContext): Promise<Response> {
  if (!context.deps.notionStatus) notSupported();
  return json(await context.deps.notionStatus());
}

async function writeNotionSecret(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.writeNotionKey) notSupported();
  const body = NotionKeyPutSchema.parse(await readJson(request));
  await context.deps.writeNotionKey(body);
  const response: SecretStoredResponse = { stored: true, echoed: false, hasSecret: true };
  return json(response);
}

async function notionTest(context: ApiContext): Promise<Response> {
  if (!context.deps.notionTest) notSupported();
  return json(await context.deps.notionTest());
}

async function notionSync(context: ApiContext): Promise<Response> {
  if (!context.deps.notionSync) notSupported();
  const result = await context.deps.notionSync();
  publish(context.hub, ["notion", "status"]);
  return json(result);
}

async function notionTree(context: ApiContext): Promise<Response> {
  if (!context.deps.notionTree) notSupported();
  return json(await context.deps.notionTree());
}

async function notionPage(url: URL, context: ApiContext): Promise<Response> {
  if (!context.deps.notionPage) notSupported();
  const id = url.searchParams.get("id");
  if (id === null || id.trim() === "") throw new HttpError(400, "INVALID_INPUT", "缺少 id");
  const page = await context.deps.notionPage(id.trim());
  if (!page) return apiError(404, "NOT_FOUND", "页面不存在,先同步知识库");
  return json(page);
}

async function notionSearch(url: URL, context: ApiContext): Promise<Response> {
  if (!context.deps.notionSearch) notSupported();
  const q = url.searchParams.get("q");
  if (q === null || q.trim() === "") throw new HttpError(400, "INVALID_INPUT", "缺少搜索词");
  const limitRaw = url.searchParams.get("limit");
  let limit: number | undefined;
  if (limitRaw !== null) {
    const parsed = SEARCH_LIMIT.safeParse(limitRaw);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "limit 必须是 1 到 50 的整数");
    limit = parsed.data;
  }
  return json(await context.deps.notionSearch(q, limit));
}

async function notionDatabase(url: URL, context: ApiContext): Promise<Response> {
  if (!context.deps.notionDatabase) notSupported();
  const id = url.searchParams.get("id");
  if (id === null || id.trim() === "") throw new HttpError(400, "INVALID_INPUT", "缺少 id");
  const database = await context.deps.notionDatabase(id.trim());
  if (!database) return apiError(404, "NOT_FOUND", "数据库不存在,先同步知识库");
  return json(database);
}

/** 通用 Notion 写操作:校验 body → 调 deps → 广播 notion 变更 → 返回刷新后的页面。 */
async function notionMutation<
  K extends
    | "notionUpdateBlock"
    | "notionAppendBlock"
    | "notionDeleteBlock"
    | "notionTableEdit"
    | "notionRelocateBlocks"
    | "notionPatchBlock"
    | "notionCreateBlocks"
    | "notionRestoreBlocks"
    | "notionUploadFile"
    | "notionPageMeta"
    | "notionDbCell"
    | "notionCreateDatabase"
    | "notionDbSchema"
    | "notionDuplicatePage"
    | "notionDbAddRow"
    | "notionDbDeleteRow"
    | "notionMoveBlock"
    | "notionDuplicateBlock"
    | "notionPatchTitle"
    | "notionCreatePage"
    | "notionArchivePage"
    | "notionMovePage",
  S extends z.ZodType,
>(
  request: Request,
  context: ApiContext,
  method: K,
  schema: S,
): Promise<Response> {
  if (!context.deps[method]) notSupported();
  let body: unknown;
  try {
    body = schema.parse(await readJson(request));
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new HttpError(400, "INVALID_INPUT", error.issues[0]?.message ?? "请求体不合法");
    }
    throw error;
  }
  const result = await (
    context.deps[method] as (input: unknown) => Promise<unknown>
  )(body);
  publish(context.hub, ["notion"]);
  return json(result);
}

/** 图片、视频、附件、封面的可用链接:`?block=<块 id>` 或 `?cover=<页面 id>`。 */
async function notionAssetUrl(url: URL, context: ApiContext): Promise<Response> {
  if (!context.deps.notionAssetUrl) notSupported();
  const blockId = url.searchParams.get("block")?.trim() ?? "";
  const coverOf = url.searchParams.get("cover")?.trim() ?? "";
  if (blockId === "" && coverOf === "") throw new HttpError(400, "INVALID_INPUT", "缺少 block 或 cover");
  const found = await context.deps.notionAssetUrl(blockId !== "" ? { blockId } : { coverOf });
  if (!found) return apiError(404, "NOT_FOUND", "附件不存在或已失效");
  return json({ url: found });
}

async function notionAsset(url: URL, context: ApiContext): Promise<Response> {  if (!context.deps.notionAsset) notSupported();
  const blockId = url.searchParams.get("block");
  if (blockId === null || blockId.trim() === "") {
    throw new HttpError(400, "INVALID_INPUT", "缺少 block");
  }
  const asset = await context.deps.notionAsset(blockId.trim());
  if (!asset) return apiError(404, "NOT_FOUND", "附件不存在或已过期,重新同步后重试");
  return new Response(asset.bytes, {
    headers: {
      "content-type": asset.contentType,
      "cache-control": "private, max-age=3600",
      // Notion 附件可能来自网页剪藏,当作不可信内容沙箱化。
      "content-security-policy": "sandbox",
    },
  });
}

async function config(context: ApiContext): Promise<Response> {
  return json(await context.deps.readConfig());
}

async function writeConfig(request: Request, context: ApiContext): Promise<Response> {
  const patch = await readObject(request);
  const current = await context.deps.readConfig();
  let next: SharedConfig;
  try {
    next = parseSharedConfig(mergeDefaults(current, patch));
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new HttpError(400, "INVALID_INPUT", error.message);
    }
    throw error;
  }
  await context.deps.writeConfig(next);
  publish(context.hub, ["status"]);
  return json(next);
}

async function status(context: ApiContext): Promise<Response> {
  return json(await context.deps.status());
}

async function reminderDetail(url: URL, context: ApiContext): Promise<Response> {
  const id = url.searchParams.get("id");
  if (!id) throw new HttpError(400, "INVALID_INPUT", "缺少 id");
  return json((await context.deps.reminderDetail?.(id)) ?? { detail: null });
}

async function reminders(url: URL, context: ApiContext): Promise<Response> {
  const all = url.searchParams.get("all") === "1";
  return json(await context.deps.reminders(all));
}

async function activity(request: Request, context: ApiContext): Promise<Response> {
  const body = ActivityBodySchema.parse(await readJson(request));
  const accepted = acceptActivityAt({ at: body.at, now: context.deps.now().toISOString() });
  if (!accepted.ok) throw new HttpError(400, "INVALID_INPUT", "活动时间超出允许范围");
  return json(await context.deps.reportActivity(accepted.at));
}

async function reminderAction(request: Request, context: ApiContext): Promise<Response> {
  const body = ReminderActionBodySchema.parse(await readJson(request));
  const current = await context.deps.reminder(body.reminderId);
  if (!current) return apiError(404, "NOT_FOUND", "提醒不存在");
  const plan = planReminderAction({
    reminder: current,
    action: body.action,
    until: body.until ?? null,
    now: context.deps.now().toISOString(),
  });
  if ("error" in plan) {
    throw new HttpError(plan.error.status, plan.error.code, plan.error.message);
  }
  await emitAll(context.deps.events, plan.events);
  const kinds: DaemonChangeKind[] = ["status"];
  if (plan.events.some((event) => event.type === "topic.status_changed")) {
    kinds.push("topics", "today");
  }
  publish(context.hub, kinds);
  return json(plan.reminder);
}

async function reminderReply(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.reminderReply) notSupported();
  const body = ReminderReplyBodySchema.parse(await readJson(request));
  const updated = await context.deps.reminderReply(body.reminderId, body.text);
  publish(context.hub, ["status", "today"]);
  return json(updated);
}

async function consolidate(request: Request, context: ApiContext): Promise<Response> {
  const body = ConsolidateActionBodySchema.parse(await readJson(request));
  if (!context.deps.consolidate) return apiError(404, "NOT_FOUND", "找不到接口");
  try {
    const result = await context.deps.consolidate({ force: body.force === true });
    return json(result);
  } catch (error) {
    if (error instanceof ConsolidationRejected) {
      return apiError(409, error.code, consolidationRejectMessage(error.code));
    }
    throw error;
  }
}

async function planReorganize(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.planTopicReorganization) return apiError(404, "NOT_FOUND", "找不到接口");
  const body = TopicReorganizePlanBodySchema.parse(await readJson(request));
  return json(context.deps.planTopicReorganization(body.refresh === true ? { refresh: true } : {}));
}

function reorganizeStatus(context: ApiContext): Response {
  if (!context.deps.topicReorganizeStatus) return apiError(404, "NOT_FOUND", "找不到接口");
  return json(context.deps.topicReorganizeStatus());
}

async function applyReorganize(request: Request, context: ApiContext): Promise<Response> {
  if (!context.deps.applyTopicReorganization) return apiError(404, "NOT_FOUND", "找不到接口");
  const body = TopicReorganizeApplyBodySchema.parse(await readJson(request));
  const result = await context.deps.applyTopicReorganization(body);
  publish(context.hub, ["topics", "today"]);
  return json(result);
}

async function regenerateMorningDigest(context: ApiContext): Promise<Response> {
  if (!context.deps.regenerateMorningDigest) notSupported();
  const result = await context.deps.regenerateMorningDigest();
  publish(context.hub, ["status", "today"]);
  return json(result);
}

async function sync(context: ApiContext): Promise<Response> {
  const result = await context.deps.sync();
  publish(context.hub, ["status"]);
  return json(result);
}

async function upload(request: Request, context: ApiContext): Promise<Response> {
  const body = UploadActionBodySchema.parse(await readJson(request));
  const input: UploadActionInput = {};
  if (body.sources !== undefined) input.sources = body.sources;
  if (body.backfill !== undefined) input.backfill = body.backfill;
  if (body.includeSubagents !== undefined) input.includeSubagents = body.includeSubagents;
  if (body.dryRun !== undefined) input.dryRun = body.dryRun;
  const result = await context.deps.upload(input);
  publish(context.hub, ["status"]);
  return json(result);
}

async function todo(request: Request, context: ApiContext): Promise<Response> {
  const body = TodoActionBodySchema.parse(await readJson(request));
  const current = await context.deps.todo(body.todoId);
  if (!current) return apiError(404, "NOT_FOUND", "待办不存在");
  const events: UserEvent[] = [
    {
      type: "todo.status_changed",
      data: { todoId: body.todoId, status: body.status, by: "user" },
    },
  ];
  await emitAll(context.deps.events, events);
  publish(context.hub, ["topics", "today"]);
  const response: ActionResponse = { ok: true, events };
  return json(response);
}

async function conclusion(request: Request, context: ApiContext): Promise<Response> {
  const body = ConclusionActionBodySchema.parse(await readJson(request));
  await requireTopic(context, body.topicId);
  const events: UserEvent[] = [
    {
      type: "conclusion.added",
      data: {
        conclusionId: context.createId(),
        topicId: body.topicId,
        text: body.text,
        sessionKey: body.sessionKey,
        occurredAt: context.deps.now().toISOString(),
      },
    },
  ];
  await emitAll(context.deps.events, events);
  publish(context.hub, ["topics", "today"]);
  const response: ActionResponse = { ok: true, events };
  return json(response);
}

async function currentMemoryGate(context: ApiContext): Promise<MemoryGateView> {
  const gate = memoryGate(await context.deps.devices(), context.deps.now().getTime());
  return { ...gate, message: memoryGateMessage(gate) };
}

async function memoryGateRoute(context: ApiContext): Promise<Response> {
  return json(await currentMemoryGate(context));
}

/** 旧设备会永久漏掉 memory.* 事件，所以闸门关着就不写（docs/记忆系统设计.md 第 13 节）。 */
async function requireMemoryGate(context: ApiContext): Promise<void> {
  const gate = await currentMemoryGate(context);
  if (!gate.open) throw new HttpError(409, "MEMORY_GATE_CLOSED", gate.message);
}

function refuseSensitive(...texts: Array<string | undefined>): void {
  const kinds = [...new Set(texts.flatMap((text) => (text ? memorySensitiveKinds(text) : [])))];
  if (kinds.length > 0) {
    throw new HttpError(400, "MEMORY_SENSITIVE", `记忆里不能有${kinds.join("、")}，去掉后再记`);
  }
}

async function memoryRemember(request: Request, context: ApiContext): Promise<Response> {
  const body = MemoryRememberBodySchema.parse(await readJson(request));
  refuseSensitive(body.text, body.quote);
  await requireMemoryGate(context);
  const now = context.deps.now().toISOString();
  const memoryId = context.createId();
  const events: UserEvent[] = [
    {
      type: "memory.added",
      data: {
        memoryId,
        kind: body.kind,
        scope: body.scope,
        text: body.text,
        evidence:
          body.sessionKey && body.quote ? [{ sessionKey: body.sessionKey, quote: body.quote, ts: now }] : [],
        validFrom: now,
        confidence: body.explicit ? "high" : "low",
        origin: body.origin,
      },
    },
  ];
  await emitAll(context.deps.events, events);
  publish(context.hub, ["topics"]);
  const response: MemoryWriteResponse = { ok: true, events, memoryId };
  return json(response);
}

async function memoryReview(request: Request, context: ApiContext): Promise<Response> {
  const input = ReviewSchema.parse(await readJson(request));
  const deps = context.deps;
  if (!deps.memoryItems) notSupported();
  if (input.action === "settings") {
    if (!deps.memorySleep) notSupported();
    if (input.mode === "safe") await requireMemoryGate(context);
    return json({ schedule: deps.memorySleep(input.mode) });
  }
  if (input.action === "scan") {
    return json(await reviewMemories(deps.memoryItems(), deps.now().getTime(), input.semantic ? deps.memoryVectors : undefined));
  }
  if (input.action === "apply") await requireMemoryGate(context);
  const chosen = resolveReview(deps.memoryItems(), input, deps.now().getTime());
  if (!chosen) throw new HttpError(409, "MEMORY_CHANGED", "记忆状态已变化，请重新扫描");
  const { first, second } = chosen;
  if (input.action === "suggest") {
    const model = deps.memoryModel?.();
    if (!model || !second) throw new HttpError(409, "NO_MODEL", "请先配置模型");
    return json(await suggestMerge(model, first.text, second.text, request.signal));
  }
  const events: UserEvent[] = [];
  if (!second) {
    events.push({ type: "memory.retired", data: { memoryId: first.memoryId, actor: "user", reason: "已过有效期" } });
  } else {
    if (!input.text) throw new HttpError(400, "NO_MERGE_TEXT", "请确认合并后的内容");
    refuseSensitive(input.text);
    const memoryId = context.createId();
    const evidence = [...first.evidence, ...second.evidence].flatMap(({ sessionKey, quote, ts }) =>
      quote ? [{ sessionKey, quote, ts }] : []).slice(0, 10);
    refuseSensitive(...evidence.map(e => e.quote));
    events.push({ type: "memory.added", data: {
      memoryId, kind: first.kind, scope: first.scope, text: input.text, evidence,
      validFrom: deps.now().toISOString(), ...(first.validUntil ? { validUntil: first.validUntil } : {}),
      confidence: "high", origin: "user",
    } });
    for (const old of [first, second]) events.push({ type: "memory.superseded", data: {
      memoryId: old.memoryId, by: memoryId, actor: "user", reason: "用户确认合并，原始条目保留在历史中",
    } });
  }
  await emitAll(deps.events, events);
  publish(context.hub, ["topics"]);
  return json({ applied: true });
}

async function memoryAction(request: Request, context: ApiContext): Promise<Response> {
  const body = MemoryActionBodySchema.parse(await readJson(request));
  if (body.action === "edit") refuseSensitive(body.text);
  await requireMemoryGate(context);
  const event: UserEvent =
    body.action === "edit"
      ? { type: "memory.edited", data: { memoryId: body.memoryId, text: body.text } }
      : body.action === "retire"
        ? { type: "memory.retired", data: { memoryId: body.memoryId, reason: body.reason, actor: "user" } }
        : body.action === "supersede"
          ? {
              type: "memory.superseded",
              data: {
                memoryId: body.memoryId,
                by: body.by,
                actor: "user",
                ...(body.reason ? { reason: body.reason } : {}),
              },
            }
          : { type: "memory.pinned", data: { memoryId: body.memoryId, pinned: body.action === "pin" } };
  await emitAll(context.deps.events, [event]);
  publish(context.hub, ["topics"]);
  const response: MemoryWriteResponse = { ok: true, events: [event], memoryId: body.memoryId };
  return json(response);
}

async function requireTopic(context: ApiContext, id: string): Promise<TopicDetail> {
  const topic = await context.deps.topic(id);
  if (!topic) throw new HttpError(404, "NOT_FOUND", "话题不存在");
  return topic;
}

async function requireLiveTopic(context: ApiContext, id: string): Promise<TopicDetail> {
  const topic = await requireTopic(context, id);
  if (topic.mergedInto !== null) {
    throw new HttpError(409, "TOPIC_MERGED", "目标话题已经合并到其他话题");
  }
  return topic;
}

async function emitAll(
  sink: HttpDeps["events"],
  events: readonly UserEvent[],
): Promise<void> {
  for (const event of events) {
    switch (event.type) {
      case "topic.renamed":
        await sink.emit(event.type, event.data);
        break;
      case "topic.status_changed":
        await sink.emit(event.type, event.data);
        break;
      case "topic.merged":
        await sink.emit(event.type, event.data);
        break;
      case "topic.unassigned":
        await sink.emit(event.type, event.data);
        break;
      case "topic.assigned":
        await sink.emit(event.type, event.data);
        break;
      case "topic.created":
        await sink.emit(event.type, event.data);
        break;
      case "todo.status_changed":
        await sink.emit(event.type, event.data);
        break;
      case "conclusion.added":
        await sink.emit(event.type, event.data);
        break;
      case "reminder.action":
        await sink.emit(event.type, event.data);
        break;
      case "portrait.correction":
        await sink.emit(event.type, event.data);
        break;
      case "memory.added":
        await sink.emit(event.type, event.data);
        break;
      case "memory.superseded":
        await sink.emit(event.type, event.data);
        break;
      case "memory.edited":
        await sink.emit(event.type, event.data);
        break;
      case "memory.retired":
        await sink.emit(event.type, event.data);
        break;
      case "memory.pinned":
        await sink.emit(event.type, event.data);
        break;
      default: {
        const unreachable: never = event;
        throw new HttpError(500, "INTERNAL_ERROR", `未处理的事件 ${String(unreachable)}`);
      }
    }
  }
}

function publish(hub: ChangeHub, kinds: readonly DaemonChangeKind[]): void {
  for (const kind of kinds) hub.publish(kind);
}

async function readJson(request: Request): Promise<unknown> {
  return parseJsonBody(await request.text());
}

async function readMeetingImportJson(request: Request): Promise<unknown> {
  const maxBytes = 400 * 1024;
  const tooLarge = new HttpError(413, "INVALID_INPUT", "纪要导入请求过大。");
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge;
  let bytes = 0;
  const body = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw tooLarge;
      controller.enqueue(chunk);
    },
  }));
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(await new Response(body).arrayBuffer()); }
  catch {
    if (bytes > maxBytes) throw tooLarge;
    throw new HttpError(400, "INVALID_INPUT", "纪要请求必须使用 UTF-8 编码。");
  }
  return parseJsonBody(text);
}

async function readTaskMutation(request: Request): Promise<{ task: unknown; images?: File[] }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/iu.test(contentType)) return { task: await readJson(request) };
  const maxBytes = TASK_IMAGE_MAX_BYTES * TASK_IMAGE_MAX_COUNT + 128 * 1024;
  const tooLarge = new HttpError(413, "INVALID_INPUT", "TODO 附件超过大小限制");
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge;
  let bytes = 0;
  const body = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw tooLarge;
      controller.enqueue(chunk);
    },
  }));
  let form: Awaited<ReturnType<Response["formData"]>>;
  try { form = await new Response(body, { headers: { "content-type": contentType } }).formData(); }
  catch (error) {
    if (error === tooLarge || bytes > maxBytes) throw tooLarge;
    throw new HttpError(400, "INVALID_INPUT", "TODO 附件表单不合法");
  }
  const task = form.get("task");
  const images = form.getAll("images");
  if (typeof task !== "string" || form.getAll("task").length !== 1 || images.length > TASK_IMAGE_MAX_COUNT || !images.every((item) => item instanceof File)) {
    throw new HttpError(400, "INVALID_INPUT", "TODO 附件表单不合法");
  }
  return { task: parseJsonBody(task), images };
}

function parseJsonBody(text: string): unknown {
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "INVALID_INPUT", "请求体不是合法 JSON");
  }
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const value = await readJson(request);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "INVALID_INPUT", "请求体必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

const REMOTE_TASK_UPLOAD_CHUNK_BYTES = 36 * 1024;
const REMOTE_TASK_DOWNLOAD_CHUNK_BYTES = 120 * 1024;

function taskAttachmentResponse(
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
  name: string,
  download: boolean,
): Response {
  const safeFallback = name.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_") || "attachment";
  const encoded = encodeURIComponent(name);
  const disposition = `${download ? "attachment" : "inline"}; filename="${safeFallback}"; filename*=UTF-8''${encoded}`;
  return new Response(bytes, {
    headers: {
      "content-type": mimeType || "application/octet-stream",
      "content-disposition": disposition,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
    },
  });
}

function friendlyRemoteTaskError(raw: string): string {
  if (raw.includes("不支持的指令") || raw.includes("暂不支持远程")) {
    return "该设备的 U-Brain 版本尚未支持远程管理 TODO 或附件，请升级该设备后再试。";
  }
  if (raw.includes("本机没有开启接收派活")) {
    return "该设备未开启「接收派活」，请在该设备「设置 → 集成」中开启后再试。";
  }
  return raw;
}

async function resolveRemoteTaskDevice(url: URL, context: ApiContext): Promise<string | null> {
  const raw = (url.searchParams.get("device") ?? "").trim();
  if (raw === "" || raw === "local") return null;
  if (raw.length > 64) throw new HttpError(400, "INVALID_INPUT", "设备编号不合法");
  const dispatch = context.deps.dispatch;
  if (!dispatch) {
    throw new HttpError(501, "NOT_SUPPORTED", "当前未启用跨设备派活，无法管理远端设备 TODO");
  }
  const list = await dispatch.devices();
  if (raw === list.self.deviceId) return null;
  return raw;
}

async function sendRemoteTaskCommand(
  dispatch: DispatchHttpPort,
  deviceId: string,
  kind: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const outcome = await dispatch.send({ to: deviceId, kind, args });
  if (!outcome.ok) {
    throw new HttpError(502, "REMOTE_TASK_FAILED", friendlyRemoteTaskError(outcome.error));
  }
  return outcome.result;
}

async function uploadRemoteTaskFiles(
  dispatch: DispatchHttpPort,
  deviceId: string,
  files: readonly File[],
): Promise<string[]> {
  if (files.length > TASK_IMAGE_MAX_COUNT) {
    throw new HttpError(400, "INVALID_INPUT", "每个 TODO 最多可添加 4 个附件。");
  }
  const uploadIds: string[] = [];
  for (const file of files) {
    if (file.size === 0 || file.size > TASK_IMAGE_MAX_BYTES) {
      throw new HttpError(400, "INVALID_INPUT", "附件不能为空且单个不能超过 10 MB。");
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const uploadId = randomUUID();
    const name = file.name || "attachment";
    const mimeType = file.type || "application/octet-stream";
    for (let offset = 0; offset < bytes.byteLength; offset += REMOTE_TASK_UPLOAD_CHUNK_BYTES) {
      const end = Math.min(offset + REMOTE_TASK_UPLOAD_CHUNK_BYTES, bytes.byteLength);
      const chunk = Buffer.from(bytes.subarray(offset, end)).toString("base64");
      const final = end >= bytes.byteLength;
      await sendRemoteTaskCommand(dispatch, deviceId, "tasks.blob.put", {
        uploadId,
        name,
        mimeType,
        totalBytes: bytes.byteLength,
        offset,
        chunk,
        final,
      });
    }
    uploadIds.push(uploadId);
  }
  return uploadIds;
}

async function downloadRemoteTaskAttachment(
  dispatch: DispatchHttpPort,
  deviceId: string,
  taskId: string,
  imageId: string,
): Promise<{ name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }> {
  const chunks: Buffer[] = [];
  let offset = 0;
  let totalBytes = 0;
  let name = "attachment";
  let mimeType = "application/octet-stream";
  for (let page = 0; page < 128; page += 1) {
    const raw = (await sendRemoteTaskCommand(dispatch, deviceId, "tasks.blob.get", {
      taskId,
      imageId,
      offset,
      length: REMOTE_TASK_DOWNLOAD_CHUNK_BYTES,
    })) as {
      name?: unknown;
      mimeType?: unknown;
      sizeBytes?: unknown;
      chunk?: unknown;
      eof?: unknown;
    } | null;
    if (!raw || typeof raw.chunk !== "string") {
      throw new HttpError(502, "REMOTE_TASK_FAILED", "对端返回的附件数据格式无效");
    }
    if (typeof raw.name === "string" && raw.name !== "") name = raw.name;
    if (typeof raw.mimeType === "string" && raw.mimeType !== "") mimeType = raw.mimeType;
    const part = Buffer.from(raw.chunk, "base64");
    totalBytes += part.byteLength;
    if (totalBytes > TASK_IMAGE_MAX_BYTES) {
      throw new HttpError(502, "REMOTE_TASK_FAILED", "对端返回的附件超过大小限制");
    }
    chunks.push(part);
    offset += part.byteLength;
    if (raw.eof === true || part.byteLength === 0) break;
  }
  const merged = Buffer.concat(chunks, totalBytes);
  const copy = new Uint8Array(new ArrayBuffer(merged.byteLength));
  copy.set(merged);
  return { name, mimeType, bytes: copy };
}

function dispatchPort(context: ApiContext): DispatchHttpPort {
  if (!context.deps.dispatch) notSupported();
  return context.deps.dispatch;
}

export interface DispatchHttpPortOptions {
  hub: Pick<
    DispatchHub,
    "devices" | "startThread" | "followup" | "outbox" | "getOutbox" | "read" | "dispatch" | "refreshHello"
  > &
    Partial<Pick<DispatchHub, "turnCredentials" | "subscribeRemoteDesktopEvents" | "renameDevice">>;
  executor: Pick<DispatchExecutor, "policy" | "updatePolicy"> | null;
  deviceId: string;
  selfName(): string;
  isConnected(): boolean;
  isEnrolled(): boolean | Promise<boolean>;
  projects(): Promise<Array<{ id: string; name: string }>>;
  trustedIds?(): Promise<string[]>;
  trustDevice?(deviceId: string): Promise<void>;
  onFollowup?(dispatchId: string): void;
  onPolicyChanged?(): void;
}

/** 把 DispatchHub 与可选的 DispatchExecutor 装配成 DispatchHttpPort（daemon 与测试共用）。 */
export function createDispatchHttpPort(options: DispatchHttpPortOptions): DispatchHttpPort {
  async function readPolicyView(): Promise<DispatchPolicyResponse> {
    const policy = options.executor ? await options.executor.policy() : defaultDispatchPolicy();
    const projects = await options.projects().catch(() => []);
    const knownSenders = options.hub
      .devices()
      .filter((device) => !device.self)
      .map((device) => ({
        deviceId: device.id,
        name: device.name,
        enrolled: device.enrolled,
        ...(device.publicKey ? { publicKey: device.publicKey } : {}),
      }));
    const trustedDeviceIds = options.trustedIds ? await options.trustedIds() : undefined;
    return {
      policy,
      projects,
      knownSenders,
      ...(trustedDeviceIds !== undefined ? { trustedDeviceIds } : {}),
    };
  }

  async function devicesView(): Promise<DispatchDevicesResponse> {
    const all = options.hub.devices();
    const enrolled = await options.isEnrolled();
    return {
      self: { deviceId: options.deviceId, name: options.selfName() },
      connected: options.isConnected(),
      enrolled,
      devices: all.map((device) => ({
        id: device.id,
        name: device.name,
        online: device.online,
        self: device.self,
        enrolled: device.enrolled,
        ...(device.dispatch ? { dispatch: device.dispatch } : {}),
      })),
    };
  }

  return {
    devices: devicesView,
    async renameDevice(body) {
      if (!options.hub.renameDevice) notSupported();
      await options.hub.renameDevice(body.deviceId, body.name);
      return devicesView();
    },
    startThread(body) {
      return options.hub.startThread(body.to, {
        projectId: body.projectId,
        title: body.title,
        prompt: body.prompt,
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
      });
    },
    async followup(dispatchId, body) {
      const result = await options.hub.followup(dispatchId, body.prompt);
      if (result.ok) options.onFollowup?.(dispatchId);
      return result;
    },
    async outbox() {
      return { entries: await options.hub.outbox() };
    },
    async getOutbox(dispatchId, opts) {
      const existing = await options.hub.getOutbox(dispatchId);
      if (!existing) return null;
      if (opts?.refresh !== true) return { entry: existing, refreshed: false };
      const read = await options.hub.read(dispatchId);
      if (!read.ok) {
        return {
          entry: (await options.hub.getOutbox(dispatchId)) ?? existing,
          refreshed: false,
          refreshError: read.error,
        };
      }
      return {
        entry: read.entry,
        refreshed: true,
        read: {
          state: read.state,
          summary: read.summary,
          ...(read.error !== undefined ? { error: read.error } : {}),
          link: read.link,
        },
      };
    },
    send(body) {
      return options.hub.dispatch(body.to, body.kind, body.args ?? {}, { timeoutMs: 45_000 });
    },
    policy: readPolicyView,
    async updatePolicy(body) {
      if (!options.executor) {
        throw new HttpError(409, "DISPATCH_UNSUPPORTED", "本机不支持接收派活");
      }
      const patch: Partial<DispatchPolicy> = {};
      if (body.enabled !== undefined) patch.enabled = body.enabled;
      if (body.viewT3 !== undefined) patch.viewT3 = body.viewT3;
      if (body.remoteDesktop !== undefined) patch.remoteDesktop = body.remoteDesktop;
      if (body.browse !== undefined) patch.browse = body.browse;
      if (body.allowGrokBot !== undefined) patch.allowGrokBot = body.allowGrokBot;
      if (body.trustEnrolled !== undefined) patch.trustEnrolled = body.trustEnrolled;
      if (body.allProjects !== undefined) patch.allProjects = body.allProjects;
      if (body.notify !== undefined) patch.notify = body.notify;
      if (body.maxMode !== undefined) patch.maxMode = body.maxMode;
      if (body.allowedProjects !== undefined) patch.allowedProjects = body.allowedProjects;
      if (body.allowedSenders !== undefined) {
        const current = await options.executor.policy();
        const existingById = new Map(current.allowedSenders.map((sender) => [sender.deviceId, sender]));
        const stateById = new Map(
          options.hub
            .devices()
            .filter((device) => !device.self)
            .map((device) => [device.id, device]),
        );
        const resolved: DispatchSender[] = [];
        const seen = new Set<string>();
        for (const deviceId of body.allowedSenders) {
          if (seen.has(deviceId)) continue;
          seen.add(deviceId);
          const known = stateById.get(deviceId);
          if (known) {
            if (!known.enrolled || typeof known.publicKey !== "string" || known.publicKey === "") {
              throw new HttpError(400, "INVALID_INPUT", "该设备尚未入网，无法允许");
            }
            resolved.push({ deviceId: known.id, name: known.name, publicKey: known.publicKey });
            continue;
          }
          const preserved = existingById.get(deviceId);
          if (preserved) {
            resolved.push(preserved);
            continue;
          }
          throw new HttpError(400, "INVALID_INPUT", "该设备尚未入网，无法允许");
        }
        patch.allowedSenders = resolved;
      }
      await options.executor.updatePolicy(patch);
      await options.hub.refreshHello();
      options.onPolicyChanged?.();
      return readPolicyView();
    },
    ...(options.trustDevice
      ? {
          async trustDevice(body) {
            await options.trustDevice!(body.deviceId);
            return readPolicyView();
          },
        }
      : {}),
    ...(options.hub.turnCredentials
      ? {
          turn: () => options.hub.turnCredentials!(),
        }
      : {}),
    ...(options.hub.subscribeRemoteDesktopEvents
      ? {
          subscribeRdEvents: (listener) => options.hub.subscribeRemoteDesktopEvents!(listener),
        }
      : {}),
  };
}

let rdDownloadSinkInstance: RemoteDownloadSink | null = null;
function rdDownloadSink(): RemoteDownloadSink {
  rdDownloadSinkInstance ??= new RemoteDownloadSink();
  return rdDownloadSinkInstance;
}
