import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canDeleteTask, TASK_IMAGE_MAX_COUNT, type DevelopmentTask, type TaskBoard, type TaskCreateInput, type TaskActionInput, type TaskUpdateInput } from "@you-brain/core/tasks/types.js";
import { parseTaskImage } from "../../../packages/core/src/tasks/images.js";
import { mergeQueuedTasks } from "../../../packages/core/src/tasks/merge.js";
import { isMailPath, mockMail } from "./mock-mail.js";

const token = process.env.MOCK_TOKEN || "you-brain-mock-token";
const port = Number(process.env.MOCK_PORT || 4731);
const scenario = (process.env.MOCK_SCENARIO || "rich").trim() || "rich";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function shanghaiToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// acpgw 阶段设置（设置 → AI 协作）。只在内存里改；codex 的 bad/model 模拟已下线的模型名。
type MockStage = { strategy: string; avoidAuthor?: boolean; models: { agent: string; model?: string; effort?: string }[] };
const ACPGW_DEFAULTS: Record<"plan" | "exec" | "review", MockStage> = {
  plan: { strategy: "fallback", avoidAuthor: false, models: [{ agent: "claude", effort: "high" }, { agent: "codex", effort: "high" }] },
  exec: { strategy: "fallback", avoidAuthor: false, models: [{ agent: "codex", effort: "high" }, { agent: "grok", effort: "high" }] },
  review: { strategy: "parallel", avoidAuthor: true, models: [{ agent: "claude", effort: "high" }, { agent: "grok", effort: "high" }] },
};
let acpgwSaved: Record<string, MockStage> = {
  ...structuredClone(ACPGW_DEFAULTS),
  exec: { strategy: "fallback", avoidAuthor: false, models: [{ agent: "codex", model: "bad/model", effort: "medium" }, { agent: "agy" }] },
};
let acpgwSaves = 0;
const ACPGW_META: Record<string, { title: string; description: string }> = {
  plan: { title: "规划", description: "拆解需求、比较方案、写出实施步骤" },
  exec: { title: "执行", description: "按方案改代码、跑测试，改文件时要加 --write" },
  review: { title: "审查", description: "独立检查改动，默认两家同时审" },
};
function mockAcpgwState() {
  return {
    file: "/Users/mock/.acpgw/config.json",
    saves: acpgwSaves,
    agents: [
      { name: "claude", installed: true, readOnly: true, effort: true, bestFor: "" },
      { name: "codex", installed: true, readOnly: true, effort: true, bestFor: "" },
      { name: "grok", installed: true, readOnly: true, effort: true, bestFor: "" },
      { name: "agy", installed: true, readOnly: false, effort: true, bestFor: "" },
      { name: "pi", installed: false, readOnly: true, effort: false, bestFor: "" },
    ],
    stages: Object.entries(ACPGW_META).map(([name, meta]) => {
      const value = acpgwSaved[name] ?? ACPGW_DEFAULTS[name as keyof typeof ACPGW_DEFAULTS];
      return { name, ...meta, strategy: value.strategy, avoidAuthor: value.avoidAuthor ?? name === "review", models: value.models, customized: JSON.stringify(value) !== JSON.stringify(ACPGW_DEFAULTS[name as keyof typeof ACPGW_DEFAULTS]) };
    }),
    defaults: ACPGW_DEFAULTS,
  };
}
function mockAcpgwStatus() {
  return { installed: true, version: "0.3.6", minVersion: "0.3.6", updateCommand: "npm install -g acpgw", state: mockAcpgwState() };
}
function mockAcpgwModels(agent: string, model: string) {
  if (model === "bad/model") return { ok: false, status: "model", detail: "Invalid params" };
  const families: Record<string, string> = { claude: "claude", codex: "gpt", grok: "grok", agy: "gemini" };
  const models: Record<string, { value: string; name: string }[]> = {
    claude: [{ value: "opus", name: "Opus 5.6" }, { value: "sonnet", name: "Sonnet 5.6" }],
    codex: [{ value: "gpt-6.3-astra", name: "6.3 Astra" }, { value: "gw/gpt-x", name: "GPT X" }, { value: "gw/glm-y", name: "GLM Y" }],
    grok: [{ value: "grok-4.7", name: "Grok 4.7" }],
    agy: [{ value: "gemini-4-neon", name: "Gemini Neon" }],
  };
  const list = models[agent] ?? [];
  return {
    ok: true,
    family: families[agent],
    model: model || list[0]?.value,
    models: list,
    effort: "high",
    efforts: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
  };
}

const dist = join(fileURLToPath(new URL("..", import.meta.url)), "dist");

if (!existsSync(join(dist, "index.html"))) {
  console.error(`missing ${join(dist, "index.html")}; run bun run build first`);
  process.exit(1);
}

const MAC = "11111111-1111-4111-8111-111111111111";
const OFFICE = "22222222-2222-4222-8222-222222222222";
const SERVER = "33333333-3333-4333-8333-333333333333";
const BOT = "44444444-4444-4444-8444-444444444444";
const KEY = {
  sync: "a".repeat(64),
  events: "b".repeat(64),
  trip: "c".repeat(64),
  scratch: "d".repeat(64),
  tax: "e".repeat(64),
};
const MORNING = ago(6 * HOUR);
const NOON = ago(3 * HOUR);
const AFTERNOON = ago(25 * MINUTE);

// 仅供界面验收的合成任务；本脚本不连接 T3、不创建 Git 分支。
const mockTaskBoard: TaskBoard = {
  projects: scenario === "fresh" ? [] : [
    { id: "demo-u-brain", name: "演示 · U-Brain", cwd: "/demo/u-brain", enabled: true },
    { id: "demo-notes", name: "演示 · Notes", cwd: "/demo/notes", enabled: false },
  ],
  connectionError: null,
  tasks: scenario === "fresh" ? [] : [
    { id: "demo-review", title: "[演示] 优化搜索结果空状态", description: "无匹配结果时展示筛选建议，并保留当前搜索词。", projectId: "demo-u-brain", priority: 1, status: "review", createdAt: ago(4 * HOUR), updatedAt: ago(10 * MINUTE), run: { projectCwd: "/demo/u-brain", branch: "task/demo-review", worktreePath: "/demo/worktrees/demo-review", baseSha: "b".repeat(40), threadId: "demo-thread", threadUrl: null, reviewSha: "a".repeat(40), summary: "[演示数据] 已补充空状态建议，并验证搜索词保持不变。此结果仅用于界面验收。", error: null } },
    { id: "demo-urgent", title: "[演示] 修复重连后的任务状态刷新", description: "网络恢复后重新获取队列，避免覆盖正在编辑的表单。", projectId: "demo-u-brain", priority: 0, status: "queued", createdAt: ago(2 * HOUR), updatedAt: ago(2 * HOUR), run: null },
    { id: "demo-normal", title: "[演示] 为项目增加快捷筛选", description: "支持按关联项目与执行状态查看任务。", projectId: "demo-notes", priority: 2, status: "queued", createdAt: ago(HOUR), updatedAt: ago(HOUR), run: null },
    { id: "demo-unassigned", title: "[演示] 整理下周的改进想法", description: "梳理改进项并列出建议优先级。", projectId: null, priority: 3, status: "queued", createdAt: ago(20 * MINUTE), updatedAt: ago(20 * MINUTE), run: null },
  ],
};
const mockTaskImages = new Map<string, Blob>();

async function mockTaskMutation<T extends TaskCreateInput | TaskUpdateInput>(request: Request): Promise<{ input: T; images: File[] }> {
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data;")) return { input: await request.json() as T, images: [] };
  const form = await request.formData();
  return { input: JSON.parse(String(form.get("task"))) as T, images: form.getAll("images").filter((item): item is File => item instanceof File) };
}

async function mockSaveTaskImages(files: File[], retained = 0) {
  if (files.length + retained > TASK_IMAGE_MAX_COUNT) return null;
  const data = await Promise.all(files.map(parseTaskImage));
  if (!data.every((image) => image !== null)) return null;
  return data.map(({ bytes, ...image }) => {
    mockTaskImages.set(image.id, new Blob([bytes], { type: image.mimeType }));
    return image;
  });
}

/** 演示「新建项目」：只加到内存看板，不连接 T3。 */
function mockNewProject(input: { name: string; cwd?: string | undefined }): string {
  const cwd = input.cwd ?? `/demo/${input.name}`;
  const existing = mockTaskBoard.projects.find((project) => project.cwd === cwd);
  if (existing) return existing.id;
  const id = `demo-${crypto.randomUUID()}`;
  mockTaskBoard.projects.push({ id, name: input.name, cwd, enabled: false });
  return id;
}

function simulateNextTask(projectId: string): void {
  if (!mockTaskBoard.projects.find((project) => project.id === projectId)?.enabled) return;
  if (mockTaskBoard.tasks.some((task) => task.projectId === projectId && task.status !== "queued" && task.status !== "done")) return;
  const next = mockTaskBoard.tasks.filter((task) => task.projectId === projectId && task.status === "queued").sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))[0];
  if (!next) return;
  next.status = "running";
  next.updatedAt = new Date().toISOString();
  next.run = { projectCwd: mockTaskBoard.projects.find((project) => project.id === projectId)!.cwd, branch: `task/${next.id}`, worktreePath: `/demo/worktrees/${next.id}`, baseSha: "b".repeat(40), threadId: `demo-${next.id}`, threadUrl: null, reviewSha: null, summary: "[演示数据] 这是模拟执行结果，不会操作 T3 或 Git。", error: null };
  setTimeout(() => {
    if (next.status !== "running") return;
    next.status = "review";
    next.run!.reviewSha = "a".repeat(40);
    next.updatedAt = new Date().toISOString();
  }, 1_500);
}

interface SessionRow {
  sessionKey: string;
  source: string;
  device: string;
  fileId: string | null;
  title: string;
  summary: string;
  startedAt: string;
  updatedAt: string;
  msgCount: number;
  refinedUpTo: number;
  topicId: string | null;
  today: boolean;
}

interface TopicRow {
  topicId: string;
  name: string;
  aliases: string[];
  status: "active" | "follow_up" | "done" | "parked";
  statusBy: "auto" | "user";
  summary: string;
  nextStep: string;
  lastActive: string | null;
  zone: "active" | "history";
  mergedInto: string | null;
  createdTs: string;
  lastUserOpAt: string | null;
  userLocked: boolean;
}

interface ConclusionRow {
  conclusionId: string;
  topicId: string;
  sessionKey: string;
  text: string;
  ts: string;
}

interface TodoRow {
  todoId: string;
  topicId: string;
  sessionKey: string;
  text: string;
  status: "open" | "done" | "dropped";
  statusBy: "auto" | "user";
  confidence: number;
  ts: string;
  userLocked: boolean;
}

const sessions: SessionRow[] = [
  {
    sessionKey: KEY.sync,
    source: "claude-code",
    device: MAC,
    fileId: "1AbCDeFgHiJkLmNoPqRsTuVwXyZ",
    title: "同步按设备分片：事件日志、冲突后写胜出，以及用户锁不能被夜里的自动提炼盖掉",
    summary:
      "事件日志按设备分片写入 Drive。冲突时按字段后写胜出，用户手动改过的状态不会被自动提炼盖掉。This pass also covers the outbox cursor, the per-device events file, and what happens when two machines refine the same topic overnight. 结论是先写本地再上传，合并时用户锁优先。超长摘要用来看截断：后面还有游标过期、补拉、以及办公室那台机器落后十五分钟时怎么对齐。",
    startedAt: ago(6 * HOUR + 20 * MINUTE),
    updatedAt: MORNING,
    msgCount: 28,
    refinedUpTo: 28,
    topicId: "topic-design",
    today: true,
  },
  {
    sessionKey: KEY.events,
    source: "codex",
    device: OFFICE,
    fileId: "1ZyXwVuTsRqPoNmLkJiHgFeDcBa",
    title: "话题册的合并与拆分：from 到 into 只建映射，拆分把单条会话挪到新话题",
    summary: "合并建立 from 到 into 的映射。拆分是把一条会话移出，再归到新话题或已有话题。历史区要能搜索并重新激活。",
    startedAt: ago(2 * HOUR),
    updatedAt: AFTERNOON,
    msgCount: 16,
    refinedUpTo: 16,
    topicId: "topic-design",
    today: true,
  },
  {
    sessionKey: KEY.trip,
    source: "grok-build",
    device: MAC,
    fileId: "1TripFileKyotoOctober2026",
    title: "京都四天：鸭川东的住处、工作日的伏见稻荷，还有没订的返程新干线",
    summary: "想避开周末的人潮，住在鸭川东。还没定返程的新干线。Kyoto, east of the river, weekday visit to Fushimi. 中英混在同一段里，用来看摘要换行。",
    startedAt: ago(4 * HOUR),
    updatedAt: NOON,
    msgCount: 9,
    refinedUpTo: 9,
    topicId: "topic-trip",
    today: true,
  },
  {
    sessionKey: KEY.scratch,
    source: "cursor",
    device: MAC,
    fileId: null,
    title: "临时看了一眼日志：只确认 daemon.json 的权限，没有形成话题，也没有 Drive 原文",
    summary: "只是确认 daemon.json 的权限，没有形成话题。这条故意没有 fileId。",
    startedAt: ago(8 * HOUR),
    updatedAt: ago(8 * HOUR - 6 * MINUTE),
    msgCount: 3,
    refinedUpTo: 3,
    topicId: null,
    today: true,
  },
  {
    sessionKey: "f".repeat(64),
    source: "claude-code",
    device: MAC,
    fileId: "1LongDesignReviewOctober",
    title: "界面重做的验收清单：字号、间距、空状态和窄窗口要一起看，不能只看深色主路径",
    summary:
      "对照设计稿把按钮、输入、选择器和状态胶囊的深浅色都走了一遍。Light mode still needs the same hierarchy: background, surface, then the floating layer. 空状态要居中，不能靠左裸文字。",
    startedAt: ago(90 * MINUTE),
    updatedAt: ago(70 * MINUTE),
    msgCount: 22,
    refinedUpTo: 22,
    topicId: "topic-ui",
    today: true,
  },
  {
    sessionKey: "6".repeat(64),
    source: "cursor",
    device: OFFICE,
    fileId: "1CursorPathMissingNotes",
    title: "Cursor 扫描路径不存在，办公室那台机器的采集停在昨天晚上",
    summary: "路径写成了旧的 Application Support。换机之后没改。English path mixed with 中文说明，错误要说清下一步。",
    startedAt: ago(20 * HOUR),
    updatedAt: ago(18 * HOUR),
    msgCount: 6,
    refinedUpTo: 4,
    topicId: "topic-ui",
    today: true,
  },
  {
    sessionKey: KEY.tax,
    source: "gemini-cli",
    device: OFFICE,
    fileId: "1TaxFolderNotes2025",
    title: "去年的发票",
    summary: "差三张住宿发票。已经搁置，等年底再收。",
    startedAt: "2026-08-02T10:00:00+08:00",
    updatedAt: "2026-08-02T10:40:00+08:00",
    msgCount: 7,
    refinedUpTo: 7,
    topicId: "topic-tax",
    today: false,
  },
];

const topics: TopicRow[] = [
  {
    topicId: "topic-design",
    name: "you-brain 设计",
    aliases: ["记忆中枢", "BrainHub 重写"],
    status: "active",
    statusBy: "user",
    summary:
      "把白天的会话收成话题册，原文留在自己的 Drive 里。同步走事件日志，不依赖某一台机器一直开着。活跃和历史分册存放，合并只建立映射，拆分则把单条会话挪走。菜单栏只留今日和提醒，设置放在主窗口。",
    nextStep: "定下 Web UI 和菜单栏面板的边界，再接真实 daemon。",
    lastActive: AFTERNOON,
    zone: "active",
    mergedInto: null,
    createdTs: "2026-10-01T09:00:00+08:00",
    lastUserOpAt: MORNING,
    userLocked: true,
  },
  {
    topicId: "topic-trip",
    name: "京都旅行",
    aliases: ["秋季出行"],
    status: "follow_up",
    statusBy: "auto",
    summary: "四天行程，住鸭川东，想工作日去伏见稻荷。",
    nextStep: "订返程新干线。",
    lastActive: NOON,
    zone: "active",
    mergedInto: null,
    createdTs: "2026-10-12T20:00:00+08:00",
    lastUserOpAt: null,
    userLocked: false,
  },
  {
    topicId: "topic-tax",
    name: "税务整理",
    aliases: ["发票"],
    status: "parked",
    statusBy: "user",
    summary: "去年的报销还差三张住宿发票。",
    nextStep: "年底前向财务补票。",
    lastActive: "2026-08-02T10:40:00+08:00",
    zone: "history",
    mergedInto: null,
    createdTs: "2026-07-20T09:00:00+08:00",
    lastUserOpAt: "2026-08-03T09:00:00+08:00",
    userLocked: true,
  },
  {
    topicId: "topic-books",
    name: "读书笔记",
    aliases: ["设计书"],
    status: "done",
    statusBy: "user",
    summary: "《如何阅读一本书》的笔记已经收进数字分身。",
    nextStep: "",
    lastActive: "2026-05-01T18:00:00+08:00",
    zone: "history",
    mergedInto: null,
    createdTs: "2026-04-02T12:00:00+08:00",
    lastUserOpAt: "2026-05-02T09:00:00+08:00",
    userLocked: true,
  },
  {
    topicId: "topic-ui",
    name: "界面重做：设计系统、共享组件和窄窗口",
    aliases: ["G1", "design system"],
    status: "active",
    statusBy: "auto",
    summary:
      "令牌、外壳和共享组件先落地，页面之后再重写。深色和浅色要像同一个产品。Empty states stay centered, with an icon and a next step.",
    nextStep: "用 /_design 对一下组件状态，再开页面任务。",
    lastActive: ago(70 * MINUTE),
    zone: "active",
    mergedInto: null,
    createdTs: ago(2 * DAY),
    lastUserOpAt: null,
    userLocked: false,
  },
];

const conclusions: ConclusionRow[] = [
  {
    conclusionId: "conc-sync",
    topicId: "topic-design",
    sessionKey: KEY.sync,
    text: "每台设备只写自己的事件文件，合并顺序是时间、设备、序号。",
    ts: MORNING,
  },
  {
    conclusionId: "conc-user",
    topicId: "topic-design",
    sessionKey: KEY.events,
    text: "用户改过的状态优先于之后的自动判断。",
    ts: AFTERNOON,
  },
  {
    conclusionId: "conc-trip",
    topicId: "topic-trip",
    sessionKey: KEY.trip,
    text: "住宿定在鸭川东，避开周末的伏见稻荷。",
    ts: NOON,
  },
];

const todos: TodoRow[] = [
  {
    todoId: "todo-ui",
    topicId: "topic-design",
    sessionKey: KEY.sync,
    text: "面板只放今日、提醒和状态",
    status: "open",
    statusBy: "auto",
    confidence: 0.8,
    ts: MORNING,
    userLocked: false,
  },
  {
    todoId: "todo-drive",
    topicId: "topic-design",
    sessionKey: KEY.events,
    text: "确认原文链接在原地更新后不变",
    status: "done",
    statusBy: "user",
    confidence: 0.9,
    ts: AFTERNOON,
    userLocked: true,
  },
  {
    todoId: "todo-train",
    topicId: "topic-trip",
    sessionKey: KEY.trip,
    text: "订返程新干线",
    status: "open",
    statusBy: "auto",
    confidence: 0.7,
    ts: NOON,
    userLocked: false,
  },
  {
    todoId: "todo-tax",
    topicId: "topic-tax",
    sessionKey: KEY.tax,
    text: "补三张住宿发票",
    status: "open",
    statusBy: "user",
    confidence: 0.6,
    ts: "2026-08-02T10:40:00+08:00",
    userLocked: true,
  },
];

let config: Record<string, unknown> = {
  version: 1,
  drive: { root: "brain-hub" },
  capture: {
    sources: {
      "claude-code": {
        enabled: true,
        paths: ["~/.claude/projects"],
        include: [],
        exclude: ["**/node_modules/**"],
      },
      codex: { enabled: true, paths: ["~/.codex/sessions"], include: [], exclude: [] },
      "grok-build": { enabled: true, paths: ["~/.grok/sessions"], include: [], exclude: [] },
      cursor: { enabled: false, paths: [], include: [], exclude: [] },
      "gemini-cli": { enabled: true, paths: ["~/.gemini/tmp"], include: [], exclude: [] },
    },
    keepToolCalls: false,
    includeSubagents: false,
    redact: true,
  },
  llm: { provider: "deepseek", model: "deepseek-flash", baseUrl: "" },
  refine: { idleMinutes: 5 },
  topics: { activeLimit: 10, historyDays: 30 },
  reminders: {
    notifications: true,
    morningDigestTime: "08:00",
    weeklyReviewDay: 1,
    weeklyReviewTime: "09:00",
  },
  portrait: {
    variants: [
      { id: "full", path: "digital-twin/JOHN-DIGITAL-TWIN-latest.md" },
      { id: "brief", path: "digital-twin/JOHN-DIGITAL-TWIN-latest-brief.md" },
      { id: "coding", path: "digital-twin/JOHN-TWIN-coding.md" },
    ],
    snapshotPattern: "digital-twin/JOHN-DIGITAL-TWIN-v*-*.md",
  },
  integrations: {
    mcpClients: ["claude-code", "codex"],
    codingPortraitClients: ["claude-code"],
    skillClients: ["codex"],
  },
  ui: { language: "zh", shortcut: "CmdOrCtrl+Shift+Y" },
  search: { semantic: true },
};

let roles: Record<string, unknown> = {
  mainDevice: MAC,
  webProcessor: null,
  consolidation: { enabled: scenario === "rich" || scenario === "error", time: "03:00" },
  timezone: "Asia/Shanghai",
};

interface MockReminder {
  reminderId: string;
  kind: string;
  topicId: string | null;
  sessionKey?: string | null;
  text: string;
  status: string;
  until: string | null;
  issuedAt: string;
}

const reminders: MockReminder[] =
  scenario === "rich"
    ? [
        {
          reminderId: "rem-recall",
          kind: "recall",
          topicId: "topic-ui",
          sessionKey: "f".repeat(64),
          text: "11-14 你定过浅色模式要沿用同一套层级：背景、表面、浮层，空状态居中，窄窗口和深色主路径要一起验收，别只看一种。",
          status: "open",
          until: null,
          issuedAt: ago(10 * MINUTE),
        },
        {
          reminderId: "rem-stale",
          kind: "stale",
          topicId: "topic-trip",
          text: "京都旅行已经三天没有新会话，返程车票还没订。",
          status: "open",
          until: null,
          issuedAt: ago(2 * HOUR),
        },
        {
          reminderId: "rem-history",
          kind: "history",
          topicId: "topic-tax",
          text: "税务整理还在历史区，申报材料没有收尾。",
          status: "open",
          until: null,
          issuedAt: ago(HOUR),
        },
        {
          reminderId: "rem-morning",
          kind: "morning_digest",
          topicId: null,
          text: "早报\n昨天有 4 段会话，2 个话题还开着。\n待办：订返程、补税务材料。",
          status: "open",
          until: null,
          issuedAt: ago(30 * MINUTE),
        },
        {
          reminderId: "rem-weekly",
          kind: "weekly_review",
          topicId: null,
          text: "本周回顾\n京都旅行仍在跟进，税务整理停在历史区。\n界面重做本周没有新结论。",
          status: "open",
          until: null,
          issuedAt: ago(20 * MINUTE),
        },
      ]
    : [];

const llmKeys = new Map<string, string>();
// Starts signed out, like a fresh daemon. Google login sets the account.
let accountEmail: string | null = null;
let nextId = 1;

const portraits: Record<string, string> = {
  full: [
    "# 全量数字分身",
    "",
    "独立开发者，长期用 bun，回复偏好中文。",
    "",
    "## 工作方式",
    "",
    "- 数据放在自己的 Google Drive，不经过维护者的服务器",
    "- 配置一次之后尽量不再手工搬运",
    "",
    "参考 [产品说明](https://example.com/you-brain)。",
  ].join("\n"),
  brief: ["# 精简", "", "用 bun。中文回复。数据留在自己的 Drive。"].join("\n"),
  coding: [
    "# 编码偏好",
    "",
    "统一用 bun，测试用 `bun:test`。",
    "",
    "```",
    "bun test",
    "```",
    "",
    "> 不要写没有要求的 README。",
  ].join("\n"),
};

interface MockCorrection {
  correctionId: string;
  variant: string;
  section: string;
  text: string;
  createdAt: string;
  status: "pending" | "applied";
  snapshot?: string;
}

const PENDING_TEXT =
  "配置一次之后，默认先写测试再改实现。不要把没要求的说明写进仓库，回复保持中文，界面跟设计 token 走，不要硬编码颜色。单条失败不要把整批回滚。";

const corrections: MockCorrection[] =
  scenario === "rich"
    ? [
        {
          correctionId: "corr-pending",
          variant: "full",
          section: "工作方式",
          text: PENDING_TEXT,
          createdAt: ago(2 * HOUR),
          status: "pending",
        },
        {
          correctionId: "corr-applied",
          variant: "full",
          section: "语气",
          text: "回复保持中文，少用英文术语。",
          createdAt: ago(3 * DAY),
          status: "applied",
          snapshot: "JOHN-DIGITAL-TWIN-v1.3.4-2026-10-18.md",
        },
      ]
    : [];

const subscribers = new Set<(frame: string) => void>();
let seq = 0;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function fail(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function merge(base: unknown, patch: unknown): unknown {
  if (!isObject(base) || !isObject(patch)) return structuredClone(patch);
  const merged: Record<string, unknown> = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key];
    merged[key] = isObject(current) && isObject(value) ? merge(current, value) : structuredClone(value);
  }
  return merged;
}

function visibleReminders(rows: readonly MockReminder[]): MockReminder[] {
  const now = Date.now();
  return rows.filter((item) => {
    if (item.status === "open") return true;
    if (item.status !== "snoozed" || item.until === null) return false;
    const due = Date.parse(item.until);
    return !Number.isNaN(due) && due <= now;
  });
}

function applyReminderAction(body: unknown): Response {
  if (!isObject(body) || typeof body.reminderId !== "string" || typeof body.action !== "string") {
    return fail(400, "INVALID_INPUT", "提醒请求不完整");
  }
  const item = reminders.find((row) => row.reminderId === body.reminderId);
  if (!item) return fail(404, "NOT_FOUND", "提醒不存在");
  const action = body.action;
  if (action !== "reactivate" && action !== "done" && action !== "snooze" && action !== "mute" && action !== "ignore") {
    return fail(400, "INVALID_INPUT", "无效的提醒操作");
  }
  const digest = item.kind === "morning_digest" || item.kind === "weekly_review" || item.topicId === null;
  if (digest && action !== "ignore") return fail(400, "INVALID_INPUT", "这条提醒只能关闭");
  if (action === "snooze") {
    item.status = "snoozed";
    item.until = typeof body.until === "string" ? body.until : new Date(Date.now() + DAY).toISOString();
  } else if (action === "mute") {
    item.status = "muted";
    item.until = null;
  } else if (action === "ignore") {
    item.status = "dismissed";
    item.until = null;
  } else {
    item.status = "done";
    item.until = null;
    const topic = topics.find((row) => row.topicId === item.topicId);
    if (topic) {
      topic.status = action === "reactivate" ? "active" : "done";
      topic.statusBy = "user";
      topic.userLocked = true;
    }
  }
  publish("status");
  if (action === "reactivate" || action === "done") {
    publish("topics");
    publish("today");
  }
  return json(item);
}

function publish(kind: "topics" | "today" | "status" | "portrait"): void {
  seq += 1;
  const event = { id: seq, kind, at: new Date().toISOString() };
  const frame = `id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const send of subscribers) send(frame);
}

function topicName(topicId: string | null): string | null {
  if (topicId === null) return null;
  return topics.find((topic) => topic.topicId === topicId)?.name ?? null;
}

function openTodoCount(topicId: string): number {
  return todos.filter((todo) => todo.topicId === topicId && todo.status === "open").length;
}

function listTopics(url: URL): Response {
  const zone = url.searchParams.get("zone");
  const status = url.searchParams.get("status");
  const items = topics
    .filter((topic) => topic.mergedInto === null)
    .filter((topic) => (zone === null ? true : topic.zone === zone))
    .filter((topic) => (status === null ? true : topic.status === status))
    .map((topic) => ({
      topicId: topic.topicId,
      name: topic.name,
      aliases: [...topic.aliases],
      status: topic.status,
      statusBy: topic.statusBy,
      summary: topic.summary,
      nextStep: topic.nextStep,
      lastActive: topic.lastActive,
      zone: topic.zone,
      createdTs: topic.createdTs,
      lastUserOpAt: topic.lastUserOpAt,
      userLocked: topic.userLocked,
      openTodoCount: openTodoCount(topic.topicId),
      sessionCount: sessions.filter((session) => session.topicId === topic.topicId).length,
    }));
  return json({ topics: items });
}

function topicDetail(topic: TopicRow): unknown {
  return {
    ...topic,
    aliases: [...topic.aliases],
    conclusions: conclusions.filter((item) => item.topicId === topic.topicId),
    todos: todos.filter((item) => item.topicId === topic.topicId),
    sessions: sessions
      .filter((session) => session.topicId === topic.topicId)
      .map((session) => ({
        sessionKey: session.sessionKey,
        source: session.source,
        device: session.device,
        fileId: session.fileId,
        title: session.title,
        summary: session.summary,
        updatedAt: session.updatedAt,
      })),
  };
}

function requireTopic(id: string): TopicRow | Response {
  const topic = topics.find((item) => item.topicId === id);
  if (!topic || topic.mergedInto !== null) return fail(404, "NOT_FOUND", "话题不存在");
  return topic;
}

function today(): Response {
  return json({
    date: shanghaiToday(),
    timeZone: "Asia/Shanghai",
    sessions: sessions
      .filter((session) => session.today)
      .map((session) => ({
        sessionKey: session.sessionKey,
        source: session.source,
        device: session.device,
        fileId: session.fileId,
        title: session.title,
        summary: session.summary,
        startedAt: session.startedAt,
        updatedAt: session.updatedAt,
        msgCount: session.msgCount,
        refinedUpTo: session.refinedUpTo,
        topicId: session.topicId,
        topicName: topicName(session.topicId),
        conclusions: conclusions.filter((item) => item.sessionKey === session.sessionKey),
        todos: todos.filter((item) => item.sessionKey === session.sessionKey),
      })),
  });
}

/** Long enough to see the queued and running states in the dialog. */
const REORGANIZE_MOCK_MS = 8_000;
let reorganizeStartedAt: number | null = null;

function reorganizeStatus(): unknown {
  if (reorganizeStartedAt === null) return { state: "idle" };
  const elapsed = Date.now() - reorganizeStartedAt;
  const startedAt = new Date(reorganizeStartedAt).toISOString();
  if (elapsed < REORGANIZE_MOCK_MS / 2) return { state: "queued", startedAt };
  if (elapsed < REORGANIZE_MOCK_MS) return { state: "running", startedAt };
  const live = topics.filter((topic) => topic.mergedInto === null && !topic.userLocked);
  const [into, ...rest] = live;
  return {
    state: "ready",
    plan: {
      topicCount: topics.length,
      reviewedCount: topics.length,
      topicCountAfter: topics.length - rest.length,
      groups: into && rest.length > 0
        ? [{
            name: into.name,
            reason: "都是同一件事的不同阶段",
            intoTopicId: into.topicId,
            members: [into, ...rest].map((topic) => ({
              topicId: topic.topicId,
              name: topic.name,
              sessionCount: sessions.filter((session) => session.topicId === topic.topicId).length,
            })),
            archive: false,
          }]
        : [],
    },
  };
}

function consolidationStatus(): {
  enabled: boolean;
  lastFinishedAt: string | null;
  stale: boolean;
  status: "disabled" | "ok" | "stale";
  running?: boolean;
  lastRun?: { day: string; ok: boolean; error?: string; finishedAt: string };
} {
  if (scenario === "rich") {
    const finishedAt = ago(2 * HOUR);
    return {
      enabled: true,
      lastFinishedAt: finishedAt,
      stale: false,
      status: "ok",
      lastRun: { day: shanghaiToday(), ok: true, finishedAt },
    };
  }
  if (scenario === "error") {
    const finishedAt = ago(30 * HOUR);
    return {
      enabled: true,
      lastFinishedAt: finishedAt,
      stale: true,
      status: "stale",
      lastRun: {
        day: "2026-10-22",
        ok: false,
        error: "部分话题概要没有写完",
        finishedAt,
      },
    };
  }
  return { enabled: false, lastFinishedAt: null, stale: false, status: "disabled" };
}

function webStatus(): { processor: string | null; isLocalProcessor: boolean; pending: number } {
  if (scenario === "rich") return { processor: MAC, isLocalProcessor: true, pending: 2 };
  return { processor: null, isLocalProcessor: false, pending: 0 };
}

/** The daemon's drive block: signed out is unreachable with no email, signed in is reachable with one. */
function driveStatus(): { reachable: boolean; accountEmail: string } {
  return accountEmail === null ? { reachable: false, accountEmail: "" } : { reachable: true, accountEmail };
}

function statusBody(): unknown {
  if (scenario === "fresh") {
    return {
      deviceId: MAC,
      drive: { reachable: null, accountEmail: null },
      sync: { lastSyncAt: null, pendingOutbox: 0, pendingOutboxSessions: 0 },
      search: { ready: false, documents: 0 },
      refine: { pending: 0, lastError: null },
      consolidation: consolidationStatus(),
      web: webStatus(),
      warnings: [{ code: "LLM_NOT_CONFIGURED", message: "提炼模型还没配置" }],
      captures: [],
      logs: [],
    };
  }
  if (scenario === "syncfail") {
    return {
      deviceId: MAC,
      drive: driveStatus(),
      sync: {
        lastSyncAt: ago(12 * MINUTE),
        pendingOutbox: 0,
        pendingOutboxSessions: 0,
        lastError: "同步失败：变更游标无效",
        lastErrorAt: ago(2 * MINUTE),
      },
      search: { ready: true, documents: 128 },
      refine: { pending: 0, lastError: null },
      consolidation: consolidationStatus(),
      web: webStatus(),
      warnings: [],
      captures: [
        { source: "claude-code", lastCaptureAt: MORNING, error: null },
        { source: "codex", lastCaptureAt: AFTERNOON, error: null },
        { source: "grok-build", lastCaptureAt: NOON, error: null },
        { source: "cursor", lastCaptureAt: AFTERNOON, error: null },
        { source: "gemini-cli", lastCaptureAt: ago(20 * HOUR), error: null },
      ],
      logs: [],
    };
  }
  if (scenario === "half") {
    return {
      deviceId: MAC,
      drive: driveStatus(),
      sync: { lastSyncAt: null, pendingOutbox: 0, pendingOutboxSessions: 0 },
      search: { ready: false, documents: 0 },
      refine: { pending: 0, lastError: null },
      consolidation: consolidationStatus(),
      web: webStatus(),
      warnings: [],
      captures: [],
      logs: [],
    };
  }
  const healthy = scenario === "healthy";
  return {
    deviceId: MAC,
    drive: driveStatus(),
    sync: { lastSyncAt: ago(4 * MINUTE), pendingOutbox: healthy ? 0 : 1, pendingOutboxSessions: healthy ? 0 : 1 },
    search: { ready: healthy, documents: 128 },
    refine: { pending: healthy ? 0 : 2, lastError: null },
    consolidation: consolidationStatus(),
    web: webStatus(),
    warnings: healthy
      ? []
      : [
          { code: "SEARCH_STALE", message: "搜索索引已超过一天没有更新" },
          { code: "CAPTURE_CURSOR", message: "Cursor 的扫描路径不存在" },
        ],
    captures: [
      { source: "claude-code", lastCaptureAt: MORNING, error: null },
      { source: "codex", lastCaptureAt: AFTERNOON, error: null },
      { source: "grok-build", lastCaptureAt: NOON, error: null },
      {
        source: "cursor",
        lastCaptureAt: healthy ? AFTERNOON : null,
        error: healthy ? null : "扫描路径不存在：~/Library/Application Support/Cursor",
      },
      { source: "gemini-cli", lastCaptureAt: ago(20 * HOUR), error: null },
    ],
    logs: healthy
      ? []
      : [
          { at: ago(50 * MINUTE), message: "搜索索引已超过一天没有更新" },
          { at: ago(5 * HOUR), message: "Drive 变更游标过期，已从头拉取" },
        ],
  };
}

async function mutateTopic(id: string, request: Request): Promise<Response> {
  const found = requireTopic(id);
  if (found instanceof Response) return found;
  const body: unknown = await request.json().catch(() => null);
  if (!isObject(body) || typeof body.op !== "string") return fail(400, "INVALID_INPUT", "请求体不完整");
  if (body.op === "rename" && typeof body.name === "string" && body.name.trim() !== "") {
    found.name = body.name.trim();
    if (Array.isArray(body.aliases)) {
      found.aliases = body.aliases.filter((item): item is string => typeof item === "string" && item !== "");
    }
    found.userLocked = true;
    found.statusBy = "user";
    found.lastUserOpAt = new Date().toISOString();
  } else if (body.op === "status" && typeof body.status === "string") {
    if (!["active", "follow_up", "done", "parked"].includes(body.status)) {
      return fail(400, "INVALID_INPUT", "无效的话题状态");
    }
    found.status = body.status as TopicRow["status"];
    found.statusBy = "user";
    found.userLocked = true;
    found.lastUserOpAt = new Date().toISOString();
    if (body.status === "done") found.zone = "history";
    if (body.status === "active") found.zone = "active";
  } else if (body.op === "merge" && typeof body.intoTopicId === "string") {
    const target = requireTopic(body.intoTopicId);
    if (target instanceof Response) return target;
    if (target.topicId === found.topicId) return fail(400, "INVALID_INPUT", "不能把话题合并到自己");
    found.mergedInto = target.topicId;
    for (const session of sessions) {
      if (session.topicId === found.topicId) session.topicId = target.topicId;
    }
    for (const conclusion of conclusions) {
      if (conclusion.topicId === found.topicId) conclusion.topicId = target.topicId;
    }
    for (const todo of todos) {
      if (todo.topicId === found.topicId) todo.topicId = target.topicId;
    }
  } else if (body.op === "split" && typeof body.sessionKey === "string" && isObject(body.target)) {
    const session = sessions.find((item) => item.sessionKey === body.sessionKey && item.topicId === id);
    if (!session) return fail(409, "SESSION_NOT_ON_TOPIC", "会话不在这个话题里");
    if (body.target.action === "create" && typeof body.target.name === "string") {
      const topicId = `topic-new-${nextId++}`;
      topics.push({
        topicId,
        name: body.target.name.trim() || "新话题",
        aliases: [],
        status: "active",
        statusBy: "user",
        summary: session.summary,
        nextStep: "",
        lastActive: session.updatedAt,
        zone: "active",
        mergedInto: null,
        createdTs: new Date().toISOString(),
        lastUserOpAt: new Date().toISOString(),
        userLocked: true,
      });
      session.topicId = topicId;
    } else if (body.target.action === "assign" && typeof body.target.topicId === "string") {
      const target = requireTopic(body.target.topicId);
      if (target instanceof Response) return target;
      session.topicId = target.topicId;
    } else {
      return fail(400, "INVALID_INPUT", "拆分目标不完整");
    }
  } else {
    return fail(400, "INVALID_INPUT", "无法识别的话题操作");
  }
  publish(body.op === "split" ? "topics" : "topics");
  publish("today");
  return json({ ok: true, topicId: id, events: [] });
}

const searchHits = [
  {
    score: 0.86,
    source: "claude-code",
    conversationId: "conv-sync-design",
    startedAt: "2026-10-18T09:12:00+08:00",
    updatedAt: MORNING,
    excerpt: "事件日志按设备分片写入。\n每台设备只写自己的 events 文件，合并时按时间、设备和序号排序。",
  },
  {
    score: 0.61,
    source: "codex",
    conversationId: "conv-topic-book",
    startedAt: "2026-10-18T14:02:00+08:00",
    updatedAt: AFTERNOON,
    excerpt: "话题册需要能改名、合并、拆分，历史区要能搜索并重新激活。",
  },
  {
    score: 0.44,
    source: "grok-build",
    conversationId: "conv-kyoto",
    startedAt: "2026-10-18T11:20:00+08:00",
    updatedAt: NOON,
    excerpt: "京都住在鸭川东，工作日去伏见稻荷，返程新干线还没订。",
  },
];

function search(url: URL): Response {
  const query = url.searchParams.get("q")?.trim() ?? "";
  if (query === "") return fail(400, "INVALID_INPUT", "缺少搜索词");
  if (scenario === "fresh") {
    return json({ query, indexStatus: "stale", searchMode: "keyword", results: [], warnings: [] });
  }
  const needle = query.toLocaleLowerCase();
  const sources = url.searchParams.getAll("sources");
  const results = searchHits.filter((hit) => {
    if (sources.length > 0 && !sources.includes(hit.source)) return false;
    return hit.excerpt.toLocaleLowerCase().includes(needle);
  });
  return json({
    query,
    indexStatus: scenario === "healthy" ? "fresh" : "stale",
    searchMode: scenario === "healthy" ? "semantic" : "keyword",
    results,
    warnings: scenario === "healthy" ? [] : [{ code: "EMBED_UNAVAILABLE", message: "嵌入模型还没就绪，已改用关键词" }],
  });
}

function authorized(request: Request, url: URL): boolean {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)/iu.exec(header);
  if (match?.[1] === token) return true;
  return url.pathname === "/api/events" && url.searchParams.get("token") === token;
}

function staticFile(pathname: string): Response {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return fail(404, "NOT_FOUND", "找不到页面");
  }
  const relative = decoded.replace(/^\/+/u, "");
  if (relative === "" || relative.endsWith("/")) return htmlPage();
  const target = resolve(dist, relative);
  const prefix = dist.endsWith(sep) ? dist : `${dist}${sep}`;
  if (target !== dist && !target.startsWith(prefix)) return fail(404, "NOT_FOUND", "找不到页面");
  if (existsSync(target) && statSync(target).isFile()) {
    if (relative === "index.html") return htmlPage();
    return new Response(Bun.file(target));
  }
  if (extname(relative) === "") return htmlPage();
  return fail(404, "NOT_FOUND", "找不到页面");
}

function htmlPage(): Response {
  const raw = readFileSync(join(dist, "index.html"), "utf8");
  const script = `<script>window.__YOU_BRAIN__=${JSON.stringify({ token })};</script>`;
  const html = raw.includes("</head>") ? raw.replace("</head>", `${script}</head>`) : `${script}${raw}`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });
}

function correctionViews(variant: string | null): MockCorrection[] {
  return corrections
    .filter((item) => variant === null || item.variant === variant)
    .sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.correctionId.localeCompare(left.correctionId),
    )
    .slice(0, 50)
    .map((item) => {
      const view: MockCorrection = {
        correctionId: item.correctionId,
        variant: item.variant,
        section: item.section,
        text: item.text,
        createdAt: item.createdAt,
        status: item.status,
      };
      if (item.snapshot !== undefined) view.snapshot = item.snapshot;
      return view;
    });
}

async function addCorrection(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "INVALID_INPUT", "请求体不是合法 JSON");
  }
  if (!isObject(body) || typeof body.section !== "string" || typeof body.text !== "string") {
    return fail(400, "INVALID_INPUT", "纠正内容不完整");
  }
  if (body.variant !== undefined && typeof body.variant !== "string") {
    return fail(400, "INVALID_INPUT", "无效的数字分身变体");
  }
  const section = body.section.trim();
  const text = body.text.trim();
  if (section.length < 1 || section.length > 80) {
    return fail(400, "INVALID_INPUT", "「哪一部分」需要 1 到 80 个字");
  }
  if (text.length < 1 || text.length > 1000) {
    return fail(400, "INVALID_INPUT", "「应该怎么改」需要 1 到 1000 个字");
  }
  const variant = (typeof body.variant === "string" ? body.variant : "full").trim();
  if (!Object.hasOwn(portraits, variant)) return fail(400, "INVALID_INPUT", "无效的数字分身变体");
  const correction: MockCorrection = {
    correctionId: `corr-${nextId}`,
    variant,
    section,
    text,
    createdAt: new Date().toISOString(),
    status: "pending",
  };
  nextId += 1;
  corrections.unshift(correction);
  publish("portrait");
  return json({ ok: true, correction });
}

async function handleApi(request: Request, url: URL): Promise<Response> {
  const path = url.pathname;
  if (isMailPath(path)) return mockMail(request, url, scenario === "fresh");
  if (path === "/api/tasks") {
    if (request.method === "GET") return json(mockTaskBoard);
    if (request.method === "POST") {
      const { input, images: files } = await mockTaskMutation<TaskCreateInput>(request);
      const images = await mockSaveTaskImages(files);
      if (!images) return fail(400, "INVALID_INPUT", "TODO 附件不合法");
      const projectId = input.newProject ? mockNewProject(input.newProject) : input.projectId ?? null;
      const task: DevelopmentTask = { id: `demo-${crypto.randomUUID()}`, title: input.title, description: input.description ?? "", images, projectId, priority: input.priority ?? 2, status: "queued", run: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      mockTaskBoard.tasks.push(task);
      if (task.projectId) simulateNextTask(task.projectId);
      return json(mockTaskBoard);
    }
    if (request.method === "PUT") {
      const { input, images: files } = await mockTaskMutation<TaskUpdateInput>(request);
      const task = mockTaskBoard.tasks.find((task) => task.id === input.id);
      if (!task) return fail(404, "NOT_FOUND", "演示任务不存在");
      if (task.status !== "queued") return fail(409, "INVALID_STATE", "只能编辑待处理任务");
      const { newProject, retainImageIds, ...patch } = input;
      const retained = (task.images ?? []).filter((image) => !retainImageIds || retainImageIds.includes(image.id));
      const images = await mockSaveTaskImages(files, retained.length);
      if (!images) return fail(400, "INVALID_INPUT", "TODO 附件不合法");
      for (const image of task.images ?? []) if (!retained.includes(image)) mockTaskImages.delete(image.id);
      Object.assign(task, patch, newProject ? { projectId: mockNewProject(newProject) } : {}, { updatedAt: new Date().toISOString(), images: [...retained, ...images] });
      return json(mockTaskBoard);
    }
    return fail(405, "METHOD_NOT_ALLOWED", "请求方法不支持");
  }
  if (path === "/api/tasks/image" && request.method === "GET") {
    const task = mockTaskBoard.tasks.find((item) => item.id === url.searchParams.get("task"));
    const image = task?.images?.find((item) => item.id === url.searchParams.get("id"));
    const blob = image && mockTaskImages.get(image.id);
    return blob ? new Response(blob) : fail(404, "NOT_FOUND", "演示图片不存在");
  }
  if (path === "/api/tasks/review" && request.method === "GET") {
    const task = mockTaskBoard.tasks.find((task) => task.id === url.searchParams.get("id"));
    if (!task?.run || task.status !== "review") return fail(409, "INVALID_STATE", "任务尚未进入核对状态");
    return json({ task, headSha: task.run.reviewSha, baseSha: task.run.baseSha, stat: "demo/search.tsx | 2 ++\n1 file changed, 2 insertions(+)", diff: "diff --git a/demo/search.tsx b/demo/search.tsx\n--- a/demo/search.tsx\n+++ b/demo/search.tsx\n@@ -1 +1,3 @@\n // Synthetic demo data\n+// Show helpful empty-state suggestions\n+// Keep the current search query\n", truncated: false });
  }
  if (path === "/api/tasks/action" && request.method === "POST") {
    const input = await request.json() as TaskActionInput;
    if (input.action === "project") {
      const project = mockTaskBoard.projects.find((project) => project.id === input.projectId);
      if (!project) return fail(404, "NOT_FOUND", "演示项目不存在");
      project.enabled = input.enabled;
      simulateNextTask(project.id);
    } else {
      if (!("id" in input)) return fail(501, "NOT_SUPPORTED", "演示服务未连接钉钉听记。");
      const task = mockTaskBoard.tasks.find((task) => task.id === input.id);
      if (!task) return fail(404, "NOT_FOUND", "演示任务不存在");
      if (input.action === "delete") {
        if (!canDeleteTask(task) || task.updatedAt !== input.updatedAt) return fail(409, "INVALID_STATE", "任务已变化，请刷新后重试");
        mockTaskBoard.tasks = mockTaskBoard.tasks.filter((item) => item !== task);
        for (const image of task.images ?? []) mockTaskImages.delete(image.id);
        return json(mockTaskBoard);
      } else if (input.action === "merge") {
        const source = mockTaskBoard.tasks.find((item) => item.id === input.sourceId);
        if (!source || task.updatedAt !== input.updatedAt || source.updatedAt !== input.sourceUpdatedAt) return fail(409, "INVALID_STATE", "任务已变化，请刷新后重试");
        const merged = mergeQueuedTasks(task, source);
        if ("error" in merged) return fail(409, "INVALID_STATE", merged.error);
        Object.assign(task, merged.task);
        mockTaskBoard.tasks = mockTaskBoard.tasks.filter((item) => item !== source);
      } else if (input.action === "complete") {
        if (task.status === "merging") return fail(409, "INVALID_STATE", "任务正在合并中");
        if (task.status === "done") return json(mockTaskBoard);
        task.status = "done";
        task.completedManually = true;
        task.error = null;
        if (task.run) task.run.error = null;
        if (task.projectId) simulateNextTask(task.projectId);
      } else if (input.action === "start") {
        if (task.status !== "queued") return fail(409, "INVALID_STATE", "只能开始待处理任务");
        const project = mockTaskBoard.projects.find((item) => item.id === task.projectId);
        if (project && mockTaskBoard.tasks.some((item) => item.projectId === project.id && item.status !== "queued" && item.status !== "done")) {
          return fail(409, "INVALID_STATE", "项目已有待完成的 TODO");
        }
        task.status = "planning";
        task.manual = true;
        task.run = {
          ...(project ? { branch: `task/${task.id}`, worktreePath: `/demo/worktrees/${task.id}`, baseSha: "b".repeat(40) } : { branch: null, worktreePath: null, baseSha: null }),
          projectCwd: project?.cwd ?? "/demo/home", threadId: `demo-${task.id}`, threadUrl: null, reviewSha: null, summary: "", error: null,
        };
      } else if (input.action === "approve") {
        if (task.status !== "review" || input.reviewSha !== task.run?.reviewSha) return fail(409, "STALE_REVIEW", "提交已有变化，请重新核对");
        task.status = "done";
        if (task.projectId) simulateNextTask(task.projectId);
      } else if (input.action === "reject") {
        if (task.status !== "review" || !input.feedback.trim()) return fail(409, "INVALID_STATE", "请填写核对反馈");
        task.status = "running";
        setTimeout(() => {
          if (task.status !== "running") return;
          task.status = "review";
          task.run!.summary = "[演示数据] 已根据反馈调整，请重新核对。";
        }, 1_500);
      } else {
        task.status = task.run ? "review" : "queued";
      }
      task.updatedAt = new Date().toISOString();
    }
    return json(mockTaskBoard);
  }
  if (path === "/api/events" && request.method === "GET") {
    let send: (frame: string) => void = () => undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        send = (frame) => {
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            subscribers.delete(send);
          }
        };
        subscribers.add(send);
        send(`id: 0\nevent: ready\ndata: ${JSON.stringify({ id: 0, kind: "ready", at: new Date().toISOString() })}\n\n`);
      },
      cancel() {
        subscribers.delete(send);
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      },
    });
  }
  if (path === "/api/acpgw" && request.method === "GET") return json(mockAcpgwStatus());
  if (path === "/api/acpgw/models" && request.method === "GET") {
    await new Promise((done) => setTimeout(done, 400));
    return json(mockAcpgwModels(url.searchParams.get("agent") ?? "", url.searchParams.get("model") ?? ""));
  }
  if (path === "/api/acpgw/stages" && request.method === "PUT") {
    await new Promise((done) => setTimeout(done, 300));
    acpgwSaved = (await request.json()) as typeof acpgwSaved;
    acpgwSaves += 1;
    return json(mockAcpgwState());
  }
  if (path === "/api/today" && request.method === "GET") return today();
  if (path === "/api/topics" && request.method === "GET") return listTopics(url);
  if (path === "/api/portrait/snapshots" && request.method === "GET") {
    if (scenario === "fresh") return json({ snapshots: [] });
    return json({
      snapshots: [
        { name: "JOHN-DIGITAL-TWIN-v13.md", path: "digital-twin/JOHN-DIGITAL-TWIN-v13.md", updatedAt: ago(DAY) },
        { name: "JOHN-DIGITAL-TWIN-v12.md", path: "digital-twin/JOHN-DIGITAL-TWIN-v12.md", updatedAt: ago(18 * DAY) },
        { name: "JOHN-DIGITAL-TWIN-v11.md", path: "digital-twin/JOHN-DIGITAL-TWIN-v11.md", updatedAt: ago(48 * DAY) },
      ],
    });
  }
  if (path === "/api/portrait/corrections" && request.method === "GET") {
    const raw = url.searchParams.get("variant");
    if (raw === null) return json({ corrections: correctionViews(null) });
    const variant = raw.trim();
    if (!Object.hasOwn(portraits, variant)) return fail(400, "INVALID_INPUT", "无效的数字分身变体");
    return json({ corrections: correctionViews(variant) });
  }
  if (path === "/api/portrait/corrections" && request.method === "POST") return addCorrection(request);
  if (path === "/api/portrait/proposals" && request.method === "GET") {
    return json({ proposals: [] });
  }
  if (path === "/api/portrait/proposals" && request.method === "POST") {
    return json({ ok: true, proposals: [], version: null });
  }
  if (path === "/api/portrait/probes" && request.method === "GET") {
    return json({ probes: [] });
  }
  if (path === "/api/portrait/probes" && request.method === "POST") {
    return json({ ok: true, probes: [], scoredTotal: 0 });
  }
  if (path === "/api/portrait" && request.method === "GET") {
    const variant = url.searchParams.get("variant") ?? "full";
    const content = portraits[variant];
    if (content === undefined) return fail(404, "NOT_FOUND", "数字分身不存在");
    const variantPath =
      variant === "brief"
        ? "digital-twin/JOHN-DIGITAL-TWIN-latest-brief.md"
        : variant === "coding"
          ? "digital-twin/JOHN-TWIN-coding.md"
          : "digital-twin/JOHN-DIGITAL-TWIN-latest.md";
    if (scenario === "fresh") return json({ variant, content: "", path: variantPath, updatedAt: null });
    return json({ variant, content, path: variantPath, updatedAt: ago(20 * HOUR) });
  }
  if (path === "/api/search" && request.method === "GET") return search(url);
  if (path === "/api/devices" && request.method === "GET") {
    if (scenario === "fresh") {
      return json({
        devices: [
          {
            deviceId: MAC,
            displayName: "这台 Mac",
            kind: "desktop",
            platform: "darwin",
            appVersion: "0.1.0",
            protocolVersion: 1,
            capabilities: ["capture"],
            lastSeenAt: ago(MINUTE),
            lastActiveAt: ago(MINUTE),
          },
        ],
      });
    }
    return json({
      devices: [
        {
          deviceId: MAC,
          displayName: "MacBook Air",
          kind: "desktop",
          platform: "darwin",
          appVersion: "0.1.0",
          protocolVersion: 1,
          capabilities: ["capture", "refine", "consolidate"],
          lastSeenAt: ago(2 * MINUTE),
          lastActiveAt: AFTERNOON,
        },
        {
          deviceId: OFFICE,
          displayName: "办公室 Mac mini",
          kind: "desktop",
          platform: "darwin",
          appVersion: "0.1.0",
          protocolVersion: 1,
          capabilities: ["capture", "refine"],
          lastSeenAt: ago(15 * MINUTE),
          lastActiveAt: ago(20 * MINUTE),
        },
        {
          deviceId: SERVER,
          displayName: "家用服务器",
          kind: "server",
          platform: "linux",
          appVersion: "0.1.0",
          protocolVersion: 1,
          capabilities: ["consolidate"],
          lastSeenAt: ago(2 * DAY),
          lastActiveAt: ago(2 * DAY + 3 * HOUR),
        },
        {
          deviceId: BOT,
          displayName: "沉淀机器人",
          kind: "virtual",
          platform: "bot",
          appVersion: "virtual",
          protocolVersion: 1,
          capabilities: ["refine", "consolidate"],
          lastSeenAt: ago(5 * MINUTE),
          lastActiveAt: ago(30 * MINUTE),
        },
      ],
    });
  }
  if (path === "/api/roles" && request.method === "GET") return json(roles);
  if (path === "/api/roles" && request.method === "PUT") {
    const patch: unknown = await request.json().catch(() => null);
    if (!isObject(patch)) return fail(400, "INVALID_INPUT", "请求体必须是 JSON 对象");
    roles = merge(roles, patch) as Record<string, unknown>;
    publish("status");
    return json(roles);
  }
  if (path === "/api/config" && request.method === "GET") return json(config);
  if (path === "/api/config" && request.method === "PUT") {
    const patch: unknown = await request.json().catch(() => null);
    if (!isObject(patch)) return fail(400, "INVALID_INPUT", "请求体必须是 JSON 对象");
    if ("apiKey" in patch || (isObject(patch.llm) && "apiKey" in patch.llm)) {
      return fail(400, "INVALID_INPUT", "API Key 不能写入配置");
    }
    config = merge(config, patch) as Record<string, unknown>;
    publish("status");
    return json(config);
  }
  if (path === "/api/status" && request.method === "GET") return json(statusBody());
  if (path === "/api/quota" && request.method === "GET") {
    const reset = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
    return json({
      readAt: new Date().toISOString(),
      stale: false,
      local: ["claude", "codex", "cursor", "gemini", "kimi"],
      accounts: [
        {
          id: "mock-claude",
          agent: "claude",
          plan: "pro",
          active: true,
          readAt: new Date().toISOString(),
          stale: false,
          windows: [
            { name: "5 hours", used: 31, resetsAt: reset(4) },
            { name: "7 days", used: 54, resetsAt: reset(20) },
            { name: "7 days · Fable", used: 86, resetsAt: reset(20) },
          ],
        },
        { id: "mock-codex", agent: "codex", plan: "free", active: true, readAt: new Date(Date.now() - 7 * 60_000).toISOString(), stale: true, windows: [{ name: "30 days", used: 97, resetsAt: reset(30) }] },
      ],
    });
  }
  if (path === "/api/reminders" && request.method === "GET") {
    return json({
      reminders: visibleReminders(reminders),
      delivery: { notify: true, reason: "ok" },
    });
  }
  if (path === "/api/actions/reminder" && request.method === "POST") {
    return applyReminderAction(await request.json().catch(() => null));
  }
  if (path === "/api/actions/topics-reorganize/plan" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { refresh?: boolean } | null;
    const finished = reorganizeStartedAt !== null && Date.now() - reorganizeStartedAt >= REORGANIZE_MOCK_MS;
    if (reorganizeStartedAt === null || (finished && body?.refresh === true)) reorganizeStartedAt = Date.now();
    return json(reorganizeStatus());
  }
  if (path === "/api/actions/topics-reorganize/status" && request.method === "GET") {
    return json(reorganizeStatus());
  }
  if (path === "/api/actions/topics-reorganize/apply" && request.method === "POST") {
    reorganizeStartedAt = null;
    const body: unknown = await request.json().catch(() => null);
    const groups = isObject(body) && Array.isArray(body.groups) ? body.groups : [];
    let merged = 0;
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.fromTopicIds)) continue;
      for (const id of group.fromTopicIds) {
        const from = topics.find((topic) => topic.topicId === id);
        if (!from || typeof group.intoTopicId !== "string") continue;
        from.mergedInto = group.intoTopicId;
        for (const session of sessions) {
          if (session.topicId === from.topicId) session.topicId = group.intoTopicId;
        }
        merged += 1;
      }
    }
    return json({ merged });
  }
  if (path === "/api/actions/consolidate" && request.method === "POST") {
    return json({
      day: shanghaiToday(),
      ok: true,
      steps: [
        { id: "topic_summaries", ok: true },
        { id: "merge_suggestions", ok: true },
        { id: "portrait", ok: true },
      ],
    });
  }
  if (path === "/api/actions/sync" && request.method === "POST") {
    publish("status");
    return json({ started: true, at: new Date().toISOString() });
  }
  if (path === "/api/actions/upload" && request.method === "POST") {
    return json({ dryRun: false, scanned: 4, uploaded: 1, warnings: [] });
  }
  if (path === "/api/actions/todo" && request.method === "POST") {
    const body: unknown = await request.json().catch(() => null);
    if (!isObject(body) || typeof body.todoId !== "string" || typeof body.status !== "string") {
      return fail(400, "INVALID_INPUT", "待办请求不完整");
    }
    const todo = todos.find((item) => item.todoId === body.todoId);
    if (!todo) return fail(404, "NOT_FOUND", "待办不存在");
    if (body.status !== "open" && body.status !== "done" && body.status !== "dropped") {
      return fail(400, "INVALID_INPUT", "无效的待办状态");
    }
    todo.status = body.status;
    todo.statusBy = "user";
    todo.userLocked = true;
    publish("topics");
    publish("today");
    return json({ ok: true, events: [] });
  }
  if (path === "/api/actions/conclusion" && request.method === "POST") {
    const body: unknown = await request.json().catch(() => null);
    if (!isObject(body) || typeof body.topicId !== "string" || typeof body.text !== "string" || typeof body.sessionKey !== "string") {
      return fail(400, "INVALID_INPUT", "结论请求不完整");
    }
    const topic = requireTopic(body.topicId);
    if (topic instanceof Response) return topic;
    const text = body.text.trim();
    if (text === "") return fail(400, "INVALID_INPUT", "结论不能为空");
    conclusions.push({
      conclusionId: `conc-${nextId++}`,
      topicId: topic.topicId,
      sessionKey: body.sessionKey,
      text,
      ts: new Date().toISOString(),
    });
    publish("topics");
    publish("today");
    return json({ ok: true, events: [] });
  }
  if (path === "/api/secrets/llm" && request.method === "PUT") {
    const body: unknown = await request.json().catch(() => null);
    if (!isObject(body) || typeof body.provider !== "string" || typeof body.apiKey !== "string") {
      return fail(400, "INVALID_INPUT", "缺少 provider 或 API Key");
    }
    const apiKey = body.apiKey.trim();
    if (apiKey === "") return fail(400, "INVALID_INPUT", "API Key 是空的");
    llmKeys.set(body.provider, apiKey);
    return json({ stored: true });
  }
  if (path === "/api/actions/llm-test" && request.method === "POST") {
    const body: unknown = await request.json().catch(() => null);
    const provider = isObject(body) && typeof body.provider === "string" ? body.provider : "";
    if (provider === "ollama" || llmKeys.has(provider)) {
      return json({ ok: true, message: "连接成功，模型有响应。" });
    }
    return json({ ok: false, message: "钥匙串里还没有这个服务商的 API Key。" });
  }
  if (path === "/api/actions/google-login" && request.method === "POST") {
    accountEmail = "john@example.com";
    publish("status");
    return json({ ok: true, message: "已使用 john@example.com 登录。" });
  }
  if (path === "/api/actions/google-logout" && request.method === "POST") {
    const email = accountEmail;
    accountEmail = "";
    publish("status");
    return json({ ok: true, message: email ? `已退出 ${email}，本机数据已保留` : "当前没有登录的 Google 账号" });
  }
  if (path === "/api/actions/google-switch" && request.method === "POST") {
    accountEmail = "";
    publish("status");
    return json({ ok: true, message: "已退出，本机数据已备份。后台正在重启，请稍后重新登录并选择账号" });
  }
  if (path === "/api/references/candidates" && request.method === "GET") {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const kindsParam = url.searchParams.get("kinds");
    const allowedKinds = kindsParam
      ? new Set(kindsParam.split(",").map((item) => item.trim()).filter(Boolean))
      : null;
    const allCandidates = [
      ...sessions.slice(0, 4).map((session) => {
        const id = Buffer.from(JSON.stringify({ source: session.source, sessionKey: session.sessionKey }), "utf8").toString("base64url");
        const label = session.title || "(未命名会话)";
        return {
          kind: "session" as const,
          id,
          uri: `u-brain-session:${id}`,
          resourceUri: `you-brain://session/${id}`,
          mention: `@[${label}](u-brain-session:${id})`,
          label,
          detail: session.summary,
        };
      }),
      ...topics.filter((topic) => topic.mergedInto === null).slice(0, 4).map((topic) => {
        const id = Buffer.from(JSON.stringify({ topicId: topic.topicId }), "utf8").toString("base64url");
        return {
          kind: "topic" as const,
          id,
          uri: `u-brain-topic:${id}`,
          resourceUri: `you-brain://topic/${id}`,
          mention: `@[${topic.name}](u-brain-topic:${id})`,
          label: topic.name,
          detail: topic.summary,
        };
      }),
      ...[{ pageId: "mock-kb-1", label: "影之刃零攻略.md", detail: "最近编辑 · 2026-11-18" }].map((page) => {
        const id = Buffer.from(JSON.stringify({ pageId: page.pageId }), "utf8").toString("base64url");
        return {
          kind: "kb" as const,
          id,
          uri: `u-brain-kb:${id}`,
          resourceUri: `you-brain://kb/${id}`,
          mention: `@[${page.label}](u-brain-kb:${id})`,
          label: page.label,
          detail: page.detail,
        };
      }),
    ];
    const filtered = allCandidates.filter((item) =>
      (allowedKinds === null || allowedKinds.has(item.kind)) &&
      (q === "" || item.label.toLowerCase().includes(q) || item.detail.toLowerCase().includes(q)),
    );
    return json({ candidates: filtered });
  }
  if (path === "/api/references/content" && request.method === "GET") {
    const uri = url.searchParams.get("uri") ?? "";
    const label = url.searchParams.get("label") ?? (url.searchParams.get("q") || "模拟引用");
    const kind = (url.searchParams.get("kind") as "tty7" | "session" | "topic" | "kb" | null) ?? "session";
    const id = url.searchParams.get("id") ?? "mock";
    const text = "这是演示模式下的引用正文快照。";
    return json({
      kind,
      id,
      uri: uri || `u-brain-${kind}:${id}`,
      resourceUri: `you-brain://${kind}/${id}`,
      label,
      title: label,
      text,
      wrappedText: `## 引用的 U-Brain 内容\n\n### @${label}\n\n${text}`,
    });
  }
  if (path === "/api/references/materialize" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { uri?: string; label?: string; kind?: string; id?: string };
    const label = body.label || "模拟引用";
    const kind = (body.kind as "tty7" | "session" | "topic" | "kb" | undefined) ?? "session";
    const id = body.id || "mock";
    const filePath = `/tmp/you-brain-mock/references/${kind}-mock.md`;
    const text = "这是演示模式下的引用正文快照。";
    return json({
      ok: true,
      kind,
      id,
      uri: body.uri || `u-brain-${kind}:${id}`,
      resourceUri: `you-brain://${kind}/${id}`,
      label,
      title: label,
      text,
      wrappedText: `## 引用的 U-Brain 内容\n\n### @${label}\n\n${text}`,
      path: filePath,
      fileMention: `@${filePath}`,
    });
  }
  const topicMatch = /^\/api\/topics\/([^/]+)$/u.exec(path);
  if (topicMatch) {
    const id = decodeURIComponent(topicMatch[1] ?? "");
    if (request.method === "GET") {
      const topic = requireTopic(id);
      if (topic instanceof Response) return topic;
      return json(topicDetail(topic));
    }
    if (request.method === "POST") return mutateTopic(id, request);
    return fail(405, "METHOD_NOT_ALLOWED", "方法不被允许");
  }
  return fail(404, "NOT_FOUND", "找不到接口");
}

if (scenario === "fresh") {
  sessions.length = 0;
  topics.length = 0;
  conclusions.length = 0;
  todos.length = 0;
  accountEmail = null;
}

if (scenario === "half") {
  sessions.length = 0;
  conclusions.length = 0;
  todos.length = 0;
  topics.length = 0;
  topics.push(
    {
      topicId: "topic-ws",
      name: "dzg-hl-platform-front WebSocket 连接失败",
      aliases: [],
      status: "active",
      statusBy: "auto",
      summary: "前端连不上网关。",
      nextStep: "核对网关地址。",
      lastActive: AFTERNOON,
      zone: "active",
      mergedInto: null,
      createdTs: ago(1 * DAY),
      lastUserOpAt: null,
      userLocked: false,
    },
    {
      topicId: "topic-design",
      name: "you-brain 设计",
      aliases: [],
      status: "active",
      statusBy: "user",
      summary: "菜单栏面板。",
      nextStep: "",
      lastActive: NOON,
      zone: "active",
      mergedInto: null,
      createdTs: ago(3 * DAY),
      lastUserOpAt: MORNING,
      userLocked: true,
    },
    {
      topicId: "topic-trip",
      name: "京都旅行",
      aliases: [],
      status: "follow_up",
      statusBy: "auto",
      summary: "四天行程。",
      nextStep: "订返程。",
      lastActive: MORNING,
      zone: "active",
      mergedInto: null,
      createdTs: ago(4 * DAY),
      lastUserOpAt: null,
      userLocked: false,
    },
    {
      topicId: "topic-tax",
      name: "税务整理",
      aliases: [],
      status: "parked",
      statusBy: "user",
      summary: "差三张发票。",
      nextStep: "",
      lastActive: "2026-08-02T10:40:00+08:00",
      zone: "history",
      mergedInto: null,
      createdTs: "2026-07-20T09:00:00+08:00",
      lastUserOpAt: "2026-08-03T09:00:00+08:00",
      userLocked: true,
    },
    {
      topicId: "topic-books",
      name: "读书笔记",
      aliases: [],
      status: "done",
      statusBy: "user",
      summary: "笔记已收进数字分身。",
      nextStep: "",
      lastActive: "2026-05-01T18:00:00+08:00",
      zone: "history",
      mergedInto: null,
      createdTs: "2026-04-02T12:00:00+08:00",
      lastUserOpAt: "2026-05-02T09:00:00+08:00",
      userLocked: true,
    },
  );
}

if (scenario === "offline") {
  serveOffline(port);
} else {
Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0,
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (!authorized(request, url)) return fail(401, "UNAUTHORIZED", "缺少或无效的访问令牌");
      if (scenario === "slow") {
        const ms = 1500 + Math.floor(Math.random() * 1001);
        return new Promise((resolve) => {
          setTimeout(() => resolve(handleApi(request, url)), ms);
        });
      }
      return handleApi(request, url);
    }
    return staticFile(url.pathname);
  },
});
}

console.log(`mock daemon http://127.0.0.1:${port}/  token=${token}  scenario=${scenario}`);

/**
 * Offline means the page loads and every `/api` request fails to connect.
 * `Bun.serve` rewrites a missing Response into HTTP 200, so this listener
 * answers static files itself and resets the socket for API paths.
 */
interface OfflineSocket {
  write(data: Uint8Array, byteOffset?: number, byteLength?: number): number;
  end(data?: Uint8Array): number;
}

interface PendingWrite {
  bytes: Uint8Array;
  offset: number;
}

function serveOffline(listenPort: number): void {
  const pending = new Map<unknown, Buffer>();
  const handled = new WeakSet<object>();
  const outbound = new Map<OfflineSocket, PendingWrite>();
  const pump = (socket: OfflineSocket): void => {
    const job = outbound.get(socket);
    if (!job) return;
    while (job.offset < job.bytes.byteLength) {
      const end = Math.min(job.offset + 16_384, job.bytes.byteLength);
      const wrote = socket.write(job.bytes.subarray(job.offset, end));
      if (wrote < 0) {
        outbound.delete(socket);
        return;
      }
      if (wrote === 0) return;
      job.offset += wrote;
    }
    outbound.delete(socket);
    socket.end();
  };
  Bun.listen({
    hostname: "127.0.0.1",
    port: listenPort,
    socket: {
      open(socket) {
        pending.set(socket, Buffer.alloc(0));
      },
      drain(socket) {
        pump(socket);
      },
      data(socket, data) {
        if (handled.has(socket)) return;
        const prev = pending.get(socket) ?? Buffer.alloc(0);
        const chunk = Buffer.from(data);
        const buf = prev.byteLength === 0 ? chunk : Buffer.concat([prev, chunk]);
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          if (buf.byteLength > 65_536) socket.end();
          else pending.set(socket, buf);
          return;
        }
        handled.add(socket);
        pending.delete(socket);
        const head = buf.toString("latin1", 0, headerEnd);
        const requestLine = head.split("\r\n", 1)[0] ?? "";
        const match = /^(?:GET|HEAD|POST|PUT|DELETE|OPTIONS|PATCH)\s+(\S+)\s+HTTP\/1\.[01]$/iu.exec(requestLine);
        const target = match?.[1];
        if (target === undefined || !target.startsWith("/")) {
          socket.end();
          return;
        }
        const pathOnly = target.split("?")[0] ?? "/";
        if (pathOnly === "/api" || pathOnly.startsWith("/api/")) {
          socket.end();
          return;
        }
        const method = requestLine.slice(0, requestLine.indexOf(" "));
        void writeStatic(socket, pathOnly, method === "HEAD", outbound, pump);
      },
      close(socket) {
        pending.delete(socket);
        outbound.delete(socket);
      },
      error(socket) {
        pending.delete(socket);
        outbound.delete(socket);
        socket.end();
      },
    },
  });
}

function staticContentType(pathname: string, header: string | null): string {
  if (header !== null && header.length > 0) return header;
  switch (extname(pathname).toLowerCase()) {
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".json":
      return "application/json; charset=utf-8";
    case ".png":
      return "image/png";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}

async function writeStatic(
  socket: OfflineSocket,
  pathname: string,
  headOnly: boolean,
  outbound: Map<OfflineSocket, PendingWrite>,
  pump: (socket: OfflineSocket) => void,
): Promise<void> {
  try {
    const response = staticFile(pathname);
    const body = new Uint8Array(await response.arrayBuffer());
    const headers = new Headers();
    headers.set("content-type", staticContentType(pathname, response.headers.get("content-type")));
    const cache = response.headers.get("cache-control");
    if (cache !== null) headers.set("cache-control", cache);
    headers.set("connection", "close");
    headers.set("content-length", String(body.byteLength));
    const reason = response.status === 200 ? "OK" : response.status === 404 ? "Not Found" : "OK";
    const lines = [`HTTP/1.1 ${response.status} ${reason}`];
    for (const [key, value] of headers) lines.push(`${key}: ${value}`);
    const prefix = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
    outbound.set(socket, { bytes: headOnly ? prefix : Buffer.concat([prefix, body]), offset: 0 });
    pump(socket);
  } catch {
    socket.end();
  }
}
