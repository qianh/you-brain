// Alma hdc_chatview.go, hdc_items.go, hdc_cite.go and hdc_find.go.
// MIT © 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Mission, MissionAttachment } from "@you-brain/core/http/types.js";
import { usePageActive } from "../page-active.js";
import { useDaemon } from "../daemon-context.js";
import { Icon } from "../components/icons.js";
import { MarkdownView } from "../components/ui.js";
import { routedHere } from "./mission-split.js";
import { Attachment } from "./mission-attachments.js";
import type { Editor } from "./mission-drafts.js";

// ccw_chatwidth.go. Full width removes the cap but keeps the two gutters.
export const columns = { narrow: "700px", standard: "820px", wide: "1040px", full: "100000px" };
export type Column = keyof typeof columns;

function visitQuote(event: React.MouseEvent<HTMLDivElement>) {
  const quote = (event.target as Element).closest("blockquote");
  const text = quote?.textContent.trim();
  if (!text || !window.getSelection()?.isCollapsed) return;
  const previous = Array.from(event.currentTarget.closest(".ms-page")!.querySelectorAll<HTMLElement>(".ms-delivery"))
    .findLast(row => !!(row.compareDocumentPosition(event.currentTarget) & Node.DOCUMENT_POSITION_FOLLOWING) && row.textContent.includes(text));
  previous?.scrollIntoView({ block: "center" });
  previous?.animate?.([{ background: "var(--accent-soft)" }, { background: "transparent" }], 1100);
}

export function ChatMessage({ user, text, task, files, editor, focus, busy, rewind }: {
  rewind?: (() => void) | undefined;
  user?: boolean; text: string; task: string; files?: MissionAttachment[] | undefined;
  editor: Editor | undefined; focus: () => void; busy: boolean;
}) {
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const root = useRef<HTMLDivElement>(null);
  const [copied, mark] = useState(false);
  const [error, report] = useState("");
  const [selection, select] = useState("");
  const cite = () => { editor?.cite(selection || text); focus(); };
  const capture = () => {
    const s = window.getSelection();
    select(!s?.isCollapsed && root.current?.contains(s?.anchorNode ?? null) ? String(s).trim() : "");
  };
  if (!text && !files?.length) return null;
  return <div className={user ? "ms-user" : "ms-response"}>
    {files?.map(file => <Attachment key={file.id} item={file} task={task} editor={editor} disabled={busy}/>)}
    {(!!text || rewind) && <>
      {!!text && <div className={user ? "ms-request" : "ms-delivery"} ref={root} onClick={user ? visitQuote : undefined} onMouseUp={capture} onKeyUp={capture} data-find="">
        <MarkdownView tables source={text}/>
      </div>}
      <div className="ms-message-actions">
        <button type="button" title={t("复制", "Copy")} onClick={() => {
          void navigator.clipboard.writeText(text).then(() => { mark(true); setTimeout(() => mark(false), 1600); }, e => report(String(e)));
        }}><Icon name={copied ? "check" : "copy"} size={12}/></button>
        {editor && <button type="button" title={t("引用", "Quote")} disabled={busy} onMouseDown={e => e.preventDefault()} onClick={cite}>
          <Icon name={selection ? "quote" : "reply"} size={12}/>{selection && <span>{t("引用", "Quote")}</span>}
        </button>}
        {user && editor && <button type="button" title={t("再次编辑", "Edit again")} disabled={busy} onClick={() => {
          editor.write([editor.text, text].filter(Boolean).join("\n")); focus();
        }}><Icon name="pencil" size={12}/></button>}
        {rewind && <button type="button" title={t("回退到这里或编辑重试", "Rewind or edit and retry")} disabled={busy}
          onClick={rewind}><Icon name="clock" size={12}/></button>}
        {error && <small role="alert">{error}</small>}
      </div>
    </>}
  </div>;
}

export function Transcript({ run, children, column, setColumn, filesButton }: {
  filesButton?: React.ReactNode;
  run: Mission; children: React.ReactNode; column: Column; setColumn: (width: Column) => void;
}) {
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const root = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [away, detach] = useState(false);
  const [finding, find] = useState(false);
  const [query, search] = useState("");
  const [index, select] = useState(0);
  const [count, match] = useState(0);
  const [shown, toggle] = useState(true);
  const active = usePageActive();
  const [panel, setPanel] = useState("");
  function reveal(selector: string) {
    const target = root.current?.querySelector<HTMLElement>(selector);
    if (!target) return;
    follow.current = false;
    if (target instanceof HTMLDetailsElement) target.open = true;
    target.scrollIntoView({ block: "center" });
    target.animate?.([{ background: "var(--accent-soft)" }, { background: "transparent" }], 1100);
  }
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      const node = root.current;
      if (!node || !node.getClientRects().length || document.querySelector("dialog[open]")) return;
      if (!(e.target instanceof Element) || !routedHere(node, e.target)) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        const target = e.target as HTMLElement;
        if (target.closest(".ms-files")) return;
        if (!node.closest(".ms-agent")?.contains(target) && target !== document.body) return;
        e.preventDefault();
        find(true);
        node.parentElement?.querySelector<HTMLInputElement>(".ms-find input")?.select();
      }
      if (e.key === "Escape") { find(false); setPanel(""); }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [active]);
  useLayoutEffect(() => {
    const node = root.current!;
    if (!follow.current || finding) return;
    node.scrollTop = node.scrollHeight;
  }, [run.id, run.version, run.status, run.progress?.length, run.toolRuns?.length, finding]);
  useEffect(() => {
    const node = root.current!;
    if (!window.ResizeObserver) return;
    const resize = new ResizeObserver(() => { if (follow.current && !finding) node.scrollTop = node.scrollHeight; });
    resize.observe(node.firstElementChild!);
    return () => resize.disconnect();
  }, [finding]);
  useEffect(() => {
    const q = query.trim().toLowerCase();
    if (!finding || !q) { match(0); return; }
    const hits: Range[] = [];
    for (const row of root.current!.querySelectorAll<HTMLElement>("[data-find]")) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const hay = (node.nodeValue ?? "").toLowerCase();
        for (let at = hay.indexOf(q); at !== -1; at = hay.indexOf(q, at + q.length)) {
          if (at + q.length > (node.nodeValue?.length ?? 0)) continue;
          const hit = new Range();
          hit.setStart(node, at); hit.setEnd(node, at + q.length);
          hits.push(hit);
        }
      }
    }
    match(hits.length);
    const selected = hits[index % hits.length];
    if (!selected) return;
    const target = selected.startContainer.parentElement;
    if (!target) return;
    const supported = typeof Highlight !== "undefined" && CSS.highlights;
    if (supported) {
      const all = CSS.highlights.get("ms-matches") ?? new Highlight();
      const current = CSS.highlights.get("ms-selected") ?? new Highlight();
      hits.forEach(hit => all.add(hit));
      current.add(selected);
      CSS.highlights.set("ms-matches", all);
      CSS.highlights.set("ms-selected", current);
    } else target.dataset.found = "true";
    const pane = root.current!;
    const box = selected.getBoundingClientRect();
    pane.scrollTop += box.top - pane.getBoundingClientRect().top - pane.clientHeight / 2;
    return () => {
      if (supported) {
        const all = CSS.highlights.get("ms-matches"), current = CSS.highlights.get("ms-selected");
        hits.forEach(hit => all?.delete(hit));
        current?.delete(selected);
        if (!all?.size) CSS.highlights.delete("ms-matches");
        if (!current?.size) CSS.highlights.delete("ms-selected");
      }
      delete target.dataset.found;
    };
  }, [query, index, finding, run.version, run.history?.length]);
  const step = (offset: number) => { if (count) select((index + count + offset) % count); };
  return <div className="ms-scroll-wrap">
    <div className="ms-scroll" ref={root} onScroll={e => {
      const node = e.currentTarget;
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
      detach(!follow.current);
    }}>
      <div className="ms-page">{children}</div>
    </div>
    <nav className="ms-rail" data-open={shown}>
      {shown && <>
        {filesButton}
        {!!run.files.length && <button type="button" title={t("暂存文件", "Staged files")} onClick={() => reveal(".ms-file")}><Icon name="folder" size={13}/></button>}
        <button type="button" title={t("任务详情", "Details")} onClick={() => reveal(".ms-task-details")}><Icon name="file" size={13}/></button>
        <button type="button" title={t("执行记录", "Activity")} onClick={() => reveal(".ms-activity")}><Icon name="activity" size={13}/></button>
        {!!run.toolRuns?.length && <button type="button" title={t("工具记录", "Tool activity")} onClick={() => reveal(".ms-tools")}><Icon name="terminal" size={13}/></button>}
        <button type="button" title={t("查找", "Find")} aria-pressed={finding} onClick={() => find(!finding)}><Icon name="search" size={13}/></button>
        <button type="button" title={t("聊天宽度", "Chat width")} aria-pressed={panel === "width"} onClick={() => setPanel(panel === "width" ? "" : "width")}><Icon name="width" size={13}/></button>
        <button type="button" title={t("会话时间线", "Timeline")} aria-pressed={panel === "timeline"} onClick={() => setPanel(panel === "timeline" ? "" : "timeline")}><Icon name="list" size={13}/></button>
      </>}
      <button type="button" title={shown ? t("收起工具栏", "Collapse") : t("展开工具栏", "Expand")} onClick={() => { toggle(!shown); setPanel(""); }}>
        <Icon name={shown ? "chevron-right" : "chevron-left"} size={13}/>
      </button>
    </nav>
    {panel === "width" && <div className="ms-pop ms-width-pop">
      <small>{t("聊天宽度", "Chat width")}</small>
      {(Object.keys(columns) as Column[]).map(item => <button key={item} type="button" onClick={() => { setColumn(item); setPanel(""); }}>
        {{ narrow: t("窄", "Narrow"), standard: t("标准", "Standard"), wide: t("宽", "Wide"), full: t("全宽", "Full width") }[item]}
        {item === column && <Icon name="check" size={12}/>}
      </button>)}
    </div>}
    {panel === "timeline" && <div className="ms-pop ms-timeline">
      {[...(run.history ?? []).map(item => item.user), run.request.brief, ...run.notes].map((message, i) => <button key={i} type="button"
        onClick={() => { reveal('[data-turn="' + i + '"]'); setPanel(""); }}>
        {i + 1} <span>{message || t("附件", "Attachment")}</span>
      </button>)}
    </div>}
    {finding && <div className="ms-pop ms-find">
      <input autoFocus type="search" placeholder={t("在会话中查找", "Find in conversation")} value={query}
        onChange={e => { search(e.target.value); select(0); }} onKeyDown={e => {
          if (e.key === "Escape") find(false);
          if (e.key === "Enter" && !e.nativeEvent.isComposing) step(e.shiftKey ? -1 : 1);
        }}/>
      <small>{count ? index % count + 1 : 0}/{count}</small>
      <button onClick={() => step(-1)} title={t("上一处", "Previous")}><Icon name="chevron-up" size={13}/></button>
      <button onClick={() => step(1)} title={t("下一处", "Next")}><Icon name="chevron-down" size={13}/></button>
      <button onClick={() => find(false)} title={t("关闭", "Close")}><Icon name="x" size={13}/></button>
    </div>}
    {away && <button className="ms-down" title={t("回到底部", "Jump to latest")} onClick={() => {
      follow.current = true; root.current!.scrollTop = root.current!.scrollHeight;
    }}><Icon name="arrow-down" size={14}/></button>}
  </div>;
}

export function TurnDialog({id, busy, close, submit}: {
  id:string; busy:boolean; close:()=>void;
  submit:(target:Mission, action:"rewindFiles"|"retryTurn", note?:string) => Promise<boolean>;
}) {
  const {client,language} = useDaemon();
  const t = (zh:string,en:string) => language === "en" ? en : zh;
  const ref = useRef<HTMLDialogElement>(null);
  const [turn, set] = useState<Mission>();
  const [text, write] = useState("");
  const [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    ref.current?.showModal();
    void client.mission(id).then(run => {
      if (!live || run.id !== id) return;
      set(run); write(run.request.brief);
    }).catch(e => { if (live) fail(String(e)); });
    return () => { live = false; };
  },[id,client]);
  const title = t("回退到这里","Rewind to here");
  const files = turn && groupedFiles(turn);
  async function act(action:"rewindFiles"|"retryTurn") {
    if (!turn) return;
    if (action === "rewindFiles" && !window.confirm(t("恢复本轮写入前的内容并移除本轮新增的文件？外部命令不会撤销。","Restore these files and remove files created in this turn? External commands are not undone.") +
      "\n" + turn.rewindPaths?.join("\n"))) return;
    if (await submit(turn,action,action === "retryTurn" ? text : undefined)) close();
    else fail(t("未完成操作，请关闭并查看任务提示。","Close this dialog to check the task error."));
  }
  return <dialog className="ms-schedule" ref={ref} aria-label={title} onKeyDown={e => e.stopPropagation()}
    onCancel={e => {e.preventDefault(); if (!busy) close();}}>
    <strong>{title}</strong>
    {error && <small role="alert">{error}</small>}
    {turn && <>
      <textarea rows={5} value={text} maxLength={12000} onChange={e => write(e.target.value)} disabled={busy}/>
      {files?.length ? <small>{files.map(f=>f.name).join(" · ")}</small> : null}
      <small>{t("从这条消息之前的对话分支，保留原记录和首条附件，重新请求执行权限。","Branch before this message, keeping the original history and files. Permissions will be requested again.")}</small>
      {!!turn.rewindPaths?.length && <details><summary>{t("本轮写入的文件","Files written this turn")} · {turn.rewindPaths.length}</summary>
        {turn.rewindPaths.map(path => <p key={path}>{path}</p>)}
        <button disabled={busy} onClick={() => void act("rewindFiles")}>{t("仅恢复这些文件…","Restore these files only…")}</button></details>}
    </>}
    <footer><button disabled={busy} onClick={close}>{t("取消","Cancel")}</button>
      <button className="ms-primary" disabled={busy || !turn || !text.trim() && !files?.length} onClick={() => void act("retryTurn")}>
        {t("分支并重试","Branch and retry")}</button></footer>
  </dialog>;
}

function groupedFiles(turn:Mission) {
  const elsewhere = new Set(Object.values(turn.noteFiles ?? {}).flat());
  return turn.request.attachments?.filter(file => !elsewhere.has(file.id)) ?? [];
}
