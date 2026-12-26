import { z } from "zod";
import type { LlmBackend } from "../llm/types.js";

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
  address: z.string().trim().min(1).max(1024), args: z.array(z.string().max(512)).max(32),
}).refine(s => {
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
export const webStep = z.strictObject({
  tool: z.literal("web"), action: z.enum(["open", "click", "fill", "press", "visible", "expect", "dom", "read",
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
export type Operation = z.infer<typeof shellStep | typeof mcpStep> | (z.infer<typeof webStep> & { page?: PageBinding });
export interface ToolRun {
  id: string; action: Operation; state: "running" | "done" | "failed" | "denied" | "interrupted";
  output: string; image?: string; at: number; duration?: number;
}
export interface PhoneAccess {
  id: string; name: string; enabled: boolean; memory: boolean; expires?: number;
}
export const IntegrationSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("phone"), id: z.string().regex(/^[a-f0-9]{64}$/), enabled: z.boolean(), memory: z.boolean() }),
  z.strictObject({ action: z.literal("add"), server: ServerSchema, trusted: z.literal(true) }),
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
export const MissionStartSchema = z.strictObject({
  choice: MissionChoiceSchema.optional(),
  brief: z.string().trim().min(1).max(12000),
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
  skillIds: z.array(z.string().uuid()).max(3).optional(),
  matchSkills: z.boolean().optional(),
  learning: z.strictObject({ mode: z.enum(["review", "auto"]), target: z.string().uuid().optional() }).optional(),
  accessLibrary: z.boolean().optional(),
  shell: grant.optional(),
  web: z.strictObject({ mode: grant, interactive: z.boolean().optional(), origins: z.array(OriginSchema).min(1).max(12) }).optional(),
  mcp: z.array(z.strictObject({ server: z.string().min(1).max(64), name: z.string().min(1).max(300),
    digest: z.string().min(1).max(128), mode: grant })).max(50).optional(),
  maxCalls: z.number().int().min(3).max(600).optional(),
  contextChars: z.number().int().min(32000).max(500000).optional(),
  maxInput: z.number().int().min(10000).max(50000000).optional(),
  fallback: model.optional(),
});
export type MissionStart = z.infer<typeof MissionStartSchema>;
export const MissionActionSchema = z.strictObject({
  choice: MissionChoiceSchema.optional(),
  action: z.enum(["followup", "switchModel", "pause", "resume", "cancel", "apply", "approve", "deny", "steer", "finishTodo", "saveSkill", "disableSkill", "updateSkill", "restoreSkill", "stopTool", "messageMember", "stopMember", "sharePhone", "unsharePhone"]),
  memberId: z.string().uuid().optional(),
  toolId: z.string().uuid().optional(),
  skill: SkillSchema.optional(),
  version: z.number().int().nonnegative(),
  models: z.partialRecord(z.enum(roles), model).optional(),
  note: z.string().trim().max(3000).optional(),
});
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
  id: string; job: string; path: string; device: string | null;
  state: "waiting" | "working" | "done" | "blocked"; result: string;
}
export interface Mission extends MissionSummary {
  request: MissionStart;
  provider: string;
  model: string;
  sprints: Sprint[];
  files: Proposal[];
  events: Array<{ at: string; role: Role; message: string }>;
  notes: string[];
  history?: Array<{ user: string; answer: string }>;
  message: string;
  lesson: string;
  pendingTool?: Operation;
  activeTools?: Partial<Record<Role, string[]>>;
  toolRuns?: ToolRun[];
  waiting: "operation" | "plan" | "question" | "verification" | "invitation" | null;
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
  root: string | null;
  owner: string;
  endpoint: string;
  approved?: boolean;
  catalog?: Array<AvailableTool & { server: string }>;
  archive: Array<{ id: number; role: Role; text: string; member?: string }>;
  requireReview?: string[];
  checkpoint?: { phase: Role; current: number; observations: string[] };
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
  capabilities: { commands: boolean; browser: boolean };
}
export interface MissionPorts {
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
  backend: (model?: string, choice?: MissionChoice) => Promise<LlmBackend | null>;
}
export class MissionError extends Error {}
export interface MissionHttpPort {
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
