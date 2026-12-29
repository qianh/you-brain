import { useEffect, useMemo, useRef, useState } from "react";
import type { StorageItem, StorageReport, StorageSelection } from "@you-brain/core/daemon/storage.js";
import { Button } from "../../components/button.js";
import { ConfirmDialog } from "../../components/dialog.js";
import { useDaemon } from "../../daemon-context.js";
import { DiskManager, formatBytes as bytes } from "./disk-manager.js";
import "./storage.css";

const palette = ["#9f93f0", "#45b5ab", "#e9b14d", "#e88083", "#72a7dd", "#ab87cd", "#84b668"];
const pageSize = 50;

type Group = { category: string; items: StorageItem[]; size: number };
export function byCategory(items: StorageItem[]) {
  const grouped = new Map<string, Group>();
  for (const item of items) {
    const group = grouped.get(item.category) ?? { category: item.category, items: [], size: 0 };
    group.items.push(item);
    group.size += item.bytes;
    grouped.set(item.category, group);
  }
  for (const group of grouped.values()) group.items.sort((a, b) => b.bytes - a.bytes);
  return [...grouped.values()].sort((a, b) => b.size - a.size);
}

function CandidateGroup({ group, selected, toggle }: {
  group: Group;
  selected: Set<number>;
  toggle: (items: StorageItem[], checked: boolean) => void;
}) {
  const [expanded, expand] = useState(false);
  const [page, changePage] = useState(0);
  const count = group.items.filter(item => selected.has(item.id)).length;
  const start = page * pageSize;
  return (
    <div className="disk-category">
      <div className="disk-row">
        <input type="checkbox" aria-label={"选择整类 " + group.category} checked={count === group.items.length}
          ref={node => { if (node) node.indeterminate = count > 0 && count < group.items.length; }}
          onChange={event => toggle(group.items, event.target.checked)} />
        <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          <span>{group.category} <small>{count ? count + " / " : ""}{group.items.length} 项</small></span>
          <strong>{bytes(group.size)}</strong>
          <span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
        </button>
      </div>
      {expanded && <div className="disk-files">
        {group.items.slice(start, start + pageSize).map(item => (
          <label className="disk-row" key={item.id}>
            <input type="checkbox" checked={selected.has(item.id)}
              onChange={event => toggle([item], event.target.checked)} />
            <bdi>{item.name}</bdi>
            <strong>{bytes(item.bytes)}</strong>
          </label>
        ))}
        {group.items.length > pageSize && <div className="disk-pager">
          <Button size="sm" disabled={!page} onClick={() => changePage(page - 1)}>上一页</Button>
          <small>{page + 1} / {Math.ceil(group.items.length / pageSize)}</small>
          <Button size="sm" disabled={start + pageSize >= group.items.length}
            onClick={() => changePage(page + 1)}>下一页</Button>
        </div>}
      </div>}
    </div>
  );
}

export function DiskOverview({ report }: { report: StorageReport }) {
  return <>{report.volumes.map(({ mount, total, free }) => {
    const used = Math.max(0, total - free);
    const percent = 100 * used / Math.max(total, 1);
    return (
      <div key={mount} className="disk-volume">
        <div className="disk-line">
          <h3>{mount === "/" ? "启动磁盘" : mount}</h3>
          <strong>{bytes(free)} 可用</strong>
        </div>
        <div className="disk-track" role="meter" aria-label={mount + " 已使用"} aria-valuenow={Math.round(percent)}
          aria-valuemin={0} aria-valuemax={100}>
          <i style={{ width: percent + "%" }} />
        </div>
        <div className="disk-line">
          <small>已用 {bytes(used)} / 共 {bytes(total)}</small><small>{percent.toFixed(1)}% 已用</small>
        </div>
      </div>
    );
  })}</>;
}

export function StorageSection() {
  const { client } = useDaemon();
  const [report, setReport] = useState<StorageReport>();
  const [selected, select] = useState(new Set<number>());
  const [confirm, showConfirm] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const groups = useMemo(() => byCategory(report?.candidates ?? []), [report?.candidates]);
  const chosen = groups.map(group => ({
    category: group.category, count: group.items.filter(item => selected.has(item.id)).length,
  })).filter(group => group.count);
  const amount = report?.candidates.reduce((sum, x) => sum + (selected.has(x.id) ? x.bytes : 0), 0) ?? 0;
  const busy = !error && (!report || report.phase === "scanning" || report.phase === "cleaning");

  function scan(selection: StorageSelection | "scan" | "open" = "scan") {
    const id = ++sequence.current;
    window.clearTimeout(timer.current);
    select(new Set());
    showConfirm(false);
    setError("");
    setReport(undefined);
    async function update(previous?: StorageReport) {
      try {
        const next = previous?.phase === "ready"
          ? { ...previous, ...await client.storageProgress(previous.scanId) }
          : await client.storage(previous ? "status" : selection);
        if (sequence.current !== id) return;
        if (previous && previous.scanId !== next.scanId) throw new Error();
        setReport(next);
        if (next.phase === "failed") setError("扫描未完成，请重新分析。");
        else if (next.phase !== "ready" || next.analyzing) {
          timer.current = window.setTimeout(() => void update(next), next.phase === "ready" ? 2000 : 700);
        }
      } catch {
        if (id === sequence.current) {
          setError("未能获取最新结果，请重新分析后再勾选。");
          showConfirm(false);
        }
      }
    }
    void update();
  }

  useEffect(() => {
    scan("open");
    return () => { sequence.current++; window.clearTimeout(timer.current); };
  }, [client]);

  function toggle(items: StorageItem[], checked: boolean) {
    select(previous => {
      const next = new Set(previous);
      for (const item of items) checked ? next.add(item.id) : next.delete(item.id);
      return next;
    });
  }

  const used = report?.volumes[0] ? report.volumes[0].total - report.volumes[0].free : 0;
  return (
    <section className="storage-view">
      {report && <DiskOverview report={report} />}
      <div role="status">
        {error || (busy && (report?.phase === "cleaning" ? "正在清理已选文件…" : "正在查找清理候选项…"))}
        {report && report.removed > 0 && <p>已永久删除 {report.removed} 项，合计 {bytes(report.released)}。</p>}
        {report && report.skipped > 0 && <p>跳过 {report.skipped} 项，文件可能已变化或无法处理，请重新分析。</p>}
      </div>
      {report?.moved ? <p>已移至废纸篓 {report.moved} 项，约 {bytes(report.trashedBytes ?? 0)}。清空废纸篓后释放空间。</p> : null}
      {!report && error && <Button onClick={() => scan()}>重新分析</Button>}
      {report && (report.explorer ? <DiskManager key={report.scanId} report={report} scan={scan} error={error} /> : <div className="disk-columns">
        <div>
          <div className="disk-line">
            <h3>清理候选项</h3>
            <Button disabled={busy} size="sm" onClick={() => scan()}>重新分析</Button>
          </div>
          <p>可按类别勾选，展开后可逐个选择。缓存、历史日志和安装包仅列出 30 天以前的文件，U-Brain 缓存和临时文件单独判断。</p>
          <div className="disk-actions">
            <div><small>已选 {selected.size} 项 · 预计可释放</small><strong>{bytes(amount)}</strong></div>
            <Button variant="primary" disabled={!selected.size || busy || !!error} onClick={() => showConfirm(true)}>
              一键清理
            </Button>
          </div>
          {report?.phase === "ready" && !groups.length && <p>未找到符合条件的文件。</p>}
          {!error && groups.map(group => <CandidateGroup key={group.category} group={group} selected={selected} toggle={toggle} />)}
        </div>
        <div>
          <div className="disk-line">
            <h3>启动磁盘占用</h3>
            {report?.analyzing && !error && <small>正在统计目录…</small>}
          </div>
          <p>按目录估算，快照和共享文件会影响分类结果。清理仅限当前用户的候选文件。</p>
          {report?.groups.map((g, i) => (
            <div className="disk-usage" key={g.label}>
              <div className="disk-line"><span>{g.label}</span><strong>{bytes(g.bytes)}</strong></div>
              <div className="disk-track">
                <i style={{ background: palette[i % palette.length], width: Math.min(100, g.bytes * 100 / (used || 1)) + "%" }} />
              </div>
            </div>
          ))}
          {report?.partial && <p>部分目录受权限或扫描上限限制，统计可能不完整。候选项最多显示占用最大的 50,000 个文件。</p>}
        </div>
      </div>)}
      {confirm && report && <ConfirmDialog open tone="danger" title={"永久删除已选的 " + selected.size + " 个文件？"}
        description={chosen.map(g => g.category + " " + g.count + " 项").join("、") +
          "。预计可释放 " + bytes(amount) + "。文件不会移到废纸篓，已变化的文件会跳过。"}
        confirmLabel="确认清理" cancelLabel="取消" onClose={() => showConfirm(false)}
        onConfirm={() => scan({ scanId: report.scanId, ids: [...selected] })} />}
    </section>
  );
}
