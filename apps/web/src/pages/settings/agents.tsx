import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AcpgwAgentView,
  AcpgwStageModel,
  AcpgwStageSetting,
  AcpgwStageView,
  AcpgwStatusResponse,
} from "@you-brain/core/http/types.js";

import { BrowserDaemonError } from "../../api/client.js";
import { Banner } from "../../components/banner.js";
import { Button, IconButton } from "../../components/button.js";
import { Card } from "../../components/card.js";
import { Chip } from "../../components/chip.js";
import { Dialog } from "../../components/dialog.js";
import { EmptyState } from "../../components/empty.js";
import { Icon } from "../../components/icons.js";
import { Segmented } from "../../components/segmented.js";
import { Select, type SelectOption } from "../../components/select.js";
import { SkeletonRow } from "../../components/skeleton.js";
import { useToast } from "../../components/toast.js";
import { Toggle } from "../../components/toggle.js";
import { useDaemon } from "../../daemon-context.js";
import {
  addRow,
  draftOf,
  duplicateRows,
  hasDuplicates,
  keepValue,
  MAX_STAGE_MODELS,
  modelGroup,
  modelsKey,
  modelsKeysOf,
  moveRow,
  optionName,
  removeRow,
  rowIssue,
  rowLabel,
  sameStage,
  stageAdvice,
  updateRow,
  type AgentsDraft,
  type ModelsEntry,
  type RowIssue,
  type StageAdvice,
} from "./agents-logic.js";

type Translate = ReturnType<typeof useDaemon>["t"];
type SaveState = { kind: "idle" | "saving" | "saved" | "invalid" } | { kind: "error"; message: string };

/** 改完稍等一下再保存，连续调整只写一次。 */
const SAVE_DELAY_MS = 500;

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof BrowserDaemonError && caught.message !== "" ? caught.message : fallback;
}

/**
 * acpgw 各阶段用哪些模型。数据经 daemon 调用本机 `acpgw config …` 读写，校验规则留在 acpgw。
 * 改动即时保存；删除和恢复默认可以从提示里撤销。
 */
export function AgentsSection() {
  const { t, client } = useDaemon();
  const { push, dismiss } = useToast();
  const [status, setStatus] = useState<AcpgwStatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<AgentsDraft | null>(null);
  const [models, setModels] = useState<Record<string, ModelsEntry>>({});
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [confirmReset, setConfirmReset] = useState(false);
  // 自动保存的几份文本：acpgw 已确认的、排队要写成的、页面上当前的；还在等防抖的草稿。
  const confirmed = useRef("");
  const queued = useRef("");
  const latest = useRef("");
  const pending = useRef<AgentsDraft | null>(null);
  const inflight = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const requested = useRef(new Set<string>());
  const requestSeq = useRef(new Map<string, number>());

  const state = status?.state;
  const agents = state?.agents ?? [];

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await client.acpgwStatus();
      setStatus(next);
      if (next.state) {
        const fresh = draftOf(next.state.stages);
        confirmed.current = queued.current = latest.current = JSON.stringify(fresh);
        setDraft(fresh);
      }
    } catch (caught) {
      setLoadError(errorText(caught, t("agentsLoadFailed")));
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const requestModels = useCallback(
    (key: string, refresh = false) => {
      if (!refresh && requested.current.has(key)) return;
      requested.current.add(key);
      // 同一份列表重读时，只认最后一次请求的结果，先发的晚回来也不覆盖。
      const seq = (requestSeq.current.get(key) ?? 0) + 1;
      requestSeq.current.set(key, seq);
      const current = (): boolean => requestSeq.current.get(key) === seq;
      const [agent = "", model = ""] = key.split("\n");
      setModels((entries) => ({ ...entries, [key]: { loading: true } }));
      client.acpgwModels({ agent, model, refresh }).then(
        (value) => {
          if (current()) setModels((entries) => ({ ...entries, [key]: value }));
        },
        (caught: unknown) => {
          if (!current()) return;
          setModels((entries) => ({ ...entries, [key]: { ok: false, status: "error", detail: errorText(caught, t("loadFailed")) } }));
        },
      );
    },
    [client, t],
  );

  // 每一行要用的模型列表：首次用到时才读，读过的不再重复启动 CLI。
  useEffect(() => {
    if (!draft) return;
    for (const key of modelsKeysOf(draft, agents)) requestModels(key);
  }, [draft, agents, requestModels]);

  /** 排队保存：上一次还没写完时，等它写完再写这一次，免得旧的覆盖新的。 */
  const enqueue = useCallback(
    (next: AgentsDraft, text: string) => {
      queued.current = text;
      inflight.current += 1;
      setSave({ kind: "saving" });
      queue.current = queue.current.then(() =>
        client
          .saveAcpgwStages(next)
          .then(
            (state) => {
              confirmed.current = text;
              setStatus((current) => (current ? { ...current, state } : current));
            },
            (caught: unknown) => {
              // 没写进去：之后的比较以最后确认的为准，再改一次就会重新保存。
              if (queued.current === text) queued.current = confirmed.current;
              if (latest.current === text) setSave({ kind: "error", message: errorText(caught, t("actionFailed")) });
            },
          )
          .finally(() => {
            inflight.current -= 1;
            if (inflight.current === 0 && latest.current === confirmed.current) setSave({ kind: "saved" });
          }),
      );
    },
    [client, t],
  );

  // 自动保存：有重复行时 acpgw 会拒绝，先不发。
  useEffect(() => {
    if (!draft) return;
    const text = JSON.stringify(draft);
    latest.current = text;
    pending.current = null;
    if (hasDuplicates(draft)) {
      setSave({ kind: "invalid" });
      return;
    }
    if (text === queued.current) {
      // 改回了已经写成（或正在写）的样子：不用再保存，清掉“有重复”“没保存”的提示。
      setSave((current) => (inflight.current > 0 ? { kind: "saving" } : current.kind === "saved" ? current : { kind: "idle" }));
      return;
    }
    pending.current = draft;
    const timer = window.setTimeout(() => {
      pending.current = null;
      enqueue(draft, text);
    }, SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, enqueue]);

  // 离开这一页时，还在等防抖的改动立即保存，不丢。
  useEffect(
    () => () => {
      const draftLeft = pending.current;
      if (draftLeft) enqueue(draftLeft, JSON.stringify(draftLeft));
    },
    [enqueue],
  );

  const familyOf = useCallback(
    (item: AcpgwStageModel): string | undefined => {
      const entry = models[modelsKey(item.agent, item.model)];
      return entry && !entry.loading && entry.ok ? entry.family : undefined;
    },
    [models],
  );

  /** 提示里的“撤销”：点过就关掉提示，避免重复撤销。 */
  function offerUndo(message: string, restore: () => void): void {
    let id = 0;
    id = push({
      message,
      tone: "info",
      action: {
        label: t("agentsUndo"),
        onClick: () => {
          dismiss(id);
          restore();
        },
      },
    });
  }

  function change(name: string, next: AcpgwStageSetting, undo?: string): void {
    if (!draft) return;
    const previous = draft[name];
    setDraft({ ...draft, [name]: next });
    // 只撤销这个阶段，期间对其他阶段的修改保留。
    if (undo && previous) offerUndo(undo, () => setDraft((current) => (current ? { ...current, [name]: previous } : current)));
  }

  function refreshAll(): void {
    if (!draft) return;
    for (const key of modelsKeysOf(draft, agents)) requestModels(key, true);
  }

  function resetAll(): void {
    if (!draft || !state) return;
    const previous = draft;
    setDraft(draftOf(state.stages.map((stage) => ({ name: stage.name, ...state.defaults[stage.name]! }))));
    setConfirmReset(false);
    offerUndo(t("agentsAllReset"), () => setDraft(previous));
  }

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      push({ message: t("agentsCopied"), tone: "success" });
    } catch {
      push({ message: t("actionFailed"), tone: "danger" });
    }
  }

  if (loadError) {
    return (
      <EmptyState
        icon="alert-circle"
        title={t("agentsLoadFailed")}
        description={loadError}
        action={<Button onClick={() => void load()}>{t("retry")}</Button>}
      />
    );
  }
  if (!status) {
    return (
      <div className="card" aria-hidden="true">
        <SkeletonRow />
        <SkeletonRow />
        <SkeletonRow />
      </div>
    );
  }
  if (!state || !draft) {
    const outdated = status.installed && status.outdated;
    return (
      <Card padded className="agents-setup">
        <EmptyState
          icon={outdated ? "refresh" : "terminal"}
          title={t(outdated ? "agentsOutdatedTitle" : "agentsMissingTitle")}
          description={
            outdated
              ? t("agentsOutdatedBody", { version: status.version ?? "?", min: status.minVersion })
              : t("agentsMissingBody")
          }
        />
        <div className="agents-setup-command">
          <code>{status.updateCommand}</code>
          <IconButton label={t("agentsCopy")} onClick={() => void copy(status.updateCommand)}>
            <Icon name="copy" />
          </IconButton>
        </div>
        <div className="agents-setup-actions">
          <Button icon={<Icon name="refresh" />} onClick={() => void load()}>
            {t("retry")}
          </Button>
        </div>
      </Card>
    );
  }

  const defaults = state.defaults;
  const sample = `acpgw review "…"`;

  return (
    <div className="settings-stack agents">
      <Card padded className="agents-overview">
        <div className="agents-overview-head">
          <div className="agents-overview-meta">
            <span className="agents-version">{t("agentsVersion", { version: status.version ?? "" })}</span>
            <span className="agents-file" title={state.file}>
              {t("agentsFile", { file: state.file })}
            </span>
          </div>
          <SaveStatus state={save} t={t} />
          <div className="agents-overview-actions">
            <Button size="sm" variant="ghost" icon={<Icon name="refresh" />} onClick={refreshAll}>
              {t("agentsRefresh")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={state.stages.every((stage) => sameStage(draft[stage.name]!, defaults[stage.name]!))}
              onClick={() => setConfirmReset(true)}
            >
              {t("agentsResetAll")}
            </Button>
          </div>
        </div>
        <p className="agents-usage">
          {t("agentsUsage", { command: "\u0000" })
            .split("\u0000")
            .flatMap((part, index) => (index === 0 ? [part] : [<code key={index}>{sample}</code>, part]))}
        </p>
      </Card>

      {state.stages.map((meta) => (
        <StageCard
          key={meta.name}
          meta={meta}
          stage={draft[meta.name]!}
          defaults={defaults[meta.name]!}
          draft={draft}
          agents={agents}
          models={models}
          familyOf={familyOf}
          open={open.has(meta.name)}
          onToggle={() =>
            setOpen((current) => {
              const next = new Set(current);
              if (!next.delete(meta.name)) next.add(meta.name);
              return next;
            })
          }
          onChange={(next, undo) => change(meta.name, next, undo)}
          onRetry={(key) => requestModels(key, true)}
          onCopy={(text) => void copy(text)}
        />
      ))}

      <Dialog
        open={confirmReset}
        title={t("agentsResetAllTitle")}
        description={t("agentsResetAllBody")}
        initialFocus="cancel"
        onClose={() => setConfirmReset(false)}
        footer={
          <>
            <Button variant="ghost" data-cancel="" onClick={() => setConfirmReset(false)}>
              {t("cancel")}
            </Button>
            <Button variant="primary" onClick={resetAll}>
              {t("agentsResetAll")}
            </Button>
          </>
        }
      />
    </div>
  );
}

function SaveStatus({ state, t }: { state: SaveState; t: Translate }) {
  if (state.kind === "idle") return <span className="agents-save" />;
  if (state.kind === "error") {
    return (
      <span className="agents-save is-error" role="alert">
        <Icon name="alert-circle" size={14} />
        {t("agentsSaveFailed", { error: state.message })}
      </span>
    );
  }
  const text = { saving: t("agentsSaving"), saved: t("agentsSaved"), invalid: t("agentsUnsaved") }[state.kind];
  return (
    <span className={`agents-save is-${state.kind}`} role="status">
      {state.kind === "saved" ? <Icon name="check" size={14} /> : state.kind === "invalid" ? <Icon name="alert" size={14} /> : null}
      {text}
    </span>
  );
}

function StageCard({
  meta,
  stage,
  defaults,
  draft,
  agents,
  models,
  familyOf,
  open,
  onToggle,
  onChange,
  onRetry,
  onCopy,
}: {
  meta: AcpgwStageView;
  stage: AcpgwStageSetting;
  defaults: AcpgwStageSetting;
  draft: AgentsDraft;
  agents: readonly AcpgwAgentView[];
  models: Record<string, ModelsEntry>;
  familyOf: (item: AcpgwStageModel) => string | undefined;
  open: boolean;
  onToggle: () => void;
  onChange: (next: AcpgwStageSetting, undo?: string) => void;
  onRetry: (key: string) => void;
  onCopy: (text: string) => void;
}) {
  const { t } = useDaemon();
  const parallel = stage.strategy === "parallel";
  const duplicates = duplicateRows(stage);
  const issues = stage.models.map((item, index) =>
    rowIssue({
      item,
      agent: agents.find((agent) => agent.name === item.agent),
      base: models[modelsKey(item.agent)],
      own: item.model ? models[modelsKey(item.agent, item.model)] : models[modelsKey(item.agent)],
      duplicate: duplicates.includes(index),
    }),
  );
  const issueCount = issues.filter(Boolean).length;
  const advice = stageAdvice({ name: meta.name, stage, draft, agents, familyOf });
  const customized = !sameStage(stage, defaults);
  const command = `acpgw ${meta.name} "…"`;
  const bodyId = `agents-stage-${meta.name}`;
  const summary = stage.models.map((item) => rowLabel(item, models[modelsKey(item.agent)])).join(parallel ? "  +  " : "  →  ");

  return (
    <Card className={open ? "agents-stage is-open" : "agents-stage"}>
      <button type="button" className="agents-stage-head" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={16} />
        <span className="agents-stage-title">
          <strong>{meta.title}</strong>
          <span className="agents-stage-desc">{meta.description}</span>
        </span>
        <span className="agents-stage-badges">
          {customized ? <Chip tone="accent">{t("agentsCustomized")}</Chip> : null}
          {issueCount > 0 ? (
            <Chip tone="warn" icon={<Icon name="alert" size={12} />}>
              {t("agentsIssueCount", { count: issueCount })}
            </Chip>
          ) : null}
        </span>
        <span className="agents-stage-summary" title={summary}>
          <span className="agents-strategy-tag">{t(parallel ? "agentsParallel" : "agentsFallback")}</span>
          {summary}
        </span>
      </button>

      {open ? (
        <div className="agents-stage-body" id={bodyId}>
          <div className="agents-stage-top">
            <Segmented
              label={t("agentsFallback")}
              labelledBy="radiogroup"
              value={stage.strategy}
              options={[
                { value: "fallback", label: t("agentsFallback") },
                { value: "parallel", label: t("agentsParallel") },
              ]}
              onChange={(value) => onChange({ ...stage, strategy: value === "parallel" ? "parallel" : "fallback" })}
            />
            <span className="agents-hint">{t(parallel ? "agentsParallelHint" : "agentsFallbackHint")}</span>
            <span className="agents-command">
              <span>{t("agentsCommandLabel")}</span>
              <code>{command}</code>
              <IconButton label={t("agentsCopy")} onClick={() => onCopy(command.replace("…", ""))}>
                <Icon name="copy" size={14} />
              </IconButton>
            </span>
          </div>

          <ol className="agents-rows">
            {stage.models.map((item, index) => (
              <ModelRow
                key={`${index}-${item.agent}`}
                item={item}
                index={index}
                total={stage.models.length}
                parallel={parallel}
                agents={agents}
                base={models[modelsKey(item.agent)]}
                own={item.model ? models[modelsKey(item.agent, item.model)] : models[modelsKey(item.agent)]}
                issue={issues[index] ?? null}
                onUpdate={(patch) => onChange(updateRow(stage, index, patch))}
                onAgent={(agent) =>
                  onChange({ ...stage, models: stage.models.map((row, at) => (at === index ? { agent } : row)) })
                }
                onMove={(step) => onChange(moveRow(stage, index, step))}
                onRemove={() => onChange(removeRow(stage, index), t("agentsRemoved", { name: item.agent }))}
                onRetry={() => {
                  onRetry(modelsKey(item.agent));
                  if (item.model) onRetry(modelsKey(item.agent, item.model));
                }}
              />
            ))}
          </ol>

          <div className="agents-stage-foot">
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon name="plus" />}
              disabled={stage.models.length >= MAX_STAGE_MODELS}
              title={stage.models.length >= MAX_STAGE_MODELS ? t("agentsAddMax", { max: MAX_STAGE_MODELS }) : undefined}
              onClick={() => onChange(addRow(stage, agents))}
            >
              {t("agentsAdd")}
            </Button>
            {customized ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon name="refresh" />}
                onClick={() =>
                  onChange({ ...defaults, models: defaults.models.map((item) => ({ ...item })) }, t("agentsStageReset", { stage: meta.title }))
                }
              >
                {t("agentsResetStage")}
              </Button>
            ) : null}
          </div>

          {meta.name === "review" ? (
            <div className="agents-avoid">
              <div>
                <strong>{t("agentsAvoidAuthor")}</strong>
                <p>{t(parallel ? "agentsAvoidParallel" : "agentsAvoidFallback")}</p>
              </div>
              <Toggle
                checked={stage.avoidAuthor}
                label={t("agentsAvoidAuthor")}
                onChange={(checked) => onChange({ ...stage, avoidAuthor: checked })}
              />
            </div>
          ) : null}

          {advice.map((item) => (
            <Banner key={item.kind} tone="warn">
              {adviceText(item, t)}
            </Banner>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

function adviceText(item: StageAdvice, t: Translate): string {
  if (item.kind === "readOnly") return t("agentsAdviceReadOnly", { names: item.names.join("、") });
  if (item.kind === "selfReview") return t("agentsAdviceSelfReview");
  if (item.kind === "maySelfReview") return t("agentsAdviceMaySelf");
  return t("agentsAdviceExecParallel");
}

/**
 * 有前缀的模型按前缀排在一起，下拉框才能分组显示。没有前缀的排在最前：
 * 下拉框只在组名变化时画组标题，放在某组后面会被看成属于那一组。
 */
function groupedModels(list: readonly { value: string; name: string }[]): SelectOption[] {
  const order: (string | undefined)[] = [undefined];
  for (const option of list) {
    const group = modelGroup(option.value);
    if (!order.includes(group)) order.push(group);
  }
  return order.flatMap((group) =>
    list
      .filter((option) => modelGroup(option.value) === group)
      .map((option) => ({ value: option.value, label: option.name, ...(group ? { group } : {}) })),
  );
}

function ModelRow({
  item,
  index,
  total,
  parallel,
  agents,
  base,
  own,
  issue,
  onUpdate,
  onAgent,
  onMove,
  onRemove,
  onRetry,
}: {
  item: AcpgwStageModel;
  index: number;
  total: number;
  parallel: boolean;
  agents: readonly AcpgwAgentView[];
  base: ModelsEntry | undefined;
  own: ModelsEntry | undefined;
  issue: RowIssue | null;
  onUpdate: (patch: Partial<AcpgwStageModel>) => void;
  onAgent: (agent: string) => void;
  onMove: (step: -1 | 1) => void;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const { t } = useDaemon();
  const agent = agents.find((option) => option.name === item.agent);
  const baseReady = base && !base.loading && base.ok ? base : undefined;
  const ownReady = own && !own.loading && own.ok ? own : undefined;
  const loading = Boolean(base?.loading);

  const agentOptions: SelectOption[] = [
    ...(agent ? [] : [{ value: item.agent, label: t("agentsNotInstalled", { name: item.agent }) }]),
    ...agents.map((option) => ({
      value: option.name,
      label: option.installed ? option.name : t("agentsNotInstalled", { name: option.name }),
      disabled: !option.installed && option.name !== item.agent,
    })),
  ];

  const currentModel = optionName(baseReady?.models, baseReady?.model);
  const modelOptions: SelectOption[] = [
    {
      value: "",
      label: loading ? t("agentsLoadingModels") : currentModel ? t("agentsDefaultIs", { name: currentModel }) : t("agentsDefaultModel"),
    },
    // 已选的模型不在列表里时单独放在最前，并注明，不能悄悄换掉。
    ...(item.model && baseReady && !baseReady.models?.some((option) => option.value === item.model)
      ? [{ value: item.model, label: t("agentsNotInList", { name: item.model }) }]
      : []),
    ...groupedModels(baseReady ? (baseReady.models ?? []) : keepValue([], item.model)),
  ];

  const efforts = (ownReady?.efforts ?? []).filter((option) => option.value !== "default");
  const currentEffort = ownReady?.effort && ownReady.effort !== "default" ? optionName(ownReady.efforts, ownReady.effort) : undefined;
  const effortOptions: SelectOption[] = [
    { value: "", label: currentEffort ? t("agentsDefaultIs", { name: currentEffort }) : t("agentsDefaultEffort") },
    ...keepValue(efforts, item.effort).map((option) => ({ value: option.value, label: option.name })),
  ];
  const canEffort = agent?.effort !== false;

  const rank = parallel ? t("agentsRankParallel") : index === 0 ? t("agentsRankFirst") : t("agentsRankBackup", { n: index });

  return (
    <li className={issue ? "agents-row has-issue" : "agents-row"}>
      <span className={index === 0 && !parallel ? "agents-rank is-first" : "agents-rank"}>{rank}</span>
      <span className="agents-cell agents-cell-agent">
        <Select label={t("agentsAgent")} value={item.agent} options={agentOptions} onChange={onAgent} />
      </span>
      <span className="agents-cell agents-cell-model" title={optionName(baseReady?.models, item.model) ?? currentModel}>
        <Select
          label={t("agentsModel")}
          value={item.model ?? ""}
          options={modelOptions}
          searchable
          disabled={!item.model && !baseReady?.models?.length}
          onChange={(model) => onUpdate({ model })}
        />
      </span>
      <span className="agents-cell agents-cell-effort">
        {canEffort ? (
          <Select
            label={t("agentsEffort")}
            value={item.effort ?? ""}
            options={effortOptions}
            disabled={!item.effort && efforts.length === 0}
            onChange={(effort) => onUpdate({ effort })}
          />
        ) : (
          <span className="agents-no-effort">{t("agentsNoEffort")}</span>
        )}
      </span>
      <span className="agents-tools">
        {!parallel ? (
          <>
            <IconButton label={t("agentsMoveUp")} disabled={index === 0} onClick={() => onMove(-1)}>
              <Icon name="arrow-up" size={15} />
            </IconButton>
            <IconButton label={t("agentsMoveDown")} disabled={index === total - 1} onClick={() => onMove(1)}>
              <Icon name="arrow-down" size={15} />
            </IconButton>
          </>
        ) : null}
        <IconButton label={total === 1 ? t("agentsKeepOne") : t("agentsRemove")} disabled={total === 1} onClick={onRemove}>
          <Icon name="x" size={15} />
        </IconButton>
      </span>
      {issue ? (
        <p className="agents-issue">
          <Icon name="alert" size={13} />
          <span>{issueText(issue, item, t)}</span>
          {issue.kind === "model" ? (
            <Button size="sm" variant="ghost" onClick={() => onUpdate({ model: "", effort: "" })}>
              {t("agentsFixModel")}
            </Button>
          ) : null}
          {issue.kind === "effort" ? (
            <Button size="sm" variant="ghost" onClick={() => onUpdate({ effort: "" })}>
              {t("agentsFixEffort")}
            </Button>
          ) : null}
          {issue.kind === "login" || issue.kind === "read" || issue.kind === "model" ? (
            <Button size="sm" variant="ghost" onClick={onRetry}>
              {t("agentsRetry")}
            </Button>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}

function issueText(issue: RowIssue, item: AcpgwStageModel, t: Translate): string {
  switch (issue.kind) {
    case "missing":
      return t("agentsIssueMissing", { name: item.agent });
    case "login":
      return t("agentsIssueLogin", { name: item.agent });
    case "read":
      return t("agentsIssueRead", { name: item.agent, detail: issue.detail });
    case "model":
      return t("agentsIssueModel", { name: item.agent, detail: issue.detail });
    case "effort":
      return t("agentsIssueEffort", { effort: issue.effort });
    case "duplicate":
      return t("agentsIssueDuplicate");
  }
}
