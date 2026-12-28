import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useDaemon } from "../daemon-context.js";
import { Button } from "./button.js";
import { Dialog } from "./dialog.js";

type Point = { x: number; y: number };

export function frameRect(first: Point, last: Point, width: number, height: number) {
  const left = Math.max(0, Math.min(first.x, last.x));
  const top = Math.max(0, Math.min(first.y, last.y));
  const right = Math.min(width, Math.max(first.x, last.x));
  const bottom = Math.min(height, Math.max(first.y, last.y));
  return right - left < 3 || bottom - top < 3 ? { left: 0, top: 0, width, height }
    : { left, top, width: right - left, height: bottom - top };
}

export function RemoteFrame({ source, onClose }: { source: HTMLCanvasElement; onClose: () => void }) {
  const { client, t } = useDaemon();
  const preview = useRef<HTMLCanvasElement>(null);
  const start = useRef<Point | null>(null);
  const [rect, setRect] = useState({ left: 0, top: 0, width: source.width, height: source.height });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const canvas = preview.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(source, 0, 0);
    ctx.fillStyle = "rgba(0,0,0,.52)";
    ctx.fillRect(0, 0, source.width, source.height);
    const { left, top, width, height } = rect;
    ctx.drawImage(source, left, top, width, height, left, top, width, height);
  }, [source, rect]);
  const point = (event: PointerEvent<HTMLCanvasElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: Math.round((event.clientX - box.left) * source.width / box.width),
      y: Math.round((event.clientY - box.top) * source.height / box.height) };
  };
  const png = () => new Promise<Blob>((resolve, reject) => {
    const result = document.createElement("canvas");
    const { left, top, width, height } = rect;
    result.width = width;
    result.height = height;
    result.getContext("2d")!.drawImage(source, left, top, width, height, 0, 0, width, height);
    result.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG")), "image/png");
  });
  const run = async (task: () => Promise<string>) => {
    setBusy(true);
    setNotice("");
    try { setNotice(await task()); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  return <Dialog open onClose={onClose} title={`${t("deckRdCapture")} · ${rect.width} × ${rect.height}`} size="lg">
    <canvas ref={preview} width={source.width} height={source.height}
      style={{ display: "block", maxWidth: "100%", maxHeight: "48vh", margin: "0 auto 12px", cursor: "crosshair", touchAction: "none" }}
      onPointerDown={(event) => {
        if (busy || !event.isPrimary) return;
        start.current = point(event);
        event.currentTarget.setPointerCapture(event.pointerId);
        setText(""); setNotice("");
      }}
      onPointerMove={(event) => {
        if (start.current && event.isPrimary) setRect(frameRect(start.current, point(event), source.width, source.height));
      }}
      onPointerUp={(event) => {
        if (start.current && event.isPrimary) setRect(frameRect(start.current, point(event), source.width, source.height));
        start.current = null;
      }} onPointerCancel={() => { start.current = null; }} />
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      <Button size="sm" disabled={busy} onClick={() => void run(async () => {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png() })]);
        return "✓";
      })}>{t("deckRdCopyImage")}</Button>
      {client.dispatchRdOcr && <Button size="sm" disabled={busy} onClick={() => void run(async () => {
        const result = await client.dispatchRdOcr!(await png());
        setText(result.text);
        return result.text ? "" : t("deckRdEmptyText");
      })}>{t("deckRdOcr")}</Button>}
      {text && <Button size="sm" disabled={busy} onClick={() => void run(async () => {
        await navigator.clipboard.writeText(text);
        return "✓";
      })}>{t("deckRdCopyText")}</Button>}
    </div>
    {text && <textarea readOnly rows={5} style={{ width: "100%", marginTop: 12 }} value={text} />}
    <div role="status">{busy ? "…" : notice}</div>
  </Dialog>;
}
