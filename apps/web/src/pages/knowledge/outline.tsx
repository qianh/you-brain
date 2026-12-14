import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import type { NotionBlockModel } from "@you-brain/core/http/types.js";

import type { MessageKey } from "../../i18n/messages.js";
import { Icon } from "../../components/icons.js";
import { collectHeadings } from "./logic.js";
import { MenuPanel } from "./menu-panel.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** 正文两侧留白够放下文字大纲时的最小宽度;不够就收成一列短线,悬停展开。 */
const DOCKED_MIN_WIDTH = 1160;
/** 标题离正文顶部多近算「正在读这一节」。 */
const ACTIVE_OFFSET = 96;

export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 滚到某个块并闪一下,让眼睛找得到落点。 */
export function jumpToBlock(id: string): void {
  const row = document.querySelector<HTMLElement>(`.knowledge-blocks [data-block-id="${CSS.escape(id)}"]`);
  if (!row) return;
  row.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  row.classList.remove("is-flash");
  // 重新触发动画。
  void row.offsetWidth;
  row.classList.add("is-flash");
  setTimeout(() => row.classList.remove("is-flash"), 1600);
}

export function CompactOutline({ headings, t }: { headings: ReturnType<typeof collectHeadings>; t: Translate }): ReactNode {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <button
        type="button"
        className="knowledge-bar-button"
        title={t("knowledgeOutline")}
        aria-label={t("knowledgeOutline")}
        aria-expanded={anchor !== null}
        aria-haspopup="menu"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.left, y: rect.bottom + 4 });
        }}
      >
        <Icon name="outline" size={16} />
      </button>
      {anchor ? (
        <MenuPanel at={anchor} className="knowledge-outline-menu" label={t("knowledgeOutline")} onClose={() => setAnchor(null)}>
          {headings.map((heading) => (
            <button
              type="button"
              key={heading.id}
              role="menuitem"
              title={heading.text}
              style={{ paddingLeft: `${heading.level * 12}px` }}
              onClick={() => { setAnchor(null); jumpToBlock(heading.id); }}
            >
              <span>{heading.text}</span>
            </button>
          ))}
        </MenuPanel>
      ) : null}
    </>
  );
}

/** 右侧悬浮大纲:跟着滚动高亮当前小节,点击跳转。 */
export const Outline = memo(function Outline({
  blocks,
  scroller,
  wide,
  t,
}: {
  blocks: readonly NotionBlockModel[];
  scroller: RefObject<HTMLElement | null>;
  /** 正文全宽时两侧没有留白,一律收成短线。 */
  wide: boolean;
  t: Translate;
}): ReactNode {
  const headings = useMemo(() => collectHeadings(blocks).filter((heading) => heading.text.trim() !== ""), [blocks]);
  const [active, setActive] = useState<string | null>(null);
  const [docked, setDocked] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const shallowest = headings.reduce((min, heading) => Math.min(min, heading.level), 4);

  // 大纲常驻与否决定正文的左右留白,要在第一次绘制前量好,不然正文会横跳一下。
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root || headings.length < 2) return;
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      setDocked(root.clientWidth >= DOCKED_MIN_WIDTH);
      const rootTop = root.getBoundingClientRect().top;
      // 封面还在视野里时,大纲排到封面下面,不压在图上。
      const coverBottom = root.querySelector(".knowledge-cover")?.getBoundingClientRect().bottom ?? 0;
      nav.current?.style.setProperty("--outline-shift", `${Math.max(0, coverBottom - rootTop - 24)}px`);
      const top = rootTop + ACTIVE_OFFSET;
      let current = headings[0]?.id ?? null;
      for (const heading of headings) {
        const row = root.querySelector(`[data-block-id="${CSS.escape(heading.id)}"]`);
        if (!row) continue;
        if (row.getBoundingClientRect().top > top) break;
        current = heading.id;
      }
      // 滚到底时最后一节可能到不了顶部,直接算读到最后。
      if (root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 2) current = headings.at(-1)?.id ?? current;
      setActive(current);
    };
    const schedule = (): void => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    measure();
    root.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener("scroll", schedule);
      observer.disconnect();
    };
  }, [headings, scroller]);

  // 大纲自己也很长时,当前小节保持可见(只滚大纲,不动正文)。
  useEffect(() => {
    const box = list.current;
    const item = box?.querySelector<HTMLElement>(".is-active");
    if (!box || !item) return;
    const above = item.offsetTop - box.scrollTop;
    if (above < 24 || above > box.clientHeight - 48) box.scrollTop = item.offsetTop - box.clientHeight / 2;
  }, [active, docked]);

  if (headings.length < 2) return null;
  return (
    <nav ref={nav} className="knowledge-outline" data-docked={docked && !wide ? "true" : "false"} aria-label={t("knowledgeOutline")}>
      <div ref={list} className="knowledge-outline-list">
        {headings.map((heading) => (
          <button
            key={heading.id}
            type="button"
            className={heading.id === active ? "is-active" : ""}
            aria-current={heading.id === active ? "location" : undefined}
            aria-label={heading.text}
            data-level={heading.level - shallowest}
            title={heading.text}
            onClick={() => jumpToBlock(heading.id)}
          >
            <i aria-hidden="true" />
            <span>{heading.text}</span>
          </button>
        ))}
      </div>
    </nav>
  );
});
