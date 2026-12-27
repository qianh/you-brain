// Port of hdcAttTile, hdcImageCol and hdcLbAnnotated. MIT © 2025-2026 yetone.
// See packages/core/src/harness/LICENSE.alma.
import { useEffect, useRef, useState } from "react";
import type { MissionAttachment } from "@you-brain/core/http/types.js";
import { Icon } from "../components/icons.js";
import { useDaemon } from "../daemon-context.js";
import { downloadAttachment, type Editor } from "./mission-drafts.js";

function useURL(source?: Blob) {
  const [url, setURL] = useState<string>();
  useEffect(() => {
    if (!source) return;
    const u = URL.createObjectURL(source);
    setURL(u);
    return () => URL.revokeObjectURL(u);
  }, [source]);
  return url;
}

type Region = { x: number; y: number; w: number; h: number; text: string };

function Markup({ source, save }: { source: string; save: (image: Blob, note: string) => void }) {
  const { language } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const canvas = useRef<HTMLCanvasElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const [marks, change] = useState<Region[]>([]);
  const [box, setBox] = useState<Region>();
  const [error, report] = useState("");
  const origin = useRef<{ x: number; y: number } | null>(null);

  function paint(regions: Region[]) {
    const c = canvas.current!;
    const p = picture.current!;
    if (!p.naturalWidth) return;
    const scale = Math.min(1, 4096 / Math.max(p.naturalWidth, p.naturalHeight));
    c.width = p.naturalWidth * scale;
    c.height = p.naturalHeight * scale;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(p, 0, 0, c.width, c.height);
    const radius = Math.max(10, Math.min(c.width, c.height) * .018);
    ctx.lineWidth = radius * .22;
    ctx.strokeStyle = "#e64444";
    ctx.font = "bold " + radius * 1.3 + "px sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    regions.forEach((r, i) => {
      const x = r.x * c.width, y = r.y * c.height;
      ctx.strokeRect(x, y, r.w * c.width, r.h * c.height);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.arc(Math.max(x, radius), Math.max(y, radius), radius, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = "white";
      ctx.fillText(String(i + 1), Math.max(x, radius), Math.max(y, radius));
    });
  }
  useEffect(() => { paint(box ? [...marks, box] : marks); }, [box, marks]);
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  }
  return <>
    <img hidden src={source} ref={picture} alt="" onLoad={() => paint(marks)} onError={() => report(t("预览失败", "Preview unavailable"))}/>
    <canvas ref={canvas}
      onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); origin.current = point(e); }}
      onPointerMove={e => {
        const a = origin.current;
        if (!a || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const b = point(e);
        setBox({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y), text: "" });
      }}
      onPointerCancel={() => { origin.current = null; setBox(undefined); }}
      onPointerUp={() => {
        if (box && box.w > .002 && box.h > .002) change([...marks, box]);
        origin.current = null;
        setBox(undefined);
      }}/>
    <small>{t("拖动框选区域，填写说明", "Drag to mark an area and describe it")}</small>
    {marks.map((r, i) => <div key={i}>{i + 1}
      <input aria-label={String(i + 1)} type="text" value={r.text} onChange={e => change(marks.map((m, j) => i === j ? { ...m, text: e.target.value } : m))}/>
      <button type="button" aria-label={t("移除标记", "Remove mark")} onClick={() => change(marks.filter((_, j) => j !== i))}><Icon name="x"/></button>
    </div>)}
    {error && <small role="alert">{error}</small>}
    <button type="button" disabled={!marks.length} className="ms-primary" onClick={() => {
      paint(marks);
      canvas.current!.toBlob(blob => {
        if (blob) save(blob, marks.map((m, i) => m.text && "#" + (i + 1) + " " + m.text).filter(Boolean).join("\n"));
        else report(t("无法保存图片", "Could not save the image"));
      }, "image/png");
    }}>{t("应用标记", "Apply marks")}</button>
  </>;
}

export function Attachment({ item, task, local, editor, disabled = false, progress, remove }: {
  item: MissionAttachment; task?: string; local?: File; editor?: Editor | undefined; disabled?: boolean;
  progress?: number; remove?: () => void;
}) {
  const { language, client } = useDaemon();
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const [visible, show] = useState(false);
  const [marking, mark] = useState(false);
  const [remote, setRemote] = useState<File>();
  const [error, fail] = useState("");
  const [retry, refresh] = useState(0);
  const source = local ?? remote;
  const url = useURL(source);
  const ref = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLPreElement>(null);
  const image = item.mime.startsWith("image/");
  const video = item.mime.startsWith("video/");
  const audio = item.mime.startsWith("audio/");
  const readable = item.mime.startsWith("text/") || /\.(txt|csv|md|js|py|go|tsx?|json|yaml|toml|log|xml|css|html?)$/i.test(item.name);
  const [excerpt, read] = useState("");
  useEffect(() => {
    if (!task || source || !(visible || image)) return;
    const controller = new AbortController();
    fail("");
    void downloadAttachment(client, task, item, controller.signal).then(setRemote).catch(e => {
      if (!controller.signal.aborted) fail(String(e));
    });
    return () => controller.abort();
  }, [client, item.id, task, visible, source, image, retry]);
  useEffect(() => {
    if (!visible || !source || !readable || image || video || audio) return;
    void source.slice(0, 100_000).text().then(read).catch(e => fail(String(e)));
  }, [visible, source, readable, image, video, audio]);
  useEffect(() => { if (visible) ref.current?.showModal(); }, [visible]);
  const close = () => { show(false); mark(false); };
  return <div className="ms-tile" data-sent={!!task}>
    <button type="button" title={item.name} className="ms-thumbnail" aria-label={item.name} onClick={() => show(true)}>
      {image && url ? <img src={url} alt={item.name}/> : <><Icon name={video ? "video" : audio ? "music" : "file"} size={13}/><span>{item.name}</span></>}
      {progress !== undefined && progress < 1 && <progress max={1} value={progress}/>}
    </button>
    {remove && <button type="button" className="ms-remove" aria-label={t("移除 ", "Remove ") + item.name} disabled={disabled} onClick={remove}><Icon name="x" size={10}/></button>}
    {visible && <dialog className="ms-preview" ref={ref} aria-label={item.name} onCancel={close} onClick={e => { if (e.target === ref.current) close(); }}>
      <article>
        <header><b>{item.name}</b><small>{(item.size / 1_000_000).toFixed(2)} MB</small>
          {url && <a href={url} download={item.name} aria-label={t("下载", "Download")}><Icon name="download"/></a>}
          <button type="button" aria-label={t("关闭", "Close")} onClick={close}><Icon name="x"/></button>
        </header>
        {error ? <p role="alert">{error} <button type="button" onClick={() => refresh(retry + 1)}>{t("重试", "Retry")}</button></p>
          : !url ? <progress/>
          : image && marking && editor ? <Markup source={url} save={(blob, note) => {
              editor.add([new File([blob], item.name.replace(/\.[^.]+$/, "") + ".png", { type: "image/png" })], task ? undefined : item.id);
              if (note) editor.write([editor.read().text.trim(), note].filter(Boolean).join("\n\n"));
              close();
            }}/>
          : image ? <><img src={url} alt={item.name}/>{editor && <button disabled={disabled} type="button" onClick={() => mark(true)}><Icon name="pencil"/>{t("标注", "Mark up")}</button>}</>
          : video ? <video src={url} controls/>
          : audio ? <audio src={url} controls/>
          : readable ? <><pre ref={content}>{excerpt}</pre>
              {item.size > 100_000 && <small>{t("仅预览前 100 KB", "Preview limited to the first 100 KB")}</small>}
              {editor && <button type="button" disabled={disabled} onPointerDown={e => e.preventDefault()} onClick={() => {
                const selection = window.getSelection();
                if (!selection?.isCollapsed && content.current?.contains(selection?.anchorNode ?? null)) {
                  editor.cite(item.name + "\n" + selection!.toString());
                  close();
                }
              }}><Icon name="quote"/>{t("引用选中内容", "Quote selection")}</button>}
            </>
          : <a href={url} download={item.name}>{t("下载文件查看", "Download to view")}</a>}
      </article>
    </dialog>}
  </div>;
}
