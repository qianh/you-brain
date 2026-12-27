// hds_sidebar.go, hds_wsstyle.go and hds_attention.go (Alma e41fc31d).
// MIT © 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
import { useEffect, useRef, useState } from "react";
import type { MissionSummary } from "@you-brain/core/http/types.js";
import type { MissionSplit } from "./mission-split.js";
import { prefs } from "../lib/prefs.js";
import { useDaemon } from "../daemon-context.js";
import { BrandMark, Icon, SourceIcon, isSourceIcon } from "../components/icons.js";

// hdsSearchMatch folds accents and matches every word, in any order.
export function localMatch(term: string, item: MissionSummary) {
  const fold = (text: string) => text.normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC").toLowerCase();
  const hay = fold([item.title, item.project, item.provider].join("\n"));
  return fold(term.trim()).split(/\s+/u).every(word => hay.includes(word));
}

export function sections(items: MissionSummary[], byProject: boolean) {
  const visible = items.filter(item => !item.archived);
  const now = Date.now();
  const later = visible.filter(item => (item.laterUntil ?? 0) > now).sort((a, b) => a.laterUntil! - b.laterUntil!);
  const active = visible.filter(item => (item.laterUntil ?? 0) <= now);
  const pending = (m: MissionSummary) => m.needsInput || m.status === "failed";
  const pinned = active.filter(item => item.pinned);
  const attention = active.filter(pending);
  const rest = active.filter(item => !item.pinned && !pending(item));
  const working = (m: MissionSummary) => m.status === "running" || m.status === "scheduled";
  const jobs = byProject ? [] : rest.filter(working);
  const projects = new Map<string | null, MissionSummary[]>();
  for (const task of rest) {
    if (!byProject && working(task)) continue;
    const group = projects.get(task.project) ?? [];
    group.push(task);
    projects.set(task.project, group);
  }
  return { pinned, attention, jobs, projects, later, archived: items.filter(item => item.archived) };
}

export type Patch = Partial<Pick<MissionSummary, "pinned" | "archived" | "laterUntil" | "title">>;

export function MissionSidebar({ busy, items, projects, selected, host, local, onBack, open, create, toggle, settings,
  organize, state, width, resize, onWorkspace, hasDraft, split, boards }: {
  boards?: (() => void) | undefined;
  split?: MissionSplit | undefined;
  busy: boolean; items: MissionSummary[]; projects: string[]; selected: string; host: React.ReactNode; local: boolean;
  onBack: (() => void) | undefined; open: (id: string) => void; create: (name?: string) => void; toggle: () => void;
  settings: () => void; organize: ((task: MissionSummary, patch: Patch) => void) | undefined;
  state: (item: MissionSummary) => string; width: number; resize: (w: number) => void; onWorkspace: (name: string) => void;
  hasDraft: boolean;
}) {
  const { language, client } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const [query, filter] = useState("");
  const [search, showSearch] = useState(false);
  const [workspace, setWorkspace] = useState("");
  const [byProject, group] = useState(() => prefs.getItem("you-brain.missions.group") === "workspace");
  const [attentionOnly, restrict] = useState(false);
  const styles = {
    chips: t("标签", "Chips"), cards: t("卡片", "Cards"), deck: t("叠放", "Deck"),
    dropdown: t("下拉列表", "Dropdown"), tree: t("树形", "Tree"),
  };
  const [style, switchStyle] = useState(() => {
    const saved = prefs.getItem("you-brain.missions.workspaceStyle");
    return saved && Object.hasOwn(styles, saved) ? saved : "chips";
  });
  const [menu, pop] = useState<{ left: number; top: number; task?: MissionSummary }>();
  const [editing, rename] = useState<MissionSummary>();
  const [collapsed, fold] = useState<Record<string, boolean>>(() => {
    try {
      const saved = JSON.parse(prefs.getItem("you-brain.missions.folds") || "{}");
      return { archived: true, ...saved };
    } catch { return { archived: true }; }
  });
  const aside = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const activeProject = style !== "tree" && workspace && projects.includes(workspace) ? workspace : "";
  const term = query.toLowerCase().trim();
  const [found, results] = useState<{ term: string; rows: MissionSummary[] }>();
  const supported = !!organize;
  useEffect(() => {
    if (!supported || !term) { results(undefined); return; }
    let alive = true;
    const timer = window.setTimeout(() => {
      void client.missionSearch(term).then(({ items }) => {
        if (alive && Array.isArray(items)) results({ term, rows: items });
      }).catch(() => { if (alive) results(undefined); });
    }, 220);
    return () => { alive = false; clearTimeout(timer); };
  }, [term, supported, client, items]);
  const hits = new Set(found?.term === term ? found.rows.map(item => item.id) : []);
  const matches = items.filter(item => (!activeProject || item.project === activeProject) && (hits.has(item.id) || !term || localMatch(term, item)));
  if (found?.term === term) {
    const known = new Set(items.map(item => item.id));
    for (const item of found.rows) if (!known.has(item.id) && (!activeProject || item.project === activeProject)) matches.push(item);
  }
  const { pinned, attention, jobs, projects: grouped, later, archived } = sections(matches, byProject || style === "tree");
  const focus = () => { showSearch(true); requestAnimationFrame(() => input.current?.focus()); };
  const choose = (name: string) => { setWorkspace(name); onWorkspace(name); };
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: PointerEvent) => { if (!(e.target as Element)?.closest(".ms-context-menu")) pop(undefined); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") pop(undefined); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", key); };
  }, [menu]);
  function show(x: number, y: number, task?: MissionSummary) {
    const rect = aside.current!.getBoundingClientRect();
    pop({ left: Math.max(4, Math.min(rect.width - 181, x - rect.left)), top: Math.max(4, Math.min(rect.height - (task ? 250 : 290), y - rect.top)), ...(task ? { task } : {}) });
  }
  function row(item: MissionSummary) {
    const until = (item.laterUntil ?? 0) > Date.now() ? new Date(item.laterUntil!) : undefined;
    const hot = item.needsInput || item.status === "failed";
    const running = item.status === "running";
    const source = item.provider === "codex-cli" ? "codex" : item.provider === "claude-cli" || item.provider === "claude" ? "claude-code" : item.provider ?? "";
    const badge = item.waiting === "operation" || item.waiting === "plan" || item.waiting === "verification" ?
      t("等你批准", "Needs approval") : item.status === "failed" || item.waiting === "blocked" ?
      t("受阻", "Blocked") : t("等你处理", "Needs input");
    const date = new Date(item.updatedAt);
    const dateLabel = date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) :
      date.toLocaleDateString([], { month: "short", day: "numeric" });
    if (editing?.id === item.id) return <form key={item.id} onSubmit={e => {
      e.preventDefault();
      const title = String(new FormData(e.currentTarget).get("title") ?? "").trim();
      if (title && title !== editing.title) organize?.(editing, { title });
      rename(undefined);
    }}>
      <input autoFocus name="title" maxLength={160} aria-label={t("重命名", "Rename")} defaultValue={editing.title} onBlur={() => rename(undefined)}
        onKeyDown={e => { if (e.key === "Escape") rename(undefined); }} onFocus={e => e.target.select()}/>
    </form>;
    return <div className="ms-side-row" key={item.id} data-current={item.id === selected || split?.has(item.id)}
      onContextMenu={e => { if (organize || split && item.id !== selected) { e.preventDefault(); show(e.clientX, e.clientY, item); } }}>
      <button type="button" className="ms-task" disabled={busy} draggable={!!split && !busy && selected !== item.id}
        onDragStart={e => split?.drag(e, item.id)} onDragEnd={() => { if (split) split.source.current = ""; }} data-running={running && !hot}
        title={[item.title, item.project, state(item)].filter(Boolean).join(" · ")} onClick={() => open(item.id)}>
        {isSourceIcon(source) ? <SourceIcon source={source} size={11}/> : <Icon name={item.pinned ? "bookmark" : item.archived ? "inbox" : "sparkles"} size={11}/>}
        <span>{item.title}</span>
        {until ? <time>{until.toDateString() !== new Date().toDateString() && t("明天 ", "Tomorrow ")}
          {until.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time> : hot ? <small><i/>{badge}</small> : running ? <Icon name="refresh" size={11}/> : <time>{dateLabel}</time>}
      </button>
      {(organize || split && item.id !== selected) && <button className="ms-row-more" disabled={busy} aria-label={t("更多操作", "More actions")} onClick={e => {
        const r = e.currentTarget.getBoundingClientRect(); show(r.right, r.bottom, item);
      }}><Icon name="more" size={13}/></button>}
    </div>;
  }
  function section(key: string, label: string, rows: React.ReactNode) {
    const open = !collapsed[key] || !!term;
    return <section key={key}>
      <button type="button" className="ms-group" aria-expanded={open} onClick={() => {
        const next = { ...collapsed, [key]: !collapsed[key] };
        fold(next); prefs.setItem("you-brain.missions.folds", JSON.stringify(next));
      }}>
        {label}<Icon name={open ? "chevron-down" : "chevron-right"} size={10}/>
      </button>
      {open && rows}
    </section>;
  }
  const tonight = new Date().setHours(20, 0, 0, 0);
  const tomorrow = new Date().setHours(33, 0, 0, 0);
  const target = menu?.task;
  const newTitle = hasDraft ? t("继续草稿", "Continue draft") : t("新任务", "New task");
  const change = (patch: Patch) => { pop(undefined); if (target) organize?.(target, patch); };
  const move = (w: number) => resize(Math.max(200, Math.min(500, w)));
  return <aside className="ms-side" ref={aside}>
    <div className="ms-side-top">
      <button type="button" aria-label={t("切换任务列表", "Toggle task list")} onClick={toggle}><Icon name="panel-left" size={15}/></button>
      <button type="button" title={t("搜索", "Search")} aria-label={t("搜索", "Search")} onClick={focus}><Icon name="search" size={15}/></button>
      {local && <button type="button" title={newTitle} aria-label={newTitle} disabled={busy} onClick={() => create(hasDraft ? undefined : activeProject)}><Icon name="pencil" size={15}/></button>}
    </div>
    <div className="ms-host">
      {host}<div className="ms-spacer"/>
      {(attention.length > 0 || attentionOnly) && <button type="button" title={t("只看待处理", "Show pending only")} aria-pressed={attentionOnly}
        onClick={() => restrict(!attentionOnly)}><Icon name="bell" size={11}/>{attention.length}</button>}
      <button aria-label={t("更多", "More")} onClick={e => {
        const r = e.currentTarget.getBoundingClientRect(); show(r.right, r.bottom);
      }}><Icon name="more" size={15}/></button>
    </div>
    {onBack && <nav>
      <button type="button" disabled={busy} onClick={onBack}><BrandMark size={13}/>{t("会话", "Chats")}</button>
      <button type="button" aria-current="page" onClick={() => aside.current?.querySelector(".ms-list")?.scrollTo({ top: 0 })}>
        <Icon name="sparkles" size={13}/>{t("自主任务", "Agents")}</button>
    </nav>}
    {search && <label className="ub-search"><Icon name="search" size={13}/>
      <input ref={input} type="search" maxLength={256} aria-label={t("搜索任务或项目", "Search tasks or projects")} placeholder={t("搜索任务或项目", "Search tasks or projects")}
        value={query} onChange={e => filter(e.target.value)} onKeyDown={e => {
          if (e.key === "Escape") { showSearch(false); filter(""); }
          if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy && matches[0]) open(matches[0].id);
        }}/>
      <button type="button" aria-label={t("关闭搜索", "Close search")} onClick={() => { showSearch(false); filter(""); }}><Icon name="x" size={13}/></button>
    </label>}
    <div className="ms-list">
      {projects.length > 0 && style !== "tree" && section("spaces", t("工作区", "Workspaces"),
        <WorkspacePicker key={style} style={style} projects={projects} items={items} selected={activeProject} busy={busy} choose={choose}/>)}
      {!attentionOnly && pinned.length > 0 && section("pinned", t("置顶", "Pinned"), pinned.map(row))}
      {attention.length > 0 && section("attention", t("等你处理", "Needs you"), attention.map(row))}
      {!attentionOnly && jobs.length > 0 && section("working", t("执行中", "Working"), jobs.map(row))}
      {!attentionOnly && style === "tree" && [...new Set([...projects, ...grouped.keys()])].map(name => {
        const rows = grouped.get(name) ?? [];
        if (term && !rows.length) return null;
        return <details key={name ?? ""} className="ms-tree" open={!!term || rows.some(m => m.id === selected) || undefined}>
          <summary><Icon name="folder" size={13}/>{name || t("独立任务", "Standalone")}<small>{rows.length}</small>
            {local && <button type="button" aria-label={newTitle} disabled={busy} onClick={e => {
              e.preventDefault(); create(name ?? "");
            }}><Icon name="plus" size={12}/></button>}
          </summary>
          {rows.map(row)}
        </details>;
      })}
      {!attentionOnly && style !== "tree" && grouped.size > 0 && section("settled", byProject ? t("项目", "Projects") : t("已结束与空闲", "Settled"), Array.from(grouped).map(([name, rows]) =>
        <div key={name || ""}>
          {!activeProject && <div className="ms-project">{name || t("独立任务", "Standalone")}
            {local && <button type="button" disabled={busy} aria-label={newTitle} onClick={() => create(name ?? "")}><Icon name="plus" size={11}/></button>}
          </div>}
          {rows.map(row)}
        </div>))}
      {!attentionOnly && later.length > 0 && section("later", t("稍后", "Later"), later.map(row))}
      {!attentionOnly && archived.length > 0 && section("archived", t("已归档", "Archived"), archived.map(row))}
      {(!matches.length || (attentionOnly && !attention.length)) && <p>{term ? t("没有匹配的任务", "No matching tasks") :
        attentionOnly ? t("暂无待处理任务", "All caught up") : t("暂无会话", "No conversations here yet")}</p>}
    </div>
    {local && <footer>
      <button type="button" disabled={busy} title={t("工具、技能和授权", "Tools, skills and permissions")} onClick={settings}><Icon name="settings" size={15}/></button>
    </footer>}
    {menu && <div className="ms-pop ms-context-menu" style={{ left: menu.left, top: menu.top }}>
      {target ? <>
        {split && selected !== target.id && (split.has(target.id) ?
          <button type="button" disabled={busy} onClick={() => { pop(undefined); split.close(target.id); }}>
            <Icon name="x" size={13}/>{t("关闭分栏", "Close split")}</button> : <>
          {split.fits("", "right") && <button type="button" disabled={busy} onClick={() => { pop(undefined); split.open(target.id, "right"); }}>
            <Icon name="columns" size={13}/>{t("在右侧打开", "Open on the right")}</button>}
          {split.fits("", "bottom") && <button type="button" disabled={busy} onClick={() => { pop(undefined); split.open(target.id, "bottom"); }}>
            <span className="ms-split-below"><Icon name="columns" size={13}/></span>{t("在下方打开", "Open below")}</button>}
        </>)}
        {organize && <>
        <button disabled={busy} onClick={() => { pop(undefined); rename(target); }}><Icon name="pencil" size={13}/>{t("重命名", "Rename")}</button>
        {!target.archived && <button disabled={busy} onClick={() => change({ pinned: !target.pinned })}><Icon name="bookmark" size={13}/>
          {target.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin")}</button>}
        {!target.archived && ((target.laterUntil ?? 0) > Date.now() ?
          <button disabled={busy} onClick={() => change({ laterUntil: 0 })}><Icon name="clock" size={13}/>{t("移回列表", "Move back")}</button> :
          <>
            <button disabled={busy} onClick={() => change({ laterUntil: Date.now() + 3_600_000 })}><Icon name="clock" size={13}/>{t("一小时后", "In an hour")}</button>
            {tonight - Date.now() > 7_200_000 && <button disabled={busy} onClick={() => change({ laterUntil: tonight })}><Icon name="moon" size={13}/>{t("今晚 20:00", "Tonight 20:00")}</button>}
            <button disabled={busy} onClick={() => change({ laterUntil: tomorrow })}><Icon name="sun" size={13}/>{t("明早 09:00", "Tomorrow 09:00")}</button>
          </>)}
        <button disabled={busy} onClick={() => change({ archived: !target.archived })}><Icon name="inbox" size={13}/>
          {target.archived ? t("取消归档", "Unarchive") : t("归档", "Archive")}</button>
        </>}
      </> : <>
        {boards && <button onClick={() => { pop(undefined); boards(); }}><Icon name="check-circle" size={13}/>{t("看板", "Boards")}</button>}
        <button onClick={() => { pop(undefined); focus(); }}><Icon name="search" size={13}/>{t("搜索", "Search")}</button>
        {style !== "tree" && <button onClick={() => { pop(undefined); group(!byProject); prefs.setItem("you-brain.missions.group", byProject ? "status" : "workspace"); }}><Icon name="folder" size={13}/>
          {byProject ? t("按状态分组", "Group by status") : t("按工作区分组", "Group by workspace")}</button>}
        <button onClick={() => { pop(undefined); restrict(!attentionOnly); }}><Icon name="bell" size={13}/>
          {attentionOnly ? t("显示全部", "Show all") : t("只看待处理", "Show pending only")}</button>
        <small>{t("工作区样式", "Workspace style")}</small>
        {Object.entries(styles).map(([key, label]) => <button type="button" key={key} onClick={() => {
          pop(undefined); switchStyle(key); prefs.setItem("you-brain.missions.workspaceStyle", key);
        }}><span>{label}</span>{key === style && <Icon name="check" size={12}/>}</button>)}
      </>}
    </div>}
    <div role="separator" aria-label={t("调整任务栏宽度", "Resize sidebar")} aria-orientation="vertical" tabIndex={0}
      aria-valuenow={width} aria-valuemin={200} aria-valuemax={500}
      onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e.clientX - aside.current!.getBoundingClientRect().left); }}
      onDoubleClick={() => move(256)} onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") move(width + (e.key === "ArrowLeft" ? -8 : 8)); }}/>
  </aside>;
}

// hdsWsChipsFolded, hdsWsCardsFolded and hdsWsDeckMaxPips.
export function workspaceEntries(projects: string[], selected: string, cards: boolean) {
  const all = ["", ...projects];
  const limit = cards ? 6 : 9;
  const shown = all.slice(0, all.length > limit + (cards ? 0 : 1) ? limit : all.length);
  if (selected && all.includes(selected) && !shown.includes(selected)) shown[shown.length - 1] = selected;
  return { all, shown, hidden: all.filter(name => !shown.includes(name)) };
}

function WorkspacePicker({ projects, style, items, selected, busy, choose }: {
  projects: string[]; style: string; items: MissionSummary[]; selected: string; busy: boolean; choose: (name: string) => void;
}) {
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const [expanded, expand] = useState(false);
  const [query, filter] = useState("");
  const card = style === "cards";
  const { all, shown, hidden } = workspaceEntries(projects, selected, card);
  const at = all.indexOf(selected);
  const label = (name: string) => name || t("全部", "All");
  const stats = new Map<string, { count: number; jobs: number; waiting: boolean }>();
  for (const item of items) {
    if (item.archived) continue;
    for (const key of item.project ? ["", item.project] : [""]) {
      const value = stats.get(key) ?? { count: 0, jobs: 0, waiting: false };
      value.count++;
      if (item.status === "running") value.jobs++;
      if (item.needsInput) value.waiting = true;
      stats.set(key, value);
    }
  }
  const info = (name: string) => {
    const w = stats.get(name);
    return <small>{w?.count ?? 0} {t("会话", "chats")}{w?.jobs ? " · " + w.jobs + t(" 执行中", " working") : ""}</small>;
  };
  const pick = (name: string) => { choose(name); filter(""); expand(false); };
  const menu = (names: string[]) => {
    const visible = names.filter(name => label(name).toLowerCase().includes(query.trim().toLowerCase()));
    return <div className="ms-ws-menu">
      {names.length >= 6 && <input autoFocus type="search" placeholder={t("筛选工作区", "Filter workspaces")} value={query}
        onChange={e => filter(e.target.value)} onKeyDown={e => {
          if (e.key === "Escape") expand(false);
          if (e.key === "Enter" && !e.nativeEvent.isComposing && visible[0] !== undefined) pick(visible[0]);
        }}/>}
      {visible.map(name => <button key={name} type="button" disabled={busy} onClick={() => pick(name)}>
        {stats.get(name)?.waiting && <i/>}<span>{label(name)}</span>{name === selected && <Icon name="check" size={11}/>}
      </button>)}
      {!visible.length && <small>{t("没有匹配的工作区", "No matching workspace")}</small>}
    </div>;
  };
  if (style === "deck") {
    const first = Math.min(Math.max(0, at - 7), Math.max(0, all.length - 15));
    return <div className="ms-deck">
      <button type="button" disabled={busy} onClick={() => pick(all[(at + 1) % all.length]!)}
        onKeyDown={e => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") pick(all[(at + all.length + (e.key === "ArrowLeft" ? -1 : 1)) % all.length]!);
        }}>
        <span>{label(selected)}</span><small>{at} / {all.length - 1}</small>{info(selected)}
        {stats.get(selected)?.waiting && <small><i/> {t("等你处理", "Needs you")}</small>}
      </button>
      <div>{all.slice(first, first + 15).map(name => <button key={name} disabled={busy} type="button" title={label(name)}
        aria-pressed={selected === name} onClick={() => pick(name)}><i data-pending={stats.get(name)?.waiting}/></button>)}</div>
    </div>;
  }
  if (style === "dropdown") return <>
    <button type="button" className="ms-space-menu" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      <span>{label(selected)}</span><Icon name="chevron-down" size={12}/>
    </button>
    {expanded && menu(all)}
  </>;
  return <>
    <div className={card ? "ms-ws-cards" : "ms-chips"}>
      {(card && expanded ? all : shown).map(name => <button type="button" key={name} aria-pressed={name === selected}
        disabled={busy} onClick={() => choose(name)}>
        {card && <b>{name ? Array.from(name)[0]?.toUpperCase() : <Icon name="grid" size={12}/>}</b>}
        {!card && name && stats.get(name)?.waiting && <i/>}
        <span>{label(name)}{card && info(name)}</span>
        {card && stats.get(name)?.waiting && <i/>}
      </button>)}
      {hidden.length > 0 && <button type="button" className="ms-ws-more" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        {expanded ? t("收起", "Less") : "+" + hidden.length}<Icon name={expanded ? "chevron-up" : "chevron-down"} size={10}/>
      </button>}
    </div>
    {!card && expanded && menu(hidden)}
  </>;
}
