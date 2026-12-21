import type { TaskRequirementKind } from "./classify.js";

export type { TaskRequirementKind };

/** 可执行 TODO 与话题提炼出的待办分开保存；项目来自 T3。 */
export interface TaskProject {
  id: string;
  name: string;
  cwd: string;
  enabled: boolean;
}

export type TaskStatus = "queued" | "preparing" | "planning" | "running" | "review" | "merging" | "done" | "failed";
export type TaskPriority = 0 | 1 | 2 | 3;

export const MEETING_IMPORT_MAX_BYTES = 64 * 1024;

export interface DingTalkMinutesSource {
  taskUuid: string;
  title: string;
}

export interface DingTalkMinutesPage {
  items: Array<DingTalkMinutesSource & { startTime?: number | string }>;
  nextCursor: string | null;
}

export interface DingTalkInboxMeeting {
  source: DingTalkMinutesSource;
  items: Array<{ id: string; title: string; description: string }>;
}

export interface DingTalkInboxView {
  meetings: DingTalkInboxMeeting[];
  lastSyncedAt: string | null;
  error: string | null;
  /** 可在界面里一键处理的错误：未安装 dws、未登录钉钉。 */
  errorCode: "DINGTALK_NOT_INSTALLED" | "DINGTALK_AUTH_REQUIRED" | null;
  syncing: boolean;
  /** 一键安装 / 登录进行中；login 拿到授权链接后带上，浏览器没自动打开时可手动访问。 */
  setup: { step: "install" | "login"; loginUrl?: string | undefined } | null;
}

/** 钉钉群聊或单聊；单聊的 title 是对方名字。 */
export interface DingTalkChatSource {
  conversationId: string;
  title: string;
  single: boolean;
}

/** 模型从聊天里识别出的可能待办；ask=别人请我做，promise=我答应做，follow=需要我推动。 */
export interface DingTalkChatItem {
  id: string;
  kind: "ask" | "promise" | "follow";
  title: string;
  description: string;
  /** 依据的那条消息原文（截断到 300 字）。 */
  quote: string;
  sender: string;
  mine: boolean;
  at: string;
}

export interface DingTalkChatView {
  /** 用户已开启识别（同意把新消息发给当前模型）。 */
  enabled: boolean;
  /** 开启时同意的模型和现在的不一样：识别已暂停，要重新开启。 */
  paused: boolean;
  model: { name: string; consentKey: string | null } | null;
  conversations: Array<{ source: DingTalkChatSource; items: DingTalkChatItem[] }>;
  lastSyncedAt: string | null;
  error: string | null;
  errorCode: DingTalkInboxView["errorCode"];
  syncing: boolean;
}

export function dingTalkMinutesUrl(taskUuid: string): string {
  return `https://shanji.dingtalk.com/app/transcribes/${encodeURIComponent(taskUuid)}`;
}

export interface MeetingTodoDraft {
  id: string;
  title: string;
  description: string;
  source: "meeting" | "user";
  quote: string | null;
  projectId: string | null;
  relatedProjectIds?: string[] | undefined;
  priority: TaskPriority;
  selected: boolean;
}

export interface MeetingImportDraft {
  id: string;
  revision: number;
  fileName: string;
  dingtalk?: DingTalkMinutesSource | undefined;
  analysed: boolean;
  items: MeetingTodoDraft[];
  questions: string[];
  message: string;
  clarification: string | null;
}

export interface MeetingImportView {
  draft: MeetingImportDraft | null;
  model: { name: string; consentKey: string | null } | null;
}

type MeetingDraftVersion = { id: string; revision: number };

export type MeetingImportAction =
  | { action: "import"; fileName: string; text: string }
  | { action: "import-dingtalk"; taskUuid?: string | undefined; url?: string | undefined }
  | (MeetingDraftVersion & { action: "analyse"; consentKey: string })
  | (MeetingDraftVersion & { action: "revise"; consentKey: string; feedback: string })
  | (MeetingDraftVersion & { action: "select"; items: Array<Pick<MeetingTodoDraft, "id" | "selected" | "priority" | "projectId" | "relatedProjectIds">> })
  | (MeetingDraftVersion & { action: "discard" | "confirm" });

export interface MeetingImportResult extends MeetingImportView {
  created?: { count: number; board: TaskBoard };
  dingtalkEmpty?: "no-actions" | "already-imported";
}

export interface MeetingImportHttpPort {
  meetingImport(): Promise<MeetingImportView>;
  meetingImportAction(input: MeetingImportAction): Promise<MeetingImportResult>;
  listDingTalkMinutes?(input: { query?: string | undefined; cursor?: string | undefined; weekEndingAt?: string | undefined }): Promise<DingTalkMinutesPage>;
}

export const TASK_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const TASK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const TASK_IMAGE_MAX_COUNT = 4;
export const TASK_PROJECT_MAX_COUNT = 10;
export const TASK_DESCRIPTION_MAX_LENGTH = 20_000;

export type TaskAttachmentKind = "image" | "file";

export function isTaskImageMime(mimeType: string): mimeType is typeof TASK_IMAGE_TYPES[number] {
  return (TASK_IMAGE_TYPES as readonly string[]).includes(mimeType);
}

export function isTaskImageAttachment(item: Pick<TaskImage, "mimeType" | "kind">): boolean {
  return item.kind === "image" || (item.kind === undefined && isTaskImageMime(item.mimeType));
}

export interface TaskImage {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** "image" 可直接预览并按图片发给 T3；"file" 为通用文件附件。旧数据缺省时按 mimeType 推断。 */
  kind?: TaskAttachmentKind | undefined;
}

export type TaskImageData = TaskImage & { bytes: Uint8Array<ArrayBuffer> };

/** 卡片上最多列出的未提交文件数，其余只计数。 */
export const TASK_WORKTREE_BLOCK_FILES = 20;

export interface TaskWorktreeBlock {
  uncommitted: number;
  untracked: number;
  /** 相对任务工作树的路径，至多 {@link TASK_WORKTREE_BLOCK_FILES} 个；旧数据没有。 */
  files?: string[] | undefined;
}

interface TaskRunDetails {
  /** 领取任务时的项目目录；T3 中更换目录后不得继续操作原任务。 */
  projectCwd: string;
  /** 派发编号：T3 用它对同一次派发去重。会话编号由 T3 分配，派发成功后才写入 threadId。 */
  requestId?: string | undefined;
  threadId: string | null;
  threadUrl: string | null;
  reviewSha: string | null;
  summary: string;
  error: string | null;
  /** 返工投递失败时以同一命令重试，避免重复 turn 或把旧结果当作返工完成。 */
  pendingFeedback?: { commandId: string; prompt: string } | undefined;
  /** 已快进合并到本地 develop；之后只剩推送和清理。推送失败时靠它让“重试”只补做后半段。 */
  merged?: true | undefined;
  /** 手动启动前分类的 TODO 类型；派发失败重试时直接复用。 */
  requirementKind?: TaskRequirementKind | undefined;
}

export interface TaskWorktreeRun extends TaskRunDetails {
  branch: string;
  worktreePath: string;
  baseSha: string;
  batch?: TaskBatchRun | undefined;
}

export type TaskRepositoryPhase = "pending" | "merged" | "published" | "delivered" | "skipping" | "skipped";

export interface TaskRepositoryRun {
  projectId: string;
  projectCwd: string;
  branch: string;
  worktreePath: string;
  baseSha: string;
  phase: TaskRepositoryPhase;
  review?: { headSha: string; baseSha: string; unchanged: boolean } | undefined;
}

export interface TaskBatchRun {
  repositories: TaskRepositoryRun[];
  token: string | null;
  approved?: true | undefined;
}

export type TaskRun = TaskWorktreeRun | (TaskRunDetails & {
  branch: null;
  worktreePath: null;
  baseSha: null;
});

export interface DevelopmentTask {
  id: string;
  title: string;
  description: string;
  dingtalk?: DingTalkMinutesSource | undefined;
  /** 从钉钉聊天识别后入队的任务（和 dingtalk 一样先进计划模式）。 */
  chat?: Pick<DingTalkChatSource, "conversationId" | "title"> | undefined;
  images?: TaskImage[] | undefined;
  projectId: string | null;
  relatedProjectIds?: string[] | undefined;
  /** P0 最高，同优先级按创建时间及入队顺序排序。 */
  priority: TaskPriority;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  run: TaskRun | null;
  manual?: true | undefined;
  completedManually?: true | undefined;
  pendingCleanupProjectIds?: string[] | undefined;
  error?: string | null | undefined;
  worktreeBlock?: TaskWorktreeBlock | undefined;
}

export interface TaskBoard {
  projects: TaskProject[];
  tasks: DevelopmentTask[];
  connectionError: string | null;
  dingtalkInbox?: DingTalkInboxView | undefined;
  dingtalkChat?: DingTalkChatView | undefined;
}

/** 保存 TODO 时顺带在 T3 登记的新项目：有 cwd 时登记本机已有文件夹，否则由 T3 新建空仓库。 */
export interface TaskNewProject {
  name: string;
  cwd?: string | undefined;
}

export interface TaskCreateInput {
  title: string;
  description?: string | undefined;
  projectId?: string | null | undefined;
  relatedProjectIds?: string[] | undefined;
  /** 与 projectId 互斥。 */
  newProject?: TaskNewProject | undefined;
  priority?: TaskPriority | undefined;
}

export interface TaskUpdateInput {
  id: string;
  title?: string | undefined;
  description?: string | undefined;
  retainImageIds?: string[] | undefined;
  projectId?: string | null | undefined;
  relatedProjectIds?: string[] | undefined;
  /** 与 projectId 互斥。 */
  newProject?: TaskNewProject | undefined;
  priority?: TaskPriority | undefined;
}

export type TaskActionInput =
  | { action: "project"; projectId: string; enabled: boolean }
  | { action: "dingtalk-sync" }
  | { action: "dingtalk-install" }
  | { action: "dingtalk-login" }
  | { action: "dingtalk-confirm"; taskUuid: string; ids: string[] }
  | { action: "dingtalk-ignore"; taskUuid: string; ids: string[] }
  | { action: "chat-enable"; consentKey: string }
  | { action: "chat-disable" }
  | { action: "chat-sync" }
  | { action: "chat-confirm"; conversationId: string; ids: string[] }
  | { action: "chat-ignore"; conversationId: string; ids: string[] }
  | { action: "start"; id: string }
  | { action: "complete"; id: string }
  | { action: "delete"; id: string; updatedAt: string }
  | { action: "merge"; id: string; updatedAt: string; sourceId: string; sourceUpdatedAt: string }
  | { action: "retry"; id: string }
  | { action: "commit"; id: string }
  | { action: "approve"; id: string; reviewSha: string }
  | { action: "approveBatch"; id: string; reviewToken: string }
  | { action: "reject"; id: string; feedback: string };

export interface TaskDiff {
  headSha: string;
  baseSha: string;
  stat: string;
  diff: string;
  truncated: boolean;
}

export interface TaskReview extends TaskDiff {
  task: DevelopmentTask;
  batch?: { token: string; repositories: Array<{
    projectId: string;
    name: string;
    phase: TaskRepositoryPhase;
    diff: TaskDiff | null;
  }> };
}

export function taskProjectIds(task: { projectId?: string | null | undefined; relatedProjectIds?: string[] | undefined }): string[] {
  return [...(task.projectId ? [task.projectId] : []), ...task.relatedProjectIds ?? []];
}

export function canMergeTask(task: DevelopmentTask): boolean {
  return task.status === "queued" && !task.run;
}

/** 合并中正在改 Git，不能删；其余状态只删记录和附件，不停 T3、不动分支和工作树。 */
export function canDeleteTask(task: DevelopmentTask): boolean {
  return task.status !== "merging";
}

/** 删除后会留下任务分支和工作树（还在处理，或已完成但没清理完）。 */
export function deleteLeavesWorkspace(task: DevelopmentTask): boolean {
  return task.run?.branch != null && (task.status !== "done" || !!task.pendingCleanupProjectIds?.length);
}

export type TaskGuard = (task: DevelopmentTask) => void;

export interface TaskHttpPort {
  board(): Promise<TaskBoard>;
  create(input: TaskCreateInput, images?: readonly File[]): Promise<TaskBoard>;
  update(input: TaskUpdateInput, images?: readonly File[], guard?: TaskGuard): Promise<TaskBoard>;
  image(taskId: string, imageId: string, guard?: TaskGuard): Promise<TaskImageData>;
  action(input: TaskActionInput, guard?: TaskGuard): Promise<TaskBoard>;
  review(id: string, guard?: TaskGuard): Promise<TaskReview>;
}

export interface TaskGitPort {
  repositoryKey?(project: TaskProject): Promise<string>;
  prepare(project: TaskProject, taskId: string): Promise<Pick<TaskWorktreeRun, "branch" | "worktreePath" | "baseSha">>;
  isMerged(project: TaskProject, run: TaskWorktreeRun): Promise<boolean>;
  review(project: TaskProject, run: TaskWorktreeRun, includeMerged?: boolean): Promise<TaskDiff>;
  merge(project: TaskProject, run: TaskWorktreeRun, approvedSha: string, reviewedBaseSha?: string): Promise<void>;
  /** 合并被分叉阻止时，把本地 develop 合入任务分支；冲突时还原并返回 conflict。 */
  syncDevelop(project: TaskProject, run: TaskWorktreeRun, approvedSha: string): Promise<"merged" | "conflict" | "current">;
  /** 把本地 develop 推到远端（不强推）。没有可用的远端时返回 "no-remote"；推送失败抛错，保留现场。 */
  publish(project: TaskProject, run: TaskWorktreeRun, verifyApproved?: boolean): Promise<"pushed" | "no-remote">;
  /** 任务已合入 develop 后删除任务工作树和分支；可重复调用，工作树有未提交内容或分支未合入时拒绝。 */
  cleanup(project: TaskProject, run: TaskWorktreeRun, expectedSha?: string): Promise<void>;
}

type TaskLaunchInput = {
  title: string;
  prompt: string;
  cwd: string;
  requestId: string;
  images?: TaskImageData[];
  requirementKind?: TaskRequirementKind | undefined;
} & (
  | { projectId: string; branch: string; plan?: true | undefined }
  | { projectId: null; branch: null; plan: true }
);

export interface TaskAutomationPort {
  projects(): Promise<Array<Omit<TaskProject, "enabled">>>;
  createProject(input: TaskNewProject): Promise<Omit<TaskProject, "enabled">>;
  findTaskThread?(projectId: string, title: string, worktreePath: string): Promise<string | null>;
  start(input: TaskLaunchInput): Promise<{ threadId: string; threadUrl: string }>;
  inspect(threadId: string, requirementsFirst?: boolean): Promise<{ state: "planning" | "running" | "ready" | "failed"; summary: string; error?: string }>;
  followup(threadId: string, prompt: string, commandId: string): Promise<void>;
}
