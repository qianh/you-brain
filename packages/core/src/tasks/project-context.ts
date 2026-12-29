import { basename } from "node:path";
import { parseProjectGroups, projectDecisionText } from "../consolidate/twin.js";

export const TASK_CONTEXT_LIMIT = 3_000;

/** 自动派发没有人挑选搜索结果。只使用唯一精确命中的项目，显式仓库映射优先于显示名。 */
export function taskProjectContext(
  projects: string,
  cwd: string,
  task: { title: string; description: string },
): string | null {
  const repo = basename(cwd.trim().replaceAll("\\", "/")).toLowerCase();
  if (!repo) return null;
  const hits = parseProjectGroups(projects).groups.filter((group) => {
    const names = group.repos.length ? group.repos : [group.name, ...group.aliases];
    return names.some((name) => name.toLowerCase() === repo);
  });
  const project = hits[0];
  if (!project || hits.length !== 1) return null;

  // 只用子主题做字面匹配，不根据任务猜测新口径，也不为派发额外调用模型。
  const query = `${task.title}\n${task.description}`.toLowerCase();
  const words = new Set(query.match(/[a-z0-9]+/gu));
  const entries = project.sections.flatMap(({ heading, text }) => {
    const relevant = heading.split("·").slice(1).some((part) => {
      const topic = part.trim().toLowerCase();
      return topic.length >= 2 && (/^[a-z0-9]+$/u.test(topic) ? words.has(topic) : query.includes(topic));
    });
    return text.split("\n").slice(1)
      .map((line) => line.trim())
      .filter((line) => line && !/^>\s*(?:repos|aliases)[:：]/iu.test(line))
      .map((line) => ({ heading, line, rank: (relevant ? 2 : 0) + (projectDecisionText(line) ? 1 : 0) }));
  });
  return packEntries(entries.sort((a, b) => b.rank - a.rank), TASK_CONTEXT_LIMIT) || null;
}

/** 分类和派发的预算不同。截短时连同标题装入完整决定，过长的跳过，继续找可放下的规则。 */
export function fitProjectContext(context: string, limit: number): string {
  if (context.length <= limit) return context;
  let heading = "";
  const entries = [];
  for (const line of context.split("\n")) {
    if (line.startsWith("## ")) heading = line;
    else if (line.trim() && line !== "…") entries.push({ heading, line });
  }
  return packEntries(entries, limit);
}

function packEntries(entries: { heading: string; line: string }[], limit: number): string {
  let result = "";
  let previous = "";
  let omitted = false;
  for (const { heading, line } of entries) {
    const entry = heading === previous ? line : `${heading}\n${line}`;
    const addition = result ? `\n${entry}` : entry;
    if (result.length + addition.length > limit - 2) {
      omitted = true;
      continue;
    }
    result += addition;
    previous = heading;
  }
  return result && omitted ? result + "\n…" : result;
}
