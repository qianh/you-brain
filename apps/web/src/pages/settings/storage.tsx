import { useEffect, useState } from "react";
import type { StorageReport } from "@you-brain/core/daemon/storage.js";
import { Button } from "../../components/button.js";
import { useDaemon } from "../../daemon-context.js";
import "../community.css";

const labels: Record<string, string> = {
  worktrees: "任务工作树",
  models: "本地模型",
  index: "搜索与向量索引",
  assets: "T3 静态缓存",
  temp: "临时文件",
  memory: "记忆与分身",
  database: "会话、同步与社区数据",
  knowledge: "知识库",
  other: "其他应用数据",
};
const palette = [
  "var(--accent)",
  "#58b5a2",
  "#efb44f",
  "#8b83d8",
  "#e58375",
  "#7199ba",
  "#af819a",
  "#8ab867",
  "#9aa4b2",
];
function bytes(n: number) {
  const power = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
  return (n / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " " +
    ["B", "KB", "MB", "GB", "TB"][power];
}

export function StorageSection() {
  const { client } = useDaemon();
  const [report, setReport] = useState<StorageReport>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function scan(clean = false) {
    setBusy(true);
    setMessage("");
    try {
      const result = await client.storage(clean);
      setReport(result);
      if (clean) setMessage("已清理 " + bytes(result.released));
    } catch {
      setMessage("存储分析未完成，请重试。");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void scan();
  }, [client]);
  const sum = report?.groups.reduce((v, x) => v + x.bytes, 0) ?? 0;
  const available = report?.groups.reduce((v, x) => v + x.reclaimable, 0) ?? 0;
  let pos = 0;
  const gradient = report?.groups.map((g, i) => {
    const start = pos;
    pos += 100 * g.bytes / (sum || 1);
    return palette[i] + " " + start + "% " + pos + "%";
  }).join(",");
  return (
    <section className="storage-view" aria-busy={busy}>
      <div className="storage-summary">
        <div
          className="storage-ring"
          style={{ background: sum ? "conic-gradient(" + gradient + ")" : "var(--border)" }}
        >
          <div>
            <strong>{report ? bytes(sum) : "…"}</strong>
            <small>本机占用</small>
          </div>
        </div>
        <div>
          <small>预计可释放</small>
          <h2>{report ? bytes(available) : "正在分析…"}</h2>
          <p className="muted">只清理可重建的 T3 缓存和超过 24 小时、写入进程已退出的临时文件。</p>
          <div className="community-controls">
            <Button variant="primary" disabled={!available || busy} onClick={() => void scan(true)}>
              一键清理
            </Button>
            <Button loading={busy} onClick={() => void scan()}>重新分析</Button>
          </div>
        </div>
      </div>
      <div role="status">{message}{report?.skipped ? " · 已跳过 " + report.skipped + " 项" : ""}</div>
      {report?.groups.map((g, i) => (
        <div className="storage-entry" key={g.key}>
          <i style={{ background: palette[i] }} />
          {labels[g.key]}
          <small>{g.reclaimable ? "可释放 " + bytes(g.reclaimable) : "保留"}</small>
          <strong>{bytes(g.bytes)}</strong>
        </div>
      ))}
    </section>
  );
}
