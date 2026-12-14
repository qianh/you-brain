import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Icon } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface LightboxState {
  images: ReadonlyArray<{ src: string; caption: string }>;
  index: number;
}

const MIN_SCALE = 1;
const MAX_SCALE = 8;

/** 看大图:滚轮或双指缩放(以指针为中心)、拖动平移、双击放大/还原、←→ 翻页、Esc 关闭。 */
export function Lightbox({ state, t, onIndex, onClose }: { state: LightboxState; t: Translate; onIndex: (index: number) => void; onClose: () => void }): ReactNode {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const moved = useRef(false);
  const { images, index } = state;
  const image = images[index];

  useEffect(() => setView({ scale: 1, x: 0, y: 0 }), [index]);

  /** 缩放并保持指针下的那一点不动;缩回 1 倍时归位。 */
  const zoom = useCallback((factor: number, at?: { x: number; y: number }): void => {
    setView((current) => {
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale * factor));
      if (scale === MIN_SCALE) return { scale, x: 0, y: 0 };
      const rect = stage.current?.getBoundingClientRect();
      const px = at && rect ? at.x - rect.left - rect.width / 2 : 0;
      const py = at && rect ? at.y - rect.top - rect.height / 2 : 0;
      const ratio = scale / current.scale;
      return { scale, x: px - (px - current.x) * ratio, y: py - (py - current.y) * ratio };
    });
  }, []);

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    close.current?.focus({ preventScroll: true });
    return () => before?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (event.key === "Escape") onClose();
      else if (step !== 0) onIndex((index + step + images.length) % images.length);
      else if (event.key === "+" || event.key === "=") zoom(1.4);
      else if (event.key === "-") zoom(1 / 1.4);
      else if (event.key === "0") setView({ scale: 1, x: 0, y: 0 });
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [images.length, index, onClose, onIndex, zoom]);

  // React 的 onWheel 是被动监听,拦不住页面缩放。
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), { x: event.clientX, y: event.clientY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoom]);

  if (!image) return null;
  return createPortal(
    <div className="knowledge-lightbox" role="dialog" aria-modal="true" aria-label={image.caption || t("knowledgeTypeImage")}>
      <div
        ref={stage}
        className="knowledge-lightbox-stage"
        data-zoomed={view.scale > 1 ? "true" : "false"}
        data-dragging={dragging ? "true" : "false"}
        onPointerDown={(event) => {
          moved.current = false;
          if (view.scale === 1 || event.button !== 0) return;
          event.preventDefault();
          const start = { x: event.clientX - view.x, y: event.clientY - view.y };
          const el = event.currentTarget;
          el.setPointerCapture(event.pointerId);
          setDragging(true);
          const onMove = (move: PointerEvent): void => {
            moved.current = true;
            setView((current) => ({ ...current, x: move.clientX - start.x, y: move.clientY - start.y }));
          };
          const stop = (): void => {
            el.removeEventListener("pointermove", onMove);
            el.removeEventListener("pointerup", stop);
            el.removeEventListener("pointercancel", stop);
            setDragging(false);
          };
          el.addEventListener("pointermove", onMove);
          el.addEventListener("pointerup", stop);
          el.addEventListener("pointercancel", stop);
        }}
        onClick={(event) => {
          if (!moved.current && !(event.target instanceof HTMLImageElement)) onClose();
        }}
        onDoubleClick={(event) => {
          if (event.target instanceof HTMLImageElement) zoom(view.scale > 1 ? 0 : 2.5, { x: event.clientX, y: event.clientY });
        }}
      >
        <img
          key={image.src}
          src={image.src}
          alt={image.caption}
          draggable={false}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        />
      </div>
      {images.length > 1 ? (
        <>
          <button type="button" className="knowledge-lightbox-nav is-prev" aria-label={t("knowledgePrev")} onClick={() => onIndex((index - 1 + images.length) % images.length)}>
            <Icon name="chevron-left" size={20} />
          </button>
          <button type="button" className="knowledge-lightbox-nav is-next" aria-label={t("knowledgeNext")} onClick={() => onIndex((index + 1) % images.length)}>
            <Icon name="chevron-right" size={20} />
          </button>
        </>
      ) : null}
      <div className="knowledge-lightbox-bar">
        {images.length > 1 ? <span>{`${index + 1} / ${images.length}`}</span> : null}
        <button type="button" aria-label={t("knowledgeZoomOut")} title={`${t("knowledgeZoomOut")} −`} disabled={view.scale <= MIN_SCALE} onClick={() => zoom(1 / 1.4)}>
          <Icon name="zoom-out" size={16} />
        </button>
        <span className="knowledge-lightbox-scale">{Math.round(view.scale * 100)}%</span>
        <button type="button" aria-label={t("knowledgeZoomIn")} title={`${t("knowledgeZoomIn")} +`} disabled={view.scale >= MAX_SCALE} onClick={() => zoom(1.4)}>
          <Icon name="zoom-in" size={16} />
        </button>
        <button ref={close} type="button" aria-label={t("knowledgeClose")} title={`${t("knowledgeClose")} Esc`} onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>
      {image.caption ? <p className="knowledge-lightbox-caption">{image.caption}</p> : null}
    </div>,
    document.body,
  );
}
