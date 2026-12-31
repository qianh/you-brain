import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export function Popover({
  open,
  onClose,
  trigger,
  children,
  label,
  matchWidth = false,
  className = "",
}: {
  open: boolean;
  onClose: () => void;
  trigger: ReactNode;
  children: ReactNode;
  label: string;
  matchWidth?: boolean;
  className?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });

  useLayoutEffect(() => {
    if (!open) return;
    const place = (): void => {
      const root = rootRef.current;
      const pop = popRef.current;
      if (!root || !pop) return;
      const rect = root.getBoundingClientRect();
      const margin = 8;
      let width: number;
      if (matchWidth) {
        // 面板至少和触发器一样宽，但不窄于内容的单行宽度——否则选项逐字换行。
        const previous = pop.style.width;
        pop.style.width = "max-content";
        const natural = pop.offsetWidth;
        pop.style.width = previous;
        width = Math.max(rect.width, Math.min(natural, 440));
      } else {
        width = Math.min(440, Math.max(220, pop.offsetWidth));
      }
      const left = Math.min(Math.max(margin, rect.left), window.innerWidth - margin - width);
      const height = pop.offsetHeight;
      const spaceBelow = window.innerHeight - rect.bottom;
      const openUp = height > 0 && spaceBelow < height + margin && rect.top > spaceBelow;
      const top = openUp ? Math.max(margin, rect.top - height - 6) : rect.bottom + 6;
      setStyle({
        top,
        left,
        visibility: "visible",
        ...(matchWidth ? { width, minWidth: width } : {}),
        ["--pop-origin" as string]: openUp ? "bottom left" : "top left",
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, matchWidth, children]);

  // 搜索输入会更新父组件的 onClose，只有弹层关闭时才应把焦点还给触发按钮。
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      close();
    };
    const onPointer = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
      const back = rootRef.current?.querySelector<HTMLElement>("button, a, input");
      (back ?? previous)?.focus();
    };
  }, [open]);

  const inherited = rootRef.current?.closest("[data-theme]")?.getAttribute("data-theme") ?? "";
  return (
    <div className="popover-root" ref={rootRef}>
      {trigger}
      {open
        ? createPortal(
            <div
              ref={popRef}
              className={["popover", className].filter(Boolean).join(" ")}
              role="dialog"
              aria-label={label}
              style={style}
              {...(inherited !== "" ? { "data-theme": inherited } : {})}
            >
              {children}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
