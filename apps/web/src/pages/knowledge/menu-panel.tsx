import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

const EDGE = 8;

/** 浮层超出窗口时挪回可见范围;内容展开变高也会重新算。 */
export function useKeepInView(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = (): void => {
      el.style.marginTop = "";
      el.style.marginLeft = "";
      const rect = el.getBoundingClientRect();
      const down = rect.bottom + EDGE - window.innerHeight;
      if (down > 0) el.style.marginTop = `${-Math.min(down, Math.max(0, rect.top - EDGE))}px`;
      const right = rect.right + EDGE - window.innerWidth;
      if (right > 0) el.style.marginLeft = `${-Math.min(right, Math.max(0, rect.left - EDGE))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
}

/**
 * 知识库里各种下拉菜单的外壳:点外面或 Esc 关闭,↑↓ 在菜单项间移动,不会伸出窗口,
 * 关闭后光标回到打开前的位置。传 at 时按窗口坐标浮在最上层,不受所在容器裁剪。
 */
export function MenuPanel({
  label,
  className,
  at,
  onClose,
  children,
}: {
  label?: string | undefined;
  className?: string | undefined;
  at?: { x: number; y: number } | undefined;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  useKeepInView(ref);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selection = window.getSelection();
    const range = before?.isContentEditable && selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true });
    return () => {
      // 菜单动作可能已经把焦点移到别处(新块、对话框);没人接管时才还给原来的位置。
      setTimeout(() => {
        if (document.activeElement !== document.body || !before?.isConnected) return;
        before.focus({ preventScroll: true });
        if (range && before.contains(range.startContainer)) {
          const current = window.getSelection();
          current?.removeAllRanges();
          current?.addRange(range);
        }
      }, 0);
    };
  }, []);
  const style: CSSProperties | undefined = at ? { position: "fixed", left: at.x, top: at.y } : undefined;
  const panel = (
    <>
      <div
        className="nb-scrim"
        role="presentation"
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      />
      <div
        ref={ref}
        className={"nb-menu" + (className ? ` ${className}` : "")}
        style={style}
        role="menu"
        aria-label={label}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          // 菜单开着时,方向键、回车、删除只作用于菜单,不落到后面选中的块上。
          event.stopPropagation();
          if (event.defaultPrevented || event.target instanceof HTMLInputElement) return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
          event.preventDefault();
          const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
          if (items.length === 0) return;
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === "Home" ? 0
            : event.key === "End" ? items.length - 1
            : event.key === "ArrowDown" ? (current + 1) % items.length
            : (current <= 0 ? items.length : current) - 1;
          items[next]?.focus();
        }}
      >
        {children}
      </div>
    </>
  );
  return at ? createPortal(panel, document.body) : panel;
}
