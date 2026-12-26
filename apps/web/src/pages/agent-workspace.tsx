import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationRequest, ConversationView } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { BrandMark, Icon } from "../components/icons.js";
import { MarkdownView } from "../components/ui.js";
import { usePageActive } from "../page-active.js";
import { resolveAppearance } from "./deck-terminal-font.js";
import { sessionTitle, type Session } from "./deck-tty7-sessions.js";
import { ChoiceList } from "./agent-choices.js";
import "./agent-design.css";
import "./agent-workspace.css";

const Missions = lazy(() => import("./missions.js"));
const Terminal = lazy(() => import("./deck-tty7-terminal.js").then(m => ({ default: m.DeckTty7Terminal })));
type Target = { pane: number; device: string | null };
type Row = Target & { name: string; item: Session };
const groups = ["waiting", "working", "settled"] as const;
const groupOf = (s: Session) => s.status === "waiting" || s.status === "working" ? s.status : "settled";
const keyOf = (target: Target) => JSON.stringify([target.device, target.pane]);
const statusLabel = (s: string | null, en: boolean) => ({
  waiting: en ? "Needs you" : "等你处理", working: en ? "Working" : "执行中",
  settled: en ? "Settled" : "已完成与空闲", done: en ? "Done" : "已完成",
}[s ?? ""] ?? (en ? "Idle" : "空闲"));

export function AgentWorkspace({ initial, tasks = false, onClose, onOpenMissions }: {
  initial?: Target;
  tasks?: boolean | { id: string };
  onClose: () => void;
  onOpenMissions?: () => void;
}) {
  const { client, language } = useDaemon();
  const en = language === "en";
  const active = usePageActive();
  const [missions, showMissions] = useState(!!tasks);
  const openMissions = onOpenMissions ?? (() => showMissions(true));
  useEffect(() => { if (tasks) showMissions(true); }, [tasks]);
  const [rows, setRows] = useState<Row[]>([]);
  const [failures, setFailures] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [target, select] = useState<Target | null>(initial ?? null);
  const [query, search] = useState("");
  const [terminal, showTerminal] = useState(false);
  useEffect(() => {
    if (!active || missions) return;
    let dead = false;
    let timer: number;
    async function load() {
      if (!document.hidden) {
        const dispatch = await client.dispatchDevices?.().catch(() => null);
        const devices = [{ id: null as string | null, name: dispatch?.self.name || (en ? "Local" : "本机") },
          ...(dispatch?.devices ?? []).filter(d => d.online && !d.self && d.enrolled && d.dispatch?.viewT3 && !d.id.startsWith("android-"))];
        if (dead) return;
        const results = await Promise.all(devices.map(async d => {
          const result = await client.deckTty7Sessions(d.id).catch(() => null);
          if (!result?.available) return { name: d.name, rows: [] as Row[], failed: true };
          const list = result.sessions.filter(s => !s.hibernated).map(item => ({ pane: item.pane, device: d.id, name: d.name, item }));
          return { name: d.name, rows: list, failed: false };
        }));
        if (dead) return;
        setRows(results.flatMap(r => r.rows));
        setFailures(results.filter(r => r.failed).map(r => r.name));
        setLoading(false);
      }
      if (!dead) timer = window.setTimeout(load, 6000);
    }
    void load();
    return () => { dead = true; clearTimeout(timer); };
  }, [client, active, en, missions]);
  const current = rows.find(row => target && keyOf(row) === keyOf(target));
  const matches = rows.filter(r => [r.name, r.item.agent, r.item.cwd, sessionTitle(r.item)].join(" ").toLowerCase().includes(query.toLowerCase().trim()));
  const original = initial && target && keyOf(initial) === keyOf(target);
  if (missions) return <Suspense fallback={null}><Missions target={typeof tasks === "object" ? tasks : null} onClose={onClose} onBack={() => showMissions(false)} /></Suspense>;
  return <section className="agent-room" data-open={!!target} role="dialog" aria-label={en ? "Agent conversations" : "跨设备会话"}>
    <aside>
      <header><BrandMark size={23}/><strong>{en ? "Conversations" : "全部会话"}</strong><button onClick={onClose}>{en ? "Close" : "关闭"}</button></header>
      <button className="agent-missions" onClick={openMissions}><Icon name="sparkles"/>{en ? "Autonomous tasks" : "自主任务"}<Icon name="chevron-right" size={15}/></button>
      <label className="ub-search"><Icon name="search" size={15}/>
        <input type="search" aria-label={en ? "Search sessions" : "搜索会话"} placeholder={en ? "Project, device or agent" : "搜索项目、设备或助手"} value={query} onChange={e => search(e.target.value)} />
      </label>
      {groups.map(group => {
        const items = matches.filter(r => groupOf(r.item) === group);
        if (!items.length) return null;
        return <section key={group}><h4>{statusLabel(group, en)}<span>{items.length}</span></h4>
          {items.map(row => <button className="agent-row" key={keyOf(row)} data-state={group}
            aria-pressed={!!target && keyOf(row) === keyOf(target)} onClick={() => { select(row); showTerminal(false); }}>
            <i /><span><b>{sessionTitle(row.item)}</b><small>{row.name} · {row.item.agent || "Shell"} · %{row.pane}</small></span>
          </button>)}</section>;
      })}
      {!matches.length && <p>{loading ? "…" : en ? "No sessions" : "暂无匹配会话"}</p>}
      {failures.length > 0 && <p>{failures.join(" · ")} {en ? "unavailable" : "暂不可用"}</p>}
    </aside>
    <main>
      <header>
        <button className="agent-back" onClick={() => { select(null); showTerminal(false); }}>‹ {en ? "All" : "全部"}</button>
        <strong>{current ? sessionTitle(current.item) : target ? "%" + target.pane : en ? "Agent workspace" : "跨设备会话"}</strong>
        {target && <button className="agent-mobile-missions" onClick={openMissions}>{en ? "Tasks" : "自主任务"}</button>}
        {target && <button onClick={() => original ? onClose() : showTerminal(!terminal)}><Icon name="terminal" size={14} />{terminal ? en ? "Chat" : "对话" : en ? "Terminal" : "原终端"}</button>}
        <button onClick={onClose} aria-label={en ? "Close" : "关闭"}><Icon name="x" size={16}/></button>
      </header>
      {!target ? <div className="agent-blank">{en ? "Select a session to read and reply" : "选择一个会话，查看进展或直接回复"}</div>
        : terminal ? <div className="deck-term-body"><Suspense fallback={null}><Terminal key={keyOf(target)} pane={target.pane} deviceId={target.device} appearance={resolveAppearance(null, null)} /></Suspense></div>
        : active && <Chat key={keyOf(target)} target={target} />}
    </main>
  </section>;
}

function Chat({ target }: { target: Target }) {
  const { client, language } = useDaemon();
  const en = language === "en";
  const [view, update] = useState<ConversationView>();
  const [error, report] = useState("");
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, reload] = useState(0);
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<string>();
  const safePreview = useMemo(() => preview == null ? undefined : previewDocument(preview), [preview]);
  const history = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const storageKey = view ? "ub.conversation." + JSON.stringify([target.device, view.session]) : "";
  const { pane, device } = target;
  useEffect(() => {
    let dead = false;
    let timer: number;
    async function poll() {
      if (!document.hidden && !busy) {
        try {
          const result = await client.conversation({ action: "read", pane }, device);
          if (!result.ok || !result.view) throw new Error(result.ok ? "…" : result.error);
          if (!dead) { update(result.view); setOffline(false); }
        } catch (e) { if (!dead) { setOffline(true); report(String(e)); } }
      }
      if (!dead) timer = window.setTimeout(poll, 3500);
    }
    void poll();
    return () => { dead = true; clearTimeout(timer); };
  }, [client, pane, device, refresh, busy]);
  useEffect(() => {
    try { setDraft(localStorage.getItem(storageKey) ?? ""); } catch { setDraft(""); }
    setPreview(undefined);
    follow.current = true;
  }, [storageKey]);
  const t = view?.transcript;
  useEffect(() => {
    if (follow.current && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [t?.updatedAt, view?.recap, storageKey]);
  function edit(text: string) {
    setDraft(text);
    try { if (text) localStorage.setItem(storageKey, text); else localStorage.removeItem(storageKey); } catch { /* private mode */ }
  }
  async function send(input: ConversationRequest) {
    if (busy || offline) return;
    setBusy(true); report("");
    try {
      const r = await client.conversation(input, device);
      if (!r.ok) throw new Error(r.error);
      if (input.action === "send" || input.action === "queue") {
        // A slower response from a closed view must not erase a newer draft.
        try {
          if (localStorage.getItem(storageKey) === draft) localStorage.removeItem(storageKey);
        } catch { /* private mode */ }
        setDraft("");
      }
      if (input.action === "cancel" && view?.pending) edit([view.pending.text, draft].filter(Boolean).join("\n"));
      follow.current = true;
    } catch (e) { report(String(e)); } finally { setBusy(false); reload(n => n + 1); }
  }
  function submit() {
    if (!view || !draft.trim() || (!view.canQueue && !view.canSend)) return;
    void send({ action: view.canQueue ? "queue" : "send", pane, stamp: view.stamp, text: draft.trim() });
  }
  return <>
    <div className="agent-history" ref={history} onScroll={e => {
      const el = e.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    }}>
      {!view && !offline && <p>…</p>}
      {view && <div className="agent-meta" data-state={view.status}><i/>{view.agent} · {statusLabel(view.status, en)} {t?.topic && " · " + t.topic}</div>}
      {view && !t && <p>{en ? "No matching local transcript yet. Use the terminal for live output." : "尚未匹配到本机采集的对话，可切到原终端查看实时输出。"}</p>}
      {t?.truncated && <small>{en ? "Recent messages" : "仅展示最近的内容"}</small>}
      {t?.turns.map((turn, i) => <article key={i} data-role={turn.role}>
        {turn.role === "user" ? turn.text : <Answer text={turn.text} preview={setPreview} en={en}/>}
      </article>)}
      {view?.recap && <div className="agent-recap"><b><Icon name="activity"/>{en ? "Recap" : "最近进展"}</b><p>{view.recap}</p></div>}
      {t?.sessionKey && (view?.status === "idle" || view?.status === "done") && <Lesson key={view.session}
        sessionKey={t.sessionKey} topicId={t.topicId} topic={t.topic} recap={view.recap}
        source={t.turns.findLast(turn => turn.role === "assistant")?.text} en={en} />}
      {t?.next && <p className="agent-next">{en ? "Next · " : "下一步 · "}{t.next}</p>}
    </div>
    {preview != null && <div className="agent-preview"><header><strong>{en ? "Offline preview" : "离线预览"}</strong><button onClick={() => setPreview(undefined)}>{en ? "Back" : "返回对话"}</button></header>
      <iframe title="Preview" sandbox="" referrerPolicy="no-referrer" srcDoc={safePreview} /></div>}
    <section className="agent-compose">
      {error && <div role="alert">{error}<button onClick={() => { report(""); reload(n => n + 1); }}>{en ? "Refresh" : "刷新"}</button></div>}
      {view && <><ChoiceList view={view} disabled={busy || offline} choose={index => void send({ pane, action: "choose", index, stamp: view.stamp })}/>
        {view.pending && <div className="agent-queue">{view.pending.error || (en ? "Queued" : "已排队")} · {view.pending.text}
          <button disabled={busy || offline} onClick={() => void send({ action: "cancel", pane, session: view.session, id: view.pending!.id })}>{en ? "Take back" : "取回草稿"}</button></div>}
        <form onSubmit={e => { e.preventDefault(); submit(); }}>
          <textarea rows={2} disabled={busy} maxLength={32000} value={draft} onChange={e => edit(e.target.value)}
            placeholder={view.canQueue ? en ? "Queue a follow-up" : "输入下一条消息，本轮完成后发送" : view.canSend ? en ? "Message this session" : "回复原会话 · Shift + Enter 换行" : en ? "Draft · use choices or terminal" : "可暂存草稿，操作请使用选项或原终端"}
            onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } }}/>
          <button className="agent-submit" disabled={busy || offline || !draft.trim() || (!view.canSend && !view.canQueue)}>{view.canQueue ? en ? "Queue" : "排队" : en ? "Send" : "发送"}<Icon name={view.canQueue ? "clock" : "arrow-up"} size={16}/></button>
        </form></>}
    </section>
  </>;
}

function Answer({ text, preview, en }: { text: string; preview: (source: string) => void; en: boolean }) {
  const chunks = text.split(/(\x60{3}[^\n]*\n[\s\S]*?\x60{3})/g);
  return <>{chunks.map((part, i) => {
    if (i % 2 === 0) return <MarkdownView source={part} key={i}/>;
    const [lang = "", ...lines] = part.slice(3,-3).split("\n");
    const source = lines.join("\n");
    return <div key={i} className="agent-code">
      {/^(html|svg)$/i.test(lang.trim()) && <button onClick={() => preview(source)}>{en ? "Preview" : "预览"}</button>}
      <details><summary>{lang || "Code"} · {lines.length} {en ? "lines" : "行"}</summary><pre>{source}</pre></details>
    </div>;
  })}</>;
}

// Inert parsing first. Even a sandboxed frame may navigate itself via a refresh or link.
function previewDocument(source: string) {
  const template = document.createElement("template");
  template.innerHTML = source;
  template.content.querySelectorAll("script,iframe,frame,object,embed,meta,base,link,form,template,animate,animateMotion,animateTransform,set,foreignObject").forEach(node => node.remove());
  for (const node of template.content.querySelectorAll("*")) {
    for (const name of node.getAttributeNames()) {
      if (/^on|^(?:action|formaction|target|srcset|ping|srcdoc|poster|background)$/i.test(name)
        || (/^(?:href|xlink:href|src)$/i.test(name) && !/^(?:#|data:image\/)/i.test(node.getAttribute(name) ?? ""))) {
        node.removeAttribute(name);
      }
    }
  }
  return '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">' + template.innerHTML;
}

function Lesson({ sessionKey, topicId, topic, source, recap, en }: {
  sessionKey: string; topicId: string | undefined; topic: string | undefined;
  source: string | undefined; recap: string | null; en: boolean;
}) {
  const { client } = useDaemon();
  const [draft, change] = useState<{ text: string; quote: string }>();
  const [saved, done] = useState(false);
  const [busy, pending] = useState(false);
  const [error, report] = useState("");
  async function save() {
    if (busy || !draft?.text.trim()) return;
    pending(true);
    try {
      await client.rememberLesson({
        text: draft.text.trim(), kind: "lesson", explicit: true, origin: "user",
        scope: topicId ? { type: "topic", id: topicId } : { type: "global" },
        ...(draft.quote ? { sessionKey, quote: draft.quote } : {}),
      });
      done(true);
    } catch (e) { report(String(e)); } finally { pending(false); }
  }
  if (saved) return <small>{en ? "Saved to memory" : "经验已保存到记忆条目"}</small>;
  if (!source?.trim()) return null;
  if (!draft) return <button onClick={() => change({ text: recap || "", quote: source.trim().slice(0, 500) })}>
    {en ? "Review and remember" : "复盘并记住经验"}</button>;
  return <div className="agent-lesson">
    <b>{en ? "Lesson" : "下次遇到类似任务，应该怎么做？"}</b>
    <small>{topicId ? topic || (en ? "Current topic" : "当前话题") : en ? "Global memory" : "全局记忆"}</small>
    <textarea rows={3} value={draft.text} disabled={busy} maxLength={1000} onChange={e => change({ ...draft, text: e.target.value })}/>
    <details><summary>{en ? "Attached source" : "随经验保存的来源摘录"}</summary>{draft.quote}</details>
    {error && <p role="alert">{error}</p>}
    <button disabled={busy || !draft.text.trim()} onClick={() => void save()}>{en ? "Save to memory" : "保存到记忆"}</button>
    <button disabled={busy} onClick={() => { change(undefined); report(""); }}>{en ? "Cancel" : "取消"}</button>
  </div>;
}
