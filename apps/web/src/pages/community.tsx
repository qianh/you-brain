import { useEffect, useRef, useState } from "react";
import type { Board } from "@you-brain/core/community/service.js";
import { Button } from "../components/button.js";
import { Icon } from "../components/icons.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import "./community.css";

const sources = ["全部来源", "V2EX", "Hacker News", "Hugging Face", "AIHOT"];
const views = ["为你推荐", "全站热门", "最新动态"];
export default function CommunityPage() {
  const { client } = useDaemon();
  const active = usePageActive();
  const [board, setBoard] = useState<Board>();
  const [view, setView] = useState(0);
  const [source, setSource] = useState(0);
  const [unread, setUnread] = useState(false);
  const [error, setError] = useState(false);
  const seq = useRef(0);
  const writes = useRef(0);
  async function load(key?: string) {
    if(!key && writes.current) return;
    if(key)writes.current++;
    const n = ++seq.current;
    try {
      const data = await (key ? client.communityRead([key]) : client.community());
      if (n === seq.current) {
        setBoard(data);
        setError(false);
      }
    } catch {
      if (n === seq.current) setError(true);
    } finally {
      if (key) writes.current--;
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
  const items = (board?.items ?? []).filter((x) =>
    (!source || x.links.some((l) => l.source === sources[source])) &&
    (!unread || !x.read) && (view !== 0 || x.level !== "normal")
  )
    .sort((a, b) => view === 1 ? b.score - a.score : b.at - a.at);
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
        {views.map((v, i) => <button key={v} aria-pressed={view === i} onClick={() => setView(i)}>{v}</button>)}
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
        <p role="status" className="muted">{error ? "读取失败，请重试" : board?.status}</p>
      )}
      {!items.length && (
        <p className="community-empty">
          {!board
            ? "正在读取社区…"
            : view === 0
            ? "暂无推荐，可切换到最新动态查看其他话题。"
            : "当前筛选下没有话题。"}
        </p>
      )}
      {items.map((x) => (
        <article key={x.key} className="community-story">
          <div className="community-head">
            <small>
              {x.level === "urgent" ? "重要 · " : ""}
              {x.source} · {x.heat} · {new Date(x.at).toLocaleString()}
            </small>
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
        </article>
      ))}
    </section>
  );
}
