import {
  canMergeTask, dingTalkMinutesUrl, TASK_DESCRIPTION_MAX_LENGTH, TASK_IMAGE_MAX_COUNT, TASK_PROJECT_MAX_COUNT,
  taskProjectIds, type DevelopmentTask,
} from "./types.js";

export function mergeQueuedTasks(target: DevelopmentTask, source: DevelopmentTask): { task: DevelopmentTask } | { error: string } {
  if (target.id === source.id) return { error: "不能把 TODO 与自身合并。" };
  if (!canMergeTask(target) || !canMergeTask(source)) return { error: "只能合并两条待处理的 TODO。" };

  const projects = [...new Set([...taskProjectIds(target), ...taskProjectIds(source)])];
  if (projects.length > TASK_PROJECT_MAX_COUNT) return { error: `合并后超过 ${TASK_PROJECT_MAX_COUNT} 个项目，请先减少关联项目。` };
  const images = [...target.images ?? [], ...source.images ?? []];
  if (images.length > TASK_IMAGE_MAX_COUNT) return { error: `合并后超过 ${TASK_IMAGE_MAX_COUNT} 个附件，请先整理附件。` };

  const extra = [
    source.title !== target.title ? `合并自：${source.title}` : "",
    source.description.trim() !== target.description.trim() ? source.description : "",
    source.dingtalk && target.dingtalk && source.dingtalk.taskUuid !== target.dingtalk.taskUuid
      ? `钉钉听记：${source.dingtalk.title} ${dingTalkMinutesUrl(source.dingtalk.taskUuid)}` : "",
    source.chat && target.chat && source.chat.conversationId !== target.chat.conversationId ? `钉钉聊天：${source.chat.title}` : "",
  ].filter(Boolean).join("\n");
  const description = [target.description, extra].filter(Boolean).join("\n\n");
  if (description.length > TASK_DESCRIPTION_MAX_LENGTH) return { error: `合并后说明超过 ${TASK_DESCRIPTION_MAX_LENGTH} 字，请先精简内容。` };

  return { task: {
    ...target, description,
    priority: source.priority < target.priority ? source.priority : target.priority,
    projectId: projects[0] ?? null,
    ...(projects.length > 1 ? { relatedProjectIds: projects.slice(1) } : {}),
    ...(images.length ? { images } : {}),
    ...(!target.dingtalk && source.dingtalk ? { dingtalk: source.dingtalk } : {}),
    ...(!target.chat && source.chat ? { chat: source.chat } : {}),
  } };
}
