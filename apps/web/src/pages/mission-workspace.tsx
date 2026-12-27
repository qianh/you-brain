// Alma's artifacts_files_explorer.go, hd_machine_files.go and outMention.
// MIT © 2025–2026 yetone. The daemon authorizes every list and read.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { Mission, MissionOptions } from "@you-brain/core/http/types.js";
import type { BrowserDaemon } from "../api/client.js";
import { MarkdownView } from "../components/ui.js";
import { Icon } from "../components/icons.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import { useMissionEditor } from "./mission-drafts.js";

export const MissionFileScope = createContext<string | undefined>(undefined);
type Project = MissionOptions["projects"][number];
type Response = Awaited<ReturnType<BrowserDaemon["missionWorkspace"]>>;

export function workspaceProject(options: MissionOptions | undefined, projectId: string | null | undefined, run?: Mission) {
  if (!projectId || !options?.capabilities.files || options.projectError) return;
  if (run && (run.invitedBy || run.request.projectId !== projectId || run.request.sendAt && !run.calls ||
      ["operation", "invitation", "verification"].includes(run.waiting ?? "") ||
      !["passed", "failed", "paused"].includes(run.status) && !(run.status === "running" && (!run.total || run.current < run.total)))) return;
  return options.projects.find(project => project.id === projectId);
}

export function outMention(text: string, path: string) {
  const name = /[\s"]/.test(path) ? JSON.stringify(path) : path;
  return text + (text && !/[ \n]$/.test(text) ? " " : "") + "@" + name + " ";
}

export function workspaceEntries(rows: string[] | undefined) {
  return [...new Set((rows ?? []).filter(path => typeof path === "string" && !/^[a-z]:|[\\\x00-\x1f]/i.test(path) &&
    path.replace(/\/$/, "").split("/").every(part => part && part !== "." && part !== ".." && !/^\.env($|\.)/i.test(part))))];
}

function useText() {
  const { language } = useDaemon();
  return (zh: string, en: string) => language === "en" ? en : zh;
}

// A response belongs to the exact project, directory, filter and revision
// requested. Never show the previous results while a new request is pending.
function useFiles(projectId: string | undefined, path: string, query: string, read: boolean, revision: number, wait = 0) {
  const { client } = useDaemon();
  const active = usePageActive();
  const missionId = useContext(MissionFileScope);
  const key = active && projectId ? JSON.stringify([projectId, missionId, path, query, read, revision]) : "";
  const [response, save] = useState<{ key: string; data?: Response }>();
  useEffect(() => {
    if (!projectId || !key) { save(undefined); return; }
    let live = true;
    const timer = setTimeout(() => {
      void client.missionWorkspace({ projectId, ...(missionId && { missionId }), path, ...(read ? { read: true } : query ? { query } : {}) })
        .then(data => { if (live) save({ key, data }); }).catch(() => { if (live) save({ key }); });
    }, wait);
    return () => { clearTimeout(timer); live = false; };
  }, [key, client, wait, projectId, missionId, path, query, read]);
  const current = key === response?.key ? response : undefined;
  return { loading: !!key && !current, error: !!current && !current.data, ...current?.data };
}

export function useWorkspaceMentions(projectId: string | undefined, text: string) {
  const query = text.match(/(?:^|\s)@([^\s]*)$/u)?.[1];
  const dir = query?.endsWith("/") ? workspaceEntries([query])[0]?.slice(0, -1) : "";
  const result = useFiles(query === undefined || query.length > 256 || dir === undefined ? undefined : projectId, dir ?? "", dir ? "" : query ?? "", false, 0, 180);
  return { files: workspaceEntries(result.entries).slice(0, 32), loading: result.loading };
}

type TreeProps = {
  project: Project; revision: number; selected: string; choose: (path: string) => void;
  path: string; filter: string; level: number;
};

function Tree({ path, project, selected, choose, filter, level, revision }: TreeProps) {
  const t = useText();
  const [open, expand] = useState<Set<string>>(() => new Set());
  const result = useFiles(project.id, path, filter, false, revision, filter ? 180 : 0);
  const entries = workspaceEntries(result.entries);
  if (result.loading) return <small>{t("载入中…", "Loading…")}</small>;
  if (result.error) return <small role="alert">{t("无法读取目录，请刷新。", "Cannot read directory. Refresh to retry.")}</small>;
  return <>
    {entries.map(entry => {
      const dir = entry.endsWith("/");
      const name = entry.replace(/\/$/, "");
      const expanded = open.has(name);
      const hit = filter ? name.toLowerCase().indexOf(filter.toLowerCase()) : -1;
      return <div key={entry}>
        <button type="button" data-entry={name} title={entry} aria-expanded={dir ? expanded : undefined} aria-pressed={!dir && entry === selected}
          style={{ paddingLeft: 8 + level * 12 }} onClick={() => {
            if (!dir) { choose(entry); return; }
            const next = new Set(open);
            if (expanded) next.delete(name); else next.add(name);
            expand(next);
          }}>
          {dir ? <Icon name={expanded ? "chevron-down" : "chevron-right"} size={10}/> : <i/>}
          <Icon name={dir ? expanded ? "folder-open" : "folder" : "file"} size={13}/>
          <span>{hit < 0 ? name.split("/").at(-1) : <>
            {name.slice(0, hit)}<mark>{name.slice(hit, hit + filter.length)}</mark>{name.slice(hit + filter.length)}
          </>}</span>
        </button>
        {dir && expanded && <Tree project={project} selected={selected} choose={choose} revision={revision}
          path={name} level={level + 1} filter=""/>}
      </div>;
    })}
    {!entries.length && <small>{filter ? t("没有匹配的文件", "No matching files") : t("空目录", "Empty folder")}</small>}
    {result.truncated && <small>{t("仅显示部分结果，请缩小搜索范围。", "Showing partial results. Refine your search.")}</small>}
  </>;
}

export function FilesButton({ open, toggle, disabled }: { open: boolean; toggle: () => void; disabled: boolean }) {
  const title = useText()("工作区文件", "Workspace files");
  return <button type="button" title={title} aria-label={title} aria-pressed={open} disabled={disabled} onClick={toggle}>
    <Icon name="folder" size={13}/>
  </button>;
}

export function WorkspaceDock({ project, pane, close, busy }: { project: Project; pane: string; close: () => void; busy: boolean }) {
  const t = useText();
  const editor = useMissionEditor(pane || "new");
  const { client } = useDaemon();
  const missionId = useContext(MissionFileScope);
  const [markdown, preview] = useState(false);
  const [edit, setEdit] = useState<{path:string; before:string; text:string}>();
  const [saving, lock] = useState(false);
  const [warning, warn] = useState("");
  const dock = useRef<HTMLElement>(null);
  const doc = useRef<HTMLPreElement>(null);
  const [width, resize] = useState(420);
  const [full, maximize] = useState(false);
  const [filter, search] = useState<string>();
  const [revision, refresh] = useState(0);
  const [file, select] = useState("");
  const [quote, mark] = useState("");
  const [tree, show] = useState(true);
  const [collapsed, fold] = useState(0);
  const [menu, pop] = useState<{ left: number; top: number; path: string }>();
  const [copyFailed, fail] = useState(false);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: PointerEvent) => { if (!(e.target as Element).closest(".ms-file-menu")) pop(undefined); };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [menu]);
  const read = useFiles(file ? project.id : undefined, file, "", true, revision);
  const limit = pane ? 3000 : 12000;
  const mention = (path: string) => outMention(editor.text, path);
  const canMention = (path: string) => !busy && mention(path).length - editor.text.length + editor.message.length <= limit;
  function insert(path: string) {
    if (!canMention(path)) return;
    pop(undefined);
    editor.write(mention(path));
    focus();
  }
  const quoteLength = quote.split("\n").length * 2 + quote.length + (editor.message ? 2 : 0) + editor.message.length;
  function selected() {
    const s = window.getSelection();
    if (!s || s.isCollapsed || !doc.current?.contains(s.anchorNode) || !doc.current.contains(s.focusNode)) return "";
    const range = s.getRangeAt(0);
    const start = range.cloneRange();
    start.selectNodeContents(doc.current);
    start.setEnd(range.startContainer, range.startOffset);
    const lines = start.toString().split("\n").length;
    const text = s.toString();
    return text.trim() ? file + ":" + lines + "\n" + text : "";
  }
  useEffect(() => {
    if (!file || read.text === undefined) return;
    const capture = () => { const snippet = selected(); if (snippet) mark(snippet); };
    document.addEventListener("selectionchange", capture);
    return () => document.removeEventListener("selectionchange", capture);
  }, [file, read.text]);
  function focus() {
    const cell = dock.current?.closest<HTMLElement>(".ms-cell");
    if (full || (cell?.clientWidth ?? 0) < 660) close();
    requestAnimationFrame(() => cell?.querySelector<HTMLTextAreaElement>(".ms-field textarea")?.focus());
  }
  function choose(path: string) {
    preview(false);
    mark("");
    select(path);
    if ((dock.current?.clientWidth ?? 0) < 390) show(false);
  }
  const title = t("工作区文件", "Workspace files");
  return <aside ref={dock} className="ms-files" aria-label={title} data-full={full} style={{ width }}
    onKeyDown={e => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (menu) pop(undefined); else if (filter !== undefined) search(undefined); else close();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault(); e.stopPropagation(); search("");
        show(true);
      }
    }}>
    {!full && <div className="ms-file-grip" role="separator" tabIndex={0} aria-label={t("调整文件栏宽度", "Resize files")}
      aria-orientation="vertical" aria-valuenow={width} onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
      onKeyDown={e => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          resize(Math.max(300, Math.min((dock.current?.parentElement?.clientWidth ?? 780) - 360, width + (e.key === "ArrowLeft" ? 12 : -12))));
        }
      }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const box = dock.current!.parentElement!.getBoundingClientRect();
        resize(Math.max(300, Math.min(box.width - 360, box.right - e.clientX)));
      }}/>}
    <header>
      <button type="button" title={t("资源管理器", "Explorer")} aria-pressed={tree} onClick={() => show(!tree)}><Icon name="panel-left" size={13}/></button>
      <Icon name="folder" size={13}/><span>{t("文件", "Files")} · {project.name}</span>
      <button type="button" title={full ? t("恢复", "Restore") : t("展开", "Expand")} onClick={() => maximize(!full)}><Icon name="maximize" size={13}/></button>
      <button type="button" aria-label={t("关闭文件栏", "Close files")} onClick={close}><Icon name="x" size={13}/></button>
    </header>
    <div className="ms-files-main">
      {tree && <section className="ms-explorer">
        <header><span>{t("资源管理器", "Explorer")}</span>
          <button type="button" title={t("筛选文件", "Filter files")} aria-pressed={filter !== undefined} onClick={() => search(filter === undefined ? "" : undefined)}><Icon name="search" size={10}/></button>
          <button type="button" title={t("折叠所有文件夹", "Collapse all folders")} onClick={() => fold(collapsed + 1)}><Icon name="list" size={10}/></button>
          <button type="button" title={t("刷新", "Refresh")} onClick={() => { mark(""); refresh(revision + 1); }}><Icon name="refresh" size={10}/></button>
        </header>
        {filter !== undefined && <input type="search" autoFocus placeholder={t("筛选文件", "Filter files")} value={filter} maxLength={200} onChange={e => search(e.target.value)}/>}
        <div className="ms-file-tree" onContextMenu={e => {
          const path = (e.target as Element).closest<HTMLElement>("[data-entry]")?.dataset.entry;
          if (!path) return;
          e.preventDefault();
          const box = dock.current!.getBoundingClientRect();
          fail(false);
          pop({ path, left: Math.max(0, Math.min(box.width - 182, e.clientX - box.left)), top: Math.max(0, Math.min(box.height - 100, e.clientY - box.top)) });
        }}>
          <Tree path="" key={JSON.stringify([collapsed, filter?.trim() || ""])} project={project} revision={revision} selected={file} choose={choose} filter={filter?.trim() || ""} level={0}/>
        </div>
      </section>}
      <section className="ms-file-doc">
        {file ? <>
          <header>
            <span title={file}>{file}</span>
            {read.text !== undefined && <>
              {/\.(md|mdown|markdown)$/i.test(file) && <button type="button" aria-pressed={markdown}
                title={markdown ? t("源码","Source") : t("预览","Preview")} onClick={() => preview(!markdown)}><Icon name="file" size={11}/></button>}
              <button type="button" disabled={busy} title={t("编辑文件","Edit file")}
                onClick={() => { warn(""); setEdit({path:file,before:read.text!,text:read.text!}); }}><Icon name="pencil" size={11}/></button>
            </>}
            <button type="button" title={t("在会话中提及", "Mention in chat")} aria-label={t("在会话中提及", "Mention in chat")}
              disabled={read.loading || read.error || !canMention(file)} onClick={() => insert(file)}>@</button>
            <button type="button" title={t("引用所选内容", "Quote selection")} aria-label={t("引用所选内容", "Quote selection")}
              disabled={busy || !quote || quoteLength > limit} onMouseDown={e => e.preventDefault()}
              onClick={() => { editor.cite(quote); mark(""); focus(); }}><Icon name="quote" size={11}/></button>
          </header>
          {read.loading ? <small>{t("载入中…", "Loading…")}</small> : read.image ? <Picture key={file} src={read.image} name={file}/> : read.error || read.text === undefined ?
            <small role="alert">{t("当前文件不可预览", "Preview unavailable")}</small> :
            markdown ? <div className="ms-md-file"><MarkdownView tables source={read.text}/></div> :
            <pre key={file} ref={doc} tabIndex={0} onMouseUp={() => mark(selected())} onKeyUp={() => mark(selected())}>{read.text}</pre>}
          {quote && quoteLength > limit && <small>{t("引用超出字数限制，请缩短选择。", "Shorten the selection to fit the message.")}</small>}
          {read.truncated && <small>{t("仅预览部分内容", "Partial preview")}</small>}
        </> : <small>{t("选择文件以预览", "Select a file to preview")}</small>}
      </section>
    </div>
    {edit && <dialog ref={node => { if (node && !node.open) node.showModal(); }} className="ms-schedule ms-edit-file"
      onCancel={e => { e.preventDefault(); if (!saving) setEdit(undefined); }} onKeyDown={e => e.stopPropagation()}>
      <strong>{edit.path}</strong>
      <textarea aria-label={t("编辑内容","File content")} value={edit.text} spellCheck={false} disabled={saving}
        onChange={e => setEdit({...edit,text:e.target.value})}/>
      {warning && <small role="alert">{warning}</small>}
      <footer><button disabled={saving} onClick={() => setEdit(undefined)}>{t("取消","Cancel")}</button>
        <button className="ms-primary" disabled={saving || edit.before===edit.text} onClick={async () => {
          lock(true);
          try {
            await client.missionDock({action:"editFile",projectId:project.id,missionId,path:edit.path,edit:{before:edit.before,text:edit.text}});
            setEdit(undefined); mark(""); refresh(revision+1);
          } catch(e) { warn(e instanceof Error ? e.message : t("保存失败","Save failed")); }
          finally { lock(false); }
        }}>{t("保存","Save")}</button></footer>
    </dialog>}
    {menu && <div role="menu" className="ms-pop ms-file-menu" style={{ left: menu.left, top: menu.top }}>
      <button autoFocus role="menuitem" type="button" disabled={!canMention(menu.path)}
        onClick={() => insert(menu.path)}>@ {t("在会话中提及", "Mention in chat")}</button>
      <button role="menuitem" type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(menu.path); pop(undefined); }
        catch { fail(true); }
      }}><Icon name="copy" size={12}/>{t("复制相对路径", "Copy relative path")}</button>
      {copyFailed && <small>{t("未能复制路径", "Copy failed")}</small>}
    </div>}
  </aside>;
}

function Picture({name,src}: {name:string;src:string}) {
  const [scale, zoom] = useState(1);
  const [rotation, rotate] = useState(0);
  const t = useText();
  return <>
    <header>
      <button type="button" title={t("缩小","Zoom out")} onClick={() => zoom(Math.max(.25,scale-.25))}>−</button>
      <button type="button" title={t("适合窗口","Fit")} style={{width:48}} onClick={() => { zoom(1); rotate(0); }}>{scale*100}%</button>
      <button type="button" title={t("放大","Zoom in")} onClick={() => zoom(Math.min(6,scale+.25))}>＋</button>
      <button type="button" title={t("旋转","Rotate")} onClick={() => rotate((rotation+90)%360)}>↻</button>
      <a download={name.split("/").at(-1) + ".jpg"} href={src}>{t("保存预览图","Save preview")}</a>
    </header>
    <div className="ms-picture" onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.scrollBy(-e.movementX,-e.movementY); }}>
      <img draggable={false} alt={name} src={src} style={{width:scale*100+"%",transform:"rotate("+rotation+"deg)"}}/>
    </div>
  </>;
}
