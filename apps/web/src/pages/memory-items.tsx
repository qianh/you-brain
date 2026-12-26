import { useEffect, useState } from "react";
import type { ReviewResult, ReviewPair, MemoryActionBody, MemoryList, MemoryView } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { Page } from "../components/page.js";
import { Button } from "../components/button.js";
import { MarkdownView } from "../components/ui.js";
import { MemoryTabs } from "./memory-tabs.js";
import "./memory-items.css";

export function MemoryItemsPage() {
  const { client, language } = useDaemon();
  const en = language === "en";
  const [filter, select] = useState("recent");
  const [search, setSearch] = useState("");
  const [offset, page] = useState(0);
  const [data, show] = useState<MemoryList>();
  const [error, fail] = useState("");
  const [version, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void client.memoryItems(filter, search, offset).then(result => {
        if (!live) return;
        if (!result.items.length && offset > 0) { page(0); return; }
        show(result); fail("");
      }).catch(e => { if (live) fail(String(e)); });
    }, 160);
    return () => { live = false; clearTimeout(timer); };
  }, [client, filter, search, offset, version]);

  async function mutate(body: MemoryActionBody) {
    if (busy || !data?.gate.open) return false;
    setBusy(true);
    try { await client.memoryAction(body); refresh(v => v + 1); return true; }
    catch (e) { fail(String(e)); return false; } finally { setBusy(false); }
  }
  return <Page reading>
    <MemoryTabs current="items" />
    <section className="memory-items">
      <header>
        <h1>{en ? "Remembered" : "记忆条目"} <small>{data?.total}</small></h1>
        <input type="search" value={search} placeholder={en ? "Search text or topic" : "搜索内容或话题"}
          onChange={e => { setSearch(e.target.value); page(0); }}/>
      </header>
      <MemoryReview enabled={!!data?.gate.open} onChange={() => refresh(v => v + 1)}/>
      <nav>{[["recent","有效记忆","Active"],["pinned","已置顶","Pinned"],["disputed","有冲突","Disputed"],["history","已失效","History"]].map(([id, zh, english]) =>
        <button key={id} aria-pressed={filter === id} onClick={() => { select(id!); page(0); }}>{en ? english : zh}</button>)}</nav>
      {error && <p role="alert">{error} <Button size="sm" onClick={() => refresh(v => v + 1)}>{en ? "Retry" : "重试"}</Button></p>}
      {data && !data.gate.open && <p>{data.gate.message}</p>}
      {!data && !error && <p>…</p>}
      {data && !data.items.length && <p>{en ? "No matching memories" : "没有符合条件的记忆"}</p>}
      {data?.items.map(item => <MemoryEntry key={item.memoryId} item={item} disabled={busy || !data.gate.open} mutate={mutate} />)}
      {data && data.total > 50 && <footer>
        <Button size="sm" disabled={offset === 0} onClick={() => page(offset-50)}>{en ? "Previous" : "上一页"}</Button>
        {offset+1}–{offset + data.items.length} / {data.total}
        <Button size="sm" disabled={offset+50 >= data.total} onClick={() => page(offset+50)}>{en ? "Next" : "下一页"}</Button>
      </footer>}
    </section>
  </Page>;
}

function MemoryEntry({ item, disabled, mutate }: {
  item: MemoryView; disabled: boolean; mutate: (body: MemoryActionBody) => Promise<boolean>;
}) {
  const { client, language } = useDaemon();
  const en = language === "en";
  const [mode, setMode] = useState<"view" | "edit" | "retire">("view");
  const [text, edit] = useState(item.text);
  const [source, show] = useState("");
  const memoryId = item.memoryId;
  const write = (action: MemoryActionBody) => void mutate(action).then(ok => { if (ok) setMode("view"); });
  const evidence = item.evidence[0];
  return <article>
    <small>{item.pinned && (en ? "Pinned · " : "置顶 · ")}{item.topic || item.scope.id || (en ? "Global" : "全局")} · {item.validFrom.slice(0,10)}
      {item.edited && (en ? " · Edited" : " · 已纠正")}{item.status === "superseded" && (en ? " · Replaced" : " · 已被取代")}</small>
    <p>{item.text}</p>
    {item.note && <small>{item.note}</small>}
    <details>
      <summary>{en ? "Why this memory?" : "为什么记住这条？"}</summary>
      <small>{en ? item.origin : ({ user:"手动保存", agent:"助手提取", refine:"会话提炼", import:"导入", dream:"记忆整理" })[item.origin]} · {en ? item.kind : ({ lesson:"经验", decision:"决策", fact:"事实", preference:"偏好", event:"事件", todo:"待办", reference:"参考资料" })[item.kind]} · {item.confidence === "high" ? en ? "High confidence" : "高置信度" : en ? "Needs review" : "待核实"}</small>
      {item.evidence.map((e,i) => <blockquote key={i}>{e.ts.slice(0,10)}　{e.quote || item.source || (en ? "Session" : "会话")}</blockquote>)}
      {!evidence && <p>{en ? "No source quote attached" : "这条记忆没有附带原文"}</p>}
      {item.source && evidence && <Button size="sm" onClick={async () => {
        if (source) { show(""); return; }
        try { show((await client.memorySource(item.source!, evidence.sessionKey)).content); }
        catch (e) { show(String(e)); }
      }}>{source ? en ? "Collapse" : "收起" : en ? "View first source" : "查看首条会话原文"}</Button>}
      {source && <div className="memory-evidence"><MarkdownView source={source}/></div>}
    </details>
    {(item.status === "active" || item.status === "disputed") && <footer>
      {mode === "view" ? <>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { edit(item.text); setMode("edit"); }}>{en ? "Edit" : "纠正"}</Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => write({ action:item.pinned ? "unpin" : "pin", memoryId })}>
          {item.pinned ? en ? "Unpin" : "取消置顶" : en ? "Pin" : "置顶"}</Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setMode("retire")}>{en ? "Retire" : "标为失效"}</Button>
      </> : <>
        {mode === "edit" ? <textarea autoFocus maxLength={1000} value={text} onChange={e => edit(e.target.value)}/> :
          <span>{en ? "Retire this memory and keep the original?" : "停止使用这条记忆？原文仍保留。"}</span>}
        <Button size="sm" disabled={disabled || (mode === "edit" && !text.trim())} onClick={() =>
          write(mode === "edit" ? { action: "edit", text: text.trim(), memoryId } : { action: "retire", memoryId, reason: "用户标记失效" })}>{en ? "Confirm" : "确认"}</Button>
        <Button size="sm" variant="ghost" onClick={() => setMode("view")}>{en ? "Cancel" : "取消"}</Button>
      </>}
    </footer>}
  </article>;
}

function MemoryReview({ enabled, onChange }: { enabled: boolean; onChange: () => void }) {
  const { client, language } = useDaemon();
  const en = language === "en";
  const [pairs, show] = useState<ReviewPair[]>();
  const [busy, wait] = useState(false);
  const [error, report] = useState("");
  const [semantic, useVectors] = useState(false);
  const [settings, configure] = useState<ReviewResult["schedule"]>();
  async function schedule(mode?: "off" | "preview" | "safe") {
    wait(true);
    report("");
    try {
      const result = await client.reviewMemories({ action: "settings", ...(mode ? { mode } : {}) });
      configure(result.schedule);
    } catch (e) { report(String(e)); } finally { wait(false); }
  }
  async function scan() {
    wait(true);
    report("");
    try {
      const result = await client.reviewMemories({ action: "scan", semantic: true });
      show(result.pairs ?? []);
      useVectors(!!result.semantic);
    } catch (e) { report(String(e)); } finally { wait(false); }
  }
  return <details className="memory-review" onToggle={e => { if (e.currentTarget.open) void schedule(); }}><summary>{en ? "Memory cleanup" : "整理记忆"}</summary>
    <p>{en ? "Preview duplicates and expired items. Pinned, disputed and sensitive items are skipped. Originals stay in history." :
      "预览重复、相似和过期的记忆。跳过置顶、冲突和敏感条目。原始记录保留在历史里。"}</p>
    {settings && <div>
      <label>{en ? "After daily consolidation on this device" : "本机每日沉淀时整理记忆"}　
        <select value={settings.mode} disabled={busy} onChange={e => void schedule(e.target.value as "off" | "preview" | "safe")}>
          <option value="off">{en ? "Off" : "关闭"}</option>
          <option value="preview">{en ? "Preview only" : "仅生成建议"}</option>
          <option value="safe" disabled={!enabled}>{en ? "Archive exact copies and expired events" : "自动归档完全重复和已过期的事件"}</option>
        </select>
      </label>
      {!settings.eligible && <p>{en ? "Only runs on the main device with consolidation enabled." : "仅在已启用每日沉淀的主设备上运行。"}</p>}
      {settings.mode === "safe" && <p>{en ? "Skip manual entries, edits, preferences and TODOs. Similar items still need review." : "仅处理同范围原文完全一致的重复项和有明确到期时间的事件。跳过手动保存、人工编辑、偏好及 TODO，相似项仍需确认。"}</p>}
      {settings.last && <p>{settings.last.day} · {en ? "Archived " : "已归档 "}{settings.last.applied} · {en ? "Pending " : "待复核 "}{settings.last.deferred}
        {settings.last.status === "closed" && (en ? " · Waiting for device updates" : " · 等待设备升级")}</p>}
    </div>}
    <Button size="sm" disabled={busy} onClick={() => void scan()}>{busy ? "…" : en ? "Scan" : "扫描记忆"}</Button>
    {error && <p role="alert">{error}</p>}
    {pairs && <small>　{semantic ? (en ? "Rules + vectors" : "规则和语义向量") : (en ? "Local text rules" : "本地文本规则")} · {pairs.length}</small>}
    {pairs?.map(pair => <ReviewCard key={pair.id} pair={pair} disabled={!enabled || busy} onChange={() => { onChange(); void scan(); }}/>)}
  </details>;
}

function ReviewCard({ pair, disabled, onChange }: { pair: ReviewPair; disabled: boolean; onChange: () => void }) {
  const { client, language } = useDaemon();
  const en = language === "en";
  const { first, second, id } = pair;
  const [text, edit] = useState(pair.reason === "duplicate" ? first.text : "");
  const [reason, explain] = useState("");
  const [busy, wait] = useState(false);
  async function review(merge: boolean) {
    wait(true); explain("");
    try {
      if (merge) {
        await client.reviewMemories({ action: "apply", id, first: first.memoryId, ...(second ? { second: second.memoryId, text } : {}) });
        onChange();
      } else if (second) {
        const reply = await client.reviewMemories({ action: "suggest", id, first: first.memoryId, second: second.memoryId });
        edit(reply.text ?? ""); explain(reply.reason ?? "");
      }
    } catch (e) { explain(String(e)); } finally { wait(false); }
  }
  return <article>
    <b>{en ? pair.reason : { expired: "已过有效期", duplicate: "内容重复", similar: "可能相似，请核对差异" }[pair.reason]}</b>
    <p>{first.text}</p>
    {second && <>
      <p>{second.text}</p>
      <textarea value={text} disabled={busy} maxLength={1000} onChange={e => edit(e.target.value)}
        placeholder={en ? "Review merged text" : "填写或核对合并后的记忆"}/>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void review(false)}>
        {en ? "Send this pair to the model for a draft" : "把这两条交给模型拟稿"}</Button>
    </>}
    {reason && <p>{reason}</p>}
    <Button size="sm" disabled={busy || disabled || (!!second && !text.trim())} onClick={() => void review(true)}>
      {second ? en ? "Confirm merge" : "确认合并" : en ? "Confirm retire" : "确认标为失效"}</Button>
  </article>;
}
