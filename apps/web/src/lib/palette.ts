/** 命令面板打字后，知识库、话题各最多列几条。 */
export const PALETTE_GROUP_LIMIT = 3;

interface TopicLike {
  name: string;
  summary: string;
  aliases?: readonly string[];
  lastActive?: string | null;
}

/** 打字后要列的话题：名字或别名对得上的在前，只在摘要里提到的在后；同一档里最近活跃的在前。 */
export function matchTopics<T extends TopicLike>(topics: readonly T[], query: string, limit = PALETTE_GROUP_LIMIT): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") return [];
  const has = (text: string): boolean => text.toLocaleLowerCase().includes(needle);
  const ranked = topics.flatMap((topic) => {
    if (has(topic.name) || (topic.aliases ?? []).some(has)) return [{ topic, rank: 0 }];
    return has(topic.summary) ? [{ topic, rank: 1 }] : [];
  });
  ranked.sort((a, b) => a.rank - b.rank || (b.topic.lastActive ?? "").localeCompare(a.topic.lastActive ?? ""));
  return ranked.slice(0, limit).map((entry) => entry.topic);
}

/** 摘录压成一行。 */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
