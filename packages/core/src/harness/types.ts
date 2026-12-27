import { z } from "zod";
import type { LlmBackend } from "../llm/types.js";
import type { SearchProvider } from "../auth/search-secrets.js";

export const roles = ["planner", "generator", "evaluator", "researcher"] as const;
export type Role = typeof roles[number];
export const model = z.string().trim().min(1).max(180).regex(/^[\p{L}\p{N}][\p{L}\p{N}._:/@+ -]*$/u);
const localPath = z.string().trim().min(1).max(400).refine(p =>
  !p.startsWith("-") && p.split("/").every(x => !!x && !x.startsWith(".") && !/[\\:\x00-\x1f]/u.test(x)));
export const BrowserStepSchema = z.strictObject({
  action: z.enum(["click", "fill", "expect", "visible"]),
  selector: z.string().max(300), value: z.string().max(1000),
});
export const BrowserCheckSchema = z.strictObject({
  path: localPath.regex(/\.html?$/i), steps: z.array(BrowserStepSchema).max(20),
});
export const CommandSchema = z.strictObject({
  kind: z.enum(["test", "build", "run", "typecheck"]), path: z.union([localPath, z.literal("")]),
}).refine(c => c.kind === "typecheck" ? !c.path : c.kind === "test" || /\.[cm]?[jt]sx?$/i.test(c.path));
export const VerificationSchema = z.strictObject({
  mode: z.enum(["ask", "auto"]),
  commands: z.array(CommandSchema).max(5), browser: BrowserCheckSchema.optional(),
}).refine(v => v.commands.length > 0 || v.browser);
export type BrowserCheck = z.infer<typeof BrowserCheckSchema>;
export type Command = z.infer<typeof CommandSchema>;
export type Verification = z.infer<typeof VerificationSchema>;
export interface Evidence { label: string; ok: boolean; output: string; image?: string; duration: number }
const grant = z.enum(["ask", "auto"]);
export const OriginSchema = z.string().trim().max(512).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
  } catch { return false; }
}).transform(value => new URL(value).origin);
export const ServerSchema = z.strictObject({
  id: z.string().trim().regex(/^[\p{L}0-9_-]{1,64}$/u),
  transport: z.enum(["stdio", "http", "sse"]),
  oauth: z.strictObject({
    issuer: OriginSchema.optional(), clientId: z.string().trim().min(1).max(250).optional(),
    scope: z.string().trim().min(1).max(500).optional(),
  }).optional(),
  address: z.string().trim().min(1).max(1024), args: z.array(z.string().max(512)).max(32),
}).refine(s => {
  if (s.oauth && (s.transport === "stdio" || !s.address.startsWith("https://"))) return false;
  if (s.transport === "stdio") return s.address.startsWith("/") && !s.address.includes("\0");
  try {
    const u = new URL(s.address);
    return !s.args.length && !u.username && !u.password && !u.search && !u.hash &&
      (u.protocol === "https:" || u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname));
  } catch { return false; }
});
export type MissionServer = z.infer<typeof ServerSchema>;
export const shellStep = z.strictObject({
  tool: z.literal("shell"), command: z.string().trim().min(1).max(5000),
  background: z.boolean(), timeout: z.number().int().min(1).max(900), outputs: z.array(localPath).max(10),
}).refine(s => !s.background || s.outputs.length === 0);
// A real checkout is a separate tool. An existing sandbox grant can never
// authorize a command on the host, including on old, resumed tasks.
export const projectShell = z.strictObject({
  tool: z.literal("project_shell"), command: z.string().trim().min(1).max(8000),
  purpose: z.string().trim().min(1).max(400), background: z.boolean(),
  timeout: z.number().int().min(1).max(7200),
});
export const projectStatus = z.strictObject({ tool: z.literal("project_status") });
export const projectApply = z.strictObject({ tool: z.literal("project_apply") });
export const deviceList = z.strictObject({ tool: z.literal("list_devices") });
export const dispatchStep = z.strictObject({
  tool: z.literal("dispatch_to_device"), device: z.string().min(1).max(256),
  project: z.string().min(1).max(512), title: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(12000),
});
export const followDevice = z.strictObject({
  tool: z.literal("send_to_dispatch"), job: z.string().uuid(), message: z.string().trim().min(1).max(6000),
});
export const readDevice = z.strictObject({
  tool: z.literal("get_dispatch_result"), job: z.string().uuid(), wait: z.boolean(),
});
export interface ExecutionDevice {
  id: string; name: string; online: boolean; self: boolean; enabled: boolean; ready: boolean;
  maxMode: string; projects: Array<{ id: string; name: string }>;
}
export interface DeviceJob {
  id: string; device: string; name: string; project: string; projectName: string; title: string;
  approvedInstruction?: string;
  state: "starting" | "running" | "waiting" | "completed" | "failed" | "unknown" | "stopping" | "stopped";
  summary: string; link?: string; runId?: string; requestId?: string; updatedAt: number;
}
export type JobUpdate = Pick<DeviceJob, "state" | "summary" | "link" | "runId">;
export interface DeviceExecution {
  list(): Promise<ExecutionDevice[]>;
  start(job: DeviceJob, prompt: string, canSend?: () => boolean): Promise<JobUpdate>;
  read(job: DeviceJob): Promise<JobUpdate>;
  send(job: DeviceJob, message: string, requestId: string, canSend?: () => boolean): Promise<JobUpdate>;
  stop(job: DeviceJob): Promise<JobUpdate>;
}
export type HostOperation = z.infer<typeof projectStatus | typeof projectShell | typeof projectApply |
  typeof deviceList | typeof dispatchStep | typeof followDevice | typeof readDevice>;
export const webSearch = z.strictObject({ tool: z.literal("web_search"), query: z.string().trim().min(1).max(400) });
export const webFetch = z.strictObject({ tool: z.literal("web_fetch"), url: z.string().trim().min(1).max(2048) });
export const webStep = z.strictObject({
  tool: z.literal("web"), action: z.enum(["open", "handoff", "click", "fill", "press", "visible", "expect", "dom", "read",
    "back", "forward", "reload", "screenshot", "submit", "evaluate", "close"]),
  selector: z.string().max(300), value: z.string().max(3000),
});
export const mcpStep = z.strictObject({
  tool: z.literal("mcp"), server: z.string().min(1).max(64), name: z.string().min(1).max(300),
  argumentsJson: z.string().max(16000), digest: z.string().min(1).max(128),
});
// Attached by the host when it pauses for review. The model schema deliberately
// excludes these fields. A reload invalidates the approval even at the same URL.
export type PageBinding = { site: string; fingerprint: string };
export type Operation = z.infer<typeof shellStep | typeof mcpStep> | (z.infer<typeof webStep> & { page?: PageBinding }) |
  (z.infer<typeof webSearch> & { provider?: SearchProvider }) | z.infer<typeof webFetch> |
  (HostOperation & { target?: string; binding?: string });
export interface ToolRun {
  id: string; action: Operation; state: "running" | "done" | "failed" | "denied" | "interrupted";
  output: string; image?: string; at: number; duration?: number;
}
export interface PhoneAccess {
  id: string; name: string; enabled: boolean; memory: boolean; execute?: boolean; interactive?: boolean; alma?: boolean; expires?: number;
}
export const IntegrationSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("phone"), id: z.string().regex(/^[a-f0-9]{64}$/), enabled: z.boolean(), memory: z.boolean(), execute: z.boolean().optional(), interactive: z.boolean().optional(), alma: z.boolean().optional() }),
  z.strictObject({ action: z.literal("add"), server: ServerSchema, trusted: z.literal(true) }),
  z.strictObject({ action: z.literal("login"), id: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal("logout"), id: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal("remove"), id: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal("list"), id: z.string().min(1).max(64) }),
]);
export type IntegrationRequest = z.infer<typeof IntegrationSchema>;
export interface AvailableTool { name: string; description: string; inputSchema: object; digest: string }
export const SkillSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(600),
  procedure: z.string().trim().min(1).max(6000),
});
export interface LearnedSkill extends z.infer<typeof SkillSchema> {
  id: string;
  enabled: boolean;
  revision: number;
  projectId: string | null;
}
export const MissionChoiceSchema = z.strictObject({
  profile: z.string().regex(/^[a-z0-9-]{1,80}$/),
  model: z.union([model, z.literal("")]),
  effort: z.enum(["low", "medium", "high"]).optional(),
});
export type MissionChoice = z.infer<typeof MissionChoiceSchema>;
export interface MissionProvider {
  id: string;
  name: string;
  provider: string;
  models: string[];
  hidden: string[];
  favorites?: string[];
  enabled: boolean;
}
export interface ModelMenu {
  toolModel?: MissionChoice;
  suggestion?: string;
  providers: MissionProvider[];
  types: Array<{ provider: string; label: string; baseUrl: string; needsKey: boolean; defaultModel: string }>;
  message?: string;
}
export type ModelCommand =
  | { action: "list" }
  | { action: "add"; provider: string; name: string; baseUrl: string; apiKey: string; models: string[] }
  | { action: "change"; id: string; enabled: boolean; hidden: string[]; models: string[] }
  | { action: "toolModel"; choice: MissionChoice | null }
  | { action: "optimize"; text: string; choice?: MissionChoice | undefined }
  | { action: "favorite"; id: string; model: string; starred: boolean }
  | { action: "refresh"; id: string }
  | { action: "test"; choice: MissionChoice };
export const MissionAttachmentSchema = z.strictObject({
  id: z.string().uuid().regex(/^[a-f0-9-]+$/),
  name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/u),
  mime: z.string().max(128).regex(/^(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)?$/i),
  size: z.number().int().positive().max(200_000_000),
});
export type MissionAttachment = z.infer<typeof MissionAttachmentSchema>;
const sendAt = z.number().int().min(0).max(8640000000000000).optional();
const attachments = z.array(MissionAttachmentSchema).max(6).optional();
const startFields = z.strictObject({
  worktree: z.strictObject({ base: z.string().trim().max(200) }).optional(),
  attachments, sendAt,
  // Absent on legacy clients, scheduled records and restricted peer invitations.
  flow: z.enum(["agent", "sprint"]).optional(),
  workspace: z.enum(["project", "staged"]).optional(),
  devices: z.boolean().optional(),
  network: z.boolean().optional(),
  choice: MissionChoiceSchema.optional(),
  brief: z.string().trim().max(12000).default(""),
  projectId: z.string().trim().min(1).max(512).nullable().default(null),
  requirements: z.array(z.string().trim().min(1).max(500)).max(12).default([]),
  models: z.partialRecord(z.enum(roles), model).default({}),
  maxAttempts: z.number().int().min(1).max(20).default(5),
  reviewPlan: z.boolean().default(false),
  remote: z.boolean().default(false),
  mobile: z.boolean().optional(),
  verification: VerificationSchema.optional(),
  goal: z.strictObject({
    condition: z.string().trim().min(1).max(1000), intervalMinutes: z.number().int().min(1).max(1440),
    maxRounds: z.number().int().min(1).max(100), expiresHours: z.number().int().min(1).max(168),
  }).optional(),
  todo: z.strictObject({ id: z.string().min(1).max(256), title: z.string().max(1000), updatedAt: z.string().max(100) }).optional(),
  team: z.boolean().optional(),
  peers: z.array(z.strictObject({
    device: z.string().trim().min(1).max(128), assignment: z.string().trim().min(1).max(2000),
  })).max(3).optional(),
  skillSources: z.array(z.enum(["project", "personal"])).max(2).optional(),
  skillIds: z.array(z.string().uuid()).max(3).optional(),
  matchSkills: z.boolean().optional(),
  learning: z.strictObject({ mode: z.enum(["review", "auto"]), target: z.string().uuid().optional() }).optional(),
  accessLibrary: z.boolean().optional(),
  shell: grant.optional(),
  web: z.strictObject({ mode: grant, interactive: z.boolean().optional(), profile: z.boolean().optional(),
    origins: z.array(OriginSchema).min(1).max(12) }).optional(),
  mcpSources: z.array(z.string().min(1).max(64)).max(8).optional(),
  mcp: z.array(z.strictObject({ server: z.string().min(1).max(64), name: z.string().min(1).max(300),
    digest: z.string().min(1).max(128), mode: grant })).max(50).optional(),
  maxCalls: z.number().int().min(3).max(600).optional(),
  contextChars: z.number().int().min(32000).max(500000).optional(),
  maxInput: z.number().int().min(10000).max(50000000).optional(),
  fallback: model.optional(),
});
export const MissionStartSchema = startFields.refine(input => input.brief || input.attachments?.length, { path: ["brief"] });
export type MissionStart = z.infer<typeof MissionStartSchema>;
export const MissionActionSchema = z.strictObject({
  choice: MissionChoiceSchema.optional(),
  attachments, sendAt,
  title: z.string().trim().min(1).max(160).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  laterUntil: z.number().int().min(0).max(8640000000000000).optional(),
  action: z.enum(["organize", "reschedule", "followup", "retryTurn", "rewindFiles", "switchModel", "pause", "resume", "cancel", "apply", "approve", "deny", "steer", "finishTodo", "saveSkill", "disableSkill", "updateSkill", "restoreSkill", "stopTool", "refreshJob", "stopJob", "messageMember", "stopMember", "messageGroup", "stopGroup", "sharePhone", "unsharePhone"]),
  memberId: z.string().uuid().optional(),
  approvalId: z.string().uuid().optional(),
  access: z.strictObject({
    projectId: z.string().trim().min(1).max(512).optional(),
    workspace: z.literal("project").optional(), devices: z.literal(true).optional(),
    deviceScope: z.array(z.string().min(1).max(256)).min(1).max(256).optional(),
    tools: startFields.pick({ shell: true, network: true, web: true, mcp: true, mcpSources: true, skillSources: true, accessLibrary: true, team: true }).optional(),
  }).refine(value => value.projectId || value.workspace || value.devices || value.deviceScope || value.tools).optional(),
  toolId: z.string().uuid().optional(),
  skill: SkillSchema.optional(),
  version: z.number().int().nonnegative(),
  models: z.partialRecord(z.enum(roles), model).optional(),
  note: z.string().trim().max(12000).optional(),
}).refine(cmd => cmd.action === "reschedule" || cmd.action === "retryTurn" || (cmd.note?.length ?? 0) <= 3000, { path: ["note"] });
export type MissionAction = z.infer<typeof MissionActionSchema>;
export interface SprintCriterion { id: string; description: string; threshold: number; user: boolean }
export interface SprintGrade { criterionId: string; passed: boolean; score: number; feedback: string }
export interface Evaluation {
  attempt: number;
  answer: string;
  grades: SprintGrade[];
  feedback: string;
  passed: boolean;
  checks: string[];
  evidence?: Evidence[];
  progressKey?: string;
}
export interface Sprint {
  title: string;
  objective: string;
  criteria: SprintCriterion[];
  attempts: Evaluation[];
  candidate: string | null;
  passed: boolean;
}
export interface Proposal {
  path: string;
  original: string | null;
  content: string;
}
export interface Project { id: string; name: string; cwd: string }
export type MissionStatus = "running" | "scheduled" | "paused" | "failed" | "cancelled" | "passed";
export interface MissionSummary {
  worktree?: { branch: string; base: string; sha: string };
  checkoutWarning?: string;
  previousId?: string;
  provider?: string;
  waiting?: Mission["waiting"];
  pinned?: boolean;
  archived?: boolean;
  laterUntil?: number;
  id: string;
  title: string;
  project: string | null;
  status: MissionStatus;
  phase: Role;
  createdAt: string;
  updatedAt: string;
  current: number;
  total: number;
  version: number;
  calls: number;
  applied: boolean;
  needsInput: boolean;
}
export interface TeamPost { seq: number; at: number; from: string; to: string; message: string; group: string }
export interface Member {
  group?: string; cursor?: number; revision?: number; heartbeat?: number; model?: string;
  id: string; job: string; path: string; additionalPaths?: string[] | undefined; device: string | null;
  state: "waiting" | "working" | "done" | "blocked"; result: string;
}
export interface Mission extends MissionSummary {
  boardContext?: string;
  request: MissionStart;
  provider: string;
  model: string;
  sprints: Sprint[];
  files: Proposal[];
  events: Array<{ at: string; role: Role; message: string }>;
  notes: string[];
  noteFiles?: Record<string, string[]>;
  questions?: Record<string, string>;
  previousTurns?: string[];
  rewindPaths?: string[];
  history?: Array<{
    user: string; answer: string; attachments?: MissionAttachment[];
    brief?: string; notes?: string[]; noteFiles?: Record<string, string[]>; questions?: Record<string, string>;
  }>;
  message: string;
  answer?: string;
  activity?: string;
  localOnly?: boolean;
  requiresLibrary?: boolean;
  usedSkillFiles?: string[];
  executionReview?: { passed: boolean; reason: string; key: string; attempt: number; notes: number };
  progress?: { text: string; at: string }[];
  jobs?: DeviceJob[];
  inventory?: ExecutionDevice[];
  deviceScope?: string[];
  written?: string[];
  approvalId?: string;
  lesson: string;
  pendingTool?: Operation;
  activeTools?: Partial<Record<Role, string[]>>;
  toolRuns?: ToolRun[];
  waiting: "operation" | "plan" | "question" | "verification" | "invitation" | "blocked" | null;
  board: Member[];
  posts?: TeamPost[];
  invitedBy?: string;
  rounds: Array<{ at: string; reached: boolean; reason: string }>;
  nextAt?: number;
  expiresAt?: number;
  todoDone?: boolean;
  skill?: LearnedSkill;
  previousSkill?: LearnedSkill;
  learningNote?: string;
  upgraded?: number;
  skills: LearnedSkill[];
  evidence: Evidence[];
  usage: Array<{ model: string; role: Role; calls: number; input: number; output: number }>;
  compressed: number;
}
export interface MissionRecord extends Mission {
  forkedFrom?: string;
  beforeWrite?: Proposal[];
  checkout?: { folder: string; source: string; sourceId: string };
  scheduledBy?: { grant: string; device: string };
  renamed?: boolean;
  skillFiles?: import("./file-skills.js").SkillFile[];
  root: string | null;
  rootId?: string;
  owner: string;
  endpoint: string;
  approved?: boolean;
  mcpBindings?: Array<{ id: string; digest: string }>;
  catalog?: Array<AvailableTool & { server: string }>;
  archive: Array<{ id: number; role: Role; text: string; member?: string }>;
  requireReview?: string[];
  refused?: string[];
  checkpoint?: { phase: Role; current: number; observations: string[]; recent?: string[]; notes?: number };
  attemptBase: number;
  // Keep delegation results across a pause without copying project reads to the event log.
  research: { question: string; result: string }[];
}
export interface MissionOptions {
  providers?: MissionProvider[];
  model: string;
  provider: string;
  ready: boolean;
  projects: Array<Pick<Project, "id" | "name">>;
  projectError: boolean;
  skills: LearnedSkill[];
  phones?: PhoneAccess[];
  servers?: MissionServer[];
  capabilities: { alma?: boolean; boards?: boolean; dock?: boolean; terminal?: boolean; files?: boolean; schedule?: boolean; attachments?: boolean; organize?: boolean; commands: boolean; browser: boolean; agent?: boolean; devices?: boolean; execute?: boolean; interactive?: boolean; adjustTools?: boolean; skillFiles?: boolean; profile?: boolean; mcpOAuth?: boolean;
    webFetch?: boolean; searchProvider?: SearchProvider };
}
export interface MissionPorts {
  almaRoot?: string;
  almaParent?: () => string;
  gitRunner?: import("./mission-git.js").GitRunner;
  dockBrowser?: import("./web-session.js").WebSessions;
  terminal?: {
    tty7Start(input: import("../deck/tty7.js").Tty7StartInput): Promise<import("../deck/tty7.js").Tty7StartResult>;
    tty7Sessions(): Promise<import("../deck/tty7.js").Tty7SessionsView>;
    tty7Rename(pane: number, name: string): Promise<void>;
    tty7Delete(pane: number): Promise<void>;
  };
  scheduledPhone?: (device: string, project: string | null) => Promise<import("../dispatch/policy.js").DispatchSender | undefined>;
  searchProvider?: () => Promise<SearchProvider | null>;
  webSearch?: (provider: SearchProvider, query: string, signal: AbortSignal) => Promise<{ ok: boolean; output: string }>;
  skillHome?: string;
  mcpSecrets?: (account: string) => import("../auth/secret-store.js").SecretStore;
  devices?: DeviceExecution;
  team?: import("./team.js").Team;
  operations?: import("./operations.js").Operations;
  dataDir: string;
  owner: () => string;
  projects: () => Promise<Project[]>;
  now?: () => number;
  seen?: (id: string, version: number) => void;
  notify?: (run: MissionSummary, message: string, waiting: Mission["waiting"]) => void;
  finishTodo?: (todo: NonNullable<MissionStart["todo"]>) => Promise<void>;
  dispatch?: (device: string, id: string, assignment: string) => Promise<{ state: string; answer: string }>;
  lookup?: (tool: "search_sessions" | "memory_search", query: string) => Promise<unknown>;
  providers?: () => MissionProvider[];
  manageModels?: (input: ModelCommand) => Promise<ModelMenu>;
  modelRegistry?: {
    ensureLoaded(): Promise<import("../llm/registry-types.js").ModelsConfigFile>;
    getApiKey(provider: import("../llm/registry-types.js").UnifiedProviderEntry): Promise<string | null>;
    createBackend(ref: import("../llm/registry-types.js").ModelRef): Promise<LlmBackend>;
  };
  backend: (model?: string, choice?: MissionChoice) => Promise<LlmBackend | null>;
}
export class MissionError extends Error {}
export const DockSchema = z.strictObject({
  action: z.enum(["git", "diff", "pr", "merge", "terminal", "settings", "browser", "gitAction", "editFile"]),
  projectId: z.string().min(1).max(512).optional(), missionId: z.string().uuid().optional(),
  edit: z.strictObject({before: z.string().max(131072), text: z.string().max(131072)}).optional(),
  operation: z.enum(["stage","unstage","discard","commit","suggest","stash","apply","pop","drop","fetch","pull","push",
    "createBranch","checkout","deleteBranch","show","init","rebase","continue","abort"]).optional(),
  message: z.string().trim().max(4096).optional(), revision: z.string().max(64).optional(),
  path: z.string().min(1).max(500).optional(), staged: z.boolean().optional(),
  base: z.string().max(200).optional(), branch: z.string().max(200).optional(), enabled: z.boolean().optional(),
  number: z.number().int().positive().optional(), sha: z.string().max(64).optional(), url: z.string().max(2048).optional(),
  terminal: z.enum(["list","create","close","rename","stream"]).optional(),
  offset: z.number().int().nonnegative().safe().optional(),
  bytes: z.string().max(65536).regex(/^[a-zA-Z0-9+/]*={0,2}$/).optional(),
  cols: z.number().int().min(1).max(1000).optional(), rows: z.number().int().min(1).max(500).optional(),
  pane: z.number().int().nonnegative().optional(), name: z.string().trim().min(1).max(64).optional(),
  harness: z.enum(["shell","claude","codex","gemini","opencode","kimi","grok"]).optional(),
  tab: z.string().min(1).max(80).regex(/^[\w-]+$/).optional(),
  browser: z.enum(["open","reload","forward","back","screenshot","tap","scroll","type","press","close"]).optional(),
  value: z.string().max(2048).optional(), x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional(),
});
export type DockCommand = z.infer<typeof DockSchema>;
export interface MissionPR {
  url: string; number: number; title: string; base: string; branch: string; sha: string;
  state: "OPEN" | "CLOSED" | "MERGED"; draft: boolean; mergeable: boolean;
  status: "failure" | "success" | "pending" | "none"; checks: { name: string; status: string }[];
}
export interface DockResult {
  git?: { branch: string; head: string; revision: string; upstream: string; remote: string; rebasing: boolean;
    stashes: {sha: string; title: string}[]; branches: string[]; github: boolean; files: {path: string; code: string}[];
    truncated: boolean; commits: string[]; against?: string; ahead?: number; behind?: number };
  pr?: MissionPR | null; merged?: boolean;
  worktree?: { enabled: boolean; base: string };
  text?: string; truncated?: boolean;
  image?: string; url?: string; title?: string;
  terminals?: { pane: number; title: string; agent?: string; sleeping: boolean; native?: boolean }[]; pane?: number;
  bytes?: string; offset?: number; exited?: boolean; native?: boolean;
}
export const WorkspaceRequest = z.strictObject({
  missionId: z.string().uuid().optional(),
  projectId: z.string().min(1).max(512), path: z.string().max(500).default(""),
  query: z.string().trim().max(256).optional(), read: z.boolean().optional(),
});
export interface MissionHttpPort {
  openAlma?(native?: boolean): Promise<string>;
  refreshAlmaModels?(): Promise<void>;
  boards?(input: import("./mission-boards.js").BoardCommand): Promise<{ boards: import("./mission-boards.js").MissionBoard[] }>;
  dock?(input: DockCommand, sender?: string): Promise<DockResult>;
  workspace?(input: unknown): Promise<{ entries?: string[]; truncated?: boolean; text?: string; image?: string }>;
  search?(query: string): MissionSummary[];
  upload?(input: unknown): { offset: number; complete: boolean };
  attachment?(id: string, file: string, offset: number): { data: string; offset: number; complete: boolean };
  manageModels?(input: ModelCommand): Promise<ModelMenu>;
  seen?(id: string, version: number): void;
  options(): Promise<MissionOptions>;
  integrations?(input: IntegrationRequest, signal: AbortSignal): Promise<{ tools?: AvailableTool[] }>;
  list(): MissionSummary[];
  get(id: string): Mission;
  start(input: MissionStart): Promise<Mission>;
  act(id: string, action: MissionAction): Promise<Mission>;
  revision(id: string, sprint: number, attempt: number): Proposal[];
}
