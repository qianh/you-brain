import { useEffect, useRef, useState } from "react";
import type {
  MemoryView, Mission, MissionChoice, MissionAction, MissionOptions, MissionProposal, MissionRole, MissionStart, MissionSummary,
} from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import { MarkdownView } from "../components/ui.js";
import { Board, Budget, Checks, Goal, GoalProgress, Proof, SkillDraft, SkillPicker, Team, Usage } from "./mission-controls.js";
import { Tools, ToolLog, ToolApproval, PhoneAccess } from "./mission-tools.js";
import { BrandMark, Icon } from "../components/icons.js";
import { SettingTitle, Signal, TaskProgress } from "./agent-design.js";
import { ModelSheet, available, lastModel, modelName, rememberModel } from "./mission-models.js";
import "./missions.css";

type Translate = (zh: string, en: string) => string;
function useText(): Translate {
  const { language } = useDaemon();
  return (zh, en) => language === "en" ? en : zh;
}
function roleName(role: MissionRole, t: Translate) {
  return { planner: t("规划", "Planner"), generator: t("执行", "Builder"), evaluator: t("验收", "Reviewer"), researcher: t("调查", "Researcher") }[role];
}
function state(m: MissionSummary, t: Translate) {
  if (m.needsInput) return t("等你处理", "Needs you");
  return {
    running: roleName(m.phase, t), scheduled: t("等待下轮", "Scheduled"), passed: m.applied ? t("已应用", "Applied") : t("已通过", "Passed"),
    paused: t("已暂停", "Paused"), failed: t("需处理", "Needs you"), cancelled: t("已终止", "Stopped"),
  }[m.status];
}
const empty: MissionStart = { brief: "", requirements: [], projectId: null, models: {}, maxAttempts: 5, reviewPlan: false, remote: false };
export default function Missions({ target, onBack, onClose, reloadVersion = 0 }: {
  target: { id: string } | null;
  onBack?: () => void;
  onClose?: () => void;
  reloadVersion?: number;
}) {
  const { client } = useDaemon();
  const active = usePageActive();
  const t = useText();
  const [options, configure] = useState<MissionOptions>();
  const [devices, discover] = useState<Array<{ id: string; name: string }>>([]);
  const [device, connect] = useState("");
  const [items, list] = useState<MissionSummary[]>([]);
  const [id, select] = useState(target?.id ?? "");
  const [run, update] = useState<Mission>();
  const [draft, change] = useState(empty);
  const [choosing, choose] = useState(false);
  const [preferred, prefer] = useState(lastModel);
  const [nextChoice, setNextChoice] = useState<MissionChoice>();
  const [expanded, expand] = useState(false);
  const providers = options?.providers ?? [];
  const deviceDefault = providers.find(p => p.id === "device-" + options?.provider);
  const selected = id ? nextChoice ?? run?.request.choice ?? (run && deviceDefault?.provider === run.provider
    ? { profile: deviceDefault.id, model: run.model } : undefined)
    : preferred ?? (deviceDefault && { profile: deviceDefault.id, model: options?.model ?? "" });
  const selectedProfile = providers.find(p => p.id === selected?.profile);
  const ready = selected ? available(providers, selected) : !!options?.ready;
  const label = modelName(selectedProfile, selected?.model, (id ? run?.model || run?.provider : options?.model || options?.provider) || t("选择模型", "Select model"));
  const canChoose = !device && (!id || !!run && !run.invitedBy && run.status !== "cancelled");
  const [suggestion, suggest] = useState("");
  const [optimizing, optimize] = useState(false);
  async function editPrompt() {
    if (!draft.brief.trim() || busy || optimizing) return;
    optimize(true);
    report("");
    try {
      const response = await client.missionModels({ action: "optimize", text: draft.brief, choice: selected });
      suggest(response.suggestion ?? "");
    } catch (e) { report(e instanceof Error ? e.message : String(e)); }
    finally { optimize(false); }
  }
  const [requirements, setRequirements] = useState("");
  const [error, report] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, pending] = useState(false);
  const [tick, refresh] = useState(0);
  const [handled, markHandled] = useState(target);
  useEffect(() => {
    if (!target || target === handled || busy) return;
    markHandled(target);
    connect("");
    open(target.id);
  }, [target, handled, busy]);
  useEffect(() => {
    if (!active) return;
    prefer(lastModel());
    let dead = false;
    void client.missionOptions().then(o => { if (!dead) configure(o); }).catch(e => { if (!dead) report(String(e)); });
    void client.dispatchDevices?.().then(r => {
      if (!dead && client.dispatchSend) discover(r.devices.filter(d => d.online && !d.self && d.enrolled && d.dispatch?.enabled));
    }).catch(() => {});
    return () => { dead = true; };
  }, [active, client, tick, reloadVersion]);

  useEffect(() => {
    if (!active || busy) return;
    let dead = false;
    let timer: number;
    async function poll() {
      let delay = device ? 8000 : 5000;
      try {
        if (document.hidden) return;
        let rows: MissionSummary[];
        let current: Mission | undefined;
        if (device) {
          if (!client.dispatchSend) throw Error("Dispatch unavailable");
          const response = await client.dispatchSend({ to: device, kind: "missions.list", args: {} });
          if (!response.ok) throw Error(response.error);
          if (!Array.isArray(response.result)) throw Error("Invalid mission list");
          rows = response.result;
        } else {
          const [result, detail] = await Promise.all([client.missions(), id ? client.mission(id) : undefined]);
          rows = result.items;
          current = detail;
          if (current?.status === "running" || current?.status === "scheduled") delay = 1800;
        }
        if (!dead) { list(rows); update(current); setLoadError(""); }
      } catch (e) {
        if (!dead) setLoadError(String(e));
      } finally { if (!dead) timer = window.setTimeout(poll, delay); }
    }
    void poll();
    return () => { dead = true; clearTimeout(timer); };
  }, [active, client, device, id, busy, tick, reloadVersion]);

  // Only the visible detail acknowledges delivery. A list, hidden tab, or a remote task never counts.
  const seenVersion = !device && active && run && run.id === id &&
    (run.needsInput || run.status === "failed" || run.status === "passed") ? run.version : null;
  useEffect(() => {
    if (seenVersion === null) return;
    const seen = () => {
      if (!document.hidden && document.hasFocus()) void client.missionSeen(id, seenVersion).catch(() => {});
    };
    const frame = requestAnimationFrame(seen);
    window.addEventListener("focus", seen);
    document.addEventListener("visibilitychange", seen);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("focus", seen);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [client, id, seenVersion]);

  function open(next: string, value?: Mission) {
    choose(false);
    setNextChoice(undefined);
    select(next);
    update(value);
    report("");
    setLoadError("");
  }
  async function submit(task?: MissionSummary, action?: MissionAction["action"], note?: string, models?: MissionStart["models"], skill?: MissionAction["skill"], toolId?: string, memberId?: string, choice?: MissionChoice) {
    if (busy) return;
    pending(true);
    report("");
    try {
      if (task && action) {
        const command = { action, ...(choice ? { choice } : {}), ...(memberId ? { memberId } : {}), ...(toolId ? { toolId } : {}), ...(skill ? { skill } : {}), ...(models ? { models } : {}), version: task.version, ...(note ? { note } : {}) };
        if (device) {
          if (!client.dispatchSend) throw Error("Dispatch unavailable");
          const result = await client.dispatchSend({ to: device, kind: "missions.control", args: { id: task.id, ...command } });
          if (!result.ok) throw Error(result.error);
        } else {
          const response = await client.missionAction(task.id, command);
          if (response.id === task.id) update(response);
          else open(response.id, response);
          if (["saveSkill", "disableSkill", "updateSkill", "restoreSkill"].includes(action)) refresh(v => v + 1);
        }
      } else {
        const lines = requirements.split("\n").map(v => v.trim()).filter(Boolean);
        if (lines.length > 12 || lines.some(v => v.length > 500)) throw Error(t("最多 12 条要求，每条最多 500 字", "Use up to 12 requirements of 500 characters each"));
        const result = await client.startMission({ ...draft, ...(selected ? { choice: selected } : {}), ...(draft.web ? { web: { ...draft.web, origins: draft.web.origins.map(v => v.trim()).filter(Boolean) } } : {}), requirements: lines });
        suggest("");
        change(empty);
        expand(false);
        setRequirements("");
        open(result.id, result);
      }
    } catch (e) { report(String(e)); } finally { pending(false); }
  }

  const [query, search] = useState("");
  const [sidebar, toggleSidebar] = useState(true);
  const brief = useRef<HTMLTextAreaElement>(null);
  const problem = error || loadError;
  const term = query.trim().toLowerCase();
  const matches = items.filter(item => [item.title, item.project].join(" ").toLowerCase().includes(term));
  const checks = requirements.split("\n").filter(line => line.trim()).length;
  function focusBrief() {
    brief.current?.focus({ preventScroll: true });
    brief.current?.scrollIntoView({ block: "center" });
  }
  const project = options?.projects.find(p => p.id === draft.projectId);
  const missingProject = !!draft.projectId && !project;
  return <section className="missions" data-sidebar={sidebar && !device} role={onClose ? "dialog" : "region"} aria-label={t("自主任务", "Autonomous tasks")}>
    <header className="ms-header">
      <div className="ms-wordmark"><BrandMark size={25}/><span>U-Brain</span>
        {!device && <button className="ms-collapse" aria-expanded={sidebar} aria-label={t("切换任务列表", "Toggle task list")}
          title={t("切换任务列表", "Toggle task list")} onClick={() => toggleSidebar(!sidebar)}><Icon name="panel-left" size={17}/></button>}
      </div>
      {onBack && <><button onClick={onBack}><Icon name="chevron-left"/>{t("会话", "Chats")}</button>
        <span className="ms-slash">/</span></>}<b>{t("自主任务", "Autonomous tasks")}</b>
      {id && canChoose && <button className="ms-model" type="button" disabled={busy} onClick={() => choose(true)}
        aria-label={t("切换模型", "Switch model")} title={label}><span>{label}</span><Icon name="chevron-down" size={14}/></button>}
      <label className="ms-pick"><Icon name="laptop"/>
        <select aria-label={t("设备", "Device")} disabled={busy} value={device}
          onChange={e => { connect(e.target.value); list([]); open(""); }}>
          <option value="">{t("本机", "Local")}</option>
          {devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          {device && !devices.some(d => d.id === device) && <option value={device}>{t("离线", "Offline")}</option>}
        </select><Icon name="chevron-down" size={13}/>
      </label>
      <button disabled={busy} title={t("刷新", "Refresh")} aria-label={t("刷新", "Refresh")}
        onClick={() => { report(""); refresh(tick + 1); }}><Icon name="refresh"/></button>
      {onClose && <button onClick={onClose} aria-label={t("关闭", "Close")}><Icon name="x" size={18}/></button>}
    </header>
    {problem && <div role="alert">{problem}</div>}
    <div className="ms-body">
      {!device && <aside>
        <button className="ms-new" disabled={busy} onClick={() => { open(""); requestAnimationFrame(focusBrief); }}>
          <Icon name="pencil"/>{draft.brief.trim() && id ? t("继续草稿", "Continue draft") : t("新任务", "New task")}
        </button>
        <select aria-label={t("最近任务", "Recent tasks")} disabled={busy} value={id} onChange={e => open(e.target.value)}>
          <option value="">{t("最近任务", "Recent tasks")}</option>
          {items.map(m => <option value={m.id} key={m.id}>{state(m, t)} · {m.title}</option>)}
        </select>
        <div>
          {(items.length > 0 || query) && <label className="ub-search"><Icon name="search" size={15}/>
            <input type="search" placeholder={t("搜索任务或项目", "Search tasks or projects")} value={query}
              aria-label={t("搜索任务或项目", "Search tasks or projects")} onChange={e => search(e.target.value)}/>
          </label>}
          {([true, false] as const).map(attention => {
            const rows = matches.filter(m => !!(m.needsInput || m.status === "failed") === attention);
            return rows.length > 0 && <section key={String(attention)}>
              <h4>{attention ? t("等你处理", "Needs you") : t("最近任务", "Recent tasks")}<span>{rows.length}</span></h4>
              {rows.map(m => <button className="ms-task" key={m.id} aria-pressed={m.id === id} disabled={busy}
                onClick={() => { if (id !== m.id) open(m.id); }}>
                <i className="ub-state" data-kind={m.status}/>
                <span><b>{m.title}</b><small>{state(m, t)} {m.total > 0 && " " + m.current + "/" + m.total} · {m.project || t("独立任务", "Standalone")}</small></span>
              </button>)}
            </section>;
          })}
          {!matches.length && <p className="ms-empty">{query ? t("没有匹配的任务", "No matching tasks") :
            t("创建任务后，在这里查看进展与交付。", "Your tasks and deliverables will appear here.")}</p>}
        </div>
      </aside>}
      <main key={device || id}><div className="ms-page">
        {device ? <>
          <h2>{t("远程任务", "Remote tasks")}</h2>
          <p>{t("任务在原设备执行。仅显示已授权的进度，审批、回答问题和应用文件请回到原设备。", "Tasks run on the host. Answer questions, review and apply files there.")}</p>
          {!items.length && <small>{t("暂无可见任务", "No shared tasks")}</small>}
          {items.map(m => <div key={m.id} className="ms-row ms-card">
            <div><b>{m.title}</b><p>{state(m, t)} · {m.current}/{m.total} · {m.project}</p></div>
            {(m.status === "running" || m.status === "scheduled") && <button disabled={busy} onClick={() => void submit(m, "pause")}>{t("暂停", "Pause")}</button>}
            {m.needsInput && <small>{t("请在原设备确认", "Needs approval on host")}</small>}
            {m.status === "paused" && !m.needsInput && <button disabled={busy} onClick={() => void submit(m, "resume")}>{t("继续", "Resume")}</button>}
          </div>)}
        </> : id ? run && run.id === id
          ? <Run key={id} run={run} busy={busy} act={(action, note, models, skill, toolId, memberId) => void submit(run, action, note, models, skill, toolId, memberId, action === "followup" ? nextChoice : undefined)} /> : "…"
          : <form className="ms-draft" data-expanded={expanded} onSubmit={e => {
            e.preventDefault();
            if (!optimizing && ready && !missingProject && draft.brief.trim()) void submit();
          }} onKeyDown={e => {
            if (e.key === "Enter" && e.target instanceof HTMLInputElement && !e.nativeEvent.isComposing) e.preventDefault();
          }}>
            <div className="ms-intro">
              <div><h2>{t("今天想完成什么？", "What should we work on?")}</h2>
                <p>{t("说说你的目标，或选择一个工作区开始。", "Describe a goal. I’ll plan, execute and check the result.")}</p></div>
              <Signal/>
            </div>
            <fieldset disabled={busy || optimizing}>
              <div className="ms-composer">
                <textarea ref={brief} aria-label={t("任务目标", "Goal")} required maxLength={12000} rows={3}
                  placeholder={t("给 U-Brain 发消息…", "Message U-Brain…")}
                  value={draft.brief} onChange={e => { suggest(""); change({ ...draft, brief: e.target.value }); }}
                  onKeyDown={e => {
                    if (!e.shiftKey && !e.altKey && e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}/>
                <div className="ms-toolbar">
                  <button type="button" className="ms-model" disabled={busy} onClick={() => choose(true)}
                    title={label} aria-label={t("选择模型", "Select model")}><Icon name="sparkles" size={15}/>
                    <span>{label}</span><Icon name="chevron-down" size={14}/></button>
                  <label className="ms-pick"><Icon name="folder"/>
                    <select aria-label={t("工作区", "Workspace")} value={draft.projectId ?? ""}
                      onChange={e => change({ ...draft, projectId: e.target.value || null, skillIds: [], learning: undefined })}>
                      <option value="">{t("独立任务", "Standalone")}</option>
                      {missingProject && <option value={draft.projectId!}>{t("请重选项目", "Reselect a project")}</option>}
                      {options?.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
                    </select><Icon name="chevron-down" size={13}/>
                  </label>
                  <label className="ms-check ms-plan" title={t("生成计划后等我确认", "Wait for my approval after planning")}>
                    <input type="checkbox" role="switch" aria-label={t("生成计划后等我确认", "Wait for my approval after planning")}
                      checked={draft.reviewPlan} onChange={e => change({ ...draft, reviewPlan: e.target.checked })}/>
                    {t("先确认计划", "Review plan")}
                  </label>
                  <button type="button" className="ms-config" aria-expanded={expanded} aria-controls="ms-advanced" onClick={() => expand(!expanded)}
                    title={t("工具、技能和授权", "Tools, skills and permissions")}><Icon name="sliders" size={15}/>{t("工具", "Tools")}</button>
                  {!!draft.brief.trim() && !suggestion && <button type="button" className="ms-config" onClick={() => void editPrompt()}
                    title={t("用工具模型优化提示词，预览后再采用", "Preview an improved prompt from the tool model")}>
                    {optimizing ? t("优化中…", "Editing…") : t("优化提示词", "Improve prompt")}</button>}
                  <button type="submit" className="ms-primary ms-send" aria-label={t("开始任务", "Start task")} title={t("发送 ↵ · Shift + Enter 换行", "Send ↵ · Shift + Enter for a new line")}
                    disabled={!draft.brief.trim() || !ready || missingProject}>
                    <Icon name="arrow-up" size={19}/></button>
                </div>
              </div>
              {suggestion && <section className="ms-card">
                <strong>{t("提示词建议", "Suggested prompt")}</strong><p className="ms-plain">{suggestion}</p>
                <div className="ms-row">
                  <button type="button" className="ms-primary" onClick={() => { change({ ...draft, brief: suggestion }); suggest(""); focusBrief(); }}>{t("采用", "Use suggestion")}</button>
                  <button type="button" onClick={() => suggest("")}>{t("保留原文", "Keep original")}</button>
                </div>
              </section>}
              {options && !ready && <p role="alert">{t("请选择可用的模型", "Choose an available model")} <button type="button" onClick={() => choose(true)}>{t("选择模型", "Select model")}</button></p>}
              <p className="ms-context">{draft.projectId ? t("项目文本可能发送给模型。变更先暂存，确认后写入。", "Project text may be sent to your model. Changes are staged until confirmed.")
                : options?.projectError ? t("无法连接 T3，仍可创建独立任务。", "T3 unavailable. Standalone tasks still work.") :
                t("独立任务不读取项目文件。离开此页后，任务会在后台继续执行。", "No project files are read. Work continues in the background when you leave this page.")}</p>
              <AccessSummary draft={draft}/>
              <div id="ms-advanced" hidden={!expanded}>
              <div className="ms-addons">
                <Recall brief={draft.brief} insert={brief => { suggest(""); change({ ...draft, brief }); }}/>
                <details className="ms-requirements"><summary><Icon name="check-square" size={15}/>{t("验收标准", "Acceptance criteria")}{checks > 0 && " · " + checks}</summary>
                  <textarea aria-label={t("验收标准", "Acceptance criteria")} rows={2}
                    placeholder={t("每行一条，必须逐条满分通过。", "One per line. Each must score 100.")}
                    value={requirements} onChange={e => setRequirements(e.target.value)}/>
                </details>
              </div>
              <div className="ms-settings-title">{t("任务设置", "Task settings")}<span>{label}</span></div>
              <div className="ms-options">
              <SkillPicker draft={draft} change={change} options={options}/>
              <Goal draft={draft} change={change}/>
              <Team draft={draft} change={change} devices={devices}/>
              <PhoneAccess options={options} draft={draft} change={change} reload={() => refresh(v => v + 1)}/>
              <Tools draft={draft} change={change} options={options} reload={() => refresh(v => v + 1)}/>
              <Checks draft={draft} change={change} options={options}/>
              <details><SettingTitle icon="sliders" active={!!draft.accessLibrary || !!draft.maxCalls || draft.maxAttempts !== 5}>
                {t("预算与重试", "Budget & retries")}</SettingTitle>
                <Budget draft={draft} change={change} models={selectedProfile?.models.filter(m => m && m !== selected?.model && !selectedProfile.hidden.includes(m)) ?? []}/>
                <label>{t("每阶段尝试上限", "Attempts per stage")}
                  <input type="number" min={1} max={20} required value={draft.maxAttempts || ""}
                    onChange={e => change({ ...draft, maxAttempts: Number(e.target.value) })}/></label>
              </details>
              <details><SettingTitle icon="monitor" active={draft.remote} info={draft.remote ? t("已开启", "On") : ""}>{t("跨设备查看", "Device access")}</SettingTitle>
                <label className="ms-check"><input type="checkbox" checked={draft.remote} onChange={e => change({ ...draft, remote: e.target.checked })}/>
                  {t("允许已授权设备查看标题、项目名和进度，暂停及继续", "Let authorized devices see the title, project and progress, pause and resume")}</label>
              </details>
              </div>
              <button type="button" className="ms-return" onClick={focusBrief}><Icon name="arrow-up" size={14}/>{t("返回任务目标", "Back to goal")}</button>
              </div>
            </fieldset>
          </form>}
      </div></main>
    </div>
    {choosing && active && canChoose && <ModelSheet choice={selected} close={() => choose(false)} task={!!id}
      update={next => configure(old => old && { ...old, providers: next })}
      change={value => {
        choose(false);
        if (id && run?.status === "passed") setNextChoice(value);
        else if (id && run) void submit(run, "switchModel", undefined, undefined, undefined, undefined, undefined, value);
        else { prefer(value); rememberModel(value); change({ ...draft, fallback: undefined }); }
      }}/>}
  </section>;
}

export function AccessSummary({ draft }: { draft: MissionStart }) {
  const t = useText();
  const automatic = [
    draft.shell === "auto" && "Shell",
    draft.web?.mode === "auto" && t("网页", "Browser"),
    draft.mcp?.some(g => g.mode === "auto") && "MCP",
    draft.verification?.mode === "auto" && t("验证", "Checks"),
  ].filter(Boolean);
  const access = [
    draft.accessLibrary && t("检索记忆与会话", "Memory and chat search"),
    draft.mobile && t("手机可审批和写入", "Phone approval and apply"),
    draft.remote && t("跨设备查看", "Remote access"),
    !!draft.peers?.length && t("跨设备协作", "Remote team"),
    draft.learning?.mode === "auto" && t("自动保存技能", "Auto-save skill"),
  ].filter(Boolean);
  if (!automatic.length && !access.length) return null;
  return <div className="ms-access">
    <Icon name="shield" size={15}/>
    <div>{!!automatic.length && <div>{t("本任务无需逐次确认", "No further approval for")} · {automatic.join(" / ")}</div>}
      {access.join(" · ")}</div>
  </div>;
}

function Recall({ brief, insert }: { brief: string; insert: (brief: string) => void }) {
  const { client } = useDaemon();
  const t = useText();
  const [open, show] = useState(false);
  const [query, search] = useState("");
  const [rows, setRows] = useState<MemoryView[]>();
  const [error, report] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    const timer = setTimeout(() => {
      void client.memoryItems("lessons", query, 0).then(result => {
        if (!live) return;
        setRows(result.items.filter(item => item.kind === "lesson" && item.status === "active" && !item.disputedWith?.length && item.sensitivity !== "sensitive").slice(0, 8));
        report("");
      }).catch(e => { if (live) report(String(e)); });
    }, 200);
    return () => { clearTimeout(timer); live = false; };
  }, [open, client, query]);
  if (!open) return <button type="button" className="ms-recall" onClick={() => show(true)}>
    <Icon name="bookmark" size={15}/>{t("引用经验", "Add lesson")}</button>;
  return <div className="ms-card">
    <div className="ms-row"><input type="search" value={query} placeholder={t("按内容或话题搜索经验", "Search lessons by text or topic")}
      onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
      onChange={e => search(e.target.value)}/><button type="button" onClick={() => show(false)}>{t("收起", "Close")}</button></div>
    <small>{t("选中的经验会加入任务目标，可在发送前修改。", "Selected lessons are added to your editable goal.")}</small>
    {error ? <p role="alert">{error}</p> : rows?.length === 0 ? <p>{t("暂无匹配经验", "No matching lessons")}</p> : rows?.map(item => {
      const next = [brief.trimEnd(), t("参考经验", "Lesson") + " · " + item.text].filter(Boolean).join("\n");
      return <button type="button" className="ms-memory" key={item.memoryId} disabled={next.length > 12000}
        onClick={() => { insert(next); show(false); }}>{item.text}</button>;
    })}
  </div>;
}

function Run({ run, busy, act }: { run: Mission; busy: boolean; act: (action: MissionAction["action"], note?: string, models?: MissionStart["models"], skill?: MissionAction["skill"], toolId?: string, memberId?: string) => void }) {
  const t = useText();
  const [note, write] = useState("");

  const [confirm, ask] = useState<"apply" | "cancel" | null>(null);
  const [toolStop, confirmToolStop] = useState<number>();
  const done = run.status === "passed";
  const waiting = run.status === "paused" || run.status === "failed";
  const exhausted = !!run.request.goal && (run.rounds.length >= run.request.goal.maxRounds || Date.now() >= (run.expiresAt ?? 0));
  const answer = done ? run.sprints.at(-1)?.attempts.at(-1)?.answer : undefined;
  useEffect(() => { ask(null); confirmToolStop(undefined); }, [run.version]);
  useEffect(() => { write(""); }, [run.notes.length]);
  const currentBrief = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (run.history?.length) currentBrief.current?.scrollIntoView({ block: "start" });
  }, [run.id]);
  const follow = done && !run.invitedBy;
  const send = () => { if (!busy && note.trim()) act(follow ? "followup" : "steer", note.trim()); };
  return <>
    {run.history?.map((turn, i) => <div className="ms-history" key={i}>
      <div className="ms-request">{turn.user}</div><MarkdownView source={turn.answer}/>
    </div>)}
    <div className="ms-request" ref={currentBrief}>{run.request.brief}</div>
    {run.notes.map((text, i) => <div className="ms-request" key={i}>{text}</div>)}
    <div className="ms-run" data-state={run.status}>
      <div className="ms-row">
        <em data-kind={run.status}><i className="ub-state" data-kind={run.status}/>{state(run, t)}
          {run.total > 0 && " · " + run.current + "/" + run.total}</em>
        <small>{run.project || t("独立任务", "Standalone")} · {run.model || run.provider} · {run.calls} {t("次调用", "calls")}</small>
      </div>
      {run.total > 0 && <h2>{run.title}</h2>}
      <TaskProgress current={run.current} total={run.total} label={t("已完成阶段", "Stages completed")}/>
      <div role="status" className="ms-plain">{run.message || run.events.at(-1)?.message || t("正在读取进度…", "Checking progress…")}</div>
    </div>
    {run.waiting === "plan" && <Stages run={run}/>}
    {run.waiting === "invitation" && <div className="ms-card">
      <b>{t("请求设备", "From")} · {run.invitedBy}</b><p className="ms-plain">{run.request.brief}</p>
      <button disabled={busy} className="ms-primary" onClick={() => act("approve")}>{t("批准并返回最终答复", "Allow and share answer")}</button>
      <button disabled={busy} onClick={() => act("deny")}>{t("拒绝", "Deny")}</button>
    </div>}
    <ToolApproval run={run} busy={busy} decide={action => action === "cancel" ? confirmToolStop(run.version) : act(action)}/>
    {toolStop === run.version && <div className="ms-row">
      <span>{t("终止后不可继续，已有产物会保留。", "Stopping is permanent. Existing files are kept.")}</span>
      <button disabled={busy} onClick={() => confirmToolStop(undefined)}>{t("返回", "Back")}</button>
      <button className="ms-danger" disabled={busy} onClick={() => act("cancel")}>{t("确认终止", "Confirm stop")}</button>
    </div>}
    {run.waiting === "verification" && <section className="ms-card ms-permission">
      <div className="ms-authorize"><Icon name="shield" size={19}/><b>{t("本轮执行检查", "Review checks")}</b></div>
      <p>{t("仅在隔离环境验证本轮暂存文件。", "Checks run on staged files in isolation.")}</p>
      {run.request.verification?.commands.map((c, i) =>
        <pre key={i}>{c.kind} {c.path}</pre>)}
      {run.request.verification?.browser && <div>
        <b>{t("浏览器验收", "Browser check")} · {run.request.verification.browser.path}</b>
        {run.request.verification.browser.steps.map((step, i) => <pre key={i}>{step.action} {step.selector} {step.value}</pre>)}
      </div>}
      <div className="ms-row"><button className="ms-primary" disabled={busy || exhausted} onClick={() => act("approve")}>{t("批准本轮验证", "Allow once")}</button>
        <button disabled={busy} onClick={() => act("deny")}>{t("拒绝并停止", "Deny and stop")}</button></div>
    </section>}
    {waiting && run.waiting !== "operation" && run.waiting !== "invitation" && run.waiting !== "verification" && <textarea rows={2} value={note} maxLength={3000} disabled={busy} onChange={e => write(e.target.value)}
      placeholder={run.waiting === "question" ? t("回答后继续", "Answer to continue") : t("补充说明（可选）", "Optional instructions")}/>}
    {run.status === "running" && run.skill
      ? <button disabled={busy} onClick={() => act("pause")}>{t("停止学习，保留交付成果", "Stop learning and keep results")}</button>
      : !done && run.waiting !== "operation" && run.waiting !== "invitation" && run.waiting !== "verification" && run.status !== "cancelled" && <div className="ms-row">
      {confirm !== "cancel" ? <>
        {waiting ? <button className="ms-primary" disabled={busy || exhausted || (run.waiting === "question" && !note.trim()) || run.calls >= (run.request.maxCalls ?? 600)}
          onClick={() => act("resume", note.trim())}>{run.status === "failed" ? t("重试", "Retry") : run.waiting === "plan" ? t("确认计划并执行", "Approve and run") : t("继续执行", "Resume")}</button>
          : <button disabled={busy} onClick={() => act("pause")}>{t("暂停", "Pause")}</button>}
        <button className="ms-danger" disabled={busy} onClick={() => ask("cancel")}>{t("终止", "Stop")}</button>
      </> : <><span>{t("终止后不可继续，已有产物会保留。", "Stopping is permanent. Existing outputs are kept.")}</span>
        <button disabled={busy} onClick={() => ask(null)}>{t("返回", "Back")}</button>
        <button className="ms-danger" disabled={busy} onClick={() => act("cancel")}>{t("确认终止", "Confirm stop")}</button></>}
    </div>}
    {answer && <section className="ms-delivery"><h3><Icon name="check-circle" size={18}/>{t("交付结果", "Result")}</h3><MarkdownView source={answer}/></section>}
    {run.files.length > 0 && <section>
      <h3>{run.applied ? t("已应用文件", "Applied files") : t("暂存文件", "Staged files")} · {run.files.length}</h3>
      <Files files={run.files}/>
      {done && run.project && !run.applied && <div className="ms-row">
        {confirm === "apply" ? <>
          <span>{t("写入项目", "Write to")} {run.project} · {run.files.length} {t("个文件", "files")}</span>
          <button disabled={busy} onClick={() => ask(null)}>{t("返回", "Back")}</button>
          <button className="ms-primary" disabled={busy} onClick={() => act("apply")}>{t("确认写入", "Confirm write")}</button>
        </> : <><small>{run.request.verification ? t("已执行指定检查，请核对后写入。", "Review checks before applying.") : t("仅做文件基础校验。请先检查内容。", "Basic file checks only. Review the content first.")}</small>
          <button className="ms-primary" disabled={busy} onClick={() => ask("apply")}>{t("应用到项目", "Apply to project")}</button></>}
      </div>}
    </section>}
    {(follow || (run.status === "running" && (!run.total || run.current < run.total))) && <div className="ms-follow">
      <textarea rows={1} maxLength={3000} disabled={busy} value={note} onChange={e => write(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing && !e.repeat) {
            e.preventDefault(); send();
          }
        }}
        placeholder={follow ? t("继续追问…", "Ask a follow-up…") : t("补充要求，下一步生效…", "Add instructions for the next step…")}/>
      <button className="ms-primary" aria-label={t("发送", "Send")} disabled={busy || !note.trim()} onClick={send}><Icon name="arrow-up" size={18}/></button>
    </div>}
    <GoalProgress run={run} busy={busy} finish={() => act("finishTodo")}/>
    <Board run={run} busy={busy} send={(memberId, text, model) => act(
      text || model ? "messageMember" : "stopMember", text, model ? { generator: model } : undefined, undefined, undefined, memberId,
    )}/>
    <ToolLog run={run} busy={busy} stop={toolId => act("stopTool", undefined, undefined, undefined, toolId)}/>
    <Proof items={run.evidence ?? []}/>
    {run.waiting !== "plan" && <Stages run={run}/>}
    {done && run.skill && <SkillDraft key={run.skill.revision} skill={run.skill} busy={busy}
      run={run} restore={() => act("restoreSkill")} upgrade={skill => act("updateSkill", undefined, undefined, skill)}
      save={skill => act("saveSkill", undefined, undefined, skill)} disable={() => act("disableSkill")}/>}
    {done && run.lesson.trim() && <Lesson text={run.lesson}/>}
    <details className="ms-activity" open={run.status === "running"}><summary>{t("执行记录", "Activity")} · {run.events.length}</summary>
      {run.events.map((ev, i) => <div className="ms-event" key={ev.at + i}>
        <small>{new Date(ev.at).toLocaleTimeString()} · {roleName(ev.role, t)}</small>
        <div>{ev.message}</div>
      </div>).reverse()}
    </details>
    <details><summary>{t("任务详情", "Task details")}</summary>
    <Usage run={run}/>
    {!run.invitedBy && <details>
      <summary>{t("手机管理", "Phone access")} · {run.request.mobile ? t("已开放", "Enabled") : t("未开放", "Off")}</summary>
      <p>{t("已授权手机将能查看本任务的历史、文件和结果，批准工具及应用项目修改。可在新任务的「手机授权」中管理设备。", "Approved phones can read this task’s history, files and results, approve tools and apply changes. Manage devices under Phone access in New task.")}</p>
      <button disabled={busy} onClick={() => act(run.request.mobile ? "unsharePhone" : "sharePhone")}>
        {run.request.mobile ? t("停止手机管理", "Stop sharing") : t("允许已授权手机管理本任务", "Share with trusted phones")}
      </button>
    </details>}
    <details><summary>{t("任务说明", "Task brief")}</summary>
      <p className="ms-plain">{run.request.brief}</p>
      {run.request.requirements.map((v, i) => <p key={i}>· {v}</p>)}
      {run.notes.map((v, i) => <p key={i}>{t("补充", "Note")} · {v}</p>)}
    </details>
    </details>
    {!!run.skills?.length && <details><summary>{t("本次引用的技能", "Skills used")} · {run.skills.length}</summary>
      {run.skills.map(s => <div key={s.id}><b>{s.name} · v{s.revision}</b><pre>{s.procedure}</pre></div>)}</details>}
  </>;
}

function Stages({ run }: { run: Mission }) {
  const t = useText();
  return <>
    {run.sprints.length > 0 && <h3>{run.waiting === "plan" ? t("执行计划", "Plan") : t("阶段与验收", "Stages and review")}</h3>}
    {run.sprints.map((s, i) => {
      const latest = s.attempts.at(-1);
      const current = i === run.current && run.waiting !== "plan";
      return <section key={i} className="ms-card ms-stage" data-current={current}>
        <div className="ms-row"><b><span className="ms-number" data-passed={s.passed}>
          {s.passed ? <Icon name="check"/> : i + 1}</span>{s.title}</b>
          <em data-kind={s.passed ? "passed" : current ? run.status : ""}>{s.passed ? t("通过", "Passed") : current ? state(run, t) : t("待执行", "Queued")}</em></div>
        <p>{s.objective}</p>
        {s.criteria.map(c => {
          const g = latest?.grades.find(v => v.criterionId === c.id);
          return <div className="ms-criterion" key={c.id}>
            <div>{c.user && <b>{t("必需", "Required")} · </b>}{c.description}
              <small>　{t("达标", "Threshold")} ≥ {c.threshold}</small></div>
            {g && <small><em data-kind={g.passed ? "passed" : "failed"}>{g.passed ? "✓" : "×"} {g.score}</em> · {g.feedback}</small>}
          </div>;
        })}
        {latest && <p>{latest.feedback}</p>}
        {latest?.evidence && <Proof items={latest.evidence}/>}
        {s.candidate && <details><summary>{t("待验收结果", "Pending review")}</summary><MarkdownView source={s.candidate}/></details>}
        {s.attempts.slice().reverse().map(a => <details key={a.attempt}>
          <summary>{t("第 " + a.attempt + " 轮", "Attempt " + a.attempt)} · {a.passed ? t("通过", "Passed") : t("未通过", "Failed")}</summary>
          <p>{a.feedback}</p>
          {a.grades.map(g => <p key={g.criterionId}>{g.passed ? "✓" : "×"} {s.criteria.find(c => c.id === g.criterionId)?.description} · {g.score} · {g.feedback}</p>)}
          {a !== latest && a.evidence && <Proof items={a.evidence}/>}
          {a.checks.map(c => <p key={c}>{c}</p>)}
          <MarkdownView source={a.answer}/>
          {a.checks.length > 0 && <Revision id={run.id} sprint={i + 1} attempt={a.attempt}/>}
        </details>)}
      </section>;
    })}
  </>;
}

function Revision({ id, sprint, attempt }: { id: string; sprint: number; attempt: number }) {
  const t = useText();
  const { client } = useDaemon();
  const [files, load] = useState<MissionProposal[]>();
  const [error, report] = useState("");
  return files ? <Files files={files}/> : <>
    <button onClick={() => void client.missionRevision(id, sprint, attempt).then(load).catch(e => report(String(e)))}>{t("查看本轮文件", "View snapshot")}</button>
    {error && <p role="alert">{error}</p>}
  </>;
}

function Files({ files }: { files: MissionProposal[] }) {
  const t = useText();
  const [copied, copy] = useState("");
  const [error, report] = useState("");
  function download(f: MissionProposal) {
    const url = URL.createObjectURL(new Blob([f.content], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = f.path.split("/").at(-1)!;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  return <>
    {files.map(f => <details key={f.path} className="ms-file"><summary><Icon name="file"/>{f.path}
      <small>{f.original === null ? t("新增", "New") : t("修改", "Changed")}</small></summary>
      <div className={f.original === null ? "" : "ms-grid"}>
        {f.original !== null && <div><small>{t("原始内容", "Original")}</small><pre>{f.original}</pre></div>}
        <div><small>{t("交付内容", "Proposed")}</small><pre>{f.content}</pre></div>
      </div>
      <button onClick={() => void navigator.clipboard.writeText(f.content).then(() => copy(f.path)).catch(e => report(String(e)))}>
        {copied === f.path ? t("已复制", "Copied") : t("复制", "Copy")}</button>
      <button onClick={() => download(f)}>{t("下载", "Download")}</button>
    </details>)}
    {error && <p role="alert">{error}</p>}
  </>;
}

function Lesson({ text }: { text: string }) {
  const { client } = useDaemon();
  const t = useText();
  const [value, edit] = useState(text);
  const [saved, done] = useState(false);
  const [busy, wait] = useState(false);
  const [error, report] = useState("");
  async function save() {
    wait(true);
    report("");
    try {
      await client.rememberLesson({ text: value.trim(), kind: "lesson", scope: { type: "global" }, explicit: true, origin: "user" });
      done(true);
    } catch (e) { report(String(e)); } finally { wait(false); }
  }
  return saved ? <p>{t("经验已保存到记忆", "Lesson saved")}</p> : <details>
    <summary>{t("复盘并记住经验", "Review and remember")}</summary>
    <textarea rows={3} maxLength={1000} disabled={busy} value={value} onChange={e => edit(e.target.value)}/>
    <button disabled={busy || !value.trim()} onClick={() => void save()}>{t("保存到全局记忆", "Save to global memory")}</button>
    {error && <p role="alert">{error}</p>}
  </details>;
}
