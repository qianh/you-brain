import { useEffect, useRef, useState } from "react";
import type {
  MemoryView, Mission, MissionChoice, MissionAction, MissionOptions, MissionProposal, MissionRole, MissionStart, MissionSummary,
} from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import { MarkdownView } from "../components/ui.js";
import { MissionBoards } from "./mission-boards.js";
import { Swarm } from "./mission-swarm.js";
import { Budget, Checks, Goal, GoalProgress, Proof, SkillDraft, SkillPicker, Team, Usage } from "./mission-controls.js";
import { Tools, ToolLog, ToolApproval, PhoneAccess, deviceToolsEnabled } from "./mission-tools.js";
import { Icon } from "../components/icons.js";
import { SettingTitle, TaskProgress } from "./agent-design.js";
import { ModelSheet, available, lastModel, modelName, rememberModel } from "./mission-models.js";
import { prefs } from "../lib/prefs.js";
import { TurnDialog, ChatMessage, Transcript, columns, type Column } from "./mission-transcript.js";
import { useMissionEditor, type Editor } from "./mission-drafts.js";
import { MissionComposer, ModelControl } from "./mission-composer.js";
import { useTaskDock } from "./mission-dock.js";
import { MissionFileScope, FilesButton, WorkspaceDock, workspaceProject } from "./mission-workspace.js";
import { MissionPanes, useMissionSplit, type MissionSplit } from "./mission-split.js";
import { ScheduledSend, type SetSend } from "./mission-schedule.js";
import { MissionSidebar, type Patch } from "./mission-sidebar.js";
import "./missions.css";
import "./mission-pane.css";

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
  if (m.status === "scheduled" && !m.calls) return t("定时发送", "Scheduled send");
  if (m.status === "passed" && !m.total && !m.applied) return t("已完成", "Done");
  return {
    running: roleName(m.phase, t), scheduled: t("等待下轮", "Scheduled"), passed: m.applied ? t("已应用", "Applied") : t("已通过", "Passed"),
    paused: t("已暂停", "Paused"), failed: t("需处理", "Needs you"), cancelled: t("已终止", "Stopped"),
  }[m.status];
}
const empty: MissionStart = { brief: "", requirements: [], projectId: null, models: {}, maxAttempts: 5, reviewPlan: false, remote: false, matchSkills: true, team: true };
export function asksForPlan(brief: string) {
  return /^(?:(?:请|麻烦|帮我)\s*)*(?:先(?:规划|制定计划|做计划)\s*[,，、]?\s*再(?:执行|实施|动手)|分阶段(?:执行并)?验收|(?:please )?plan (?:it out )?first,? then (?:execute|implement)\b)/i.test(brief.trim());
}
// The shell owns navigation and device consent. Everything inside the frame
// (including onboarding, menus, split panes and the composer) is upstream.
export default function Missions(props: Parameters<typeof LegacyMissions>[0]) {
  const { client } = useDaemon();
  const active = usePageActive();
  const t = useText();
  const [tab, select] = useState<"alma" | "history" | "phones">(props.target?.id ? "history" : "alma");
  const [origin, connect] = useState("");
  const [attempt, retry] = useState(0);
  const [failure, report] = useState("");
  const [options, configure] = useState<MissionOptions>();
  const [draft, change] = useState(empty);
  const reload = () => void client.missionOptions().then(configure).catch(e => report(String(e)));
  useEffect(() => { if (props.target?.id) select("history"); }, [props.target, props.reloadVersion]);
  useEffect(() => {
    if (active && tab === "phones" && !props.secondary) reload();
  }, [active, tab, client]);
  useEffect(() => {
    if (props.secondary || !active || tab !== "alma" || !client.openAlma) return;
    let current = true;
    report("");
    client.openAlma().then(({ origin }) => {
      if (!current) return;
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Alma 服务地址无效");
      connect(origin);
    }).catch(e => { if (current) report(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  }, [client, active, tab, attempt, props.secondary]);
  if (props.secondary || !client.openAlma) return <LegacyMissions {...props}/>;
  return <div className="ms-alma-shell">
    <nav aria-label="Alma">
      {props.onBack && <button className="ms-alma-back" onClick={props.onBack}><Icon name="chevron-left" size={14}/>{t("返回", "Back")}</button>}
      <div className="ms-alma-seg">
        <button aria-pressed={tab === "alma"} onClick={() => select("alma")}>Alma</button>
        <button aria-pressed={tab === "history"} onClick={() => select("history")}>{t("U-Brain 历史任务", "U-Brain tasks")}</button>
        <button aria-pressed={tab === "phones"} onClick={() => select("phones")}>{t("手机授权", "Phone access")}</button>
      </div>
      <span className="ms-alma-spacer"/>
      {tab === "alma" && origin && <button className="ms-alma-action" onClick={() => void client.openAlma?.(true).catch(e => report(String(e)))}>
        <Icon name="external-link" size={13}/>{t("打开原生窗口", "Open native window")}</button>}
      {tab === "alma" && origin && <button className="ms-alma-action" onClick={() => { connect(""); retry(n => n + 1); }}>
        <Icon name="refresh" size={13}/>{t("重新连接", "Reconnect")}</button>}
    </nav>
    {origin && <iframe title="Alma" src={origin + "/"} hidden={tab !== "alma"} allow="clipboard-read; clipboard-write; microphone; fullscreen" referrerPolicy="origin"/>}
    {tab !== "history" && failure && <div role="alert">{failure} <button onClick={() => {
      report(""); if (tab === "phones") reload(); else retry(n => n + 1);
    }}>{t("重试", "Retry")}</button></div>}
    {!origin && !failure && tab === "alma" && <div role="status">{t("正在启动 Alma…", "Starting Alma…")}</div>}
    {tab === "phones" && <div className="ms-alma-shell-phones"><PhoneAccess standalone options={options} draft={draft} change={change} reload={reload}/></div>}
    {tab === "history" && <LegacyMissions {...props}/>}
  </div>;
}
export function LegacyMissions({ target, onBack, onClose, secondary, reloadVersion = 0 }: {
  secondary?: { split: MissionSplit; create: () => void; retry: (run: Mission) => void };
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
  const [boards, showBoards] = useState(false);
  const [run, update] = useState<Mission>();
  const split = useMissionSplit(id, !!device || !!secondary);
  const [filesOpen, showFiles] = useState(false);
  const editor = useMissionEditor("new");
  const [params, configureTask] = useState(empty);
  const draft = { ...params, brief: editor.text };
  const change = (update: React.SetStateAction<MissionStart>) => {
    if (typeof update === "function") {
      configureTask(old => ({ ...update({ ...old, brief: editor.read().text }), brief: "" }));
      return;
    }
    if (update.brief !== editor.text) editor.write(update.brief);
    configureTask({ ...update, brief: "" });
  };
  const [sideWidth, resize] = useState(() => {
    const w = Number(prefs.getItem("you-brain.missions.sidebarWidth"));
    return w >= 200 && w <= 500 ? w : 256;
  });
  const [column, setColumn] = useState<Column>(() => {
    const saved = prefs.getItem("you-brain.missions.column");
    return saved && Object.hasOwn(columns, saved) ? saved as Column : "standard";
  });
  const [sidebar, toggleSidebar] = useState(() => prefs.getItem("you-brain.missions.sidebar") !== "0");
  const [mobileOpen, drawer] = useState(false);
  const [past, back] = useState<string[]>([]);
  const [future, forward] = useState<string[]>([]);
  const brief = useRef<HTMLTextAreaElement>(null);
  const first = useRef(!target);
  const host = useRef<HTMLElement>(null);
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
  const agentName = modelName(selectedProfile, undefined, label);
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
    if (secondary || !target || target === handled || busy || split.busy) return;
    markHandled(target);
    connect("");
    open(target.id);
  }, [target, handled, busy, split.busy]);
  useEffect(() => {
    if (!active) return;
    prefer(lastModel());
    let dead = false;
    void client.missionOptions().then(o => { if (!dead) configure(o); }).catch(e => { if (!dead) report(String(e)); });
    if (!secondary) void client.dispatchDevices?.().then(r => {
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
          const [result, detail] = await Promise.all([
            secondary ? { items: [] } : client.missions().then(result => { if (!dead) list(result.items); return result; }),
            id ? client.mission(id) : undefined,
          ]);
          rows = result.items;
          current = detail;
          if (current?.status === "running" || current?.status === "scheduled") delay = 1800;
        }
        if (!dead) {
          if (device) list(rows);
          update(current);
          setLoadError("");
          if (first.current && !device) {
            first.current = false;
            const latest = rows.find(row => !row.archived && !row.laterUntil);
            const d = editor.read();
            if (!id && !d.text && !d.files.length && !d.citations.length && latest && !brief.current?.matches(":focus")) select(latest.id);
          }
        }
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

  function open(next: string, value?: Mission, record = true) {
    first.current = false;
    if (next && next !== id) {
      if (secondary) { secondary.split.change(id, next); return; }
      if (split.focus(next)) { drawer(false); return; }
      if (value?.previousId === id) split.change(id, next);
    }
    if (record && !device && next !== id) {
      back(history => [...history.slice(-99), id]);
      forward([]);
    }
    drawer(false);
    expand(false);
    choose(false);
    setNextChoice(undefined);
    select(next);
    if (next !== id) showFiles(false);
    if (next !== id || value || !next) update(value);
    else refresh(version => version + 1);
    report("");
    setLoadError("");
  }
  async function submit(task?: MissionSummary, action?: MissionAction["action"], detail: Omit<MissionAction, "action" | "version"> = {}) {
    if (busy) return false;
    pending(true);
    secondary?.split.setBusy(id, true);
    report("");
    try {
      if (task && action) {
        const command = { ...detail, action, version: task.version,
          ...(action === "approve" && run?.id === task.id && run.approvalId ? { approvalId: run.approvalId } : {}) };
        if (device) {
          if (!client.dispatchSend) throw Error("Dispatch unavailable");
          const result = await client.dispatchSend({ to: device, kind: "missions.control", args: { id: task.id, ...command } });
          if (!result.ok) throw Error(result.error);
        } else {
          const response = await client.missionAction(task.id, command);
          if (action === "cancel" && response.status === "cancelled" && run?.id === task.id && run.previousId && run.request.sendAt && !run.calls) {
            if (!secondary && !split.has(run.previousId)) split.change(id, run.previousId);
            open(run.previousId);
          } else if (response.id === task.id) update(response);
          else open(response.id, response);
          if (["saveSkill", "disableSkill", "updateSkill", "restoreSkill"].includes(action)) refresh(v => v + 1);
        }
      } else {
        const lines = requirements.split("\n").map(v => v.trim()).filter(Boolean);
        if (lines.length > 12 || lines.some(v => v.length > 500)) throw Error(t("最多 12 条要求，每条最多 500 字", "Use up to 12 requirements of 500 characters each"));
        const capabilities = options?.capabilities;
        const execution = capabilities?.agent ? {
          flow: (planning ? "sprint" : "agent") as MissionStart["flow"],
          workspace: (draft.projectId && draft.workspace !== "staged" ? "project" : "staged") as MissionStart["workspace"],
          devices: !!capabilities.devices && deviceToolsEnabled(draft),
          ...(capabilities.webFetch ? { network: draft.network !== false } : {}),
          matchSkills: draft.matchSkills ?? true,
        } : {};
        const result = await client.startMission({ ...draft, brief: detail.note ?? editor.message,
          ...(detail.sendAt ? { sendAt: detail.sendAt } : {}),
          ...(dock.setting?.enabled ? { worktree: { base: dock.setting.base } } : {}),
          ...(editor.attachments.length ? { attachments: editor.attachments } : {}), ...execution, ...(selected ? { choice: selected } : {}), ...(draft.web ? { web: { ...draft.web, origins: draft.web.origins.map(v => v.trim()).filter(Boolean) } } : {}), requirements: lines });
        suggest("");
        editor.clear();
        configureTask(empty);
        expand(false);
        setRequirements("");
        open(result.id, result);
      }
      return true;
    } catch (e) { report(String(e)); return false; } finally { pending(false); secondary?.split.setBusy(id, false); }
  }

  async function organize(task: MissionSummary, patch: Patch) {
    if (device || busy || !options?.capabilities.organize) return;
    pending(true);
    secondary?.split.setBusy(id, true);
    report("");
    try {
      const next = await client.missionAction(task.id, { action: "organize", version: task.version, ...patch });
      if (task.id === id) update(next);
    } catch (e) { report(String(e)); } finally { pending(false); secondary?.split.setBusy(id, false); }
  }

  const problem = error || loadError;
  const checks = requirements.split("\n").filter(line => line.trim()).length;
  const requiresPlan = !!(checks || draft.goal || draft.learning || draft.verification);
  const planning = requiresPlan || draft.flow === "sprint" || draft.reviewPlan || (!draft.flow && asksForPlan(draft.brief));
  function focusBrief() {
    expand(false);
    requestAnimationFrame(() => brief.current?.focus({ preventScroll: true }));
  }
  function selectWorkspace(projectId: string | null) {
    if (projectId === draft.projectId) return;
    showFiles(false);
    change({ ...draft, projectId, skillIds: [], learning: undefined, skillSources: draft.skillSources?.filter(s => s !== "project") });
  }
  function create(name?: string) {
    if (busy || split.busy) return;
    if (secondary) { secondary.create(); return; }
    open("");
    if (name !== undefined && name !== selectedSpace) setWorkspaceByName(name);
    focusBrief();
  }
  function pickModel(value: MissionChoice) {
    choose(false);
    if (id && run?.status === "passed") setNextChoice(value);
    else if (id && run) void submit(run, "switchModel", { choice: value });
    else { prefer(value); rememberModel(value); change({ ...draft, fallback: undefined }); }
  }
  const project = options?.projects.find(p => p.id === draft.projectId);
  const missingProject = !!draft.projectId && !project;
  const spaces = [...new Set([...(device ? [] : options?.projects.map(p => p.name) ?? []), ...items.map(m => m.project || "")].filter(Boolean))];
  const model = canChoose && <ModelControl options={options} choice={selected} value={label} change={pickModel} manage={() => choose(true)} disabled={busy}/>;
  const workspace = <label className="ms-pick ms-workspace">
    <select aria-label={t("工作区", "Workspace")} value={draft.projectId ?? ""} disabled={busy}
      onChange={e => selectWorkspace(e.target.value || null)}>
      <option value="">{t("独立任务", "Standalone")}</option>
      {missingProject && <option value={draft.projectId!}>{t("请重选项目", "Reselect a project")}</option>}
      {options?.projects.map(p => <option value={p.id} key={p.id}>
        {p.name}{options.projects.some(other => other.name === p.name && other.id !== p.id) ? " · " + p.id : ""}
      </option>)}
    </select><Icon name="chevron-down" size={11}/>
  </label>;
  const deviceMenu = <label className="ms-pick">
    <select aria-label={t("设备", "Device")} disabled={busy || split.busy} value={device}
      onChange={e => { connect(e.target.value); list([]); back([]); forward([]); open("", undefined, false); }}>
      <option value="">{t("本机", "This computer")}</option>
      {devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      {device && !devices.some(d => d.id === device) && <option value={device}>{t("离线", "Offline")}</option>}
    </select><Icon name="chevron-down" size={11}/><Icon name="monitor" size={13}/>
  </label>;
  const start = async (sendAt?: number, note?: string) => {
    if (dock.loading || editor.warning || optimizing || !ready || missingProject || !editor.filled || !editor.ready || editor.message.length > 12000 ||
        (editor.files.length && !options?.capabilities.attachments) || !brief.current?.form?.reportValidity()) return false;
    return submit(undefined, undefined, { sendAt, note });
  };
  const toggle = () => {
    if ((host.current?.clientWidth ?? 900) <= 720) drawer(!mobileOpen);
    else { toggleSidebar(!sidebar); prefs.setItem("you-brain.missions.sidebar", sidebar ? "0" : "1"); }
  };
  const openTools = () => { open(""); expand(true); };
  const paneTitle = device ? devices.find(d => d.id === device)?.name : id ? run?.title : t("新任务", "New task");
  const openModel = () => choose(true);
  const support = !!options?.capabilities.attachments;
  const selectedSpace = options?.projects.find(p => p.id === draft.projectId)?.name;
  const setWorkspaceByName = (name: string) => {
    const sameName = options?.projects.filter(p => p.name === name) ?? [];
    if (sameName.length > 1) {
      selectWorkspace(null);
      report(t("存在同名项目，请在工作区菜单中按项目编号选择。", "Multiple matching projects. Choose the project by ID in the workspace menu."));
    } else selectWorkspace(sameName[0]?.id ?? null);
  };
  const retry = (run: Mission) => {
    if (busy || split.busy) return;
    if (secondary) { secondary.retry(run); return; }
    change({ ...empty, projectId: run.request.projectId, brief: run.request.brief });
    setRequirements(run.request.requirements.join("\n"));
    open("");
    focusBrief();
  };
  const filesProject = device ? undefined : workspaceProject(options, id ? run?.request.projectId : draft.projectId, run);
  const dock = useTaskDock({
    project: id ? options?.projects.find(p => p.id === run?.request.projectId) : project, id,
    run: id && run?.id === id ? run : undefined,
    enabled: !device && !!options?.capabilities.dock && (!id || run?.id === id && !run.invitedBy),
    terminal: !!options?.capabilities.terminal, browser: !!options?.capabilities.browser,
    filesOpen: filesOpen && !!filesProject, hideFiles: () => showFiles(false),
  });
  const filesButton = (filesProject || dock.buttons) && <>
    {filesProject && <FilesButton open={filesOpen} toggle={() => { dock.close(); showFiles(!filesOpen); }} disabled={busy}/>}
    {dock.buttons}
  </>;
  const dockActions = [...dock.actions, ...(filesProject ? [{name:"files",description:t("工作区文件","Workspace files"),
    run: () => { dock.close(); showFiles(true); }}] : [])];
  const pane = <MissionFileScope.Provider value={run?.worktree && run.id === id ? id : undefined}>
      <main data-secondary={!!secondary} style={{ "--ms-column": columns[column] } as React.CSSProperties}>
        {secondary ? <div className="ms-split-title" title={paneTitle}>
          <span>{paneTitle || "…"}</span>
          <button type="button" disabled={busy} aria-label={t("关闭分栏", "Close split")} onClick={() => secondary.split.close(id)}><Icon name="x" size={11.375}/></button>
        </div> : <>
        <div className="ms-nav">
          <button type="button" className="ms-open-side" onClick={toggle} aria-label={t("显示任务列表", "Show task list")}><Icon name="panel-left" size={15}/></button>
          <button type="button" disabled={busy || split.busy || !past.length || !!device} title={t("后退", "Back")} onClick={() => {
            forward([...future, id]); back(past.slice(0, -1)); open(past.at(-1)!, undefined, false);
          }}><Icon name="chevron-left" size={13}/></button>
          <button type="button" disabled={busy || split.busy || !future.length || !!device} title={t("前进", "Forward")} onClick={() => {
            back([...past, id]); forward(future.slice(0, -1)); open(future.at(-1)!, undefined, false);
          }}><Icon name="chevron-right" size={13}/></button>
          <div className="ms-spacer"/>
          {!device && <button type="button" disabled={busy || split.busy} className="ms-open-side" onClick={() => create()} aria-label={t("新任务", "New task")}><Icon name="pencil" size={15}/></button>}
          <button type="button" disabled={busy} title={t("刷新", "Refresh")} aria-label={t("刷新", "Refresh")}
            onClick={() => { report(""); refresh(tick + 1); }}><Icon name="refresh" size={13}/></button>
          {onClose && <button type="button" onClick={onClose} aria-label={t("关闭", "Close")}><Icon name="x" size={15}/></button>}
        </div>
        <header className="ms-header">
          {device ? t("远程任务", "Remote tasks") : id ? <span>{run?.project || t("独立任务", "Standalone")}</span> : workspace}
          <span className="ms-slash">/</span><b title={paneTitle}>{paneTitle}</b>{dock.header}
          {run && options?.capabilities.organize && !device && <button type="button" disabled={busy} title={run.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin")}
            aria-pressed={!!run.pinned} onClick={() => void organize(run, { pinned: !run.pinned })}><Icon name="bookmark" size={12}/></button>}
        </header></>}
        {problem && <div role="alert">{problem}</div>}
        {device ? <div className="ms-remote">

          <h2>{t("远程任务", "Remote tasks")}</h2>
          <p>{t("任务在原设备执行。仅显示已授权的进度，审批、回答问题和应用文件请回到原设备。", "Tasks run on the host. Answer questions, review and apply files there.")}</p>
          {!items.length && <small>{t("暂无可见任务", "No shared tasks")}</small>}
          {items.map(m => <div key={m.id} data-remote={m.id} className="ms-row ms-card">
            <div><b>{m.title}</b><p>{state(m, t)}{m.total > 0 && " · " + m.current + "/" + m.total} · {m.project || t("独立任务", "Standalone")}</p></div>
            {(m.status === "running" || m.status === "scheduled" && m.calls > 0) && <button disabled={busy} onClick={() => void submit(m, "pause")}>{t("暂停", "Pause")}</button>}
            {m.needsInput && <small>{t("请在原设备确认", "Needs approval on host")}</small>}
            {m.status === "paused" && !m.needsInput && <button disabled={busy} onClick={() => void submit(m, "resume")}>{t("继续", "Resume")}</button>}
          </div>)}
        </div> : id ? run && run.id === id
          ? <Run key={id} dockActions={dockActions} run={run} options={options} filesButton={filesButton} filesProject={filesProject?.id} busy={busy} reload={() => refresh(v => v + 1)}
              column={column} setColumn={next => { setColumn(next); prefs.setItem("you-brain.missions.column", next); }}
              model={model} label={agentName} openModel={openModel} create={create} open={open}
              turnAction={(target, action, note) => submit(target, action, note === undefined ? {} : { note })}
              retry={() => retry(run)}
              send={(action, entry, access, sendAt, note) => submit(run, action, {
                sendAt, note: note ?? entry.message, choice: action === "followup" ? nextChoice : undefined, access,
                ...(entry.attachments.length ? { attachments: entry.attachments } : {}),
              })}
              reschedule={(sendAt, note) => submit(run, "reschedule", { sendAt, ...(note !== run.request.brief ? { note } : {}) })}
              act={(action, note, models, skill, toolId, memberId) => void submit(run, action, {
                note, models, skill, toolId, memberId, choice: action === "followup" ? nextChoice : undefined,
              })} /> : "…"
          : <form className="ms-draft" onSubmit={e => { e.preventDefault(); start(); }}
              onInvalid={() => expand(true)} onKeyDown={e => {
                if (e.key === "Enter" && e.target instanceof HTMLInputElement && !e.nativeEvent.isComposing) e.preventDefault();
              }}>
            {filesButton && <nav className="ms-rail">{filesButton}</nav>}
            <div className="ms-ready">{t("新建 ", "New ")}{agentName}{t(" 会话", " chat")}</div>
            <div className="ms-bottom">
              {suggestion && <section className="ms-card">
                <strong>{t("提示词建议", "Suggested prompt")}</strong><p className="ms-plain">{suggestion}</p>
                <div className="ms-row">
                  <button type="button" className="ms-primary" onClick={() => { editor.write(suggestion); suggest(""); focusBrief(); }}>{t("采用", "Use suggestion")}</button>
                  <button type="button" onClick={() => suggest("")}>{t("保留原文", "Keep original")}</button>
                </div>
              </section>}
              {options && !ready && <p role="alert">{t("请选择可用的模型", "Choose an available model")} <button type="button" onClick={openModel}>{t("选择模型", "Select model")}</button></p>}
              {missingProject && <p role="alert">{t("请重选项目", "Reselect a project")}</p>}
              {requiresPlan && <p className="ms-context">{t("已按验收、学习或持续目标设置启用分阶段验收。", "Your review, learning or goal settings require a staged run.")}</p>}
              <AccessSummary draft={draft}/>
              <MissionComposer editor={editor} projectId={filesProject?.id} reference={brief} supports={support} busy={busy || optimizing} disabled={!ready || missingProject || dock.loading}
                schedule={options?.capabilities.schedule ? start : undefined} start send={t("开始任务", "Start task")} onSend={start} placeholder={t("给 ", "Message ") + agentName + t(" 发消息", "")}
                improve={editPrompt} improved={!!suggestion} edit={() => suggest("")} actions={[
                  ...dockActions,
                  { name: "model", description: t("选择模型", "Select model"), run: openModel },
                  { name: "tools", description: t("工具、技能和授权", "Tools, skills and permissions"), run: () => expand(true) },
                  { name: "plan", description: t("先确认计划", "Plan before executing"), run: () => {
                    change({ ...draft, brief: "", flow: "sprint", reviewPlan: true }); focusBrief();
                  } },
                  ...(options?.skills ?? []).filter(s => s.enabled && s.projectId === draft.projectId).map(s => ({
                    name: s.name, description: s.description, run: () => {
                      const ids = [...new Set([...(draft.skillIds ?? []), s.id])];
                      if (ids.length > 3) { report(t("最多选择三项技能", "Choose up to three skills")); return; }
                      change({ ...draft, brief: "", skillIds: ids }); focusBrief();
                    },
                  })),
                ]} tools={<>
                  {model}
                  {options?.capabilities.agent && <label className="ms-pick">
                    <select aria-label={t("执行方式", "Execution mode")} value={planning ? "sprint" : "agent"} disabled={busy || requiresPlan}
                      onChange={e => change({ ...draft, flow: e.target.value === "sprint" ? "sprint" : "agent", reviewPlan: false })}>
                      <option value="agent">{t("直接执行", "Agent")}</option>
                      <option value="sprint">{t("分阶段验收", "Plan and review")}</option>
                    </select><Icon name="chevron-down" size={11}/>
                  </label>}
                  {(!options?.capabilities.agent || planning) && <label className="ms-check ms-plan">
                    <input type="checkbox" role="switch" aria-label={t("生成计划后等我确认", "Wait for my approval after planning")}
                      disabled={busy} checked={draft.reviewPlan} onChange={e => change({ ...draft, reviewPlan: e.target.checked })}/>
                    {t("先确认计划", "Review plan")}
                  </label>}
                  <button type="button" disabled={busy} className="ms-config" aria-expanded={expanded} aria-controls="ms-advanced" onClick={() => expand(!expanded)}
                    title={t("工具、技能和授权", "Tools, skills and permissions")}><Icon name="sliders" size={13}/>{t("工具", "Tools")}</button>
                </>}/>
              <div className="ms-info"><Icon name="folder" size={11}/>{project?.name || t("独立任务", "Standalone")}
                <Icon name="shield" size={11}/>{project && options?.capabilities.agent && draft.workspace !== "staged" ?
                  t("项目读写 · 执行前确认", "Project · Ask before actions") : project ? t("仅暂存", "Staged only") :
                    options?.projectError ? t("无法连接 T3", "T3 unavailable") : t("不读取项目文件", "No project access")}
              </div>
            </div>
            <fieldset disabled={busy || optimizing} hidden={!expanded} id="ms-advanced">
              <header><b>{t("工具、技能和授权", "Tools, skills and permissions")}</b>
                <button type="button" onClick={focusBrief} aria-label={t("关闭设置", "Close settings")}><Icon name="x" size={15}/></button></header>
              <p className="ms-context">{t("项目文本可能发送给模型。真实命令、写入或派活会先请你确认，自动授权范围见下方。", "Your model may receive project text. Review grants before running.")}</p>
              <AccessSummary draft={draft}/>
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
              <button type="button" className="ms-return" onClick={focusBrief}><Icon name="check" size={14}/>{t("完成", "Done")}</button>
            </fieldset>
          </form>}
      </main>
    {dock.panel}
    {filesOpen && filesProject && <WorkspaceDock key={JSON.stringify([id, filesProject.id])} project={filesProject}
      pane={id} close={() => showFiles(false)} busy={busy || optimizing}/>}
    {choosing && active && canChoose && <ModelSheet choice={selected} close={() => choose(false)} task={!!id}
      update={next => configure(old => old && { ...old, providers: next })} change={pickModel}/>}
  </MissionFileScope.Provider>;
  if (secondary) return pane;
  return <section ref={host} className="missions ms-agent" data-sidebar={sidebar} data-drawer={mobileOpen}
    style={{ "--ms-rail": sideWidth + "px", "--ms-column": columns[column] } as React.CSSProperties}
    role={onClose ? "dialog" : "region"} aria-label={t("自主任务", "Autonomous tasks")} onKeyDown={e => {
      if (e.key === "Escape" && !e.defaultPrevented && !host.current?.querySelector("dialog[open]")) {
        if (mobileOpen) drawer(false);
        else if (expanded) focusBrief();
      }
    }}>
    <div className="ms-body">
      <MissionSidebar key={device} busy={busy || split.busy} split={id && !device ? split : undefined} items={items} selected={id} local={!device} onBack={onBack} host={deviceMenu}
        open={next => {
          if (device) host.current?.querySelector<HTMLElement>('[data-remote="' + CSS.escape(next) + '"]')?.scrollIntoView({ block: "center" });
          else if (next !== id) open(next);
          else split.focus(id);
          drawer(false);
        }}
        boards={!device && options?.capabilities.boards ? () => { drawer(false); showBoards(true); } : undefined}
        create={create} settings={openTools} toggle={toggle} projects={spaces} hasDraft={!!id && editor.filled}
        width={sideWidth} resize={next => { resize(next); prefs.setItem("you-brain.missions.sidebarWidth", String(next)); }} state={m => state(m, t)}
        onWorkspace={name => { if (!id && !device) setWorkspaceByName(name); }}
        organize={!device && options?.capabilities.organize ? organize : undefined}/>
      {mobileOpen && <button type="button" className="ms-scrim" aria-label={t("关闭任务列表", "Close list")} onClick={() => drawer(false)}/>}
      {boards && !device && options?.capabilities.boards &&
        <MissionBoards options={options} close={() => showBoards(false)} open={next => { refresh(v => v + 1); open(next); }}/>}
      <MissionPanes split={split}>{key => key ?
        <Missions target={{ id: key }} reloadVersion={reloadVersion} secondary={{ split, create, retry }}/> : pane}
      </MissionPanes>
    </div>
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
    !!draft.skillSources?.length && t("按需加载磁盘技能", "Local skill files"),
    !!draft.mcpSources?.length && t("按需查找 MCP 工具", "Discover MCP tools"),
    draft.web?.profile && t("专用登录浏览器", "Dedicated browser"),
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

export function groupedAttachments(files: MissionStart["attachments"], notes: Record<string, string[]> | undefined, count: number) {
  const groups = Array.from({ length: count + 1 }, (): NonNullable<MissionStart["attachments"]> => []);
  for (const file of files ?? []) {
    const group = notes ? groups.findIndex((_, i) => i > 0 && notes[i - 1]?.includes(file.id)) : -1;
    groups[Math.max(0, group)]!.push(file);
  }
  return groups;
}

export function replyText(note: string, question?: string) {
  const prefix = "问题「" + question + "」\n答复「";
  return question && note.startsWith(prefix) && note.endsWith("」") ? note.slice(prefix.length, -1) : note;
}

function Run({ run, busy, act, dockActions, turnAction, retry, options, send, reschedule, reload, filesButton, filesProject, model, label, openModel, create, open, column, setColumn }: { run: Mission; busy: boolean; options: MissionOptions | undefined; reload: () => void;
  column: Column; setColumn: (column: Column) => void;
  dockActions: {name:string;description:string;run:()=>void}[];
  turnAction: (target: Mission, action: "rewindFiles" | "retryTurn", note?: string) => Promise<boolean>;
  retry: () => void; model: React.ReactNode; label: string; openModel: () => void; create: () => void; open: (id: string) => void;
  send: (action: "followup" | "steer" | "resume", entry: Editor, access?: MissionAction["access"], sendAt?: number, note?: string) => Promise<boolean>;
  reschedule: SetSend; filesProject: string | undefined; filesButton: React.ReactNode;
  act: (action: MissionAction["action"], note?: string, models?: MissionStart["models"], skill?: MissionAction["skill"], toolId?: string, memberId?: string) => void }) {
  const t = useText();
  const editor = useMissionEditor(run.id);
  const field = useRef<HTMLTextAreaElement>(null);
  const focus = () => field.current?.focus();
  const note = editor.message;

  const [confirm, ask] = useState<"apply" | "cancel" | null>(null);
  const [toolStop, confirmToolStop] = useState<number>();
  const done = run.status === "passed";
  const scheduled = !run.invitedBy && (run.status === "scheduled" || run.status === "failed") &&
    run.calls === 0 && run.request.sendAt;
  const waiting = run.status === "paused" || run.status === "failed";
  const exhausted = !!run.request.goal && (run.rounds.length >= run.request.goal.maxRounds || Date.now() >= (run.expiresAt ?? 0));
  const answer = done ? run.answer ?? run.sprints.at(-1)?.attempts.at(-1)?.answer : undefined;
  const blocked = run.waiting === "blocked";
  const eligiblePhones = options?.phones?.filter(p => p.enabled && (!(run.requiresLibrary || run.request.accessLibrary) || p.memory) &&
    (!(run.request.workspace === "project" || run.request.devices) || p.execute));
  const [project, pickProject] = useState("");
  const [settings, setSettings] = useState(run.request);
  useEffect(() => { setSettings(run.request); }, [run.version]);
  const runningTool = run.toolRuns?.findLast(row => row.state === "running");
  useEffect(() => { ask(null); confirmToolStop(undefined); }, [run.version]);
  const follow = done && !run.invitedBy;
  const approval = run.waiting === "operation" || run.waiting === "invitation" || run.waiting === "verification";
  const canEdit = !scheduled && !run.invitedBy && (follow || waiting || (run.status === "running" && (!run.total || run.current < run.total)));
  const disabled = busy || !!editor.warning || !editor.ready || note.length > 3000 || !!(editor.attachments.length && !options?.capabilities.attachments);
  const needsAnswer = run.waiting === "question" || (blocked && !run.jobs?.length && !run.request.devices);
  const noResume = exhausted || (needsAnswer && !editor.filled) || run.calls >= (run.request.maxCalls ?? 600);
  const resume = run.status === "failed" ? t("重试", "Retry") : run.waiting === "plan" ? t("确认计划并执行", "Approve and run") : t("继续执行", "Resume");
  async function post(access?: MissionAction["access"], sendAt?: number, text?: string) {
    if (disabled || approval || (waiting && noResume && !access) || (sendAt && !follow)) return false;
    const sent = await send(waiting ? "resume" : follow ? "followup" : "steer", editor, access, sendAt, text);
    if (sent) editor.clear();
    return sent;
  }
  const grant = (access: NonNullable<MissionAction["access"]>) => void post(access);
  const message = { task: run.id, editor: canEdit ? editor : undefined, focus, busy };
  const { client } = useDaemon();
  const [earlier, prepend] = useState<{ id: string; loading?: boolean; end?: boolean; error?: string; rows: Array<{
    task: string; origin: string; turn: NonNullable<Mission["history"]>[number];
  }> }>({ id: run.id, rows: [] });
  const older = earlier.id === run.id ? earlier : { id: run.id, rows: [] };
  const cached = (run.history ?? []).map((turn, i) => ({ turn, task: run.id,
    origin: run.previousTurns?.[i] || (i === run.history!.length - 1 ? run.previousId : "") || "" }));
  const turns = [...older.rows, ...cached];
  const current = turns.length;
  const before = turns[0]?.origin;
  async function loadOlder() {
    if (!before || older.loading) return;
    prepend({ ...older, loading: true });
    try {
      const previous = await client.mission(before);
      if (previous.id !== before) throw Error(t("会话已切换", "Conversation changed"));
      const rows = (previous.history ?? []).map((turn, i) => ({ turn, task: previous.id,
        origin: previous.previousTurns?.[i] || (i === previous.history!.length - 1 ? previous.previousId : "") || "" }));
      prepend({ id: run.id, rows: [...rows, ...older.rows], end: rows.length < 4 || rows[0]?.origin === before });
    } catch (e) { prepend({ ...older, loading: false, error: String(e) }); }
  }
  const [rewind, chooseTurn] = useState("");
  const ended = !run.invitedBy && !scheduled && ["failed","passed","cancelled"].includes(run.status);
  const messages = (brief: string, files: MissionStart["attachments"], notes: string[] = [], noteFiles?: Mission["noteFiles"], questions?: Mission["questions"], base?: number, origin?: string, source = run.id) => {
    const groups = groupedAttachments(files, noteFiles, notes.length);
    return <>
      <div data-turn={base}><ChatMessage {...message} task={source} user text={brief} files={groups[0]} rewind={ended && origin ? () => chooseTurn(origin) : undefined}/></div>
      {notes.map((text, i) => <div data-turn={base === undefined ? undefined : base + i + 1} key={i}>
        {!!questions?.[i] && <ChatMessage {...message} text={questions[i]}/>}
        <ChatMessage {...message} task={source} user text={replyText(text, questions?.[i])} files={groups[i + 1]}/>
      </div>)}
    </>;
  };
  return <>
    {rewind === "choose" && <dialog className="ms-schedule" onCancel={() => chooseTurn("")}
        ref={node => {if(node && !node.open) node.showModal();}} onKeyDown={e=>e.stopPropagation()}>
      <strong>{t("回退到哪条消息之前？","Rewind to before which message?")}</strong>
      {[...turns.map(({turn,origin}) => ({id:origin,text:turn.brief??turn.user})),
        {id:run.id,text:run.request.brief}].reverse().map(item => item.id &&
          <button type="button" key={item.id} onClick={() => chooseTurn(item.id!)}>{item.text.slice(0,90)||t("附件","Attachment")}</button>)}
      <button type="button" onClick={() => chooseTurn("")}>{t("取消","Cancel")}</button>
    </dialog>}
    {rewind && rewind !== "choose" && <TurnDialog id={rewind} busy={busy} close={() => chooseTurn("")} submit={turnAction}/>}
    <Transcript run={older.rows.length ? { ...run, history: turns.map(r => r.turn) } : run} filesButton={filesButton} column={column} setColumn={setColumn}>
    {run.previousId && <button className="ms-older" disabled={busy} onClick={() => open(run.previousId!)}>
      <Icon name="chevron-up" size={12}/>{t("查看上一轮和工具记录", "View previous turn and tool activity")}</button>}
    {current >= 4 && before && !older.end && <button className="ms-older" disabled={busy || older.loading} onClick={loadOlder}>
      {older.loading ? "…" : t("加载更早的消息", "Load earlier messages")}</button>}
    {older.error && <p role="alert">{older.error}</p>}
    {turns.map(({turn, origin, task}, i) => <div className="ms-history" data-turn={i} key={origin || i}>
      {messages(turn.brief ?? turn.user, turn.attachments, turn.notes, turn.noteFiles, turn.questions, undefined, origin, task)}
      <ChatMessage {...message} text={turn.answer}/>
    </div>)}
    {messages(run.request.brief, run.request.attachments, run.notes, run.noteFiles, run.questions, current, run.id)}
    {run.boardContext && <details className="ms-task-details"><summary>{t("看板上下文", "Board context")}</summary>
      <p className="ms-plain">{run.boardContext}</p></details>}
    <div className="ms-run" data-state={run.status}>
      <TaskProgress current={run.current} total={run.total} label={t("已完成阶段", "Stages completed")}/>
      {run.waiting !== "operation" && !done &&
        <div role="status" className="ms-plain">{run.message || run.activity || run.events.at(-1)?.message || t("正在读取进度…", "Checking progress…")}</div>}
      {runningTool?.output && <pre className="ms-live-output">{runningTool.output.slice(-1500)}</pre>}
    </div>
    {(!!run.inventory?.length || !!run.jobs?.length) && <DeviceProgress run={run} busy={busy}
      manage={(action, job) => act(action, undefined, undefined, undefined, job)}/>}
    {!!run.inventory?.length && run.request.devices && !run.invitedBy && (blocked || run.waiting === "question") &&
      <DeviceScope key={run.id + run.version} run={run} busy={disabled} apply={deviceScope => grant({ deviceScope })}/>}
    {run.executionReview && <details className="ms-review"><summary>
      {run.executionReview.passed ? t("执行核验通过", "Execution verified") : t("上次核验发现问题", "Last review found an issue")}
    </summary><p className="ms-plain">{run.executionReview.reason}</p></details>}
    {!!run.progress?.length && <div className="ms-milestones">{run.progress.slice(-4).map(p => <div key={p.at}>
      <time>{new Date(p.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time><span>{p.text}</span>
    </div>)}</div>}
    {run.status === "cancelled" && !run.invitedBy && <button type="button" disabled={busy} onClick={retry}>{t("用这个目标新建任务", "Start over with this request")}</button>}
    {(blocked || run.waiting === "question") && !run.invitedBy && options?.capabilities.agent && <div className="ms-row ms-recover">
      {!run.request.devices && options.capabilities.devices && <button disabled={disabled} onClick={() => grant({ devices: true })}>
        {t("启用设备查询并继续", "Enable device lookup and resume")}</button>}
      {!run.project && !run.files.length && !!options.projects.length && <select aria-label={t("选择执行项目", "Select project")} value={project} onChange={e => pickProject(e.target.value)}>
        <option value="">{t("选择执行项目", "Select a project")}</option>
        {options.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select>}
      {run.request.workspace !== "project" && (project || run.project) &&
        <button disabled={disabled} onClick={() => grant({ workspace: "project", ...(project ? { projectId: project } : {}) })}>
          {t("启用项目工具并继续", "Enable project tools and resume")}</button>}
      {options.capabilities.adjustTools && <fieldset className="ms-addons" disabled={disabled}>
        <Tools draft={settings} change={setSettings} options={options} reload={reload} resume={() => {
          const { web, network, shell, mcp, mcpSources, skillSources, accessLibrary, team } = settings;
          grant({ tools: { web: web && { ...web, origins: web.origins.map(s => s.trim()).filter(Boolean) }, network, shell, mcp, mcpSources, skillSources, accessLibrary, team } });
        }}/>
      </fieldset>}
    </div>}
    {run.waiting === "plan" && <Stages run={run}/>}
    {answer && <ChatMessage {...message} text={answer}/>}
    {!!run.written?.length && <details><summary>{t("已写入项目", "Written to project")} · {run.written.length}</summary>{run.written.map(p => <p key={p}>{p}</p>)}</details>}
    {!!run.usedSkillFiles?.length && <details><summary>{t("已使用的磁盘技能", "Skills loaded")} · {run.usedSkillFiles.length}</summary>
      {run.usedSkillFiles.map(name => <p key={name}>{name}</p>)}</details>}
    {run.files.length > 0 && run.pendingTool?.tool !== "project_apply" && <section>
      <h3>{run.applied ? t("已应用文件", "Applied files") : t("暂存文件", "Staged files")} · {run.files.length}</h3>
      <Files files={run.files} quote={canEdit ? text => { editor.cite(text); focus(); } : undefined}/>
      {done && run.project && !run.applied && <div className="ms-row">
        {confirm === "apply" ? <>
          <span>{t("写入项目", "Write to")} {run.project} · {run.files.length} {t("个文件", "files")}</span>
          <button disabled={busy} onClick={() => ask(null)}>{t("返回", "Back")}</button>
          <button className="ms-primary" disabled={busy} onClick={() => act("apply")}>{t("确认写入", "Confirm write")}</button>
        </> : <><small>{run.request.verification ? t("已执行指定检查，请核对后写入。", "Review checks before applying.") : t("仅做文件基础校验。请先检查内容。", "Basic file checks only. Review the content first.")}</small>
          <button className="ms-primary" disabled={busy} onClick={() => ask("apply")}>{t("应用到项目", "Apply to project")}</button></>}
      </div>}
    </section>}
    <GoalProgress run={run} busy={busy} finish={() => act("finishTodo")}/>
    <ToolLog run={run} busy={busy} stop={toolId => act("stopTool", undefined, undefined, undefined, toolId)}/>
    <Proof items={run.evidence ?? []}/>
    {run.waiting !== "plan" && !!run.sprints.length && <details className="ms-review"><summary>{t("阶段与验收", "Stages and review")} · {run.current}/{run.total}</summary><Stages run={run}/></details>}
    {done && run.skill && <SkillDraft key={run.skill.revision} skill={run.skill} busy={busy}
      run={run} restore={() => act("restoreSkill")} upgrade={skill => act("updateSkill", undefined, undefined, skill)}
      save={skill => act("saveSkill", undefined, undefined, skill)} disable={() => act("disableSkill")}/>}
    {done && run.lesson.trim() && <Lesson text={run.lesson}/>}
    <details className="ms-activity"><summary>{t("执行记录", "Activity")} · {run.events.length} · {run.calls} {t("次模型调用", "model calls")}</summary>
      {run.events.map((ev, i) => <div className="ms-event" key={ev.at + i}>
        <small>{new Date(ev.at).toLocaleTimeString()} · {roleName(ev.role, t)}</small>
        <div>{ev.message}</div>
      </div>).reverse()}
    </details>
    <details className="ms-task-details"><summary>{t("任务详情", "Task details")}</summary>
    <Usage run={run}/>
    {!run.invitedBy && !run.localOnly && <details>
      <summary>{t("手机管理", "Phone access")} · {run.request.mobile ? t("已开放", "Enabled") : t("未开放", "Off")}</summary>
      <p>{t("已授权手机将能查看本任务的历史、文件和结果，批准工具及应用项目修改。可在新任务的「手机授权」中管理设备。", "Approved phones can read this task’s history, files and results, approve tools and apply changes. Manage devices under Phone access in New task.")}</p>
      {run.request.mobile && <p>{t("停止后，手机将同时失去对本会话历史和分支的访问权限。", "Stopping access also hides earlier turns and branches of this conversation from phones.")}</p>}
      {options && <p>{t("符合任务权限的手机", "Phones with the required permissions")} · {eligiblePhones?.map(p => p.name).join("、") ||
        t("暂无，请检查手机授权、记忆和真实执行权限", "None. Check pairing, memory and execution permissions.")}</p>}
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
    </Transcript>
    <div className="ms-bottom">
      <Swarm run={run} busy={busy} send={(memberId,text,model) => act(
        text || model ? "messageMember" : "stopMember",text,model ? { generator:model } : undefined,undefined,undefined,memberId)}
        group={(memberId,text) => act(text ? "messageGroup" : "stopGroup",text,undefined,undefined,undefined,memberId)}/>
      <div className="ms-prompts">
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
      </div>
      {!!scheduled && options?.capabilities.schedule && <ScheduledSend key={run.version} busy={busy} at={scheduled} text={run.request.brief}
        files={run.request.attachments ?? []} schedule={reschedule} cancel={() => act("cancel")}/>}
      {!scheduled && <div className="ms-turn">
        {!approval && !done && <em data-kind={run.status}><i className="ub-state" data-kind={run.status}/>
          {blocked ? t("任务受阻", "Blocked") : state(run, t)}
          {run.total > 0 && " · " + run.current + "/" + run.total}
        </em>}
    {run.status === "running" && run.skill
      ? <button disabled={busy} onClick={() => act("pause")}>{t("停止学习，保留交付成果", "Stop learning and keep results")}</button>
      : !done && run.waiting !== "operation" && run.waiting !== "invitation" && run.waiting !== "verification" && run.status !== "cancelled" && <div className="ms-row">
      {confirm !== "cancel" ? <>
        {waiting ? <button className="ms-primary" disabled={disabled || noResume} onClick={() => void post()}>{resume}</button>
          : <button disabled={busy} onClick={() => act("pause")}>{t("暂停", "Pause")}</button>}
        <button className="ms-danger" disabled={busy} onClick={() => ask("cancel")}>{t("终止", "Stop")}</button>
      </> : <><span>{t("终止后不可继续，已有产物会保留。", "Stopping is permanent. Existing outputs are kept.")}</span>
        <button disabled={busy} onClick={() => ask(null)}>{t("返回", "Back")}</button>
        <button className="ms-danger" disabled={busy} onClick={() => act("cancel")}>{t("确认终止", "Confirm stop")}</button></>}
    </div>}
      </div>}
      {canEdit && <MissionComposer reference={field} editor={editor} projectId={filesProject} supports={!!options?.capabilities.attachments}
        schedule={follow && options?.capabilities.schedule ? (at, text) => post(undefined, at, text) : undefined}
        busy={busy} disabled={approval || (waiting && noResume)} onSend={() => void post()}
        send={waiting && !approval ? resume : t("发送", "Send")}
        placeholder={run.waiting === "question" ? t("回答后继续", "Answer to continue") :
          approval || done ? t("给 ", "Message ") + label + t(" 发消息", "") :
          waiting ? t("补充说明（可选）", "Optional instructions") : t("补充要求，下一步生效…", "Add instructions for the next step…")}
        tools={model} files={[...new Set([...run.files.map(f => f.path), ...(run.written ?? []), ...(run.request.attachments ?? []).map(f => f.name)])]}
        actions={[
          ...dockActions,
          ...(ended ? [{ name:"rewind", description:t("回退到这里","Rewind"), run:() => chooseTurn("choose") }] : []),
          { name: "model", description: t("切换模型", "Switch model"), run: openModel },
          { name: "new", description: t("新任务", "New task"), run: create },
          ...(!done && !waiting ? [{ name: "pause", description: t("暂停", "Pause"), run: () => act("pause") }] : []),
          ...(!done && !approval ? [{ name: "stop", description: t("终止任务", "Stop task"), run: () => ask("cancel") }] : []),
        ]}/>}
      <div className="ms-info"><Icon name="cpu" size={11}/>{run.model || run.provider}
        {run.request.choice?.effort && " · " + run.request.choice.effort}
        <Icon name="folder" size={11}/>{run.project || t("独立任务", "Standalone")}
        <Icon name="activity" size={11}/>{scheduled && run.status === "scheduled" ? t("定时发送", "Scheduled send") : state(run, t)}
        {run.calls > 0 && <><Icon name="gauge" size={11}/>{run.calls} {t("次模型调用", "model calls")}</>}
      </div>
    </div>
  </>;
}

export function DeviceScope({ run, busy, apply }: { run: Mission; busy: boolean; apply: (scope: string[]) => void }) {
  const t = useText();
  const devices = run.inventory ?? [];
  const [ids, select] = useState(() => run.deviceScope ?? devices.map(d => d.id));
  return <details className="ms-device-scope">
    <summary>{t("选择本次要处理的设备", "Select devices for this task")} · {ids.length}/{devices.length}</summary>
    <p>{t("只检查所选设备的完成情况。已有的执行记录会保留，仍在执行的设备需先停止或等它完成。", "Only selected devices will count toward completion. Keep all active jobs selected until stopped or finished. Earlier results are preserved.")}</p>
    {devices.map(d => {
      const active = run.jobs?.some(j => j.device === d.id && !["completed", "stopped", "failed"].includes(j.state));
      return <label className="ms-check" key={d.id}>
        <input type="checkbox" checked={ids.includes(d.id)} disabled={busy || active}
          onChange={e => select(e.target.checked ? [...ids, d.id] : ids.filter(id => id !== d.id))}/>
        <bdi>{d.name}</bdi><small>{d.self ? t("本机", "This device") : d.id}</small>
      </label>;
    })}
    <button disabled={busy || !ids.length} onClick={() => apply(ids)}>
      {t("仅处理所选设备并继续", "Resume on selected devices")}</button>
  </details>;
}

export function DeviceProgress({ run, busy, manage }: {
  run: Mission; busy?: boolean; manage?: (action: "refreshJob" | "stopJob", job: string) => void;
}) {
  const t = useText();
  const [stopping, confirm] = useState("");
  const labels = {
    starting: t("正在派发", "Sending"), running: t("执行中", "Running"), waiting: t("对端待确认", "Needs input"),
    completed: t("已返回结果", "Response received"), failed: t("执行失败", "Failed"), stopped: t("已停止", "Stopped"),
    unknown: t("结果未知", "Unknown outcome"), stopping: t("等对端确认停止", "Stopping"),
  };
  const devices = [...(run.inventory ?? [])];
  for (const job of run.jobs ?? []) {
    if (!devices.some(d => d.id === job.device)) devices.push({ id: job.device, name: job.name, online: false, self: false,
      enabled: false, ready: false, maxMode: "", projects: [] });
  }
  const localResult = run.toolRuns?.findLast(row => ["project_status", "project_shell", "project_apply"].includes(row.action.tool));
  const pending = run.pendingTool;
  const terminal = run.status === "passed" || run.status === "cancelled";
  const followup = pending?.tool === "send_to_dispatch" ? run.jobs?.find(j => j.id === pending.job) : undefined;
  const focused = terminal || run.waiting === "operation";
  const involved = new Set(run.jobs?.map(j => j.device));
  if (pending?.tool === "dispatch_to_device") involved.add(pending.device);
  if (localResult || pending?.tool === "project_shell" || pending?.tool === "project_apply") {
    for (const d of devices) if (d.self) involved.add(d.id);
  }
  const active = focused && involved.size ? devices.filter(d => involved.has(d.id)) : devices;
  const other = focused && involved.size ? devices.filter(d => !involved.has(d.id)) : [];
  function caption(d: typeof devices[number], hasJobs: boolean) {
    if (run.deviceScope && !run.deviceScope.includes(d.id)) return t("本次已排除", "Excluded");
    if (d.id === followup?.device) return t("等你批准追加指令", "Follow-up needs approval");
    if ((pending?.tool === "dispatch_to_device" && pending.device === d.id) ||
        (d.self && (pending?.tool === "project_shell" || pending?.tool === "project_apply"))) return t("等你批准", "Awaiting approval");
    if (d.self) {
      if (!localResult) return terminal ? t("本机", "This device") : t("本机待检查", "Local check pending");
      if (localResult.state === "done") return t("本机已返回", "Local result received");
      if (localResult.state === "running") return t("本机执行中", "Running locally");
      return t("本机需检查", "Check local result");
    }
    if (hasJobs) return "";
    if (!d.online) return t("离线", "Offline");
    if (!d.enabled) return t("未开放派活", "Dispatch disabled");
    if (!d.ready) return t("T3 未就绪", "T3 unavailable");
    if (!d.projects.length) return t("项目未开放", "No shared projects");
    return terminal ? t("在线", "Online") : t("尚未派发", "Not dispatched");
  }
  function row(d: typeof devices[number]) {
    const jobs = run.jobs?.filter(j => j.device === d.id);
    return <div className="ms-device" key={d.id}><div className="ms-row"><Icon name="monitor" size={16}/><bdi>{d.name}</bdi>
      <small>{caption(d, !!jobs?.length)}</small></div>
      {jobs?.map(j => <details key={j.id} open={["waiting", "failed", "unknown"].includes(j.state)}>
        <summary><em data-kind={j.state}>{followup?.id === j.id && j.state === "completed" ? t("上轮已返回", "Previous response") : labels[j.state]}</em> · {j.projectName} · {j.title}</summary>
        {j.approvedInstruction && <>
          <small>{t("已批准的指令", "Approved instruction")}</small><pre>{j.approvedInstruction}</pre>
          <small>{t("对端回复", "Remote response")}</small>
        </>}
        <p className="ms-plain">{j.summary}</p>
        {j.link?.startsWith("https://") && <a href={j.link} rel="noopener noreferrer" target="_blank">{t("打开执行会话", "Open session")}</a>}
        {!j.link && j.state === "waiting" && <p>{t("请在对端 T3 打开会话", "Open this session in T3 on the remote device")} · {j.title}</p>}
        {manage && ["paused", "failed", "cancelled"].includes(run.status) &&
          !["stopped", "completed", "failed"].includes(j.state) && <div className="ms-row">
            <button disabled={busy} onClick={() => { confirm(""); manage("refreshJob", j.id); }}>{t("刷新结果", "Refresh result")}</button>
            {stopping === j.id ? <>
              <button disabled={busy} onClick={() => confirm("")}>{t("返回", "Back")}</button>
              <button className="ms-danger" disabled={busy} onClick={() => { confirm(""); manage("stopJob", j.id); }}>
                {t("确认停止对端任务", "Confirm remote stop")}</button>
            </> : <button className="ms-danger" disabled={busy} onClick={() => confirm(j.id)}>
              {t("停止对端任务", "Stop remote task")}</button>}
          </div>}
      </details>)}
    </div>;
  }
  return <section className="ms-devices">
    <h3>{terminal && !involved.size ? t("设备清单", "Device list") : t("设备进展", "Devices")} · {active.length}</h3>
    {active.map(row)}
    {!!other.length && <details><summary>{t("其他设备", "Other devices")} · {other.length}</summary>{other.map(row)}</details>}
  </section>;
}

function Stages({ run }: { run: Mission }) {
  const t = useText();
  return <>
    {run.sprints.length > 0 && run.waiting === "plan" && <h3>{t("执行计划", "Plan")}</h3>}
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
        {s.candidate && <details><summary>{t("待验收结果", "Pending review")}</summary><MarkdownView tables source={s.candidate}/></details>}
        {s.attempts.slice().reverse().map(a => <details key={a.attempt}>
          <summary>{t("第 " + a.attempt + " 轮", "Attempt " + a.attempt)} · {a.passed ? t("通过", "Passed") : t("未通过", "Failed")}</summary>
          <p>{a.feedback}</p>
          {a.grades.map(g => <p key={g.criterionId}>{g.passed ? "✓" : "×"} {s.criteria.find(c => c.id === g.criterionId)?.description} · {g.score} · {g.feedback}</p>)}
          {a !== latest && a.evidence && <Proof items={a.evidence}/>}
          {a.checks.map(c => <p key={c}>{c}</p>)}
          <MarkdownView tables source={a.answer}/>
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

function Files({ files, quote }: { files: MissionProposal[]; quote?: ((text: string) => void) | undefined }) {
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
      {quote && <button onMouseDown={e => e.preventDefault()} onClick={e => {
        const selection = window.getSelection();
        const part = !selection?.isCollapsed && e.currentTarget.closest("details")?.contains(selection?.anchorNode ?? null) ? String(selection) : "";
        quote(part ? f.path + "\n" + part : f.path);
      }}><Icon name="quote" size={13}/>{t("引用", "Quote")}</button>}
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
