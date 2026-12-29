import { useEffect, useRef, useState } from "react";
import type { Board } from "@you-brain/core/community/service.js";
import { Button } from "../components/button.js";
import { Icon } from "../components/icons.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import "./community.css";

const sources = ["全部来源", "V2EX", "Hacker News", "Hugging Face", "AIHOT"];
const views = ["为你推荐", "全站热门", "最新动态", "我的收藏"];
export default function CommunityPage() {
  const { client } = useDaemon();
  const active = usePageActive();
  const [board, setBoard] = useState<Board>();
  const [view, setView] = useState(0);
  const [source, setSource] = useState(0);
  const [unread, setUnread] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(new Set<string>());
  const seq = useRef(0);
  const writes = useRef(0);
  const reconcile = useRef(false);
  async function load(key?: string, saved?: boolean) {
    if (key && saved !== undefined) setSaving(old => new Set(old).add(key));
    if (!key && writes.current) return;
    if (key && ++writes.current > 1) reconcile.current = true;
    const n = ++seq.current;
    try {
      const data = await (!key ? client.community() : saved === undefined
        ? client.communityRead([key]) : client.communityFavorite(key, saved));
      if (n === seq.current) {
        setBoard(data);
        setError("");
      }
    } catch {
      if (n === seq.current) setError(saved === undefined ? "读取失败，请重试" : "收藏更新失败，请刷新后重试");
    } finally {
      if (key) writes.current--;
      if (key && saved !== undefined) setSaving(old => {
        const next = new Set(old);
        next.delete(key);
        return next;
      });
      if (key && !writes.current && reconcile.current) {
        reconcile.current = false;
        void load();
      }
    }
  }
  useEffect(() => {
    if (!active) return;
    const refresh = () => {
      if (!document.hidden) void load();
    };
    refresh();
    const timer = setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, client]);
  const favorites = new Map((board?.favorites ?? []).map(f => [f.item.key, f]));
  const pending = board?.favorites?.some(f => !f.fileId && !f.retryAt && !f.conflict);
  useEffect(() => {
    if (!active || !pending) return;
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 3000);
    return () => clearInterval(timer);
  }, [active, pending, client]);
  const live = new Map(board?.items.map(x => [x.key, x]));
  const rows = view === 3 ? (board?.favorites ?? []).map(({ item }) => ({
    ...item, read: item.read || !!live.get(item.key)?.read,
  })) : board?.items ?? [];
  const items = rows.filter((x) =>
    (!source || x.links.some((l) => l.source === sources[source])) &&
    (!unread || !x.read) && (view !== 0 || x.level !== "normal")
  ).sort((a, b) => view === 3 ? favorites.get(b.key)!.savedAt - favorites.get(a.key)!.savedAt :
    view === 1 ? b.score - a.score : b.at - a.at);
  return (
    <section className="page community-view">
      <header className="community-head">
        <h1>社区</h1>
        <small>
          {board?.updated ? "主控检查于 " + new Date(board.updated).toLocaleString() : "等待 VPS 主控"}
        </small>
        <Button size="sm" onClick={() => void load()} icon={<Icon name="refresh" size={13} />}>刷新</Button>
      </header>
      <nav className="community-tabs" aria-label="社区话题">
        {views.map((v, i) => <button key={v} aria-pressed={view === i} onClick={() => {
          if (i === 3 && view !== 3) { setUnread(false); setSource(0); }
          setView(i);
        }}>{v}{i === 3 && favorites.size > 0 ? " " + favorites.size : ""}</button>)}
      </nav>
      <div className="community-controls">
        {sources.map((s, i) => (
          <Button
            size="sm"
            key={s}
            variant={source === i ? "primary" : "ghost"}
            aria-pressed={source === i}
            onClick={() => setSource(i)}
          >
            {s}
          </Button>
        ))}
        <label>
          <input type="checkbox" checked={unread} onChange={() => setUnread(!unread)} /> 只看未读
        </label>
      </div>
      {(error || board?.status) && (
        <p role="status" className="muted">{error || board?.status}</p>
      )}
      {view === 3 && <p className="community-archive-note">本机收藏会自动上传到 Google Drive 的 community/favorites 目录。取消收藏会保留云端文件。</p>}
      {!items.length && (
        <p className="community-empty">
          {!board
            ? "正在读取社区…"
            : view === 3 && !favorites.size ? "还没有收藏。点击话题旁的星标，即可保存并上传到 Google Drive。"
            : view === 0
            ? "暂无推荐，可切换到最新动态查看其他话题。"
            : "当前筛选下没有话题。"}
        </p>
      )}
      {items.map((x) => {
        const favorite = favorites.get(x.key);
        return <article key={x.key} className="community-story">
          <div className="community-head">
            <small>
              {x.level === "urgent" ? "重要 · " : ""}
              {x.source} · {x.heat} · {new Date(x.at).toLocaleString()}
            </small>
            {favorite && (favorite.fileId ?
              <a className="community-drive" href={"https://drive.google.com/open?id=" + encodeURIComponent(favorite.fileId)}
                target="_blank" rel="noreferrer" title="在 Google Drive 查看 Markdown 文件">已上传 Drive ↗</a>
              : favorite.conflict ? <Button size="sm" variant="ghost" disabled={saving.has(x.key)}
                  onClick={() => void load(x.key, true)} title="请先在 Drive 移走同名文件，再重试">云端同名冲突 · 重试</Button>
              : favorite.retryAt ? <Button size="sm" variant="ghost" disabled={saving.has(x.key)}
                  onClick={() => void load(x.key, true)} title="稍后会自动重试">待上传 · 重试</Button>
              : <small role="status">上传中…</small>)}
            <Button size="sm" variant="ghost" className="community-favorite" aria-pressed={!!favorite}
              title={favorite ? "取消收藏，保留 Drive 副本" : "收藏并上传到 Google Drive"}
              disabled={saving.has(x.key)} onClick={() => void load(x.key, !favorite)} icon={<Icon name="star" size={15} />}>
              {favorite ? "已收藏" : "收藏"}
            </Button>
            {!x.read
              ? <Button size="sm" variant="ghost" onClick={() => void load(x.key)}>标为已读</Button>
              : <small>已读</small>}
          </div>
          <h2>
            <a href={x.url} target="_blank" rel="noreferrer" onClick={() => void load(x.key)}>{x.title}</a>
          </h2>
          <p>{x.excerpt}</p>
          {x.reason && (
            <p className="community-why">
              <Icon name="sparkles" size={14} /> {x.reason}
            </p>
          )}
          <footer className="community-controls">
            {x.links.map((l) => (
              <a
                key={l.url}
                href={l.url}
                target="_blank"
                rel="noreferrer"
                onClick={() => void load(x.key)}
              >
                {l.source} ↗
              </a>
            ))}
          </footer>
        </article>;
      })}
    </section>
  );
}
