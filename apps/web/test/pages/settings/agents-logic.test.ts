import { describe, expect, test } from "bun:test";
import type { AcpgwAgentView, AcpgwStageSetting } from "@you-brain/core/http/types.js";

import {
  addRow,
  draftOf,
  duplicateRows,
  keepValue,
  modelGroup,
  modelsKeysOf,
  moveRow,
  removeRow,
  rowIssue,
  rowLabel,
  sameStage,
  stageAdvice,
  updateRow,
} from "../../../src/pages/settings/agents-logic.js";

const agent = (name: string, extra: Partial<AcpgwAgentView> = {}): AcpgwAgentView => ({
  name,
  installed: true,
  readOnly: true,
  effort: true,
  bestFor: "",
  ...extra,
});
const AGENTS = [agent("claude"), agent("codex"), agent("agy", { readOnly: false }), agent("pi", { installed: false })];
const stage = (models: AcpgwStageSetting["models"], extra: Partial<AcpgwStageSetting> = {}): AcpgwStageSetting => ({
  strategy: "fallback",
  avoidAuthor: false,
  models,
  ...extra,
});

describe("agents settings logic", () => {
  test("行操作：改、移、删、加都返回新对象，并清掉空的模型和强度", () => {
    const base = stage([{ agent: "claude", effort: "high" }, { agent: "codex", model: "m2" }]);
    expect(updateRow(base, 1, { model: "" }).models[1]).toEqual({ agent: "codex" });
    expect(moveRow(base, 0, 1).models.map((item) => item.agent)).toEqual(["codex", "claude"]);
    expect(moveRow(base, 0, -1)).toBe(base);
    expect(removeRow(stage([{ agent: "claude" }]), 0).models).toHaveLength(1);
    expect(addRow(base, AGENTS).models.at(-1)).toEqual({ agent: "agy" });
    expect(base.models).toHaveLength(2);
  });

  test("完全相同的两行会被标出来，字段顺序不影响比较", () => {
    const twice = stage([{ agent: "codex", effort: "high" }, { agent: "claude" }, { effort: "high", agent: "codex" }]);
    expect(duplicateRows(twice)).toEqual([2]);
    expect(sameStage(stage([{ agent: "codex", model: "" }]), stage([{ agent: "codex" }]))).toBe(true);
  });

  test("只为已安装的 agent 读模型，选了具体模型的再读一份", () => {
    const draft = draftOf([{ name: "plan", ...stage([{ agent: "codex", model: "m2" }, { agent: "pi" }, { agent: "codex" }]) }]);
    expect(modelsKeysOf(draft, AGENTS)).toEqual(["codex\n", "codex\nm2"]);
  });

  test("一行只报最要紧的问题", () => {
    const item = { agent: "codex", model: "m9", effort: "xhigh" };
    const ok = { ok: true, models: [{ value: "m1", name: "M1" }], efforts: [{ value: "high", name: "high" }] };
    const issue = (extra: Partial<Parameters<typeof rowIssue>[0]>) =>
      rowIssue({ item, agent: AGENTS[1], base: ok, own: ok, duplicate: false, ...extra });
    expect(issue({ duplicate: true })).toEqual({ kind: "duplicate" });
    expect(issue({ agent: AGENTS[3] })).toEqual({ kind: "missing" });
    expect(issue({ base: { ok: false, status: "login" } })).toEqual({ kind: "login" });
    expect(issue({ own: { ok: false, status: "model", detail: "Invalid params" } })).toEqual({ kind: "model", detail: "Invalid params" });
    expect(issue({ own: { ok: false, status: "error", detail: "超时" } })).toEqual({ kind: "read", detail: "超时" });
    expect(issue({})).toEqual({ kind: "effort", effort: "xhigh" });
    expect(issue({ own: { loading: true } })).toBeNull();
  });

  test("列表里没有的已选值保留在最前面；带前缀的模型按前缀分组", () => {
    expect(keepValue([{ value: "a", name: "A" }], "z").map((item) => item.value)).toEqual(["z", "a"]);
    expect(keepValue([{ value: "a", name: "A" }], "a")).toHaveLength(1);
    expect(modelGroup("dzg/gpt-6.3")).toBe("dzg");
    expect(modelGroup("opus")).toBeUndefined();
    expect(rowLabel({ agent: "claude", model: "o", effort: "high" }, { ok: true, models: [{ value: "o", name: "Opus 5.5" }] })).toBe(
      "claude · Opus 5.5 · high",
    );
  });

  test("提醒：无法只读、审查自己审自己、执行阶段同时使用", () => {
    const families: Record<string, string> = { claude: "anthropic", codex: "openai", agy: "google" };
    const familyOf = (item: { agent: string }) => families[item.agent];
    const draft = {
      exec: stage([{ agent: "codex" }], { strategy: "parallel" }),
      review: stage([{ agent: "codex" }]),
    };
    const advice = (name: string, value: AcpgwStageSetting) => stageAdvice({ name, stage: value, draft, agents: AGENTS, familyOf });
    expect(advice("review", draft.review)).toEqual([{ kind: "selfReview" }]);
    expect(advice("review", stage([{ agent: "codex" }, { agent: "claude" }]))).toEqual([{ kind: "maySelfReview" }]);
    expect(advice("review", stage([{ agent: "codex" }, { agent: "claude" }], { avoidAuthor: true }))).toEqual([]);
    expect(advice("plan", stage([{ agent: "agy" }]))).toEqual([{ kind: "readOnly", names: ["agy"] }]);
    expect(advice("exec", stage([{ agent: "codex" }, { agent: "claude" }], { strategy: "parallel" }))).toEqual([{ kind: "execParallel" }]);
  });
});
