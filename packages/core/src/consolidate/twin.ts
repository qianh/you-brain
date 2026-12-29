/** The three twin layers. Each rule lives in exactly one of them. */
export const TWIN_LAYERS = ["full", "coding", "projects"] as const;
export type TwinLayer = (typeof TWIN_LAYERS)[number];

/**
 * The coding layer is injected into every CLI session as AGENTS.md / CLAUDE.md, so it stays far smaller than `full`:
 * longer context files cost more per session and add exploration without making agents more accurate.
 */
export const TWIN_BUDGET = {
  full: 12_288,
  coding: 3_072,
  section: 4_096,
  projectGroup: 8_192,
} as const;

/** Where CLIs find the split project index. Stays a home-relative path so the scan never trips on it. */
export const PROJECTS_LOCAL_PATH = "~/.you-brain/portrait/projects/index.md";
/** The one coding principle the program owns: it points at the split projects index instead of listing projects. */
export const PROJECTS_POINTER_LABEL = "- **项目口径**：";
const LEGACY_POINTER_LABEL = "- **项目说明**：";
export const PROJECTS_POINTER = `${PROJECTS_POINTER_LABEL}在已有的具体项目里工作时，先查 [项目索引](${PROJECTS_LOCAL_PATH})（或调 MCP \`get_portrait\` 传 \`variant="projects"\` 与 \`project="<仓库目录名>"\`）读取对应小节；新项目和简单问答不读；与仓库当前代码冲突时以代码为准。`;
export const CODING_PRINCIPLES_HEADING = "## 行为与范围";
const LEGACY_CODING_PRINCIPLES_HEADING = "## 核心原则";
/** The head line older coding layers carried: a list of project names. Dropped when found. */
const LEGACY_INDEX_PREFIX = "在下列项目里工作时";
const ANY_VERSION = /v(\d+)\.(\d+)\.(\d+)/u;
const REPOS_META_LINE = /^>\s*repos\s*[:：]\s*(.+)$/iu;
const ALIASES_META_LINE = /^>\s*aliases\s*[:：]\s*(.+)$/iu;

/** 接受模型常见的列表、编号和加粗写法，不改动决定正文中的代码或标点。 */
export function projectDecisionText(line: string): string | null {
  const match = /^\s*(?:(?:[-*+]|\d+[.)、])\s*)?(?:\*\*|__)?(【(?:原则|目标|验收)】)(?:\*\*|__)?\s*(.*)$/u.exec(line);
  return match ? match[1] + match[2]!.trim() : null;
}

export const TWIN_TITLES: Record<TwinLayer, string> = {
  full: "# 数字分身 · 人格",
  coding: "# 数字分身 · 编码",
  projects: "# 数字分身 · 项目决定",
};

/** Section skeletons used when a layer is built from nothing. */
export const TWIN_SKELETON: Record<TwinLayer, readonly string[]> = {
  full: [
    "## 1. 一句话",
    "## 2. 现在在做什么",
    "## 3. 价值排序",
    "## 4. 行为签名",
    "## 5. 判断力地图",
    "## 6. 情绪与信任",
    "## 7. 说话方式",
    "## 8. 合作说明",
    "## 9. 红线",
    "## 10. 世界观与品味",
    "## 11. 生活",
  ],
  coding: [
    CODING_PRINCIPLES_HEADING,
    "## 安全与授权",
    "## 验证与交付",
    "## 并行与指令优先级",
  ],
  projects: [],
};

const LINT = /待确认|不升格|两条都有效|证据 ?ID|样本数/gu;

export const TWIN_SCAN: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "密钥",
    pattern:
      /((api[_-]?key|secret|token|passw\w*)\s*[:=]\s*\S{8,}|sk-[A-Za-z0-9]{16,}|ghp_|xox[bp]-|BEGIN [A-Z ]*PRIVATE)/giu,
  },
  { name: "手机号", pattern: /\+?86[- ]?1[3-9]\d{9}|\b1[3-9]\d{9}\b/gu },
  { name: "邮箱", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/gu },
  { name: "IP", pattern: /\b\d{1,3}(\.\d{1,3}){3}\b/gu },
  { name: "本机路径", pattern: /\/(Users|home)\/[A-Za-z]/gu },
];

export interface TwinSection {
  heading: string;
  text: string;
}

export interface TwinDocument {
  /** Lines before the first `## ` heading, without the trailing newline. */
  head: string;
  sections: TwinSection[];
}

export interface ProjectTwinGroup {
  /** Canonical project prefix before ` · `, e.g. `法务审批` or `you-brain`. */
  name: string;
  /** Repository directory / package names mapped via `> repos: a, b`. */
  repos: string[];
  /** Other names the same project goes by, mapped via `> aliases: a, b`. */
  aliases: string[];
  sections: TwinSection[];
}

export type TwinTexts = Record<TwinLayer, string>;

export interface TwinEdit {
  layer: TwinLayer;
  /** Existing `## ` heading line to replace or delete. A heading not in the file adds a section. */
  heading: string;
  /** New section text starting with its `## ` line. Empty deletes the section. */
  text: string;
}

export function splitTwin(text: string): TwinDocument {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const head: string[] = [];
  const sections: TwinSection[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (current) sections.push(closeSection(current));
      current = { heading: line.trim(), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else {
      head.push(line);
    }
  }
  if (current) sections.push(closeSection(current));
  return { head: trimEndLines(head.join("\n")), sections };
}

export function joinTwin(doc: TwinDocument): string {
  const parts = [doc.head, ...doc.sections.map((section) => section.text)].filter(
    (part) => part.trim() !== "",
  );
  return `${parts.join("\n\n")}\n`;
}

function closeSection(current: { heading: string; lines: string[] }): TwinSection {
  return { heading: current.heading, text: trimEndLines(current.lines.join("\n")) };
}

function trimEndLines(value: string): string {
  return value.replace(/\s+$/u, "");
}

/** Extract the project prefix `A` from `## A` or `## A · B`. */
export function projectPrefixOfHeading(heading: string): string {
  const raw = heading.replace(/^##\s+/u, "").trim();
  const part = raw.split(/\s*·\s*/u)[0]?.trim() ?? "";
  return part || raw;
}

function cleanRepoToken(token: string): string {
  return token
    .trim()
    .replace(/^[`"'[\]()]+|[`"'[\]()]+$/gu, "")
    .trim();
}

export function parseReposLine(line: string): string[] | null {
  const match = REPOS_META_LINE.exec(line.trim());
  if (!match) return null;
  const raw = match[1] ?? "";
  const seen = new Set<string>();
  const repos: string[] = [];
  for (const part of raw.split(/[,，、\s]+/gu)) {
    const repo = cleanRepoToken(part);
    if (!repo || repo.includes("/") || repo.includes("\\")) continue;
    const lower = repo.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    repos.push(repo);
  }
  return repos;
}

/** Parses `> aliases: 别名1, 别名2`; null when the line is not an aliases line. */
export function parseAliasesLine(line: string): string[] | null {
  const match = ALIASES_META_LINE.exec(line.trim());
  if (!match) return null;
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const part of (match[1] ?? "").split(/[,，、]+/gu)) {
    const alias = cleanRepoToken(part);
    if (!alias) continue;
    const lower = alias.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    aliases.push(alias);
  }
  return aliases;
}

/**
 * Group `projects.md` sections by project prefix, merging any `> repos:` lines per group.
 * Preserves first-seen order of project groups and relative order of sub-sections within each group.
 */
export function parseProjectGroups(projectsText: string): {
  head: string;
  groups: ProjectTwinGroup[];
} {
  const doc = splitTwin(projectsText);
  const byKey = new Map<string, ProjectTwinGroup>();
  const groups: ProjectTwinGroup[] = [];

  for (const section of doc.sections) {
    const name = projectPrefixOfHeading(section.heading);
    if (!name) continue;
    const key = name.toLowerCase();
    let group = byKey.get(key);
    if (!group) {
      group = { name, repos: [], aliases: [], sections: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    const lines = section.text.split("\n");
    const kept: string[] = [lines[0] ?? section.heading];
    for (const line of lines.slice(1)) {
      const repos = parseReposLine(line);
      if (repos !== null) {
        for (const repo of repos) {
          if (!group.repos.some((existing) => existing.toLowerCase() === repo.toLowerCase())) {
            group.repos.push(repo);
          }
        }
        continue;
      }
      const aliases = parseAliasesLine(line);
      if (aliases !== null) {
        for (const alias of aliases) {
          if (!group.aliases.some((existing) => existing.toLowerCase() === alias.toLowerCase())) {
            group.aliases.push(alias);
          }
        }
        continue;
      }
      kept.push(line);
    }
    const cleaned = trimEndLines(kept.join("\n"));
    group.sections.push({ heading: section.heading, text: cleaned });
  }

  // Re-attach canonical `> repos:` / `> aliases:` lines onto the first section of each group.
  for (const group of groups) {
    if ((group.repos.length === 0 && group.aliases.length === 0) || group.sections.length === 0) continue;
    const first = group.sections[0]!;
    const [headingLine = first.heading, ...rest] = first.text.split("\n");
    while (rest[0]?.trim() === "") rest.shift();
    const meta = [
      ...(group.repos.length > 0 ? [`> repos: ${group.repos.join(", ")}`] : []),
      ...(group.aliases.length > 0 ? [`> aliases: ${group.aliases.join(", ")}`] : []),
    ];
    group.sections[0] = {
      heading: first.heading,
      text: trimEndLines([headingLine, ...meta, ...rest].join("\n")),
    };
  }

  return { head: doc.head, groups };
}

/**
 * Ensure all sub-sections of the same project sit contiguously and carry a single canonical
 * `> repos:` metadata line on the first section when repos are mapped.
 */
export function normalizeProjectsTwin(projectsText: string): string {
  if (projectsText.trim() === "") return projectsText;
  const { head, groups } = parseProjectGroups(projectsText);
  const sections = groups.flatMap((group) => group.sections);
  return joinTwin({ head, sections });
}

/** Apply section edits in order. Unknown headings append; empty text deletes; projects stay grouped. */
export function applyTwinEdits(texts: TwinTexts, edits: readonly TwinEdit[]): TwinTexts {
  const docs = {
    full: splitTwin(texts.full),
    coding: splitTwin(texts.coding),
    projects: splitTwin(texts.projects),
  };
  for (const edit of edits) {
    const doc = docs[edit.layer];
    const target = edit.heading.trim();
    const index = doc.sections.findIndex((section) => section.heading === target);
    const text = normalizeSection(edit.text, target);
    if (text === null) {
      if (index >= 0) doc.sections.splice(index, 1);
      continue;
    }
    const next = { heading: firstLine(text), text };
    if (index >= 0) doc.sections[index] = next;
    else doc.sections.push(next);
    doc.sections = doc.sections.filter((section) => section === next || section.heading !== next.heading);
  }
  const rawProjects = joinTwin(docs.projects);
  const touchedProjects = edits.some((edit) => edit.layer === "projects");
  return {
    full: joinTwin(docs.full),
    coding: joinTwin(docs.coding),
    projects: touchedProjects ? normalizeProjectsTwin(rawProjects) : rawProjects,
  };
}

function normalizeSection(raw: string, heading: string): string | null {
  const text = trimEndLines(raw.replace(/\r\n/gu, "\n")).replace(/^\s*\n/u, "");
  if (text.trim() === "") return null;
  if (text.startsWith("## ")) return text;
  const fallback = heading.startsWith("## ") ? heading : `## ${heading}`;
  return `${fallback}\n${text}`;
}

function firstLine(text: string): string {
  return (text.split("\n")[0] ?? "").trim();
}

/** Body that change detection compares: line 2 (the version line) dropped. */
export function twinBody(text: string): string {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  lines.splice(1, 1);
  return lines.join("\n").replace(/\s+$/u, "");
}

export type VersionBump = "patch" | "minor" | "major";

export function twinVersion(texts: Partial<TwinTexts>): [number, number, number] {
  let best: [number, number, number] = [0, 0, 0];
  for (const text of Object.values(texts)) {
    if (text === undefined) continue;
    const second = text.split("\n")[1] ?? "";
    const match = ANY_VERSION.exec(second);
    if (!match) continue;
    const version: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (compareVersion(version, best) > 0) best = version;
  }
  return best;
}

export function bumpVersion(version: [number, number, number], bump: VersionBump): string {
  const [major, minor, patch] = version;
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function compareVersion(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Fix lines 1 and 2: keep an existing `# ` title, write the shared version line.
 * Anything else the head carried after line 2 stays.
 */
export function withHeader(layer: TwinLayer, text: string, version: string, day: string): string {
  const doc = splitTwin(text);
  const head = splitHead(doc.head);
  const lines = [head.title ?? TWIN_TITLES[layer], `版本 v${version} · ${day} · 变更见 changelog`];
  if (head.rest.length > 0) lines.push("", ...head.rest);
  return joinTwin({ head: lines.join("\n"), sections: doc.sections });
}

function splitHead(head: string): { title: string | null; version: string | null; rest: string[] } {
  let lines = head === "" ? [] : head.split("\n");
  const title = lines[0]?.startsWith("# ") ? lines[0] : null;
  if (title !== null) lines = lines.slice(1);
  const version = lines[0] !== undefined && ANY_VERSION.test(lines[0]) ? lines[0] : null;
  if (version !== null) lines = lines.slice(1);
  while (lines[0]?.trim() === "") lines = lines.slice(1);
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") lines = lines.slice(0, -1);
  return { title, version, rest: lines };
}

export function isProjectsPointerLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith(PROJECTS_POINTER_LABEL) || trimmed.startsWith(LEGACY_POINTER_LABEL);
}

/**
 * Make sure the first rule under the coding entry section is the pointer to the projects index.
 * Replaces an older copy, drops the legacy project-name index from the head, preserves legacy
 * `## 核心原则` documents without adding an extra heading, and creates `## 行为与范围` when empty.
 */
export function withProjectsPointer(coding: string): string {
  const doc = splitTwin(coding);
  const head = splitHead(doc.head);
  const rest = head.rest.filter((line) => !line.startsWith(LEGACY_INDEX_PREFIX));
  const lines = [head.title ?? TWIN_TITLES.coding];
  if (head.version !== null) lines.push(head.version);
  if (rest.length > 0) lines.push("", ...rest);
  const sections = doc.sections.map((section) => ({
    heading: section.heading,
    text: section.text
      .split("\n")
      .filter((line) => !isProjectsPointerLine(line))
      .join("\n"),
  }));
  let index = sections.findIndex((section) => section.heading === CODING_PRINCIPLES_HEADING);
  if (index < 0) {
    index = sections.findIndex((section) => section.heading === LEGACY_CODING_PRINCIPLES_HEADING);
  }
  if (index < 0) {
    sections.unshift({
      heading: CODING_PRINCIPLES_HEADING,
      text: `${CODING_PRINCIPLES_HEADING}\n${PROJECTS_POINTER}`,
    });
  } else {
    const targetHeading = sections[index]?.heading ?? CODING_PRINCIPLES_HEADING;
    const [heading = targetHeading, ...body] = (sections[index]?.text ?? "").split("\n");
    sections[index] = { heading: targetHeading, text: [heading, PROJECTS_POINTER, ...body].join("\n") };
  }
  return joinTwin({ head: lines.join("\n"), sections });
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export interface TwinCheck {
  /** Problems that block writing. */
  blocking: string[];
  /** Problems worth one fix pass that do not block writing. */
  warnings: string[];
  /** Sensitive-data hits. Any hit drops the whole run. */
  scanHits: string[];
  sizes: { full: number; coding: number; maxSection: number };
}

/** Asks for 90% of the budget so the next merge has room. */
function overBudget(layer: TwinLayer, size: number, budget: number): string {
  const target = Math.floor((budget * 0.9) / 100) * 100;
  return `${layer} 为 ${size} 字节，超过 ${budget} 字节预算，要压到 ${target} 字节以内`;
}

export function checkTwin(
  texts: TwinTexts,
  changed: ReadonlySet<TwinLayer>,
  before?: Partial<TwinTexts>,
): TwinCheck {
  const blocking: string[] = [];
  const warnings: string[] = [];
  const full = byteLength(texts.full);
  const coding = byteLength(texts.coding);
  if (full >= TWIN_BUDGET.full) blocking.push(overBudget("full", full, TWIN_BUDGET.full));
  // 编码分身预算收紧过：旧版本超出新预算时，只在这次改了 coding 才拦，免得其他层也跟着写不进去。
  const codingWasOver = before?.coding !== undefined && byteLength(before.coding) >= TWIN_BUDGET.coding;
  if (coding >= TWIN_BUDGET.coding && (changed.has("coding") || !codingWasOver)) {
    blocking.push(overBudget("coding", coding, TWIN_BUDGET.coding));
  }
  for (const layer of TWIN_LAYERS) {
    const hits = [...texts[layer].matchAll(LINT)].map((match) => match[0]);
    if (hits.length > 0) blocking.push(`${layer} 出现禁用的记账措辞：${[...new Set(hits)].join("、")}`);
  }
  const previousSections = new Map<string, string>();
  const previousGroups = new Map<string, string>();
  if (before?.projects !== undefined && before.projects.trim() !== "") {
    for (const sec of splitTwin(before.projects).sections) {
      previousSections.set(sec.heading, sec.text);
    }
    for (const group of parseProjectGroups(before.projects).groups) {
      previousGroups.set(
        group.name.toLowerCase(),
        group.sections.map((sec) => sec.text).join("\n\n"),
      );
    }
  }
  let maxSection = 0;
  const oversized: string[] = [];
  for (const section of splitTwin(texts.projects).sections) {
    const size = byteLength(section.text);
    maxSection = Math.max(maxSection, size);
    const touched =
      before?.projects === undefined || previousSections.get(section.heading) !== section.text;
    if (size >= TWIN_BUDGET.section && touched) {
      oversized.push(`${section.heading}（${size} 字节）`);
    }
  }
  if (changed.has("projects") && oversized.length > 0) {
    warnings.push(
      `projects 这些小节超过 ${TWIN_BUDGET.section} 字节：${oversized.join("、")}。合并同义表述、按子主题拆成新的 ## 小节，并删除已被推翻的旧口径与已落地的一次性细节`,
    );
  }
  if (changed.has("projects") && texts.projects.trim() !== "") {
    const oversizedGroups: string[] = [];
    for (const group of parseProjectGroups(texts.projects).groups) {
      const joined = group.sections.map((sec) => sec.text).join("\n\n");
      const touched =
        before?.projects === undefined || previousGroups.get(group.name.toLowerCase()) !== joined;
      if (!touched) continue;
      const groupBytes = group.sections.reduce((sum, sec) => sum + byteLength(sec.text), 0);
      if (groupBytes >= TWIN_BUDGET.projectGroup) {
        oversizedGroups.push(`${group.name}（${groupBytes} 字节）`);
      }
    }
    if (oversizedGroups.length > 0) {
      warnings.push(
        `projects 这些项目总长超过 ${TWIN_BUDGET.projectGroup} 字节：${oversizedGroups.join("、")}。合并同项目跨子节重复表述，并删除已被后续决定推翻的旧口径`,
      );
    }
  }
  const scanHits: string[] = [];
  for (const layer of TWIN_LAYERS) {
    for (const rule of TWIN_SCAN) {
      if (new RegExp(rule.pattern.source, rule.pattern.flags).test(texts[layer])) {
        scanHits.push(`${layer}：${rule.name}`);
      }
    }
  }
  return { blocking, warnings, scanHits, sizes: { full, coding, maxSection } };
}

/** Layers whose body differs, ignoring the version line. */
export function changedLayers(before: TwinTexts, after: TwinTexts): Set<TwinLayer> {
  const changed = new Set<TwinLayer>();
  for (const layer of TWIN_LAYERS) {
    if (twinBody(before[layer]) !== twinBody(after[layer])) changed.add(layer);
  }
  return changed;
}

/** A fresh layer: title, a placeholder version line, and the skeleton headings. */
export function skeletonTwin(layer: TwinLayer): string {
  return joinTwin({
    head: `${TWIN_TITLES[layer]}\n版本 v0.0.0 · - · 变更见 changelog`,
    sections: TWIN_SKELETON[layer].map((heading) => ({ heading, text: heading })),
  });
}
