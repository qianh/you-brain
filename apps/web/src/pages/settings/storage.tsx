import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { StorageItem, StorageReport, StorageSelection } from "@you-brain/core/daemon/storage.js";
import { Button } from "../../components/button.js";
import { ConfirmDialog } from "../../components/dialog.js";
import { Icon } from "../../components/icons.js";
import { useDaemon } from "../../daemon-context.js";
import { DiskManager, formatBytes as bytes } from "./disk-manager.js";
import "./storage.css";

const palette = ["#9f93f0", "#45b5ab", "#e9b14d", "#e88083", "#72a7dd", "#ab87cd", "#84b668"];
const pageSize = 50;

type Group = { category: string; items: StorageItem[]; size: number; chosenBytes?: number };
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

function CandidateGroup({ group, selected, toggle, color }: {
  group: Group;
  color?: string;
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
          {color && <i className="disk-dot" style={{ background: color }} />}
          <span>{group.category} <small>{count !== group.items.length ? count + " / " : ""}{group.items.length} 项</small></span>
          <strong>{bytes(group.chosenBytes ?? group.size)}</strong>
          <Icon name={expanded ? "chevron-up" : "chevron-down"} size={15} />
        </button>
      </div>
      {expanded && <div className="disk-files">
        {group.items.slice(start, start + pageSize).map(item => (
          <label className="disk-row" key={item.id}>
            <input type="checkbox" aria-label={"选择 " + item.name} checked={selected.has(item.id)}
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

type ManualItem = Pick<StorageItem, "name">;

function reservedBy(manual: ManualItem[]) {
  const reserved = new Set(manual.map(item => item.name));
  return (item: StorageItem) => {
    // A cache selected as a folder in the manual list also reserves its descendants.
    if (!reserved.size) return false;
    let path = item.name;
    while (path) {
      if (reserved.has(path)) return true;
      const slash = path.lastIndexOf("/");
      if (slash < 0) break;
      path = path.slice(0, slash);
    }
    return false;
  };
}

export function smartPlan(items: StorageItem[], excluded: ReadonlySet<string>, manual: ManualItem[]) {
  const reserved = reservedBy(manual);
  const eligible = items.filter(item => item.smart === true && !reserved(item));
  const selected = new Set<number>();
  let amount = 0;
  const groups = byCategory(eligible).map(group => {
    const start = amount;
    for (const item of group.items) {
      if (excluded.has(item.name)) continue;
      selected.add(item.id);
      amount += item.bytes;
    }
    return { ...group, start, chosenBytes: amount - start };
  });
  return { eligible, groups, selected, amount };
}

export function SmartCleanup({ report, manual, excluded, toggle, clean, error, review }: {
  review?: ReactNode;
  report: StorageReport;
  manual: ManualItem[];
  excluded: ReadonlySet<string>;
  toggle: (items: StorageItem[], checked: boolean) => void;
  clean: (selection: StorageSelection) => void;
  error: string;
}) {
  const { eligible, groups, selected, amount } = useMemo(
    () => smartPlan(report.candidates, excluded, manual), [report.candidates, excluded, manual],
  );
  const ready = report.phase === "ready" && !error;
  const all = selected.size === eligible.length;
  return <div className="dm-layout smart-cleanup">
    <aside>
      <div className="dm-ring">
        <svg viewBox="0 0 280 280" aria-hidden="true" fill="none" strokeWidth="24">
          <circle cx="140" cy="140" r="116" stroke="var(--border)" />
          {groups.map((group, i) => group.chosenBytes > 0 && <circle key={group.category}
            cx="140" cy="140" r="116" pathLength="100" transform="rotate(-90 140 140)"
            stroke={palette[i % palette.length]} strokeDasharray={100 * group.chosenBytes / amount + " 100"}
            strokeDashoffset={-100 * group.start / amount} />)}
        </svg>
        <div aria-live="polite">
          <span>预计释放</span>
          <strong>{bytes(amount)}</strong>
          <small>{selected.size.toLocaleString()} 项</small>
        </div>
      </div>
      <div className="smart-action">
        <Button variant="primary" icon={<Icon name="sparkles" />} disabled={!ready || !selected.size}
          onClick={() => clean({ smart: true, scanId: report.scanId, ids: [...selected] })}>一键清理</Button>
        <small>点击后永久删除已选文件，无法撤销。</small>
      </div>
    </aside>
    <div className="dm-browser">
      <div className="disk-line">
        <h3>推荐清理</h3>
        {eligible.length > 0 && <Button size="sm" variant="ghost" onClick={() => toggle(eligible, !all)}>
          {all ? "取消全选" : "恢复推荐"}
        </Button>}
      </div>
      <p>自动选择可重建缓存、过期临时文件和历史日志。展开可排除单个文件。清理后首次启动、下载或编译可能变慢。</p>
      {!!report.busyApps?.length && <p className="dm-notice">已跳过 {report.busyApps.join("、")} 的缓存。退出相关应用后可重新分析。</p>}
      {ready && report.explorer && <details className="dm-rules">
        <summary>如何选择清理项？</summary>
        <p>Go 编译缓存保留最近 6 小时的文件，下载包缓存、应用缓存和 Xcode 模块缓存保留最近 24 小时的文件，历史日志与崩溃报告保留最近 7 天。T3 静态资源可重新获取。运行中的浏览器和受支持的桌面应用会跳过。</p>
        <p>推荐项最多显示占用最大的 50,000 个文件。预计释放按文件占用估算，清理后会重新测量启动磁盘可用空间。</p>
      </details>}
      {ready && !groups.length && <div className="dm-empty">暂无可自动清理的文件</div>}
      {groups.map((group, i) => <CandidateGroup key={group.category} group={group} selected={selected}
        color={palette[i % palette.length]!} toggle={toggle} />)}
      {ready && <p role="status">推荐项扫描完成 · {report.analyzing ? "磁盘统计中 · 已扫描 " + (report.scanned ?? 0).toLocaleString() + " 项" : "磁盘统计完成"}
        {report.partial && " · 部分目录受限或达到统计上限"}</p>}
      {review}
    </div>
  </div>;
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
  // IDs are reassigned after every scan. Remember only user exclusions by path.
  const [excluded, setExcluded] = useState(new Set<string>());
  const [cleaning, setCleaning] = useState(false);
  const [confirm, showConfirm] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const groups = useMemo(() => byCategory(report?.candidates.filter(item => !item.smart) ?? []), [report?.candidates]);
  const chosen = groups.map(group => ({
    category: group.category, count: group.items.filter(item => selected.has(item.id)).length,
  })).filter(group => group.count);
  const amount = report?.candidates.reduce((sum, x) => sum + (selected.has(x.id) ? x.bytes : 0), 0) ?? 0;
  const busy = !error && (!report || report.phase === "scanning" || report.phase === "cleaning");

  function scan(selection: StorageSelection | "scan" | "open" = "scan", manual: ManualItem[] = []) {
    // A new snapshot invalidates the manual IDs, even when a request fails.
    // Carry their exclusions across retries without reusing any deletion IDs.
    if (manual.length && report) toggleSmart(report.candidates.filter(reservedBy(manual)), false);
    const id = ++sequence.current;
    window.clearTimeout(timer.current);
    select(new Set());
    setCleaning(typeof selection === "object");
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
          setError("未能获取最新结果，请重新分析。");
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

  function toggleSmart(items: StorageItem[], checked: boolean) {
    setExcluded(previous => {
      const next = new Set(previous);
      for (const item of items) checked ? next.delete(item.name) : next.add(item.name);
      return next;
    });
  }

  const smartCleanup = (manual: ManualItem[], review?: ReactNode) => report && <SmartCleanup report={report} review={review} manual={manual}
    excluded={excluded} toggle={toggleSmart} clean={selection => scan(selection, manual)} error={error} />;
  const used = report?.volumes[0] ? report.volumes[0].total - report.volumes[0].free : 0;
  return (
    <section className="storage-view">
      {report && <DiskOverview report={report} />}
      <div role="status">
        {error || (busy && (report?.phase === "cleaning" || (!report && cleaning) ? "正在清理已选文件…" : "正在查找可清理文件…"))}
        {report?.phase === "cleaning" && !!report.planned && <progress aria-label="清理进度" max={report.planned} value={report.processed ?? 0} />}
        {report && report.removed > 0 && <p>已永久删除 {report.removed} 项，合计 {bytes(report.released)}。</p>}
        {report?.freeChange !== undefined && report.removed > 0 && <p>复测启动磁盘可用空间{report.freeChange >= 0 ? "增加" : "减少"} {bytes(Math.abs(report.freeChange))}。共享数据和其他应用写入会影响结果。</p>}
        {report && report.skipped > 0 && <p>跳过 {report.skipped} 项，文件可能已变化或无法处理，请重新分析。</p>}
        {!!report?.retained && <p>其中 {report.retained} 项无法放回原位，已保留在原分类目录的 .ubrain-clean- 临时文件夹内。</p>}
      </div>
      {report?.moved ? <p>已移至废纸篓 {report.moved} 项，约 {bytes(report.trashedBytes ?? 0)}。清空废纸篓后释放空间。</p> : null}
      {!report && error && <Button onClick={() => scan()}>重新分析</Button>}
      {report && (report.explorer
        ? <DiskManager key={report.scanId} report={report} scan={scan} error={error} smartCleanup={smartCleanup} />
        : <>
        {report.candidates.some(item => item.smart) && smartCleanup([])}
        <div className="disk-columns">
        <div>
          <div className="disk-line">
            <h3>手动清理</h3>
            <Button disabled={busy} size="sm" onClick={() => scan()}>重新分析</Button>
          </div>
          <p>可按类别勾选，展开后可逐个选择。此处仅列出需要手动确认的文件。</p>
          <div className="disk-actions">
            <div><small>已选 {selected.size} 项 · 预计可释放</small><strong>{bytes(amount)}</strong></div>
            <Button variant="primary" disabled={!selected.size || busy || !!error} onClick={() => showConfirm(true)}>
              清理已选项目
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
      </div></>)}
      {confirm && report && <ConfirmDialog open tone="danger" title={"永久删除已选的 " + selected.size + " 个文件？"}
        description={chosen.map(g => g.category + " " + g.count + " 项").join("、") +
          "。预计可释放 " + bytes(amount) + "。文件不会移到废纸篓，已变化的文件会跳过。"}
        confirmLabel="确认清理" cancelLabel="取消" onClose={() => showConfirm(false)}
        onConfirm={() => scan({ scanId: report.scanId, ids: [...selected] })} />}
    </section>
  );
}
