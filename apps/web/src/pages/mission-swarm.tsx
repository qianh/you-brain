// Port of Alma desktop-native/internal/app/hdc_swarm.go (MIT).
// Copyright (c) 2025–2026 yetone. See packages/core/src/harness/LICENSE.alma.
import { useEffect, useRef, useState, type ComponentProps } from "react";
import type { Mission } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { Board } from "./mission-controls.js";

type Workers = Mission["board"];
type Posts = NonNullable<Mission["posts"]>;
type Props = Omit<ComponentProps<typeof Board>, "selected"> & { group: (memberId: string, message?: string) => void };
const states = ["working", "waiting", "blocked", "done"] as const;

export function Swarm(props: Props) {
  const { run, busy, group } = props;
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const [tab, show] = useState(0);
  const [selected, select] = useState("");
  const [channel, change] = useState<string>();
  const [text, write] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const groups = Array.from(new Set(run.board.map(m => m.group ?? "")));
  const current = channel !== undefined && groups.includes(channel) ? channel : groups.at(-1);
  const workers = run.board.filter(m => (m.group ?? "") === current);
  const posts = (run.posts ?? []).filter(p => p.group === current);
  const latest = posts.at(-1);
  useEffect(() => {
    if (tab === 1) tail.current?.scrollIntoView({ block: "nearest" });
    if (latest?.from === "user" && latest.to === "all") write(old => old.trim() === latest.message ? "" : old);
  }, [tab, latest?.seq]);
  if (!workers.length) return null;
  const lead = workers.find(m => m.group && !m.device && m.state === "working");
  const labels = { working: t("执行中", "Working"), waiting: t("等待", "Waiting"),
    blocked: t("受阻", "Blocked"), done: t("完成", "Done") };
  const count = (state: string) => workers.filter(m => m.state === state).length;
  const n = count("done");
  const name = (id: string) => workers.find(m => m.id === id)?.job ??
    (id === "user" ? t("我", "Me") : id === "lead" ? t("主控", "Lead") : t("全组", "All"));
  function member(id: string) { select(id); show(2); }
  return <>
    <button className="ms-swarm-strip" type="button" aria-label={t("打开协作面板", "Open the swarm")}
      onClick={() => { show(0); dialog.current?.showModal(); }}>
      <span>{workers.slice(0, 8).map(m => <i key={m.id} data-state={m.state}/>)}
        {workers.length > 8 && "+" + (workers.length - 8)}</span>
      <b>{run.title}</b>
      <small>{n === workers.length ? labels.done : labels.working + " " + count("working") + " · " + labels.waiting + " " + count("waiting")}</small>
      {!!count("blocked") && <em>{t("需关注", "Needs you")}</em>}
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="10" cy="10" r="8" opacity=".15"/><circle cx="10" cy="10" r="8" pathLength="100"
          transform="rotate(-90 10 10)" strokeDasharray={100 * n / workers.length + " 100"}/></svg>
      {n}/{workers.length} <span>›</span>
    </button>
    <dialog ref={dialog} className="ms-swarm" aria-label={run.title} onClick={e => {
      if (e.target === e.currentTarget) e.currentTarget.close();
    }}>
      <header><b>{run.title}</b>
        {groups.length > 1 && <select value={current} aria-label={t("协作组", "Team")} onChange={e => {
          change(e.target.value); select(""); write("");
        }}>{groups.map((g, i) => <option key={g} value={g}>{t("协作组 ", "Team ")}{i + 1}</option>)}</select>}
        <nav>{[t("概览", "Overview"), t("看板", "Board"), t("成员", "Members"), t("关系图", "Graph")].map((label, i) =>
          <button key={i} aria-pressed={tab === i} onClick={() => show(i)}>{label}</button>)}</nav>
        <button aria-label={t("关闭", "Close")} onClick={() => dialog.current?.close()}>×</button>
      </header>
      <article key={current}>
        {tab === 0 && <>
          <div className="ms-swarm-stats">{states.map(state => <div key={state}>
            <small>{labels[state]}</small><strong>{count(state)}</strong></div>)}</div>
          {states.map(state => count(state) > 0 && <section key={state}>
            <h4>{labels[state]} · {count(state)}</h4>
            {workers.filter(m => m.state === state).map(m => <button className="ms-worker" key={m.id} onClick={() => member(m.id)}>
              <i data-state={state}/><b>{m.job}</b><small>{m.model || m.device}</small> ›
            </button>)}
          </section>)}
          {lead && <button disabled={busy} onClick={() => {
            if (window.confirm(t("停止本组所有执行中的成员？", "Stop every active worker in this group?"))) group(lead.id);
          }}>{t("结束协作组", "End swarm")}</button>}
        </>}
        {tab === 1 && <>
          {!posts.length && <small>{t("还没有协作消息", "No messages yet")}</small>}
          {posts.map(p => <section key={p.seq}>
            <small>{name(p.from)} → {name(p.to)} · {new Date(p.at).toLocaleTimeString()}</small>
            <p className="ms-plain">{p.message}</p>
          </section>)}<div ref={tail}/>
        </>}
        {tab === 2 && <Board run={{...run, board: workers, posts: []}} selected={selected} busy={busy} send={props.send}/>}
        {tab === 3 && <Graph workers={workers} posts={posts} name={name} member={member} replay={t("回放", "Replay")}/>}
      </article>
      {tab === 1 && lead && <form onSubmit={e => { e.preventDefault(); if (!busy && text.trim()) group(lead.id, text.trim()); }}>
        <textarea disabled={busy} maxLength={2000} rows={2} placeholder={t("发给全组…", "Post to the board…")}
          value={text} onChange={e => write(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); }
          }}/>
        <button disabled={busy || !text.trim()}>{t("发送", "Send")}</button>
      </form>}
    </dialog>
  </>;
}

function Graph({ workers, posts, member, name, replay }: {
  workers: Workers; posts: Posts; member: (id: string) => void; name: (id: string) => string; replay: string;
}) {
  const [step, seek] = useState<number>();
  useEffect(() => {
    if (step === undefined) return;
    const tick = setTimeout(() => seek(step < posts.length ? step + 1 : undefined), 260);
    return () => clearTimeout(tick);
  }, [step, posts.length]);
  const nodes = new Map([["lead", { x: 240, y: 248, r: 21 }]]);
  workers.forEach((m, i) => {
    const angle = -Math.PI / 2 + Math.PI * (2*i + Number(workers.length > 1)) / workers.length;
    nodes.set(m.id, { x: 240 + 144 * Math.cos(angle), y: 248 + 144 * Math.sin(angle), r: 17 });
  });
  if (posts.some(p => p.from === "user" || p.to === "user")) nodes.set("user", { x: 240, y: 30, r: 14 });
  const edges = new Map<string, { path: string; weight: number; seq: number }>();
  const visible = posts.slice(0, step);
  for (const p of visible) {
    const a = nodes.get(p.from);
    if (!a) continue;
    for (const dest of p.to === "all" ? ["lead", ...workers.map(m => m.id)] : [p.to]) {
      const b = nodes.get(dest);
      if (!b || b === a) continue;
      const key = p.from + "/" + dest;
      const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy);
      const x0 = a.x + dx * (a.r + 3) / l, y0 = a.y + dy * (a.r + 3) / l;
      const x1 = b.x - dx * (b.r + 4) / l, y1 = b.y - dy * (b.r + 4) / l;
      edges.set(key, { seq: p.seq, weight: (edges.get(key)?.weight ?? 0) + 1,
        path: ["M", x0, y0, "Q", (x0 + x1) / 2 - dy * .14, (y0 + y1) / 2 + dx * .14, x1, y1].join(" ") });
    }
  }
  return <div className="ms-swarm-graph">
    <svg viewBox="0 0 480 480" fill="currentColor">
      {Array.from(nodes, ([id, a]) => id !== "user" && <line key={id} x1="240" y1="248" x2={a.x} y2={a.y}
        stroke="currentColor" opacity=".18" strokeDasharray="3 4"/>)}
      {Array.from(edges, ([key, e]) => <g key={key}>
        <path d={e.path} fill="none" stroke="currentColor" opacity=".48" strokeWidth={Math.min(5, Math.sqrt(e.weight))}/>
        {e.seq === visible.at(-1)?.seq && <circle key={e.seq} r="3" opacity="0"><animate attributeName="opacity" values="1;1;0" dur=".6s"/><animateMotion dur=".6s" path={e.path}/></circle>}
      </g>)}
      {Array.from(nodes, ([id, a]) => {
        const worker = workers.find(m => m.id === id);
        return <g key={id} transform={"translate(" + a.x + " " + a.y + ")"} textAnchor="middle"
          role={worker ? "button" : undefined} tabIndex={worker ? 0 : undefined} aria-label={name(id)}
          onClick={() => worker && member(id)} onKeyDown={e => { if (worker && e.key === "Enter") member(id); }}>
          <title>{name(id)}</title><circle r={a.r} fill="var(--surface)" stroke="currentColor" strokeOpacity=".4"/>
          <text y="5" fontSize="14">{worker?.state === "done" ? "✓" : name(id).slice(0, 1)}</text>
          <text y={a.r + 15} fontSize="12">{name(id).slice(0, 11)}</text>
        </g>;
      })}
    </svg>
    {!!posts.length && <button onClick={() => seek(0)}>{replay} · {visible.length}/{posts.length}</button>}
  </div>;
}
