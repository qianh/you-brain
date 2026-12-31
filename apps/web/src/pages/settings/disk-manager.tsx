import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { StorageReport, StorageSelection } from "@you-brain/core/daemon/storage.js";
import type { DiskItem, DiskListing, ExploreQuery } from "@you-brain/core/daemon/storage-explorer.js";
import { Button, IconButton } from "../../components/button.js";
import { Icon } from "../../components/icons.js";
import { Dialog } from "../../components/dialog.js";
import { useDaemon } from "../../daemon-context.js";
import "./disk-manager.css";

const tabs = { smart: "智能清理", map: "空间地图", junk: "手动清理", development: "开发产物", large: "大文件", duplicates: "重复下载", selected: "手动清单" };
const tips = {
  map: "点击色块或目录逐层查看。系统目录和应用数据仅供查看。",
  junk: "请先退出相关应用，核对缓存目录、日志和安装包。手动勾选的项目需单独确认清理。",
  development: "项目依赖和构建产物可重新生成，可能需要重新下载。Xcode 归档请单独核实。Docker 虚拟磁盘请在 Docker 中管理。",
  large: "按磁盘实际占用列出个人目录中超过 100 MB 的文件。虚拟机磁盘、数据库等受保护。",
  duplicates: "仅在本机比对下载目录顶层的同大小文件。只列出内容相同的副本，默认保留修改时间最早的一份。",
  selected: "核对路径和处理方式。取消勾选即可从清单移除。",
};
const colors = ["#ac9cff", "#57cfbd", "#ffba6a", "#79b8ff", "#ed8daf", "#a4cf78", "#9880eb", "#52bbd6", "#da976f", "#87a9d4"];
const pageSize = 60;
type Tab = keyof typeof tabs;
type Crumb = { label: string; id?: number; category?: string };
type Row = DiskItem & { label: string; group?: boolean; direct?: boolean };
const leaf = (name: string) => name.split("/").at(-1) ?? name;

export function formatBytes(n: number) {
  const unit = Math.min(4, Math.floor(Math.log10(Math.max(1, n)) / 3));
  return (n / 1000 ** unit).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " " +
    ["B", "KB", "MB", "GB", "TB"][unit];
}

export function selectRows(current: Row[], rows: Row[], add: boolean) {
  const next = new Map(current.map(row => [row.name, row]));
  for (const row of rows) {
    if (!add) { next.delete(row.name); continue; }
    if (row.risk === "protected") continue;
    if (!next.get(row.name)?.original || row.original) next.set(row.name, row);
  }
  // A duplicate can also appear under installers or on the map. Keep the original
  // regardless of which tab supplied the selection or in which order.
  for (const row of next.values()) if (row.original) next.delete("~/Downloads/" + row.original);
  // A folder already includes all of its children, even when selected from another tab.
  return [...next.values()].filter(row => {
    let parent = row.name;
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      if (next.get(parent)?.directory) return false;
    }
    return true;
  });
}

const sum = (rows: Row[]) => rows.reduce((n, row) => n + row.bytes, 0);
function DirectoryRing({ rows, hover, setHover, open, total, top }: {
  rows: Row[]; hover: number | undefined; setHover: (id?: number) => void;
  open: (row: Row) => void; total: number; top: boolean;
}) {
  let angle = 0;
  const size = sum(rows);
  const sectors = rows.slice(0, 18);
  if (rows.length > sectors.length) sectors.push({ ...rows[18]!, bytes: size - sum(sectors), label: "其余项目", id: -999, directory: false });
  const active = sectors.find(r => r.id === hover) ?? rows.find(r => r.id === hover);
  return (
    <div className="dm-ring" onMouseLeave={() => setHover()}>
      <svg viewBox="0 0 280 280" aria-label="空间分布">
        <circle cx="140" cy="140" r="111" stroke="var(--border)" strokeWidth="39" fill="none" />
        {sectors.map((row, i) => {
          const sweep = 359.99 * row.bytes / (size || 1);
          const from = angle + Math.min(0.55, sweep / 6);
          angle += sweep;
          const end = angle - Math.min(0.55, sweep / 6);
          if (sweep < 0.12) return null;
          const on = row.id === hover;
          const point = (a: number, r: number) => [140 + r * Math.sin(a * Math.PI / 180), 140 - r * Math.cos(a * Math.PI / 180)].join(" ");
          const arc = (r: number, dir: number, a: number) => "A " + r + " " + r + " 0 " + (end - from > 180 ? 1 : 0) + " " + dir + " " + point(a, r);
          const radius = on ? 136 : 131;
          return <path key={row.id} d={"M " + point(from, radius) + arc(radius, 1, end) + "L " + point(end, 91) + arc(91, 0, from) + "Z"}
            fill={i === 18 ? "var(--text-3)" : colors[i % colors.length]} opacity={active && !on ? .52 : 1}
            onMouseEnter={() => setHover(row.id)} onClick={() => { if (i !== 18) open(row); }}
            style={{ cursor: row.directory || row.id >= 50_000 ? "pointer" : "default" }}>
            <title>{row.label} · {formatBytes(row.bytes)}</title>
          </path>;
        })}
      </svg>
      <div>
        <span>{active?.label ?? (top ? "磁盘已用" : "当前列表")}</span>
        <strong>{formatBytes(active?.bytes ?? (top ? total : size))}</strong>
        <small>{active ? (active.bytes * 100 / (size || 1)).toFixed(1) + "% · 列表占比" : rows.length + " 项"}</small>
      </div>
    </div>
  );
}

export function reviewGroups(items: DiskItem[]) {
  const groups = new Map<string, Row[]>();
  for (const item of items) {
    if (item.risk === "protected") continue;
    const rows = groups.get(item.category) ?? [];
    rows.push({ ...item, label: leaf(item.name) });
    groups.set(item.category, rows);
  }
  return [...groups.entries()].sort(([, a], [, b]) => sum(b) - sum(a));
}

function ReviewPanel({ scanId, selected, choose, inspect, showList, duplicates }: {
  scanId: string; selected: Row[]; choose: (rows: Row[], add: boolean) => void;
  inspect: (row: Row) => void; showList: () => void; duplicates: () => void;
}) {
  const { client } = useDaemon();
  const [result, setResult] = useState<DiskListing>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void client.exploreStorage({ scanId, view: "review" }).then(
      listing => { if (live) setResult(listing); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [scanId, client]);
  const groups = reviewGroups(result?.items ?? []);
  const chosen = new Set(selected.map(row => row.name));
  const originals = new Set(selected.flatMap(row => row.original ? ["~/Downloads/" + row.original] : []));
  return <section className="dm-review">
    <div className="disk-line">
      <h3>更多可整理空间</h3>
      <Button size="sm" onClick={duplicates}>查找重复下载</Button>
    </div>
    <p>以下项目需单独确认，移至废纸篓后仍可恢复。保留最近一份 U-Brain 备份。清理工具缓存前请退出相关工具，下次使用可能需要联网下载。</p>
    {!result && !failed && <p role="status">正在统计旧备份、开发工具缓存和安装包…</p>}
    {(failed || result?.partial) && <p role="alert">部分目录无法统计，请检查权限或重新分析。</p>}
    {originals.size > 0 && <p>清单中的重复下载将保留原件，相关原件已锁定。</p>}
    {result && !groups.length && !result.partial && <p>未发现需要复核的备份、工具缓存或安装包。</p>}
    {groups.map(([name, rows]) => {
      const selectable = rows.filter(row => !originals.has(row.name));
      const all = selectable.every(row => chosen.has(row.name));
      return <details key={name}>
        <summary><span>{name} <small>{rows.length} 项</small></span>
          <strong>{sum(rows) ? formatBytes(sum(rows)) : "未计量"}</strong><Icon name="chevron-down" size={15} /></summary>
        {selectable.length > 1 && <Button size="sm" onClick={() => choose(selectable, !all)}>{all ? "移出手动清单" : "整类加入手动清单"}</Button>}
        {rows.map(row => <div className="disk-row" key={row.id}>
          <input aria-label={"选择 " + row.name} type="checkbox" disabled={originals.has(row.name)} checked={chosen.has(row.name)}
            onChange={e => choose([row], e.target.checked)} />
          <button type="button" title="在 Finder 中显示" onClick={() => inspect(row)}>
            <bdi>{row.name}</bdi><strong>{row.bytes ? formatBytes(row.bytes) : "未计量"}</strong><Icon name="external-link" />
          </button>
        </div>)}
      </details>;
    })}
    {selected.length > 0 && <Button variant="primary" onClick={showList}>核对手动清单 · {selected.length} 项 · {formatBytes(sum(selected))}</Button>}
  </section>;
}

export function DiskManager({ report, scan, error, smartCleanup }: {
  smartCleanup: (manual: Row[], review: ReactNode) => ReactNode;
  report: StorageReport; scan: (action?: StorageSelection | "scan", manual?: Row[]) => void; error: string;
}) {
  const { client } = useDaemon();
  const [tab, setTab] = useState<Tab>("smart");
  const [trail, setTrail] = useState<Crumb[]>([]);
  const [listing, setListing] = useState<DiskListing>();
  const [problem, setProblem] = useState("");
  const [hover, setHover] = useState<number>();
  const [selected, setSelected] = useState<Row[]>([]);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [confirm, showConfirm] = useState(false);
  const crumb = trail.at(-1);
  const top = tab === "map" && !crumb;
  const { scanId, analyzing, phase } = report;
  const ready = phase === "ready" && !error;
  const refreshing = analyzing && tab !== "duplicates";
  useEffect(() => {
    if (!ready || top || tab === "selected" || tab === "smart") return;
    let live = true;
    const query: ExploreQuery = { scanId, view: crumb ? "folder" : tab === "map" ? "folder" : tab,
      category: crumb?.category, id: crumb?.id };
    let timer: number | undefined;
    const refresh = () => void client.exploreStorage(query).then(result => {
      if (!live) return;
      if (query.view === "duplicates") {
        const copies = new Map(result.items.map(row => [row.name, row]));
        setSelected(old => selectRows([], old.map(row => {
          const copy = copies.get(row.name);
          return copy && copy.id === row.id ? { ...row, ...copy } : row;
        }), true));
      }
      setListing(result); setProblem("");
    }, () => { if (live) setProblem("无法读取此目录，请检查访问权限或重新分析。"); }).finally(() => {
      if (live && refreshing) timer = window.setTimeout(refresh, 8000);
    });
    refresh();
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, scanId, tab, crumb, ready, top, refreshing]);

  function navigate(next: Tab, path: Crumb[] = []) {
    setSearch(""); setLimit(pageSize); setHover(undefined); setProblem("");
    if (tab !== next || path.at(-1) !== crumb) setListing(undefined);
    setTrail(path); setTab(next);
  }

  const rows = useMemo<Row[]>(() => {
    if (tab === "selected") return [...selected].sort((a, b) => b.bytes - a.bytes);
    if (top) return report.groups.map((g, i) => ({
      label: g.label, id: -i - 1, group: true, directory: !g.label.includes("未分类"),
      category: "", bytes: g.bytes, name: g.label, modified: 0, risk: "protected",
    }));
    const list: Row[] = (listing?.items ?? []).map(item => ({ ...item, label: leaf(item.name) }));
    if (tab === "junk" && !crumb) {
      const names = new Set(list.map(row => row.name));
      for (const item of report.candidates) {
        if (!item.smart && !names.has(item.name)) list.push({ ...item, label: leaf(item.name), risk: "cache", directory: false, modified: 0, direct: true });
      }
      list.sort((a, b) => b.bytes - a.bytes);
    }
    return list;
  }, [listing, top, tab, report.groups, report.candidates, selected, crumb]);
  const filtered = useMemo(() => rows.filter(r => (r.name + " " + r.category).toLowerCase().includes(search.trim().toLowerCase())), [rows, search]);
  const selectedFolders = useMemo(() => selected.filter(r => r.directory), [selected]);
  const chosen = useMemo(() => new Set(selected.map(r => r.name)), [selected]);
  const originals = useMemo(() => new Set(selected.flatMap(row => row.original ? ["~/Downloads/" + row.original] : [])), [selected]);
  const cacheRows = filtered.filter(row => row.risk === "cache" && !row.direct && !(row.directory && !row.bytes && analyzing));
  const allCache = cacheRows.length > 0 && cacheRows.every(row => chosen.has(row.name));
  const direct = selected.filter(r => r.direct);
  const trash = selected.filter(r => !r.direct);
  const total = report.volumes[0]!;
  const used = total ? total.total - total.free : 0;
  async function reveal(row: Row) {
    setProblem("");
    try { await client.exploreStorage({ scanId, view: "reveal", id: row.id }); }
    catch { setProblem("无法在 Finder 中定位，请重新分析。"); }
  }
  function open(row: Row) {
    if (row.group && !row.directory) { setProblem("此项包含系统快照和无法读取的空间，没有对应的单个目录。"); return; }
    if (row.directory) navigate(tab === "selected" ? "map" : tab, [...trail, row.group ?
      { label: row.label, category: row.label } : { label: row.label, id: row.id }]);
    else if (!row.direct) void reveal(row);
  }

  return <div className="disk-manager">
    <div className="dm-toolbar">
      <nav aria-label="磁盘管理">
        {(Object.keys(tabs) as Tab[]).map(key => <button type="button" key={key} aria-pressed={tab === key}
          onClick={() => navigate(key)}>{tabs[key]}{key === "selected" && selected.length > 0 && " " + selected.length}</button>)}
      </nav>
      <Button size="sm" icon={<Icon name="refresh" />} disabled={!ready && !error} onClick={() => scan("scan", selected)}>重新分析</Button>
    </div>
    {tab === "smart" ? <>
      {selected.length > 0 && <p>手动清单中的 {selected.length} 项不会随智能清理执行。清理后将重新扫描并重置清单。</p>}
      {smartCleanup(selected, ready && <>
        {problem && <p role="alert">{problem}</p>}
        <ReviewPanel scanId={scanId} selected={selected} choose={(rows, add) => setSelected(old => selectRows(old, rows, add))}
          inspect={row => void reveal(row)} showList={() => navigate("selected")} duplicates={() => navigate("duplicates")} />
      </>)}
    </> : <div className="dm-layout">
      <aside>
        <DirectoryRing rows={filtered} hover={hover} setHover={setHover} open={open} top={top && !search} total={used} />
        <div className="dm-summary">
          <button type="button" onClick={() => navigate("selected")}>已选 {selected.length} 项 <Icon name="chevron-right" /></button>
          <strong>{formatBytes(sum(selected))}{selected.some(r => r.directory && !r.bytes) && " + 未计量"}</strong>
          <Button variant="primary" disabled={!ready || !selected.length} onClick={() => showConfirm(true)}>清理已选项目</Button>
        </div>
        <p role="status">{analyzing ? "正在扫描 · 已统计 " + (report.scanned ?? 0).toLocaleString() + " 项" : "扫描完成"}
          {report.partial && " · 部分目录受限或达到统计上限"}。目录大小为估算值，共享文件可能重复计入。</p>
      </aside>
      <div className="dm-browser">
        <div className="dm-toolbar">
          <div className="dm-path">
            {crumb && <IconButton label="返回上一级" onClick={() => navigate(tab, trail.slice(0, -1))}><Icon name="chevron-left" /></IconButton>}
            <button type="button" onClick={() => navigate(tab)}>{tab === "map" ? "启动磁盘" : tabs[tab]}</button>
            {trail.map((part, i) => <span key={i}><Icon name="chevron-right" size={13} /><button type="button"
              onClick={() => navigate(tab, trail.slice(0, i + 1))}>{part.label}</button></span>)}
          </div>
          <input type="search" value={search} placeholder="筛选名称或路径" aria-label="筛选名称或路径"
            onChange={e => { setSearch(e.target.value); setLimit(pageSize); }} />
        </div>
        <p>{crumb ? "点击文件夹继续查看。带锁的项目仅供查看，可在 Finder 中定位。" : tips[tab]}</p>
        {top && <div className="dm-shortcuts">
          <Button size="sm" onClick={() => navigate("map", [{ label: "个人文件与项目", category: "其他个人文件与项目" }])}>个人文件与项目</Button>
          <Button size="sm" onClick={() => navigate("map", [{ label: "磁盘根目录" }])}>浏览根目录</Button>
        </div>}
        {tab === "junk" && !crumb && cacheRows.length > 0 &&
          <Button size="sm" onClick={() => setSelected(old => selectRows(old, cacheRows, !allCache))}>{allCache ? "取消选择缓存" : "勾选当前缓存"} · {cacheRows.length}</Button>}
        {tab === "selected" && selected.length > 0 && <Button size="sm" onClick={() => setSelected([])}>清空勾选</Button>}
        {problem && <p role="alert">{problem}</p>}
        {listing?.partial && <p>部分项目无法读取或超出显示上限。</p>}
        {!filtered.length && !problem && <div className="dm-empty">{search ? "没有匹配的项目" : tab === "selected" ? "还没有选择文件" :
          (!top && !listing) || (refreshing && !crumb) ? "正在读取磁盘，请稍候…" : "没有符合条件的项目"}</div>}
        {filtered.slice(0, limit).map((row, i) => {
          const readOnly = row.risk === "protected" || originals.has(row.name);
          const included = selectedFolders.some(p => row.name.startsWith(p.name + "/"));
          const detail = row.group ? "" : row.direct ? row.category + " · 直接删除" : readOnly ? row.category + " · 受保护" :
            (row.risk === "cache" ? "缓存与日志" : row.category + " · 请核对") + " · 移至废纸篓";
          return <div className="dm-row" key={row.id} data-active={hover === row.id} onMouseEnter={() => setHover(row.id)} onMouseLeave={() => setHover(undefined)}>
            {row.group ? <i style={{ background: colors[i % colors.length] }} /> : readOnly ? <Icon name="lock" size={15} /> :
              <input aria-label={"选择 " + row.name} type="checkbox" checked={chosen.has(row.name) || included} disabled={included || !ready || (row.directory && !row.bytes && analyzing && !chosen.has(row.name))}
                onChange={e => { const checked = e.target.checked; setSelected(old => selectRows(old, [row], checked)); }} />}
            <button type="button" className="dm-name" title={row.name} onClick={() => open(row)} disabled={row.direct}>
              {!row.group && <Icon name={row.directory ? "folder" : "file"} />}
              <span><bdi>{row.label}</bdi>
                {detail && <small>{detail}</small>}
                {row.original && <small>保留 · {row.original}</small>}
                {!row.group && !crumb && <small><bdi>{row.name}</bdi></small>}
                <span className="dm-meter"><i style={{ width: (100 * row.bytes / (filtered[0]?.bytes || 1)) + "%", background: colors[i % colors.length] }} /></span>
              </span>
              <strong>{row.bytes ? formatBytes(row.bytes) : row.directory ? (analyzing ? "统计中" : "未计量") : "0 B"}</strong>
              {row.directory && <Icon name="chevron-right" size={15} />}
            </button>
            {!row.group && !row.direct && <IconButton label="在 Finder 中显示" onClick={() => void reveal(row)}><Icon name="external-link" /></IconButton>}
          </div>;
        })}
        {limit < filtered.length && <Button onClick={() => setLimit(limit + pageSize)}>显示更多 · 剩余 {filtered.length - limit} 项</Button>}
      </div>
    </div>}
    {confirm && <Dialog open title={"确认清理 " + selected.length + " 项？"} initialFocus="cancel" onClose={() => showConfirm(false)}
      footer={<><Button data-cancel="" onClick={() => showConfirm(false)}>取消</Button>
        <Button variant="danger" disabled={!ready} onClick={() => scan({ scanId, ids: direct.map(r => r.id), trashIds: trash.map(r => r.id) })}>确认清理</Button></>}>
      {!!direct.length && <p>永久删除 {direct.length} 项缓存和临时文件，约 {formatBytes(sum(direct))}，无法撤销。</p>}
      {!!trash.length && <p>将 {trash.length} 项移至废纸篓，已计量 {formatBytes(sum(trash))}{trash.some(r => r.directory && !r.bytes) && "，另含未计量目录"}。文件夹包含其中全部内容，清空废纸篓后才会释放空间。</p>}
      <div className="dm-confirm">{selected.map(r => <div key={r.id}>{r.direct ? "永久删除" : "移至废纸篓"} · <bdi>{r.name}</bdi></div>)}</div>
    </Dialog>}
  </div>;
}
