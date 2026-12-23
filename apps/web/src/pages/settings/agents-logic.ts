import type {
  AcpgwAgentView,
  AcpgwModelsView,
  AcpgwOptionView,
  AcpgwStageModel,
  AcpgwStageSetting,
} from "@you-brain/core/http/types.js";

/** 各阶段的设置草稿，键是阶段名。 */
export type AgentsDraft = Record<string, AcpgwStageSetting>;

/** 某个 agent + 模型的可选项：读取中、读到了或读取失败。 */
export type ModelsEntry = { loading: true } | (AcpgwModelsView & { loading?: false });

export const MAX_STAGE_MODELS = 6;

export function draftOf(stages: readonly ({ name: string } & AcpgwStageSetting)[]): AgentsDraft {
  return Object.fromEntries(
    stages.map(({ name, strategy, avoidAuthor, models }) => [name, { strategy, avoidAuthor, models: models.map((item) => ({ ...item })) }]),
  );
}

export const modelsKey = (agent: string, model = ""): string => `${agent}\n${model}`;

/** 一行要读的两份可选项：这家默认的（模型列表），以及选中模型的（推理强度）。 */
export function modelsKeysOf(draft: AgentsDraft, agents: readonly AcpgwAgentView[]): string[] {
  const keys = new Set<string>();
  for (const stage of Object.values(draft)) {
    for (const item of stage.models) {
      if (!agents.find((agent) => agent.name === item.agent)?.installed) continue;
      keys.add(modelsKey(item.agent));
      if (item.model) keys.add(modelsKey(item.agent, item.model));
    }
  }
  return [...keys];
}

/** 比较时忽略字段顺序和空值，避免“看起来一样却提示已修改”。 */
function normalizeItem(item: AcpgwStageModel): AcpgwStageModel {
  return { agent: item.agent, ...(item.model ? { model: item.model } : {}), ...(item.effort ? { effort: item.effort } : {}) };
}

export function sameStage(a: AcpgwStageSetting, b: AcpgwStageSetting): boolean {
  return (
    a.strategy === b.strategy &&
    a.avoidAuthor === b.avoidAuthor &&
    JSON.stringify(a.models.map(normalizeItem)) === JSON.stringify(b.models.map(normalizeItem))
  );
}

/** acpgw 拒绝完全相同的两行；返回重复的那些行（第二次及以后出现的）。 */
export function duplicateRows(stage: AcpgwStageSetting): number[] {
  const seen = new Set<string>();
  const duplicates: number[] = [];
  stage.models.forEach((item, index) => {
    const key = JSON.stringify(normalizeItem(item));
    if (seen.has(key)) duplicates.push(index);
    seen.add(key);
  });
  return duplicates;
}

export function hasDuplicates(draft: AgentsDraft): boolean {
  return Object.values(draft).some((stage) => duplicateRows(stage).length > 0);
}

export function updateRow(stage: AcpgwStageSetting, index: number, patch: Partial<AcpgwStageModel>): AcpgwStageSetting {
  const models = stage.models.map((item, at) => (at === index ? normalizeItem({ ...item, ...patch }) : item));
  return { ...stage, models };
}

export function moveRow(stage: AcpgwStageSetting, index: number, step: -1 | 1): AcpgwStageSetting {
  const target = index + step;
  if (target < 0 || target >= stage.models.length) return stage;
  const models = [...stage.models];
  const [item] = models.splice(index, 1);
  models.splice(target, 0, item!);
  return { ...stage, models };
}

export function removeRow(stage: AcpgwStageSetting, index: number): AcpgwStageSetting {
  if (stage.models.length <= 1) return stage;
  return { ...stage, models: stage.models.filter((_, at) => at !== index) };
}

/** 新加一行优先用还没出现过的已安装 agent。 */
export function addRow(stage: AcpgwStageSetting, agents: readonly AcpgwAgentView[]): AcpgwStageSetting {
  if (stage.models.length >= MAX_STAGE_MODELS || agents.length === 0) return stage;
  const used = new Set(stage.models.map((item) => item.agent));
  const next =
    agents.find((agent) => agent.installed && !used.has(agent.name)) ?? agents.find((agent) => agent.installed) ?? agents[0]!;
  return { ...stage, models: [...stage.models, { agent: next.name }] };
}

/** 一行的问题，按严重程度只报一个，并说明能怎么修。 */
export type RowIssue =
  | { kind: "missing" }
  | { kind: "login" }
  | { kind: "read"; detail: string }
  | { kind: "model"; detail: string }
  | { kind: "effort"; effort: string }
  | { kind: "duplicate" };

export function rowIssue({
  item,
  agent,
  base,
  own,
  duplicate,
}: {
  item: AcpgwStageModel;
  agent: AcpgwAgentView | undefined;
  base: ModelsEntry | undefined;
  own: ModelsEntry | undefined;
  duplicate: boolean;
}): RowIssue | null {
  if (duplicate) return { kind: "duplicate" };
  if (!agent?.installed) return { kind: "missing" };
  if (base && !base.loading && !base.ok) {
    return base.status === "login" ? { kind: "login" } : { kind: "read", detail: base.detail ?? "" };
  }
  if (item.model && own && !own.loading && !own.ok) {
    // 只有 acpgw 明确说这个模型名不被接受时才建议换模型；超时、登录失效按读取失败报。
    if (own.status === "model") return { kind: "model", detail: own.detail ?? "" };
    return own.status === "login" ? { kind: "login" } : { kind: "read", detail: own.detail ?? "" };
  }
  const efforts = own && !own.loading && own.ok ? own.efforts : undefined;
  if (item.effort && efforts && !efforts.some((option) => option.value === item.effort)) {
    return { kind: "effort", effort: item.effort };
  }
  return null;
}

/** 已保存的值不在当前列表里时也要列出来，不能悄悄换掉。 */
export function keepValue(list: readonly AcpgwOptionView[], value: string | undefined): AcpgwOptionView[] {
  if (!value || list.some((option) => option.value === value)) return [...list];
  return [{ value, name: value }, ...list];
}

/** `gw/gpt-x` 这类带前缀的模型按前缀分组；没有前缀的不分组。 */
export function modelGroup(value: string): string | undefined {
  const at = value.lastIndexOf("/");
  return at > 0 ? value.slice(0, at) : undefined;
}

export function optionName(list: readonly AcpgwOptionView[] | undefined, value: string | undefined): string | undefined {
  if (!value) return undefined;
  return list?.find((option) => option.value === value)?.name ?? value;
}

/** 收起时的一行摘要：每个模型写成 `agent · 模型 · 强度`，没选的跟随默认就不写。 */
export function rowLabel(item: AcpgwStageModel, base: ModelsEntry | undefined): string {
  const models = base && !base.loading && base.ok ? base.models : undefined;
  return [item.agent, optionName(models, item.model), item.effort].filter(Boolean).join(" · ");
}

export type StageAdvice =
  | { kind: "readOnly"; names: string[] }
  | { kind: "selfReview" }
  | { kind: "maySelfReview" }
  | { kind: "execParallel" };

/** 和 acpgw 配置页同样的提醒。家族要等模型列表读完才知道，读完前不提示。 */
export function stageAdvice({
  name,
  stage,
  draft,
  agents,
  familyOf,
}: {
  name: string;
  stage: AcpgwStageSetting;
  draft: AgentsDraft;
  agents: readonly AcpgwAgentView[];
  familyOf: (item: AcpgwStageModel) => string | undefined;
}): StageAdvice[] {
  const list: StageAdvice[] = [];
  const weak = [...new Set(stage.models.map((item) => item.agent))].filter(
    (agent) => agents.find((option) => option.name === agent)?.readOnly === false,
  );
  if (name !== "exec" && weak.length > 0) list.push({ kind: "readOnly", names: weak });
  if (name === "review") {
    const first = draft.exec?.models[0];
    const executor = first ? familyOf(first) : undefined;
    const families = stage.models.map(familyOf);
    if (executor && families.every((family) => family === executor)) list.push({ kind: "selfReview" });
    else if (executor && !stage.avoidAuthor && families.includes(executor)) list.push({ kind: "maySelfReview" });
  }
  if (name === "exec" && stage.strategy === "parallel" && stage.models.length > 1) list.push({ kind: "execParallel" });
  return list;
}
